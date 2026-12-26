// Races in the Edit step's window code (app/ui/renderer/edit.js): lost edits, stale writes and project switches
// (export included). Headless: a do-nothing DOM and a scripted `desk.edit` whose calls we resolve by hand, so each
// interleaving is exact. The editor itself isn't built (no previews), which leaves the save / refresh / export
// logic we care about. Run: node --test app/bench/edit-races.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

// ---- a DOM that accepts everything --------------------------------------------------------------------------
function fakeNode() {
  const target = function () {};
  const props = { style: {}, dataset: {}, children: [], classList: { add() {}, remove() {}, toggle() {}, contains: () => false } };
  return new Proxy(target, {
    get(_, k) {
      if (k in props) return props[k];
      if (k === Symbol.toPrimitive) return () => '';
      if (k === 'then') return undefined;
      if (['clientHeight', 'clientWidth', 'scrollHeight', 'scrollTop', 'scrollLeft', 'length'].includes(k)) return 0;
      if (k === 'isConnected') return false;
      if (k === 'querySelectorAll') return () => [];
      if (k === 'querySelector' || k === 'closest') return () => null;
      return fakeNode();
    },
    set(_, k, v) { props[k] = v; return true; },
    apply() { return fakeNode(); },
    construct() { return fakeNode(); },
  });
}
globalThis.document = fakeNode();
document.querySelector = (sel) => (/^#(edit-view|overlay-files)/.test(sel) ? fakeNode() : null);
globalThis.addEventListener = () => {};
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class { observe() {} };
globalThis.CSS = { escape: (s) => s };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });

// ---- the backend: every call is recorded and waits until the test answers it ---------------------------------
const calls = [];
const handlers = {};
const disk = {}; // project id -> { folder, edit }
function deferredCall(name, args, auto) {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  const call = { name, args, resolve, reject, p, done: false };
  call.answer = (v) => { call.done = true; resolve(v ?? auto?.()); };
  call.fail = (e) => { call.done = true; reject(e); };
  calls.push(call);
  return p;
}
const stateOf = (id) => ({ folder: disk[id].folder, takes: ['TAKE_1'], edit: structuredClone(disk[id].edit), job: null, brief: null, session: null, log: [], running: false, busyElsewhere: false, exports: [], toolkit: { ok: false, error: 'test' }, mediaBase: 'http://x' });
// The real save rule (editjob.rs EditJobs::save), so answers are realistic.
function diskSave(id, edit, base) {
  const cur = disk[id].edit;
  const curRev = cur?.rev ?? 0;
  if (cur && curRev !== base) return { ok: false, conflict: true, edit: structuredClone(cur) };
  edit = structuredClone(edit);
  edit.rev = Math.max(edit.rev ?? 0, curRev + 1);
  disk[id].edit = edit;
  return { ok: true, edit: structuredClone(edit) };
}
globalThis.window = globalThis;
globalThis.desk = {
  revealProject() {},
  edit: {
    open: (id) => deferredCall('open', [id], () => ({ ok: true, state: stateOf(id) })),
    state: (id) => deferredCall('state', [id], () => ({ ok: true, state: stateOf(id) })),
    save: (id, edit, base) => deferredCall('save', [id, edit, base], () => diskSave(id, edit, base)),
    run: (id, args, tag) => deferredCall('run', [id, args, tag], () => ({ ok: true, out: '', code: 0 })),
    start: () => Promise.resolve({ ok: false, error: 'test' }),
    resume: () => Promise.resolve({ ok: false, error: 'test' }),
    cancel() {}, cancelRun() {}, revealPath() {}, log() {},
    onFile: (f) => { handlers.file = f; }, onJob: (f) => { handlers.job = f; }, onLog: (f) => { handlers.log = f; }, onRun: (f) => { handlers.run = f; },
  },
};

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));

const { editStep } = await import(process.env.EDIT_JS || '../ui/renderer/edit.js');

const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const pending = (name) => calls.filter((c) => c.name === name && !c.done);
const answerAll = async (name) => { for (let k = 0; k < 20; k++) { const p = pending(name); if (!p.length) break; for (const c of p) c.answer(); await tick(); } };
function timeline(title, rev = 1) {
  return {
    version: 1, rev, title, width: 1920, height: 1080, fps: 30,
    sources: { A1: { path: 'take.mov', duration: 100 } }, // no proxy: the editor isn't built
    clips: [{ id: 'c1', src: 'A1', in: 0, out: 50 }],
    zooms: [],
    overlays: [{ id: 'b1', kind: 'broll', layer: 'full', label: 'desk', file: '/nowhere/x.mov', at: { src: 'A1', t: 20 }, dur: 3 }],
  };
}
async function reset() {
  calls.length = 0; unhandled.length = 0;
  disk.A = { folder: '/p/A', edit: timeline('A') };
  disk.B = { folder: '/p/B', edit: timeline('B') };
  disk.C = { folder: '/p/C', edit: timeline('C') };
  // Leave whatever project the previous test was on, then open A.
  const leaving = editStep.enter('C'); await tick(); await answerAll('save'); await answerAll('open'); await leaving;
  calls.length = 0;
  const entering = editStep.enter('A'); await tick(); await answerAll('open'); await entering;
  calls.length = 0;
}
const durOf = () => editStep.state.edit.overlays[0].dur;

test('a save that fails (IPC error) does not stop every later save', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 4; });
  await tick();
  pending('save')[0].fail(new Error('ipc gone'));
  await tick();
  editStep.editOverlay('b1', (o) => { o.dur = 5; });
  await tick();
  assert.equal(pending('save').length, 1, 'the second change was never sent to disk');
  await answerAll('save');
  assert.equal(disk.A.edit.overlays[0].dur, 5);
});

test('an old state read answered after your save does not revert the timeline', async () => {
  await reset();
  handlers.file({ folder: '/p/A' }); // e.g. a graphic render touched edit.json: a refresh starts (reads rev 1)
  await tick();
  const staleRead = pending('state')[0];
  const snapshot = stateOf('A');          // what the backend read: before your change
  editStep.editOverlay('b1', (o) => { o.dur = 7; });
  await tick();
  await answerAll('save');                // your change is on disk (rev 2)
  assert.equal(disk.A.edit.rev, 2);
  staleRead.answer({ ok: true, state: snapshot });
  await tick();
  assert.equal(durOf(), 7, 'the window went back to the timeline from before your change');
  // And the next change saves on top of yours without a conflict reload.
  editStep.editOverlay('b1', (o) => { o.label = 'kept'; });
  await tick(); await answerAll('save'); await answerAll('state');
  assert.equal(disk.A.edit.overlays[0].dur, 7);
  assert.equal(disk.A.edit.overlays[0].label, 'kept');
});

test('a state read for the project you left is not shown in the one you opened', async () => {
  await reset();
  handlers.file({ folder: '/p/A' });
  await tick();
  const readA = pending('state')[0];
  const entering = editStep.enter('B'); await tick(); await answerAll('open'); await entering;
  assert.equal(editStep.state.S.folder, '/p/B');
  readA.answer();
  await tick();
  assert.equal(editStep.state.S.folder, '/p/B', 'project A’s state replaced project B’s');
  assert.equal(editStep.state.edit.title, 'B');
});

test('a change made while the project switch waits for saves is written to its own project, not the next', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 6; });
  await tick();
  const entering = editStep.enter('B'); await tick();   // waits for A's save
  editStep.editOverlay('b1', (o) => { o.dur = 9; });     // you were still dragging on A
  await tick();
  await answerAll('save');
  await answerAll('open'); await entering;
  for (const c of calls.filter((c) => c.name === 'save')) assert.equal(c.args[0], 'A', 'a change made on A was saved into B');
  assert.equal(disk.B.edit.title, 'B');
  assert.equal(disk.B.edit.overlays[0].dur, 3);
  assert.equal(disk.A.edit.overlays[0].dur, 9);
  assert.equal(editStep.state.edit.title, 'B');
  assert.deepEqual(unhandled, []);
});

test('export: switching project while it waits never exports the other project, and nothing throws', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 4; });   // a save in flight: the switch and the export wait for it
  await tick();
  const entering = editStep.enter('B'); await tick();
  const exporting = editStep.exportNow();               // Export pressed on A just as you switched
  await tick();
  await answerAll('save');
  await answerAll('open'); await entering;
  await answerAll('run'); await answerAll('state');
  await exporting.catch((e) => unhandled.push(e));
  await tick();
  for (const r of calls.filter((c) => c.name === 'run' && c.args[2] === 'export')) assert.equal(r.args[0], 'A', 'project B was exported from project A’s export button');
  assert.deepEqual(unhandled, []);
  assert.equal(editStep.state.edit.title, 'B');
});

test('export: switching project while it finishes graphics carries on with its own project, never the next one', async () => {
  await reset();
  disk.A.edit.overlays.push({ id: 'g1', kind: 'graphic', layer: 'over', label: 'g', scene: 'Edit/graphics/g1/scene.mjs', at: { src: 'A1', t: 5 }, dur: 2 });
  const reopen = editStep.enter('C'); await tick(); await answerAll('open'); await reopen;
  const back = editStep.enter('A'); await tick(); await answerAll('open'); await back;
  calls.length = 0;
  const exporting = editStep.exportNow();                // waits for g1 to render
  await tick();
  assert.equal(pending('run')[0]?.args[2], 'g:g1');
  const entering = editStep.enter('B'); await tick(); await answerAll('open'); await entering;
  await answerAll('run'); await answerAll('state');
  await new Promise((r) => setTimeout(r, 900));          // the export's wait loop wakes up
  await answerAll('run'); await answerAll('state');
  await exporting.catch((e) => unhandled.push(e));
  for (const r of calls.filter((c) => c.name === 'run')) assert.equal(r.args[0], 'A');
  assert.equal(calls.filter((c) => c.name === 'run' && c.args[2] === 'export').length, 1, 'the export was lost when you left');
  assert.deepEqual(unhandled, []);
  assert.equal(editStep.state.edit.title, 'B');
});

test('export reports a save that failed instead of hanging or exporting an unsaved timeline', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 4; });
  await tick();
  const exporting = editStep.exportNow();
  await tick();
  pending('save')[0].fail(new Error('ipc gone'));
  await tick();
  await answerAll('run'); await answerAll('state');
  await exporting;
  assert.deepEqual(unhandled, []);
});

test('a concurrent external cut survives even two queued local changes', async () => {
  await reset();
  editStep.editOverlay('b1', o => { o.dur = 4; });
  editStep.editOverlay('b1', o => { o.dur = 5; });
  await tick();
  disk.A.edit.clips[0].out = 22;
  disk.A.edit.rev++;
  await answerAll('save');
  assert.equal(disk.A.edit.clips[0].out, 22);
  assert.equal(editStep.state.edit.clips[0].out, 22);
});

test('a render-only conflict keeps the local edit', async () => {
  await reset();
  editStep.editOverlay('b1', o => { o.dur = 4; });
  await tick();
  disk.A.edit.updatedAt = 'later';
  disk.A.edit.rev++;
  await answerAll('save');
  assert.equal(disk.A.edit.overlays[0].dur, 4);
});

// ---- several videos at once: what belongs to one never shows up in, or is written to, another ----------------
const open = async (id) => { const e = editStep.enter(id); await tick(); await answerAll('save'); await answerAll('open'); await e; };

test('each video keeps its undo while you work on another', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 4; });
  await tick(); await answerAll('save');
  await open('B');
  editStep.undo();
  await tick(); await answerAll('save');
  assert.equal(disk.B.edit.rev, 1, 'undo in B used A’s history');
  await open('A');
  editStep.undo();
  await tick(); await answerAll('save');
  assert.equal(disk.A.edit.overlays[0].dur, 3, 'A’s undo was gone');
});

test('undo is dropped when an agent changed the timeline while you were on another video', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 4; });
  await tick(); await answerAll('save');
  await open('B');
  disk.A.edit.clips[0].out = 30; disk.A.edit.rev++;
  await open('A');
  editStep.undo();
  await tick(); await answerAll('save');
  assert.equal(disk.A.edit.clips[0].out, 30, 'undo put the timeline from before the agent back');
});

test('an export goes on, and counts, while you are on another video', async () => {
  await reset();
  const exporting = editStep.exportNow(); await tick();
  await open('B');
  assert.equal(editStep.state.exporting, null, 'B shows A’s export');
  handlers.run({ folder: '/p/A', tag: 'export', line: JSON.stringify({ phase: 'video', done: 50, total: 100 }) });
  assert.equal(editStep.state.exporting, null);
  await open('A');
  assert.equal(editStep.state.exporting.progress, 0.08 + 0.87 * 0.5);
  await open('B');
  handlers.run({ folder: '/p/A', tag: 'export', line: JSON.stringify({ phase: 'done', result: { file: '/p/A/Exports/A.mp4' } }) });
  await answerAll('run'); await exporting; await tick();
  await open('A');
  assert.equal(editStep.state.exporting.file, '/p/A/Exports/A.mp4', 'the result was lost');
  assert.deepEqual(unhandled, []);
});

test('going from one video to a third while the second still opens ends on the third', async () => {
  await reset();
  editStep.editOverlay('b1', (o) => { o.dur = 4; });     // both switches wait for this save
  await tick();
  const b = editStep.enter('B'), c = editStep.enter('C');
  await tick(); await answerAll('save'); await answerAll('open'); await Promise.all([b, c]);
  assert.equal(editStep.state.S.folder, '/p/C');
  assert.equal(calls.filter((x) => x.name === 'open' && x.args[0] === 'B').length, 0);
  // Nor does leaving Edit while a switch waits bring the editor back.
  editStep.editOverlay('b1', (o) => { o.dur = 5; });
  await tick();
  const a = editStep.enter('A'); editStep.leave();
  await tick(); await answerAll('save'); await answerAll('open'); await a;
  assert.equal(editStep.visible, false);
});
