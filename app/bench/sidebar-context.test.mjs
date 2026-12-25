// What a revision tells the agent about the timeline (app/ui/renderer/edit.js revisionContext and sendRevision), and
// the background graphic renders. Headless, with a DOM that accepts everything and a `desk.edit` that records calls.
// Run: node --test app/bench/sidebar-context.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as TL from '../ui/shared/timeline.mjs';

function fakeNode() {
  const props = { style: { setProperty() {} }, dataset: {}, children: [], value: '', classList: { add() {}, remove() {}, toggle() {}, contains: () => false } };
  return new Proxy(function () {}, {
    get(_, k) {
      if (k in props) return props[k];
      if (k === Symbol.toPrimitive) return () => '';
      if (k === Symbol.iterator) return function* () {};
      if (k === 'then') return undefined;
      if (['clientHeight', 'clientWidth', 'scrollHeight', 'scrollTop', 'scrollLeft', 'offsetHeight', 'length'].includes(k)) return 0;
      if (k === 'isConnected') return false;
      if (k === 'querySelectorAll') return () => [];
      if (k === 'closest') return () => null;
      return fakeNode();
    },
    set(_, k, v) { props[k] = v; return true; },
    apply: () => fakeNode(),
    construct: () => fakeNode(),
  });
}
globalThis.document = fakeNode();
document.querySelector = () => fakeNode();
globalThis.addEventListener = () => {};
const stored = new Map();
globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => { stored.set(k, v); } };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class { observe() {} };
globalThis.CSS = { escape: (s) => s };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
globalThis.window = globalThis;
const later = globalThis.setTimeout;
globalThis.setTimeout = (...args) => later(...args).unref(); // a toast on its way out doesn't hold up the run
// A transcript of one word a second. The live graphics' modules never arrive (a failure would retry forever).
const transcript = { words: Array.from({ length: 100 }, (_, i) => ({ w: `w${i}`, s: i, e: i + 0.5 })) };
globalThis.fetch = (url) => (/transcripts/.test(url) ? Promise.resolve({ ok: true, json: async () => transcript }) : new Promise(() => {}));

const edit = () => ({
  version: 1, rev: 7, title: 'A', width: 1920, height: 1080, fps: 30,
  sources: { A1: { path: 'take.mov', proxy: 'take.mp4', duration: 100 } },
  clips: [{ id: 'c1', src: 'A1', in: 0, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 70 }], // source = output + 10 from 0:20
  overlays: [
    { id: 'g1', kind: 'graphic', layer: 'over', label: 'Launch\nplan', scene: 'Edit/graphics/g1/scene.mjs', file: 'g1.mov', rendered: 5, at: { src: 'A1', t: 10 }, dur: 5 },
    { id: 'b1', kind: 'broll', layer: 'full', label: 'desk', file: 'b1.mov', at: { src: 'A1', t: 32 }, dur: 3.456 },
    { id: 'b2', kind: 'broll', layer: 'full', label: 'city', file: 'b2.mov', at: { src: 'A1', t: 60 }, dur: 4 },
  ],
  zooms: [{ id: 'z1', at: { src: 'A1', t: 5 }, dur: 3, to: 1.15, style: 'push' }],
});
const calls = { start: [], run: [] };
let disk = edit();
const providers = [{
  id: 'claude', name: 'Claude', installed: true, model: 'opus', quickModel: 'tiny',
  models: ['opus', 'fable', 'tiny'].map((id) => ({ id, label: id, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' })),
}];
const state = () => ({
  folder: '/p/A', takes: ['TAKE_1'], edit: structuredClone(disk), brief: 'Style: **standard** (old)', log: [], session: null,
  job: { id: 'j1', state: 'done', brief: '**Revision** earlier\n\n---\nThe original brief:\n\nStyle: **standard** (old)' },
  running: false, busyElsewhere: false, exports: [], toolkit: { ok: true, providers }, mediaBase: 'http://x',
});
const ok = async () => ({ ok: true, state: state() });
globalThis.desk = {
  revealProject() {},
  edit: {
    open: ok, state: ok,
    save: async (_, e) => { disk = structuredClone(e); return { ok: true, edit: structuredClone(e) }; },
    run: async (_, args) => {
      calls.run.push(args);
      const o = disk.overlays.find((x) => x.id === args[2]); // what cdedit records after a render
      if (o) { o.rendered = o.dur; o.renderKey = TL.renderKey(o); disk.rev++; }
      return { ok: true, out: '', code: 0 };
    },
    start: async (...args) => { calls.start.push(args); return { ok: false, error: 'test' }; },
    resume: async () => ({ ok: false, error: 'test' }),
    cancel() {}, cancelRun() {}, revealPath() {}, log() {}, onFile() {}, onJob() {}, onLog() {}, onRun() {},
  },
};

const { editStep, revisionContext } = await import('../ui/renderer/edit.js');

function context(e, { notes = [], T = 0, sel = null } = {}) {
  const lay = TL.layout(e);
  return revisionContext({ edit: e, lay, ovs: TL.resolveOverlays(e, lay), zms: TL.resolveZooms(e, lay), notes, T, sel });
}
const note = (t) => ({ id: 'n', at: { src: 'A1', t }, text: 'x' });


test('a pinned note says what is on screen, its zooms and the free room', () => {
  assert.deepEqual(context(edit(), { notes: [note(12)] }).notes[0], [
    'On screen here: g1 graphic over 0:10.00–0:15.00 “Launch plan” [Edit/graphics/g1/scene.mjs]',
    'Zooms (±6 s): z1 push 0:05.00–0:08.00 to 1.15',
    'Free room: full 0:00.00–0:22.00, over none (taken)',
  ]);
});

test('notes follow their source moment through cuts; a covered A-roll and neighbours are named', () => {
  // A1@34 plays at 0:24 (ten seconds were cut), under b1 and within 10 s of g1.
  assert.deepEqual(context(edit(), { notes: [note(34)] }).notes[0], [
    'On screen here: b1 broll full 0:22.00–0:25.46 “desk”',
    'A-roll covered by b1 until 0:25.46: a zoom won’t show',
    'Nearby (±10 s): g1 graphic over 0:10.00–0:15.00 “Launch plan” [Edit/graphics/g1/scene.mjs]',
    'Zooms (±6 s): none',
    'Free room: full none (taken), over 0:15.00–1:00.00',
  ]);
});

test('the playhead names the moment, its source and the selection', () => {
  const { playhead } = context(edit(), { T: 40, sel: { type: 'overlay', id: 'b2' } });
  assert.deepEqual(playhead, [
    'Current playhead: 0:40.0, selected: overlay b2.',
    'Source moment at playhead: A1@50',
    'On screen at playhead: just the A-roll',
    'Zooms (±6 s): none',
    'Free room: full 0:25.46–0:50.00, over 0:15.00–1:00.00',
  ]);
  // At the very end there is still a moment to describe.
  assert.match(context(edit(), { T: 60 }).playhead.join('\n'), /Free room: full 0:54\.00–1:00\.00/);
});

test('the timeline lists every overlay and zoom, one line each', () => {
  assert.equal(context(edit()).timeline, [
    'Current timeline (1:00, 2 clips, 3 overlays):',
    '  (edit.json rev 7, output times)',
    '  g1 graphic over 0:10.00–0:15.00 “Launch plan” [Edit/graphics/g1/scene.mjs]',
    '  b1 broll full 0:22.00–0:25.46 “desk”',
    '  b2 broll full 0:50.00–0:54.00 “city”',
    '  zooms:',
    '  z1 push 0:05.00–0:08.00 to 1.15',
  ].join('\n'));
  const bare = { ...edit(), overlays: undefined, zooms: undefined };
  assert.equal(context(bare).timeline, 'Current timeline (1:00, 2 clips, 0 overlays):\n  (edit.json rev 7, output times)');
});

test('hand-made elements and lost anchors are marked', () => {
  const e = edit();
  e.overlays[0].user = true;
  e.overlays[1].at.t = 25; // cut out
  const { timeline } = context(e);
  assert.match(timeline, /g1 .*\(made by hand\)/);
  assert.match(timeline, /b1 .*\(its anchor was cut\)/);
});

test('a long timeline is capped at 60 elements and says what it left out', () => {
  const e = edit();
  e.overlays = Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, kind: 'title', layer: 'over', at: { src: 'A1', t: i / 5 }, dur: 0.1 }));
  e.zooms = Array.from({ length: 30 }, (_, i) => ({ id: `z${i}`, at: { src: 'A1', t: i / 2 }, dur: 0.4, to: 1.1, style: 'punch' }));
  const count = (text) => [(text.match(/^ {2}t\d+ /gm) || []).length, (text.match(/^ {2}z\d+ /gm) || []).length];
  const both = context(e).timeline;
  assert.deepEqual(count(both), [45, 15]);
  assert.match(both, /\n {2}… 35 more overlays and 15 more zooms not listed: cdedit timeline$/);
  e.overlays.length = 40;
  assert.deepEqual(count(context(e).timeline), [40, 20]);
  e.overlays.length = 30;
  assert.deepEqual(count(context(e).timeline), [30, 30]);
  assert.doesNotMatch(context(e).timeline, /not listed/);
});

test('a revision sends the context in the brief, with the picked provider, model and effort', async () => {
  stored.set('editModel:claude', '"fable"');
  stored.set('editEffort', '"max"');
  await editStep.enter('A');
  assert.equal(editStep.state.view, 'editor');
  editStep.addNote('make it bigger', 12);
  await editStep.sendRevision();
  assert.equal(calls.start.length, 1);
  const [pid, brief, resume, model, quick, provider, effort] = calls.start[0];
  assert.deepEqual([pid, resume, model, quick, provider, effort], ['A', true, 'fable', false, 'claude', 'max']);

  // Order matters: the chat reads the message up to "Current playhead:", the history up to the original brief.
  const marks = ['**Revision** of the existing edit', '\n\nNotes on moments in the video (', '\n\nCurrent playhead: 0:00.0.\n', '\n\nCurrent timeline (1:00, 2 clips, 3 overlays):\n', '\n\n---\nThe original brief:\n\nStyle: **standard** (old)'];
  const at = marks.map((m) => brief.indexOf(m));
  assert.ok(at.every((x, i) => x >= 0 && (!i || x > at[i - 1])), brief);
  assert.equal(at[0], 0);
  assert.equal(brief.split('The original brief:').length, 2, 'an earlier revision was nested');
  assert.match(brief, /^1\. At 0:12\.0 \(A1@12, around “w10 [^”]*”\): make it bigger\n {3}Spoken context .*▸ w12 .*\n {3}On screen here: g1 .*\n {3}Zooms .*\n {3}Free room: /m);
  // The pins the chat shows (appendTurn): one, whatever the timeline lists.
  assert.equal([...brief.matchAll(/^\d+\. At (\d+:\d+(?:\.\d+)?) \(([^@]+)@([\d.]+)(?:, around .*?)?\): (.*)$/gm)].length, 1);
});

test('a changed graphic re-renders its preview only, once', async (t) => {
  await editStep.enter('A');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  editStep.editOverlay('g1', (o) => { o.dur = 6; });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  t.mock.timers.tick(1300);
  await settle();
  assert.deepEqual(calls.run.filter((a) => a[0] === 'graphic'), [['graphic', 'render', 'g1', '--preview', '--dur', '6']]);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(calls.run.filter((a) => a[0] === 'graphic').length, 1);
  assert.equal(editStep.state.pending, false);
});
