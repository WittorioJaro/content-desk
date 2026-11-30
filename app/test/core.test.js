'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const M = require('../src/core/model');
const S = require('../src/core/sync');
const { Store } = require('../src/core/store');
const { Workspace } = require('../src/core/workspace');
const inbox = require('../src/core/inbox');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wd-test-'));
const ws = (dir, opts) => new Workspace(new Store(dir), { saveDelayMs: 5, ...opts });

// ---- Model & persistence ---------------------------------------------------------------------------

test('fingerprint matches a reference BigInt FNV-1a implementation', () => {
  const ref = (a) => {
    let h = 0xcbf29ce484222325n;
    const step = (b) => { h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n); };
    for (const b of new TextEncoder().encode(a.title)) step(b);
    step(0xff);
    for (const b of new TextEncoder().encode(a.body)) step(b);
    if (a.posted?.x !== undefined) { step(0xfd); step(0x78); }
    if (a.posted?.youtube !== undefined) { step(0xfd); step(0x79); }
    return h.toString();
  };
  for (const a of [{ title: '', body: '' }, { title: 'Hello', body: 'World ✍️ zażółć' }, { title: 'x'.repeat(999), body: 'y\n'.repeat(5000) },
    { title: 'P', body: 'b', posted: { x: 1 } }, { title: 'P', body: 'b', posted: { youtube: 2 } }, { title: 'P', body: 'b', posted: { x: 1, youtube: 2 } }]) {
    assert.equal(S.fingerprint(a), ref(a));
  }
  assert.equal(S.fingerprint({ title: 'P', body: 'b', posted: { x: 1 } }), S.fingerprint({ title: 'P', body: 'b', posted: { x: 99 } }), 'only whether, not when');
});

test('persistence: edits round-trip through state.json exactly, with Swift-compatible encoding', () => {
  const dir = tmp();
  const w = ws(dir);
  const id = w.newArticle();
  w.setTitle(id, 'Streaks');
  w.setBody(id, 'One two three four.');
  w.addIdea('Why do streaks fail after week two?');
  w.setGoal(750);
  assert.ok(w.flush());
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.match(raw.articles[0].id, /^[0-9A-F-]{36}$/, 'upper-case UUID like Swift');
  assert.equal(typeof raw.articles[0].created, 'number', 'reference-date seconds');
  const w2 = ws(dir);
  assert.ok(S.statesEqual(w2.state, w.state));
  assert.equal(w2.state.accountability.dailyGoal, 750);
});

test('persistence: loads v1 files (ISO dates, single history) and migrates history to this Mac', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    articles: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Old', body: 'text', created: '2026-11-01T10:00:00Z', updated: '2026-11-01T10:05:00Z' }],
    ideas: [{ id: 'bbbbbbbb-0000-4000-8000-000000000001', text: 'idea', source: 'x.md', added: '2026-11-01T10:00:00Z', done: false }],
    accountability: { dailyGoal: 300, history: { '2026-11-01': 320 } },
  }));
  const w = ws(dir);
  assert.ok(w.writable);
  assert.equal(w.state.articles[0].id, 'AAAAAAAA-0000-4000-8000-000000000001');
  assert.equal(M.toUnixMs(w.state.articles[0].created), Date.parse('2026-11-01T10:00:00Z'));
  assert.deepEqual(w.state.accountability.byDevice, { [w.deviceId]: { '2026-11-01': 320 } });
  assert.notEqual(w.state.accountability.goalUpdated, undefined, 'non-default goal is marked as set');
});

test('safety: an unreadable state.json opens read-only and is never touched', () => {
  const dir = tmp();
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{ not json');
  const w = ws(dir);
  assert.equal(w.writable, false);
  assert.throws(() => w.newArticle(), /disabled/);
  assert.throws(() => w.importInbox(), /disabled/);
  w.flush();
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
});

// ---- Accountability ---------------------------------------------------------------------------------

test('accountability: only new words count, per day, and streaks span consecutive goal days', () => {
  const dir = tmp();
  const w = ws(dir);
  const id = w.newArticle();
  w.setGoal(50);
  const day = (n) => M.addDays(new Date(), -n);
  const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
  w.setBody(id, words(60), day(2));
  w.setBody(id, words(10), day(1));  // deleting never lowers a day
  w.setBody(id, words(70), day(1));  // +60 that day
  w.setBody(id, words(100), day(0)); // +30 today (not met yet)
  const acc = w.state.accountability;
  assert.equal(M.wordsOn(acc, day(2)), 60);
  assert.equal(M.wordsOn(acc, day(1)), 60);
  assert.equal(M.wordsOn(acc, day(0)), 30);
  assert.equal(M.streak(acc), 2, 'today unmet -> streak through yesterday');
  w.setBody(id, words(130), day(0));
  assert.equal(M.streak(w.state.accountability), 3);
  assert.equal(M.bestStreak(w.state.accountability), 3);
  assert.deepEqual(M.recent(acc, 3).map((d) => d.words), [60, 60, 60]);
});

test('accountability: word counting handles punctuation, unicode and whitespace', () => {
  assert.equal(M.wordCount(''), 0);
  assert.equal(M.wordCount('  Hello,   world!  '), 2);
  assert.equal(M.wordCount("Don't stop — zażółć gęślą jaźń."), 5);
});

// ---- Ideas inbox --------------------------------------------------------------------------------------

test('ideas: inbox parsing strips bullets, skips headings and duplicates, archives after saving', () => {
  assert.deepEqual(inbox.parse('# Ideas\n- One\n* Two\n• Three\n1. Four\n2) Five\n\n   \nSix'), ['One', 'Two', 'Three', 'Four', 'Five', 'Six']);
  const dir = tmp();
  const w = ws(dir);
  w.addIdea('one');
  fs.writeFileSync(path.join(dir, 'inbox', 'a.md'), '# Ideas\n- One\n- Think about covers\n');
  fs.writeFileSync(path.join(dir, 'inbox', 'b.txt'), 'think about covers\nNew thing');
  fs.writeFileSync(path.join(dir, 'inbox', 'ignore.pdf'), 'x');
  const r = w.importInbox();
  assert.equal(r.added, 2);
  assert.deepEqual(r.archived, ['a.md', 'b.txt']);
  assert.deepEqual(w.state.ideas.map((i) => i.text), ['one', 'Think about covers', 'New thing']);
  assert.ok(fs.existsSync(path.join(dir, 'inbox', 'imported', 'a.md')));
  assert.ok(fs.existsSync(path.join(dir, 'inbox', 'ignore.pdf')));
  // saved before archiving
  assert.equal(ws(dir).state.ideas.length, 3);
  // ideas are separate from articles
  assert.equal(w.state.articles.length, 0);
});

test('ideas: a failed save leaves the file in the inbox and keeps nothing', () => {
  const dir = tmp();
  const w = ws(dir);
  fs.writeFileSync(path.join(dir, 'inbox', 'a.md'), 'Idea');
  w.store.save = () => { throw new Error('disk full'); };
  const r = w.importInbox();
  assert.equal(r.added, 0);
  assert.match(r.errors[0], /disk full/);
  assert.ok(fs.existsSync(path.join(dir, 'inbox', 'a.md')));
  assert.equal(w.state.ideas.length, 0);
});

test('ideas: toggling done is persisted with an update time (for sync)', () => {
  const dir = tmp();
  const w = ws(dir);
  const id = w.addIdea('x');
  w.toggleIdea(id);
  w.flush();
  const i = ws(dir).state.ideas[0];
  assert.equal(i.done, true);
  assert.equal(typeof i.updated, 'number');
});

// ---- Sync ---------------------------------------------------------------------------------------------

test('sync: exact UInt64 round trip through sync-state.json', () => {
  const dir = tmp();
  const store = new Store(dir);
  const big = '18446744073709551557';
  store.saveSyncState({ base: { A: big, B: '42' }, lastSync: 785000000.123456 });
  assert.match(fs.readFileSync(store.syncStateFile, 'utf8'), /"A": 18446744073709551557/);
  assert.deepEqual(store.loadSyncState(), { base: { A: big, B: '42' }, lastSync: 785000000.123456 });
});

test('sync: server merge keeps both sides of a conflict, idempotently', () => {
  const t = 800000000;
  const base = { id: 'A', title: 'T', body: 'base', created: t, updated: t };
  const stored = { ...M.emptyState(), articles: [{ ...base, body: 'server edit', updated: t + 10 }] };
  const incoming = { ...M.emptyState(), articles: [{ ...base, body: 'my edit', updated: t + 5 }] };
  const bases = { A: S.fingerprint(base) };
  const r = S.serverMerge(stored, incoming, bases);
  assert.equal(r.conflicts, 1);
  assert.deepEqual(r.state.articles.map((a) => a.body).sort(), ['my edit', 'server edit']);
  const r2 = S.serverMerge(r.state, incoming, bases);
  assert.equal(r2.conflicts, 0);
  assert.equal(r2.state.articles.length, 2);
});

// Integration with the real Swift server (skipped if it can't be built).
const repoRoot = path.resolve(__dirname, '..', '..');
function serverBinary() {
  try {
    execFileSync('swift', ['build', '--product', 'WritingDeskServer'], { cwd: repoRoot, stdio: 'ignore' });
    return path.join(repoRoot, '.build', 'debug', 'WritingDeskServer');
  } catch { return null; }
}

async function startServer(bin, dir) {
  const p = spawn(bin, ['--host', '127.0.0.1', '--port', '0', '--db', path.join(dir, 'db.sqlite'), '--allow', '127.0.0.1']);
  const port = await new Promise((resolve, reject) => {
    let out = '';
    p.stdout.on('data', (d) => { out += d; const m = out.match(/listening on 127\.0\.0\.1:(\d+)/); if (m) resolve(Number(m[1])); });
    p.on('exit', (c) => reject(new Error(`server exited ${c}: ${out}`)));
    setTimeout(() => reject(new Error('server start timeout')), 15000);
  });
  return { url: `http://127.0.0.1:${port}`, stop: () => p.kill() };
}

test('sync: two Macs through the real Swift server (edits, conflicts, deletes, ideas, goal, words)', async (t) => {
  const bin = serverBinary();
  if (!bin) return t.skip('Swift server not buildable here');
  const srv = await startServer(bin, tmp());
  try {
    const a = ws(tmp()), b = ws(tmp());
    for (const w of [a, b]) w.setSyncConfig({ serverURL: srv.url, enabled: true });

    const id = a.newArticle();
    a.setTitle(id, 'Shared');
    a.setBody(id, 'Written on the MacBook.');
    a.addIdea('From the inbox');
    a.setGoal(300);
    await a.syncOnce();
    await b.syncOnce();
    assert.equal(b.article(id).body, 'Written on the MacBook.');
    assert.equal(b.state.ideas[0].text, 'From the inbox');
    assert.equal(b.state.accountability.dailyGoal, 300);

    // Sequential edits on both sides: no false conflicts.
    for (let i = 0; i < 3; i++) {
      b.setBody(id, b.article(id).body + ` b${i}`);
      await b.syncOnce();
      await a.syncOnce();
      a.setBody(id, a.article(id).body + ` a${i}`);
      await a.syncOnce();
      await b.syncOnce();
    }
    assert.equal(a.state.articles.length, 1, 'no conflict copies from sequential edits');
    assert.equal(a.article(id).body, b.article(id).body);

    // Concurrent edit -> exactly one conflict copy, both texts kept.
    a.setBody(id, a.article(id).body + ' CONCURRENT-A');
    b.setBody(id, b.article(id).body + ' CONCURRENT-B');
    await a.syncOnce();
    const out = await b.syncOnce();
    assert.equal(out.conflicts, 1);
    await a.syncOnce();
    const bodies = a.state.articles.map((x) => x.body).join('|');
    assert.match(bodies, /CONCURRENT-A/);
    assert.match(bodies, /CONCURRENT-B/);
    assert.ok(a.state.articles.some((x) => x.title.endsWith('(conflict copy)')));
    assert.ok(S.statesEqual(a.state, b.state), 'both Macs converge');

    // Words are per Mac and add up.
    const today = M.wordsOn(a.state.accountability);
    assert.ok(today > 0);
    assert.equal(Object.keys(a.state.accountability.byDevice).length, 2);

    // Delete propagates.
    const copy = a.state.articles.find((x) => x.title.endsWith('(conflict copy)'));
    a.deleteArticle(copy.id);
    await a.syncOnce();
    await b.syncOnce();
    assert.equal(b.article(copy.id), undefined);

    // Idea ticks sync.
    b.toggleIdea(b.state.ideas[0].id);
    await b.syncOnce();
    await a.syncOnce();
    assert.equal(a.state.ideas[0].done, true);

    // A further sync is a no-op (nothing left to push).
    const again = await a.syncOnce();
    assert.equal(again.needsPush, false);
  } finally { srv.stop(); }
});

test('posted marks and images in pieces sync between two Macs through the real Swift server', async (t) => {
  const bin = serverBinary();
  if (!bin) return t.skip('Swift server not buildable here');
  const srv = await startServer(bin, tmp());
  try {
    const a = ws(tmp()), b = ws(tmp());
    for (const w of [a, b]) w.setSyncConfig({ serverURL: srv.url, enabled: true });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake jpeg body!!')]);
    assert.throws(() => a.saveImage(Buffer.from('<svg/> not an image')), /isn’t a PNG, JPEG/);
    const i1 = a.saveImage(png), i2 = a.saveImage(jpg);
    assert.deepEqual([i1.ext, i2.ext], ['png', 'jpg']);
    assert.deepEqual(a.saveImage(png), i1, 'same bytes, same image (stored once)');

    const id = a.newArticle();
    a.setTitle(id, 'Pictures');
    a.setBody(id, `# Two pictures\n![](wd-image:${i1.hash}.png)\nBetween.\n---\n![](wd-image:${i2.hash}.jpg)`);
    a.setPosted(id, 'x', true);
    await a.syncOnce();
    const out = await b.syncOnce();
    assert.equal(out.blobsDownloaded, 2, 'both images reach the other Mac');
    assert.deepEqual(fs.readFileSync(b.imagePath(i1.hash, 'png')), png);
    assert.deepEqual(fs.readFileSync(b.imagePath(i2.hash, 'jpg')), jpg);
    assert.ok(b.article(id).posted?.x !== undefined, 'posted mark synced');
    assert.equal(b.article(id).posted.youtube, undefined);

    // Un-marking on the other Mac syncs back, without a conflict copy.
    b.setPosted(id, 'x', false);
    b.setPosted(id, 'youtube', true);
    await b.syncOnce();
    const back = await a.syncOnce();
    assert.equal(back.conflicts, 0);
    assert.equal(a.article(id).posted.x, undefined);
    assert.ok(a.article(id).posted.youtube !== undefined);
    b.setPosted(id, 'youtube', false);
    assert.equal(b.article(id).posted, undefined, 'no empty posted object left behind');
    assert.throws(() => a.imagePath('../../etc/passwd', 'png'), /Not an image reference/);
  } finally { srv.stop(); }
});

test('sync: reads data written by the Swift app and keeps it byte-compatible for the server', async (t) => {
  const bin = serverBinary();
  if (!bin) return t.skip('Swift server not buildable here');
  const srv = await startServer(bin, tmp());
  try {
    const dir = tmp();
    // Shape exactly as Swift's encoder writes it (sortedKeys, ref-date doubles, optional fields omitted).
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      accountability: { byDevice: { 'MINI-1': { '2026-11-20': 512 } }, dailyGoal: 500 },
      articles: [{ body: 'Swift wrote this', created: 785500000.1234567, id: '11111111-2222-4333-8444-555555555555', title: 'From Swift', updated: 785500001.7654321 }],
      ideas: [{ added: 785400000.5, done: false, id: '99999999-2222-4333-8444-555555555555', source: 'ideas.md', text: 'Swift idea' }],
      tombstones: {},
    }));
    const w = ws(dir);
    w.setSyncConfig({ serverURL: srv.url, enabled: true });
    await w.syncOnce();
    const again = await w.syncOnce();
    assert.equal(again.needsPush, false, 'dates and ids survive the round trip exactly');
    assert.equal(w.state.articles[0].updated, 785500001.7654321);
    assert.equal(w.state.articles.length, 1);
  } finally { srv.stop(); }
});

test('sync: wrong URL or unreachable server reports an error and changes nothing', async () => {
  const w = ws(tmp());
  assert.throws(() => w.setSyncConfig({ serverURL: 'not a url', enabled: true }), /isn't valid/);
  w.setSyncConfig({ serverURL: 'http://127.0.0.1:9', enabled: true });
  const before = structuredClone(w.state);
  await assert.rejects(w.syncOnce({ timeoutMs: 2000 }));
  assert.ok(S.statesEqual(before, w.state));
});

// ---- Smart covers ------------------------------------------------------------------------------
const SC = require('../src/core/smartcovers');
const FAKE = path.join(__dirname, 'fake-codex.js');
const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

function withCodexHome(fn) {
  return async () => {
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmp();
    try { await fn(process.env.CODEX_HOME); } finally { if (prev === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev; }
  };
}

test('covers: one Codex image run is sandboxed, sends only title + opening, and returns a fresh PNG from Codex', withCodexHome(async () => {
  const log = path.join(tmp(), 'log.jsonl');
  process.env.FAKE_CODEX_LOG = log;
  try {
    const file = await SC.runCodexImage({ bin: FAKE, title: 'Rivers', excerpt: 'Water finds a way.', direction: SC.DIRECTIONS[0], model: 'gpt-6-luna', effort: 'low' });
    assert.ok(file.startsWith(path.join(process.env.CODEX_HOME, 'generated_images')));
    assert.equal(fs.readFileSync(file).subarray(1, 4).toString(), 'PNG');
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim());
    assert.ok(call.args.includes('--ephemeral') && call.args.includes('workspace-write'), 'empty temp workspace, nothing kept');
    assert.match(call.prompt, /image_gen tool/);
    assert.match(call.prompt, /exactly 5:2 \(2000x800/);
    assert.match(call.prompt, /no text, letters/);
    assert.match(call.prompt, /Article title: Rivers\nOpening of the article:\nWater finds a way\./);
  } finally { delete process.env.FAKE_CODEX_LOG; }
}));

test('covers: falls back to a valid temp dir when TMPDIR was deleted', withCodexHome(async () => {
  const log = path.join(tmp(), 'log.jsonl');
  const staleTmp = path.join(tmp(), 'gone-parent', 'run-dead');
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = staleTmp;
  process.env.FAKE_CODEX_LOG = log;
  try {
    const resolved = SC.resolveTempDir();
    assert.notEqual(resolved, staleTmp);
    assert.ok(fs.statSync(resolved).isDirectory(), 'fallback temp dir exists');
    assert.ok(!fs.existsSync(staleTmp), 'does not recreate deleted TMPDIR');
    const file = await SC.runCodexImage({ bin: FAKE, title: 'Hardware', excerpt: 'Make things hackable.', direction: SC.DIRECTIONS[0], model: 'gpt-6-luna', effort: 'low' });
    assert.ok(file.startsWith(path.join(process.env.CODEX_HOME, 'generated_images')));
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim());
    assert.notEqual(call.tmpdir, staleTmp, 'child Codex process does not inherit deleted TMPDIR');
    assert.ok(fs.statSync(call.tmpdir).isDirectory(), 'child Codex TMPDIR exists');
  } finally {
    delete process.env.FAKE_CODEX_LOG;
    if (prevTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmp;
  }
}));

test('covers: anything other than a fresh PNG inside Codex’s own image folder is refused', withCodexHome(async () => {
  const outside = path.join(tmp(), 'x.png');
  fs.writeFileSync(outside, 'not really');
  for (const reply of [outside, '/etc/passwd.png', 'NO_TOOL', 'I could not do that']) {
    process.env.FAKE_CODEX_REPLY = reply;
    try { await assert.rejects(SC.runCodexImage({ bin: FAKE, title: 'T', excerpt: 'e', direction: SC.DIRECTIONS[0] })); }
    finally { delete process.env.FAKE_CODEX_REPLY; }
  }
  process.env.FAKE_CODEX_FAIL = '1';
  try { await assert.rejects(SC.runCodexImage({ bin: FAKE, title: 'T', excerpt: 'e', direction: SC.DIRECTIONS[0] }), /pretend failure/); }
  finally { delete process.env.FAKE_CODEX_FAIL; }
}));

test('covers: three images are painted in parallel, moved into the app, and show up one by one', withCodexHome(async (home) => {
  const dir = tmp();
  const events = [];
  const sc = new SC.SmartCovers(dir, { onChange: (id, status) => events.push(status) });
  sc.bin = FAKE;
  const a = { id: 'X', title: 'Rivers', body: words(120) };
  const t0 = Date.now();
  await sc.generate(a);
  assert.ok(Date.now() - t0 < 3000, 'in parallel, not one after another');
  const sug = sc.data.articles.X.suggestions;
  assert.equal(sug.status, 'ready');
  assert.deepEqual(sug.covers.map((c) => c.name), ['Bold', 'Atmosphere', 'Object']);
  for (const c of sug.covers) assert.ok(fs.existsSync(sc.imagePath(c.file)), 'stored in the app’s covers folder');
  assert.deepEqual(events, ['running', 'progress', 'progress', 'ready']);
  assert.equal(fs.readdirSync(path.join(home, 'generated_images')).length, 0, 'moved out of Codex’s folder');
  assert.throws(() => sc.imagePath('../state.json'));
  // the next round replaces the images, but keeps a chosen one
  sc.select('X', sug.covers[1]);
  const chosen = sc.imagePath(sug.covers[1].file), dropped = sc.imagePath(sug.covers[0].file);
  await sc.generate(a);
  assert.ok(fs.existsSync(chosen));
  assert.ok(!fs.existsSync(dropped));
  // persists locally
  const again = new SC.SmartCovers(dir);
  assert.equal(again.data.articles.X.selected.name, 'Atmosphere');
}));

test('covers: suggestions start after a title and some words, wait for a pause, and come back as the piece grows', async () => {
  const calls = [];
  const sc = new SC.SmartCovers(tmp(), { debounceMs: 30, run: async (o) => { calls.push(o); throw new Error('skip'); } });
  sc.bin = '/fake/codex';
  const a = { id: 'X', title: '', body: words(100) };
  assert.equal(sc.wants(a), false, 'no title yet');
  a.title = 'Rivers';
  a.body = words(20);
  assert.equal(sc.wants(a), false, 'too few words');
  a.body = words(400);
  const get = () => a;
  sc.consider(a, get); sc.consider(a, get); sc.consider(a, get); // typing: debounced to one round
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(calls.length, 3, 'one round = three images');
  assert.ok(calls[0].excerpt.split(/\s+/).length <= SC.EXCERPT_WORDS + 1, 'only the opening is sent');
  assert.equal(sc.data.articles.X.suggestions.status, 'error');
  assert.equal(sc.wants(a), false, 'a failed round is not retried right away');
  sc.data.articles.X.suggestions = { status: 'ready', basis: { title: 'Rivers', words: 400 }, covers: [], autoRuns: 1 };
  assert.equal(sc.wants(a), false, 'not again for small edits');
  a.body = words(400 + SC.REGEN_WORDS);
  assert.equal(sc.wants(a), true, 'again once the piece has grown');
  a.title = 'Rivers and patience';
  assert.equal(sc.wants(a), true, 'again when the title changes');
  sc.setSettings({ smart: false });
  assert.equal(sc.wants(a), false, 'never when switched off');
});

test('sync: covers (drawn, Codex PNG blobs, suggestions, removals, legacy migration) sync between two Macs', withCodexHome(async () => {
  const bin = serverBinary();
  if (!bin) return;
  const srv = await startServer(bin, tmp());
  try {
    const dirA = tmp(), dirB = tmp();
    const a = ws(dirA), b = ws(dirB);
    const scA = new SC.SmartCovers(dirA), scB = new SC.SmartCovers(dirB);
    scA.bin = FAKE;
    for (const w of [a, b]) w.setSyncConfig({ serverURL: srv.url, enabled: true });

    // Create article on Mac A and generate 3 Codex cover images.
    const id = a.newArticle();
    a.setTitle(id, 'Rivers');
    a.setBody(id, words(120));
    await scA.generate(a.article(id));
    const sugA = scA.exportSyncedSuggestions(id);
    assert.equal(sugA.covers.length, 3);
    for (const c of sugA.covers) assert.match(c.hash, /^[0-9a-f]{64}$/);
    a.setCoverSuggestions(id, sugA);
    scA.select(id, scA.data.articles[id].suggestions.covers[1]);
    a.setCoverSelected(id, scA.toSyncedChoice(id, scA.data.articles[id].selected));

    // Sync Mac A -> server -> Mac B.
    await a.syncOnce();
    const outB = await b.syncOnce();
    assert.equal(outB.blobsDownloaded, 3, 'all 3 Codex PNGs downloaded to Mac B');
    scB.applySyncedCovers(b.state.covers, new Set(b.state.articles.map((x) => x.id)));

    // Mac B now has the chosen cover, all 3 suggestions, and exact PNG bytes on disk.
    const entB = scB.data.articles[id];
    assert.equal(entB.selected.kind, 'image');
    assert.equal(entB.selected.name, 'Atmosphere');
    assert.equal(entB.suggestions.status, 'ready');
    assert.equal(entB.suggestions.covers.length, 3);
    const bytesA = fs.readFileSync(scA.imagePath(scA.data.articles[id].selected.file));
    const bytesB = fs.readFileSync(scB.imagePath(entB.selected.file));
    assert.ok(bytesA.equals(bytesB), 'synced PNG bytes match bit-for-bit');
    // Mac B recognizes suggestions are up-to-date and won't re-run Codex unnecessarily.
    scB.bin = FAKE;
    assert.equal(scB.wants(b.article(id)), false);

    // Steady-state re-sync does no redundant downloads or pushes.
    const steady = await b.syncOnce();
    assert.equal(steady.needsPush, false);
    assert.equal(steady.blobsDownloaded, 0);

    // Mac B switches to a drawn ("gen") cover -> syncs to Mac A without creating any text conflict.
    const gen = { kind: 'gen', style: 2, variant: 1, name: 'Orbit', seed: { keywords: ['rivers'], sentenceLengths: [12], hash: 98765, wordCount: 120 } };
    scB.select(id, gen);
    b.setCoverSelected(id, scB.toSyncedChoice(id, gen));
    await b.syncOnce();
    await a.syncOnce();
    scA.applySyncedCovers(a.state.covers, new Set(a.state.articles.map((x) => x.id)));
    assert.equal(a.state.articles.length, 1, 'cover change causes no text conflict');
    assert.equal(scA.data.articles[id].selected.kind, 'gen');
    assert.equal(scA.data.articles[id].selected.style, 2);

    // Mac A removes the cover -> removal propagates to Mac B.
    scA.select(id, null);
    a.setCoverSelected(id, null, M.now() + 1);
    await a.syncOnce();
    await b.syncOnce();
    scB.applySyncedCovers(b.state.covers, new Set(b.state.articles.map((x) => x.id)));
    assert.equal(scB.data.articles[id].selected, undefined, 'removal synced to Mac B');

    // Legacy covers.json without hashes migrates cleanly into state.json and syncs.
    const dirC = tmp();
    const c = ws(dirC);
    const id2 = c.newArticle();
    c.setTitle(id2, 'Legacy');
    c.setBody(id2, 'Existing draft with local cover.');
    c.flush();
    const legacyRel = `suggested/${id2}/100-1.png`;
    fs.mkdirSync(path.join(dirC, 'covers', 'suggested', id2), { recursive: true });
    fs.writeFileSync(path.join(dirC, 'covers', legacyRel), bytesA);
    fs.writeFileSync(path.join(dirC, 'covers.json'), JSON.stringify({
      settings: { smart: true },
      articles: { [id2]: { selected: { kind: 'image', file: legacyRel, name: 'Bold', at: Date.now() } } },
    }));
    const scC = new SC.SmartCovers(dirC);
    assert.ok(c.migrateCovers(scC.exportLegacyCovers()), 'migrated legacy cover');
    c.setSyncConfig({ serverURL: srv.url, enabled: true });
    await c.syncOnce();
    const outB2 = await b.syncOnce();
    scB.applySyncedCovers(b.state.covers, new Set(b.state.articles.map((x) => x.id)));
    assert.equal(scB.data.articles[id2].selected.name, 'Bold');
    assert.ok(fs.existsSync(scB.imagePath(scB.data.articles[id2].selected.file)));
    assert.equal(outB2.blobsDownloaded, 1);

    // Deleting an article cleans up its synced cover on the other Mac too.
    c.deleteArticle(id2);
    scC.forget(id2);
    await c.syncOnce();
    await b.syncOnce();
    scB.applySyncedCovers(b.state.covers, new Set(b.state.articles.map((x) => x.id)));
    assert.equal(b.state.covers[id2], undefined);
    assert.equal(scB.data.articles[id2], undefined);
  } finally { srv.stop(); }
}));

test('sync: older server without cover support preserves local covers instead of wiping them', async () => {
  const dir = tmp();
  const w = ws(dir);
  const id = w.newArticle();
  w.setTitle(id, 'Keep my cover');
  const gen = { kind: 'gen', style: 1, variant: 0, name: 'Horizon', seed: { keywords: ['cover'], sentenceLengths: [3], hash: 7, wordCount: 3 } };
  w.setCoverSelected(id, gen);
  w.setSyncConfig({ serverURL: 'http://127.0.0.1:9999', enabled: true });
  const fakeFetch = async (url) => {
    if (String(url).includes('/v1/blobs/')) return { status: 404, text: async () => '{"error":"not found"}' };
    // Simulate older server omitting `covers` from response state.
    const { covers, ...legacyState } = w.state;
    return { status: 200, text: async () => JSON.stringify({ state: legacyState, conflicts: 0 }) };
  };
  await w.syncOnce({ fetchImpl: fakeFetch });
  assert.equal(w.state.covers[id].selected.name, 'Horizon', 'local cover kept when talking to an older server');
});

test('sync: older server without posted/youtube support preserves them locally and fast-forwards once upgraded', async () => {
  const dir = tmp();
  const w = ws(dir);
  const id = w.newArticle();
  w.setTitle(id, 'Keep my posted mark');
  w.setBody(id, 'Published draft.');
  w.setYoutubeTitle(id, 'Video title');
  w.setYoutubeBody(id, 'Video script.');
  w.setPosted(id, 'x', true);
  w.setSyncConfig({ serverURL: 'http://127.0.0.1:9999', enabled: true });

  // Simulate an older server (knows covers, does not know posted or youtube and returns no capabilities).
  let oldServerArticle = null;
  const oldServerFetch = async (url, init) => {
    if (String(url).includes('/v1/blobs/')) return { status: 200, text: async () => '{"missing":[]}' };
    const req = JSON.parse(init.body);
    const stripped = structuredClone(req.state);
    stripped.articles = stripped.articles.map(({ posted, youtube, ...rest }) => rest);
    oldServerArticle = stripped.articles[0];
    return { status: 200, text: async () => JSON.stringify({ state: stripped, conflicts: 0 }) };
  };

  const first = await w.syncOnce({ fetchImpl: oldServerFetch });
  assert.equal(first.needsPush, false, 'steady state against older server');
  assert.ok(w.article(id).posted?.x !== undefined, 'posted mark not wiped by older server');
  assert.equal(w.article(id).youtube?.title, 'Video title', 'youtube draft not wiped by older server');

  // Unmarking locally still sticks against the older server.
  w.setPosted(id, 'x', false);
  await w.syncOnce({ fetchImpl: oldServerFetch });
  assert.equal(w.article(id).posted, undefined, 'unmarking posted sticks');

  // Re-mark posted against the older server, then upgrade to the real Swift server seeded with the stripped state.
  w.setPosted(id, 'x', true);
  await w.syncOnce({ fetchImpl: oldServerFetch });
  assert.ok(w.article(id).posted?.x !== undefined);

  const bin = serverBinary();
  if (bin) {
    const srv = await startServer(bin, tmp());
    try {
      // Seed the upgraded server with the old server's stripped article (no posted, no youtube).
      const seeder = ws(tmp());
      seeder.state.articles = [structuredClone(oldServerArticle)];
      seeder.setSyncConfig({ serverURL: srv.url, enabled: true });
      await seeder.syncOnce();

      // Now point our Mac at the upgraded server: posted and youtube fast-forward with zero conflicts.
      w.setSyncConfig({ serverURL: srv.url, enabled: true });
      const upgraded = await w.syncOnce();
      assert.equal(upgraded.conflicts, 0, 'clean fast-forward after server upgrade');
      assert.ok(w.article(id).posted?.x !== undefined, 'posted mark kept');
      assert.equal(w.article(id).youtube?.title, 'Video title', 'youtube draft kept');

      // Second Mac now receives both posted mark and youtube draft.
      const mac2 = ws(tmp());
      mac2.setSyncConfig({ serverURL: srv.url, enabled: true });
      await mac2.syncOnce();
      assert.ok(mac2.article(id).posted?.x !== undefined, 'posted mark synced to Mac 2');
      assert.equal(mac2.article(id).youtube?.title, 'Video title', 'youtube draft synced to Mac 2');
    } finally { srv.stop(); }
  }
});

test('youtube mode: transfers content on first edit, stays standalone, counts only new words, generates 16:9 thumbnails and syncs', withCodexHome(async () => {
  const bin = serverBinary();
  const dirA = tmp();
  const a = ws(dirA);
  const id = a.newArticle();
  a.setTitle(id, 'Rivers and patience');
  a.setBody(id, words(80));
  assert.equal(a.article(id).youtube, undefined, 'no youtube draft until edited');
  const wordsBefore = M.wordsOn(a.state.accountability);
  assert.equal(wordsBefore, 80);

  // First YouTube edit transfers X content, counts only net new words, and forks standalone.
  a.setYoutubeTitle(id, 'Why Rivers Win (Video)');
  assert.equal(a.article(id).youtube.title, 'Why Rivers Win (Video)');
  assert.equal(a.article(id).youtube.body, a.article(id).body, 'body transferred from X');
  assert.equal(a.article(id).title, 'Rivers and patience', 'X title untouched');

  a.setYoutubeBody(id, a.article(id).youtube.body + ' B-roll notes: drone shot over valley.');
  assert.equal(M.wordsOn(a.state.accountability), wordsBefore + 7, 'transfer not double-counted; new notes counted');

  // Subsequent X edit does not overwrite YouTube, and vice versa.
  a.setBody(id, a.article(id).body + ' Extra X sentence.');
  assert.doesNotMatch(a.article(id).youtube.body, /Extra X sentence/);
  assert.doesNotMatch(a.article(id).body, /B-roll notes/);

  // Codex generates 16:9 YouTube thumbnails independently from X covers.
  const log = path.join(tmp(), 'yt-codex.jsonl');
  process.env.FAKE_CODEX_LOG = log;
  try {
    const scA = new SC.SmartCovers(dirA);
    scA.bin = FAKE;
    await scA.generate(a.article(id), { mode: 'x' });
    await scA.generate(a.article(id), { mode: 'youtube' });
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const ytCalls = calls.filter((c) => /16:9/.test(c.prompt));
    assert.equal(ytCalls.length, 3, '3 YouTube thumbnail runs with 16:9 prompt');
    assert.match(ytCalls[0].prompt, /Video title: Why Rivers Win \(Video\)/);
    assert.match(ytCalls[0].prompt, /B-roll notes/);

    const ent = scA.data.articles[id];
    assert.deepEqual(ent.suggestions.covers.map((c) => c.name), ['Bold', 'Atmosphere', 'Object']);
    assert.deepEqual(ent.youtube.suggestions.covers.map((c) => c.name), ['Hook', 'Story', 'Graphic']);
    // Verify PNG dimensions of YouTube suggestion are 16:9 (320x180 from fake-codex).
    const ytPng = fs.readFileSync(scA.imagePath(ent.youtube.suggestions.covers[0].file));
    assert.equal(ytPng.readUInt32BE(16) * 9, ytPng.readUInt32BE(20) * 16, 'YouTube PNG is 16:9');

    scA.select(id, ent.suggestions.covers[0], 'x');
    scA.select(id, ent.youtube.suggestions.covers[1], 'youtube');
    a.setCoverSuggestions(id, scA.exportSyncedSuggestions(id, 'x'), 'x');
    a.setCoverSelected(id, scA.toSyncedChoice(id, ent.selected), undefined, 'x');
    a.setCoverSuggestions(id, scA.exportSyncedSuggestions(id, 'youtube'), 'youtube');
    a.setCoverSelected(id, scA.toSyncedChoice(id, ent.youtube.selected), undefined, 'youtube');

    if (bin) {
      const srv = await startServer(bin, tmp());
      try {
        const dirB = tmp();
        const b = ws(dirB);
        const scB = new SC.SmartCovers(dirB);
        for (const w of [a, b]) w.setSyncConfig({ serverURL: srv.url, enabled: true });
        await a.syncOnce();
        const outB = await b.syncOnce();
        assert.equal(outB.blobsDownloaded, 6, 'all 3 X + 3 YouTube PNGs synced');
        scB.applySyncedCovers(b.state.covers, new Set(b.state.articles.map((x) => x.id)));
        assert.equal(b.article(id).title, 'Rivers and patience');
        assert.equal(b.article(id).youtube.title, 'Why Rivers Win (Video)');
        assert.match(b.article(id).youtube.body, /B-roll notes/);
        assert.equal(scB.data.articles[id].selected.name, 'Bold');
        assert.equal(scB.data.articles[id].youtube.selected.name, 'Story');
        assert.equal((await b.syncOnce()).needsPush, false, 'steady state after YouTube sync');
      } finally { srv.stop(); }
    }
  } finally { delete process.env.FAKE_CODEX_LOG; }
}));
