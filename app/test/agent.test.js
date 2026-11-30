'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { Store } = require('../src/core/store');
const { Workspace } = require('../src/core/workspace');
const { SmartCovers } = require('../src/core/smartcovers');
const Tools = require('../src/core/tools');
const { startBridge, dispatchTool, dispatchResource, bridgeFile } = require('../src/core/bridge');
const { png: makePNG } = require('./png');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wd-agent-test-'));
const cliPath = path.resolve(__dirname, '../src/cli.js');

function makeCtx(dir) {
  const store = new Store(dir);
  const ws = new Workspace(store, { saveDelayMs: 5 });
  const smart = new SmartCovers(dir);
  return { ws, smart, isLive: false };
}

test('tools: registry exposes well-described schemas and server instructions', () => {
  assert.ok(Tools.SERVER_INSTRUCTIONS.length > 100);
  const tools = Tools.listTools();
  assert.ok(tools.length >= 14);
  for (const t of tools) {
    assert.match(t.name, /^[a-z][a-z0-9_]+$/);
    assert.ok(t.description.length > 20, `${t.name} has a clear description`);
    assert.equal(t.inputSchema.type, 'object', `${t.name} inputSchema is an object`);
    assert.ok(t.annotations && typeof t.annotations.readOnlyHint === 'boolean', `${t.name} has annotations`);
  }
});

test('tools: full agent drafting workflow (3 ideas -> drafts with titles, bodies, covers, YouTube, images, ideas)', async () => {
  const dir = tmp();
  const ctx = makeCtx(dir);

  // Add raw prompt ideas, deduped case-insensitively.
  const addedIdeas = await Tools.callTool(ctx, 'add_ideas', {
    ideas: ['Why streaks fail', 'Minimalist covers', 'why streaks fail'],
  });
  assert.equal(addedIdeas.added.length, 2);
  assert.deepEqual(addedIdeas.skipped, ['why streaks fail']);
  assert.equal(addedIdeas.added[0].source, 'added by agent');

  // Draft 3 posts in one step each, with drawn covers.
  const p1 = await Tools.callTool(ctx, 'create_piece', {
    title: 'Post A: Why Streaks Fail',
    body: '# The Week-Two Wall\n\nConsistency breaks when goals are too steep.\n---\nKeep the bar low enough to clear on bad days.',
    cover: { style: 'Horizon', variant: 1 },
  });
  const p2 = await Tools.callTool(ctx, 'create_piece', {
    title: 'Post B: Minimalist Covers',
    body: 'Good covers leave room to breathe.',
    youtube_title: 'Minimalist Thumbnails Explained',
    youtube_body: 'Hook: why clutter kills click-through rate.',
    cover: { style: 'Bloom' },
    youtube_cover: { style: 'Orbit', variant: 2 },
  });
  // Custom PNG cover on Post C.
  const pngPath = path.join(dir, 'custom.png');
  fs.writeFileSync(pngPath, makePNG(20, 8, [255, 120, 60]));
  const p3 = await Tools.callTool(ctx, 'create_piece', {
    title: 'Post C: Quiet Tools',
    body: 'Software should stay out of the way.',
    cover: { image_path: pngPath, name: 'Warm Sunset' },
  });

  assert.equal(p1.piece.title, 'Post A: Why Streaks Fail');
  assert.equal(p1.piece.cover.selected.kind, 'drawn');
  assert.equal(p1.piece.cover.selected.style, 'Horizon');
  assert.equal(p1.piece.cover.selected.variant, 1);
  assert.equal(p2.piece.youtube.title, 'Minimalist Thumbnails Explained');
  assert.equal(p2.piece.youtube.cover.selected.style, 'Orbit');
  assert.equal(p3.piece.cover.selected.kind, 'image');
  assert.equal(p3.piece.cover.selected.name, 'Warm Sunset');
  assert.ok(fs.existsSync(p3.piece.cover.selected.path));

  // Agent drafts default to NOT inflating the user's personal daily writing streak.
  const status1 = await Tools.callTool(ctx, 'get_status', {});
  assert.equal(status1.counts.pieces_total, 3);
  assert.equal(status1.counts.pieces_open, 3);
  assert.equal(status1.counts.ideas_open, 2);
  assert.equal(status1.momentum.today_words, 0, 'AI drafts do not inflate daily streak by default');

  // Explicit count_toward_goal: true DOES record words.
  await Tools.callTool(ctx, 'update_piece', {
    id: p1.piece.id.toLowerCase(), // also tests case-insensitive UUID lookup
    append_body: '## Recovery\n\nNever miss twice.',
    count_toward_goal: true,
  });
  const gotP1 = await Tools.callTool(ctx, 'get_piece', { id: p1.piece.id });
  assert.match(gotP1.body, /## Recovery\n\nNever miss twice\.$/);
  const status2 = await Tools.callTool(ctx, 'get_status', {});
  assert.equal(status2.momentum.today_words, 4);

  // Reject conflicting body + append_body.
  await assert.rejects(() => Tools.callTool(ctx, 'update_piece', { id: p1.piece.id, body: 'a', append_body: 'b' }), /not both/);

  // Attach an inline image to Post C.
  const inlineImg = path.join(dir, 'diagram.png');
  fs.writeFileSync(inlineImg, makePNG(12, 12, [40, 180, 220]));
  const attached = await Tools.callTool(ctx, 'attach_image', {
    file_path: inlineImg,
    alt: 'Architecture diagram',
    piece_id: p3.piece.id,
  });
  assert.match(attached.markdown, /^!\[Architecture diagram\]\(wd-image:[0-9a-f]{64}\.png\)$/);
  const gotP3 = await Tools.callTool(ctx, 'get_piece', { id: p3.piece.id });
  assert.equal(gotP3.images.length, 1);

  // Mark Post A as posted -> settles out of open list.
  await Tools.callTool(ctx, 'update_piece', { id: p1.piece.id, posted_x: true });
  const openList = await Tools.callTool(ctx, 'list_pieces', { status: 'open' });
  const settledList = await Tools.callTool(ctx, 'list_pieces', { status: 'settled' });
  const ytList = await Tools.callTool(ctx, 'list_pieces', { kind: 'youtube' });
  const searchList = await Tools.callTool(ctx, 'list_pieces', { query: 'quiet' });
  assert.equal(openList.total, 2);
  assert.equal(settledList.total, 1);
  assert.equal(settledList.pieces[0].id, p1.piece.id);
  assert.equal(ytList.total, 1);
  assert.equal(ytList.pieces[0].id, p2.piece.id);
  assert.equal(searchList.total, 1);
  assert.equal(searchList.pieces[0].id, p3.piece.id);

  // Clear cover and set a new style.
  const cleared = await Tools.callTool(ctx, 'set_cover', { id: p3.piece.id, clear: true });
  assert.equal(cleared.cover.selected, null);
  const restyled = await Tools.callTool(ctx, 'set_cover', { id: p3.piece.id, style: 'waves', variant: 3 });
  assert.equal(restyled.cover.selected.style, 'Waves');
  assert.equal(restyled.cover.selected.variant, 3);

  // Mark an idea done.
  await Tools.callTool(ctx, 'update_idea', { id: addedIdeas.added[0].id, done: true });
  const openIdeas = await Tools.callTool(ctx, 'list_ideas', { status: 'open' });
  const doneIdeas = await Tools.callTool(ctx, 'list_ideas', { status: 'done' });
  assert.equal(openIdeas.total, 1);
  assert.equal(doneIdeas.total, 1);

  // Daily goal + delete piece.
  const goalRes = await Tools.callTool(ctx, 'set_daily_goal', { goal: 750 });
  assert.equal(goalRes.daily_goal, 750);
  const delRes = await Tools.callTool(ctx, 'delete_piece', { id: p3.piece.id });
  assert.equal(delRes.deleted, true);
  assert.equal(ctx.ws.state.articles.length, 2);
  assert.ok(ctx.ws.state.tombstones[p3.piece.id]);
});

test('tools: read-only workspace allows queries and refuses mutations without touching disk', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'state.json'), '{ corrupted');
  const ctx = makeCtx(dir);
  const status = await Tools.callTool(ctx, 'get_status', {});
  assert.equal(status.writable, false);
  await assert.rejects(() => Tools.callTool(ctx, 'create_piece', { title: 'Nope' }), /read-only/i);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), '{ corrupted');
});

test('bridge: live app receives tool calls with auth, updates memory+disk, and falls back offline when closed', async () => {
  const dir = tmp();
  const store = new Store(dir);
  const ws = new Workspace(store, { saveDelayMs: 500 });
  const smart = new SmartCovers(dir);
  let statePushes = 0;
  let coverPushes = 0;
  let focused = null;

  const bridge = await startBridge({
    root: dir,
    ws,
    smart,
    onStateChanged: () => { statePushes++; },
    onCoversChanged: () => { coverPushes++; },
    focusPiece: (id, mode) => { focused = { id, mode }; },
  });

  try {
    assert.ok(fs.existsSync(bridgeFile(dir)));

    // Unauthorized request is rejected with 401.
    const unauthStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: bridge.port, path: '/v1/health', method: 'GET',
        headers: { Authorization: 'Bearer wrong-token' },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(unauthStatus, 401);

    // dispatchTool hits the live bridge.
    const created = await dispatchTool(dir, 'create_piece', {
      title: 'Live Draft',
      body: 'Appears immediately in the open window.',
      cover: { style: 'Mosaic' },
      open: true,
    });
    assert.equal(created.live_app_updated, true);
    assert.equal(ws.state.articles.length, 1);
    assert.equal(ws.state.articles[0].title, 'Live Draft');
    assert.ok(statePushes >= 1);
    assert.ok(coverPushes >= 1);
    assert.deepEqual(focused, { id: created.piece.id, mode: 'x' });
    // Bridge immediately flushes state.json even though saveDelayMs was 500ms.
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(onDisk.articles.length, 1);
    assert.equal(onDisk.covers[created.piece.id].selected.kind, 'gen');

    // Resource read over live bridge.
    const resStatus = await dispatchResource(dir, 'writing-desk://status');
    assert.equal(resStatus.live_app_connected, true);
    assert.equal(resStatus.counts.pieces_total, 1);
  } finally {
    bridge.close();
  }

  assert.equal(fs.existsSync(bridgeFile(dir)), false, 'bridge.json cleaned up on close');

  // Offline fallback works seamlessly once the app is closed.
  const second = await dispatchTool(dir, 'create_piece', { title: 'Offline Draft', body: 'Written directly to disk.' });
  assert.equal(second.live_app_updated, false);
  const list = await dispatchTool(dir, 'list_pieces', {});
  assert.equal(list.total, 2);
});

test('mcp server: handles initialize, tools/list, parallel tools/call, resources, and error reporting over stdio', async () => {
  const dir = tmp();
  const child = spawn(process.execPath, [cliPath, 'mcp'], {
    env: { ...process.env, WRITING_DESK_HOME: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map();
  const waiters = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      responses.set(msg.id, msg);
      const w = waiters.get(msg.id);
      if (w) { waiters.delete(msg.id); w(msg); }
    }
  });

  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  const waitFor = (id) => responses.has(id)
    ? Promise.resolve(responses.get(id))
    : new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for id=${id}`)), 10000);
      waiters.set(id, (m) => { clearTimeout(t); resolve(m); });
    });

  // 1. Initialize + notification + ping + tools/list
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });

  const init = await waitFor(1);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'writing-desk');
  assert.match(init.result.instructions, /Writing Desk/);
  assert.deepEqual((await waitFor(2)).result, {});
  const listed = (await waitFor(3)).result.tools;
  assert.ok(listed.some((t) => t.name === 'create_piece'));

  // 2. Fire 3 parallel create_piece calls back-to-back (A, B, C scenario!).
  for (const [id, title, style] of [[10, 'Idea A', 'Bloom'], [11, 'Idea B', 'Horizon'], [12, 'Idea C', 'Waves']]) {
    send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'create_piece', arguments: { title, body: `Draft body for ${title}.`, cover: { style } } },
    });
  }
  const [rA, rB, rC] = await Promise.all([waitFor(10), waitFor(11), waitFor(12)]);
  for (const r of [rA, rB, rC]) assert.ok(!r.result.isError);

  // 3. Query via tools/call and resources/read.
  send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'list_pieces', arguments: {} } });
  send({ jsonrpc: '2.0', id: 21, method: 'resources/list' });
  send({ jsonrpc: '2.0', id: 22, method: 'resources/read', params: { uri: 'writing-desk://pieces' } });
  send({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'get_piece', arguments: { id: 'NO-SUCH-ID' } } });

  const listRes = await waitFor(20);
  assert.equal(listRes.result.structuredContent.total, 3);
  const resList = await waitFor(21);
  assert.ok(resList.result.resources.some((r) => r.uri === 'writing-desk://pieces'));
  const resRead = await waitFor(22);
  assert.equal(JSON.parse(resRead.result.contents[0].text).total, 3);
  const errRes = await waitFor(23);
  assert.equal(errRes.result.isError, true);
  assert.match(errRes.result.content[0].text, /not found/i);

  child.stdin.end();
  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(exitCode, 0);
});

test('cli: tools, call, status, and setup subcommands work end-to-end', () => {
  const dir = tmp();
  const env = { ...process.env, WRITING_DESK_HOME: dir };
  const toolsJson = JSON.parse(execFileSync(process.execPath, [cliPath, 'tools', '--json'], { env, encoding: 'utf8' }));
  assert.ok(toolsJson.tools.some((t) => t.name === 'create_piece'));

  const created = JSON.parse(execFileSync(process.execPath, [
    cliPath, 'call', 'create_piece', JSON.stringify({ title: 'CLI Draft', body: 'Hello from CLI', cover: { style: 'Rhythm' } }),
  ], { env, encoding: 'utf8' }));
  assert.equal(created.piece.title, 'CLI Draft');
  assert.equal(created.piece.cover.selected.style, 'Rhythm');

  const status = JSON.parse(execFileSync(process.execPath, [cliPath, 'status'], { env, encoding: 'utf8' }));
  assert.equal(status.counts.pieces_total, 1);

  const setup = execFileSync(process.execPath, [cliPath, 'setup'], { env, encoding: 'utf8' });
  assert.match(setup, /claude mcp add writing-desk/);
  assert.match(setup, /codex mcp add writing-desk/);
});
