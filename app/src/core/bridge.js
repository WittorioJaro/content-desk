'use strict';
// Local agent bridge between the running Writing Desk Electron app and external agent processes
// (MCP server, CLI).
//
// When Writing Desk is running, it listens on 127.0.0.1:<ephemeral-port> with a per-launch
// bearer token stored in `<root>/bridge.json` (mode 0600). Agent calls route through this bridge so
// edits appear immediately in the open window, never conflict with in-memory state, and trigger sync.
//
// When Writing Desk is NOT running, callers fall back seamlessly to direct disk access guarded by
// a short cooperative lockfile (`<root>/.agent.lock`).

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Store, defaultRoot } = require('./store');
const { Workspace } = require('./workspace');
const { SmartCovers } = require('./smartcovers');
const Tools = require('./tools');

const MAX_BODY_BYTES = 10 << 20;
const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 5000;

const bridgeFile = (root) => path.join(root, 'bridge.json');
const lockFile = (root) => path.join(root, '.agent.lock');

function writeAtomicSecure(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function timingSafeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---- Server (inside the running Electron app) ----------------------------------------------------

/**
 * Starts the local loopback bridge server for a live Workspace + SmartCovers instance.
 * Returns `{ port, token, file, close() }`.
 */
function startBridge({ root, ws, smart, onStateChanged, onCoversChanged, syncNow, focusPiece }) {
  const token = crypto.randomBytes(32).toString('hex');
  const file = bridgeFile(root);
  let queue = Promise.resolve();

  const ctx = {
    ws,
    smart,
    isLive: true,
    onStateChanged,
    onCoversChanged,
    syncNow,
    focusPiece,
  };

  const enqueue = (fn) => {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  };

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!timingSafeTokenEqual(bearer, token)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    }

    if (req.method === 'GET' && req.url === '/v1/health') {
      return sendJson(res, 200, { ok: true, pid: process.pid, writable: ws.writable });
    }

    if (req.method === 'POST' && req.url === '/v1/tool') {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      try {
        const result = await enqueue(async () => {
          const out = await Tools.callTool(ctx, body.name, body.args || {});
          const def = Tools.getTool(body.name);
          if (def?.mutates && ws.writable) ws.flush();
          return out;
        });
        return sendJson(res, 200, { ok: true, result });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || String(e) });
      }
    }

    if (req.method === 'POST' && req.url === '/v1/resource') {
      let body;
      try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      try {
        const result = await enqueue(() => Tools.readResource(ctx, body.uri));
        return sendJson(res, 200, { ok: true, result });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || String(e) });
      }
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const { port } = server.address();
      fs.mkdirSync(root, { recursive: true });
      writeAtomicSecure(file, JSON.stringify({
        pid: process.pid,
        port,
        token,
        startedAt: new Date().toISOString(),
      }, null, 2));

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (cur.pid === process.pid) fs.rmSync(file, { force: true });
        } catch {}
        try { server.close(); } catch {}
      };
      resolve({ port, token, file, close });
    });
  });
}

// ---- Client (live bridge with seamless offline disk fallback) ------------------------------------

function readBridgeInfo(root) {
  const file = bridgeFile(root);
  let info;
  try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!info || !Number.isInteger(info.port) || typeof info.token !== 'string') return null;
  if (!pidAlive(info.pid)) {
    try { fs.rmSync(file, { force: true }); } catch {}
    return null;
  }
  return info;
}

function requestBridge(info, urlPath, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      hostname: '127.0.0.1',
      port: info.port,
      path: urlPath,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${info.token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, data: JSON.parse(text) });
        } catch {
          reject(new Error(`Bridge returned invalid JSON (${res.statusCode}): ${text.slice(0, 200)}`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Bridge request timed out')); });
    req.on('error', reject);
    req.end(body);
  });
}

function isConnectionError(err) {
  return ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOENT'].includes(err?.code);
}

async function withFileLock(root, fn) {
  const file = lockFile(root);
  fs.mkdirSync(root, { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Reclaim stale lock from a crashed process.
      try {
        const st = fs.statSync(file);
        let stale = Date.now() - st.mtimeMs > LOCK_STALE_MS;
        if (!stale) {
          try {
            const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (meta?.pid && !pidAlive(meta.pid)) stale = true;
          } catch {}
        }
        if (stale) { fs.rmSync(file, { force: true }); continue; }
      } catch {}
      if (Date.now() > deadline) throw new Error('Timed out waiting for another Writing Desk agent command to finish.');
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}

async function runOffline(root, fn) {
  return withFileLock(root, async () => {
    const store = new Store(root);
    const ws = new Workspace(store, { saveDelayMs: 0 });
    const smart = new SmartCovers(store.root);
    if (ws.writable) {
      ws.migrateCovers(smart.exportLegacyCovers());
      smart.applySyncedCovers(ws.state.covers, new Set(ws.state.articles.map((a) => a.id)));
    }
    const ctx = { ws, smart, isLive: false };
    try {
      const result = await fn(ctx);
      if (ws.writable && ws.pendingSave) ws.flush();
      return result;
    } finally {
      if (ws.writable && ws.pendingSave) ws.flush();
    }
  });
}

function timeoutForTool(name, args) {
  if (name === 'generate_covers' && (args?.wait || args?.auto_select)) return 5 * 60 * 1000;
  if (name === 'sync_now') return 30 * 1000;
  return 15 * 1000;
}

/**
 * Executes a tool against the running Writing Desk app if available, otherwise directly on disk.
 */
async function dispatchTool(root = defaultRoot(), name, args = {}) {
  const info = readBridgeInfo(root);
  if (info) {
    try {
      const { status, data } = await requestBridge(info, '/v1/tool', { name, args }, timeoutForTool(name, args));
      if (status === 200 && data.ok) return data.result;
      if (status !== 401) throw new Error(data?.error || `Writing Desk bridge error (${status})`);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
    }
  }
  return runOffline(root, (ctx) => Tools.callTool(ctx, name, args));
}

/**
 * Reads an MCP resource against the running Writing Desk app if available, otherwise directly on disk.
 */
async function dispatchResource(root = defaultRoot(), uri) {
  const info = readBridgeInfo(root);
  if (info) {
    try {
      const { status, data } = await requestBridge(info, '/v1/resource', { uri }, 15 * 1000);
      if (status === 200 && data.ok) return data.result;
      if (status !== 401) throw new Error(data?.error || `Writing Desk bridge error (${status})`);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
    }
  }
  return runOffline(root, (ctx) => Tools.readResource(ctx, uri));
}

module.exports = {
  startBridge,
  dispatchTool,
  dispatchResource,
  readBridgeInfo,
  bridgeFile,
};
