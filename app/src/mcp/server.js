'use strict';
// Zero-dependency MCP (Model Context Protocol) server over stdio (newline-delimited JSON-RPC 2.0).
// Connects live to a running Writing Desk desktop app via its local bridge, or seamlessly reads
// and writes the Writing Desk workspace directly when the app is closed.

const { defaultRoot } = require('../core/store');
const Tools = require('../core/tools');
const { dispatchTool, dispatchResource } = require('../core/bridge');
const pkg = require('../../package.json');

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function createMcpServer({
  root = defaultRoot(),
  input = process.stdin,
  output = process.stdout,
  onError = (e) => process.stderr.write(`[writing-desk-mcp] ${e?.stack || e}\n`),
} = {}) {
  let queue = Promise.resolve();
  let buf = '';

  const send = (msg) => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

  const sendResult = (id, result) => send({ jsonrpc: '2.0', id, result });
  const sendError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function handleRequest(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && msg.id !== undefined) sendError(msg.id, -32600, 'Invalid Request');
      return;
    }

    const { id, method, params = {} } = msg;
    const isNotification = id === undefined || id === null;

    if (method.startsWith('notifications/')) return; // notifications receive no response

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : '2025-03-26';
      if (!isNotification) {
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: 'writing-desk',
            version: pkg.version || '2.0.0',
          },
          instructions: Tools.SERVER_INSTRUCTIONS,
        });
      }
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      if (!isNotification) sendResult(id, { tools: Tools.listTools() });
      return;
    }

    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (typeof name !== 'string' || !name) {
        if (!isNotification) sendError(id, -32602, 'Invalid params: missing tool "name"');
        return;
      }
      try {
        const result = await dispatchTool(root, name, args);
        if (!isNotification) {
          sendResult(id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          });
        }
      } catch (e) {
        if (!isNotification) {
          sendResult(id, {
            isError: true,
            content: [{ type: 'text', text: e?.message || String(e) }],
          });
        }
      }
      return;
    }

    if (method === 'resources/list') {
      if (!isNotification) sendResult(id, { resources: Tools.listResources() });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (typeof uri !== 'string' || !uri) {
        if (!isNotification) sendError(id, -32602, 'Invalid params: missing resource "uri"');
        return;
      }
      try {
        const result = await dispatchResource(root, uri);
        if (!isNotification) {
          sendResult(id, {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result, null, 2) }],
          });
        }
      } catch (e) {
        if (!isNotification) sendError(id, -32602, e?.message || String(e));
      }
      return;
    }

    if (!isNotification) sendError(id, -32601, `Method not found: ${method}`);
  }

  function processLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    // Serialize handling so parallel tool calls never race on disk.
    queue = queue.then(() => handleRequest(msg)).catch(onError);
  }

  const done = new Promise((resolve) => {
    input.setEncoding('utf8');
    input.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        processLine(line);
      }
    });
    input.on('end', () => {
      if (buf.trim()) processLine(buf);
      buf = '';
      queue.finally(resolve);
    });
    input.on('error', (e) => {
      onError(e);
      queue.finally(resolve);
    });
  });

  return { done };
}

if (require.main === module) {
  createMcpServer().done.then(() => process.exit(0));
}

module.exports = { createMcpServer };
