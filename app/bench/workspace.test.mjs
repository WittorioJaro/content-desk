// The lists of videos: what's in each area's list, what it says, and how an area remembers its own video.
// Run: node --test app/bench/workspace.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const kept = new Map();
globalThis.window = globalThis;
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
const { statusOf, exportPart, nth } = await import('../ui/renderer/videos.js');
const { listFor, shortTitle } = await import('../ui/renderer/lists.js');
const { areas, neighbour, articleOf, shortOf } = await import('../ui/renderer/areas.js');

const edited = { takes: 2, timeline: true, editedAt: '2026-01-02T10:00:00.000Z' };
const text = (s) => statusOf(s).text;

test('a status says the one thing that matters now', () => {
  assert.equal(text(null), 'No takes yet');
  assert.equal(text({ takes: 1 }), 'No edit yet');
  assert.equal(text(edited), 'Ready');
  assert.equal(text({ ...edited, running: true, job: { state: 'running', done: 0.42 } }), 'Editing 42%');
  assert.equal(text({ ...edited, running: true, job: { state: 'running', revision: true, done: 0.42 } }), 'Revising', 'a revision has no phases to count');
  assert.equal(text({ takes: 1, queued: { state: 'queued', position: 2 } }), 'Queued');
  assert.equal(text({ takes: 1, queued: { state: 'notStarted' } }), 'Not started');
  assert.equal(text({ ...edited, exporting: { waiting: 1 } }), 'Waiting to export');
  assert.equal(text({ ...edited, exporting: { waiting: 0, part: 0.5 } }), 'Exporting 50%');
  assert.equal(text({ takes: 1, job: { state: 'running' } }), 'Interrupted', 'the app quit while it ran');
});

test('an export counts until the timeline changes; a failure until you move on', () => {
  assert.equal(text({ ...edited, exported: { at: '2026-01-02T11:00:00.000Z' } }), 'Exported');
  assert.equal(text({ ...edited, exported: { at: '2026-01-02T09:00:00.000Z' } }), 'Ready');
  const failed = { state: 'failed', endedAt: '2026-01-02T10:30:00.000Z', message: 'No signal' };
  assert.equal(text({ ...edited, job: failed }), 'Needs attention');
  assert.equal(text({ ...edited, editedAt: '2026-01-02T12:00:00.000Z', job: failed }), 'Ready');
});

test('export progress never goes back when the sound is mixed after the picture', () => {
  assert.ok(Math.abs(exportPart({ phase: 'video', done: 1, total: 2 }) - 0.515) < 1e-9);
  assert.equal(exportPart({ phase: 'audio' }, 0.6), 0.6);
  assert.equal(exportPart({ message: 'x' }, 0.3), 0.3);
  assert.deepEqual([1, 2, 3, 4, 11, 21].map(nth), ['1st', '2nd', '3rd', '4th', '11th', '21st']);
});

const art = (id, created, posted) => ({ id, title: id, created, posted });
const statuses = {
  a: { takes: 1, timeline: true, exported: null }, b: { takes: 2, timeline: false }, c: null, d: { takes: 1, timeline: true },
  e: { takes: 1, timeline: true, shorts: [{ id: 'e/shorts/best-bit', slug: 'best-bit', takes: 1, timeline: false }] },
};
const list = (area, more = {}) => listFor(area, {
  articles: [art('a', 1), art('b', 2), art('c', 3), art('d', 4, true), art('e', 5)], current: null, status: (id) => statuses[id], live: true,
  title: (a) => a.title, words: () => 1200, settled: (a) => !!a.posted, posted: (a) => !!a.posted, ...more,
});
const ids = (l) => l.map((i) => i.id);

test('each area lists what it can work on, newest first, without what is posted', () => {
  assert.deepEqual(ids(list('write')), ['e', 'c', 'b', 'a']);
  assert.deepEqual(ids(list('record')), ['e', 'c', 'b', 'a']);
  assert.deepEqual(ids(list('edit')), ['e', 'e/shorts/best-bit', 'b', 'a']);
  assert.deepEqual(ids(list('publish')), ['e', 'a']);
  assert.equal(list('edit')[1].child, true);
  assert.equal(list('edit')[1].title, 'Best bit');
  assert.equal(list('write')[0].status.text, '1,200 words');
  assert.equal(list('record')[2].status.text, '2 takes');
});

test('the video you are on is always listed, even posted or without a take', () => {
  assert.ok(ids(list('edit', { current: 'c' })).includes('c'));
  assert.ok(ids(list('publish', { current: 'd' })).includes('d'));
});

test('with an older Mac on the other end the lists still work, without a status', () => {
  const l = list('edit', { live: false, status: () => undefined });
  assert.deepEqual(ids(l), ['e', 'c', 'b', 'a']);
  assert.equal(l[0].status.text, '');
});

test('areas keep their own video, and let go of deleted ones', () => {
  areas.set('edit', 'a'); areas.set('record', 'b'); areas.set('publish', 'e/shorts/best-bit');
  assert.deepEqual([areas.get('edit'), areas.get('record')], ['a', 'b']);
  assert.equal(kept.get('current:edit'), '"a"');
  assert.equal(areas.uses('e'), true);
  areas.prune((id) => id !== 'e' && id !== 'b');
  assert.deepEqual([areas.get('edit'), areas.get('record'), areas.get('publish')], ['a', null, null]);
  assert.deepEqual([articleOf('e/shorts/x'), shortOf('e/shorts/x'), shortOf('e')], ['e', 'x', null]);
  assert.equal(shortTitle('the-best_bit'), 'The best bit');
});

test('stepping through the list goes round', () => {
  assert.equal(neighbour(['a', 'b', 'c'], 'c', 1), 'a');
  assert.equal(neighbour(['a', 'b', 'c'], 'a', -1), 'c');
  assert.equal(neighbour(['a', 'b'], 'gone', 1), 'a');
  assert.equal(neighbour([], 'a', 1), null);
});
