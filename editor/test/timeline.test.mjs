// The timeline model shared by the toolkit and the app's editor (app/ui/shared/timeline.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as TL from '../../app/ui/shared/timeline.mjs';

function sample() {
  const e = TL.emptyEdit({ title: 't', fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 100 };
  e.clips = [{ id: 'c1', src: 'A1', in: 10, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 40 }];
  e.overlays = [{ id: 'g1', kind: 'graphic', layer: 'full', file: 'g.mov', label: 'g', at: { src: 'A1', t: 32 }, dur: 3 }];
  e.zooms = [{ id: 'z1', at: { src: 'A1', t: 12 }, dur: 2, to: 1.2, style: 'push' }];
  return e;
}

test('layout puts clips back to back', () => {
  const l = TL.layout(sample());
  assert.equal(l.duration, 20);
  assert.deepEqual(l.clips.map((c) => [c.start, c.end]), [[0, 10], [10, 20]]);
});

test('source moments map to output time; a cut moment moves to the next kept one', () => {
  const l = TL.layout(sample());
  assert.deepEqual(TL.srcToOut(l, { src: 'A1', t: 32 }), { t: 12, kept: true });
  const cut = TL.srcToOut(l, { src: 'A1', t: 25 });
  assert.equal(cut.kept, false);
  assert.equal(cut.t, 10);
  const back = TL.outToSrc(l, 12);
  assert.equal(back.src, 'A1');
  assert.equal(back.t, 32);
});

test('overlays stay on their words when an earlier clip is trimmed', () => {
  const e = sample();
  const before = TL.resolveOverlays(e)[0].start;
  TL.trimClip(e, 'c1', { in: 12 });
  const after = TL.resolveOverlays(e)[0].start;
  assert.equal(before - after, 2);
});

test('moveItem re-anchors to the source and bumps rev', () => {
  const e = sample();
  const rev = e.rev;
  assert.ok(TL.moveItem(e, 'g1', 5));
  assert.deepEqual(e.overlays[0].at, { src: 'A1', t: 15 });
  assert.equal(e.rev, rev + 1);
});

test('setDuration respects the minimum and the file length', () => {
  const e = sample();
  TL.setDuration(e, 'g1', 0.01);
  assert.equal(e.overlays[0].dur, 0.3);
  e.overlays[0].trim = 1;
  TL.setDuration(e, 'g1', 10, { maxDur: 5 });
  assert.equal(e.overlays[0].dur, 4);
});

test('check catches overlaps on a layer and names both items', () => {
  const e = sample();
  e.overlays.push({ id: 'b1', kind: 'broll', layer: 'full', file: 'b.mov', label: 'b', at: { src: 'A1', t: 33 }, dur: 2 });
  const { errors } = TL.check(e);
  assert.ok(errors.some((m) => m.includes('g1') && m.includes('b1') && m.includes('overlap')), errors.join('\n'));
  e.overlays[1].layer = 'over';
  assert.equal(TL.check(e).errors.filter((m) => m.includes('overlap')).length, 0);
});

test('check flags a graphic placed longer than its render', () => {
  const e = sample();
  e.overlays[0].scene = 'graphics/g1/scene.mjs';
  const { errors } = TL.check(e, { files: { 'g.mov': { duration: 2 } } });
  assert.ok(errors.some((m) => m.includes('re-render')), errors.join('\n'));
});

test('zoom curves start and end at 1 and peak at `to`', () => {
  const e = sample();
  const [z] = TL.resolveZooms(e);
  assert.equal(TL.zoomAt(z, z.start), 1);
  assert.ok(Math.abs(TL.zoomAt(z, z.end - 1e-6) - 1.2) < 1e-3);
  const punch = { ...z, style: 'punch' };
  assert.ok(Math.abs(TL.zoomAt(punch, z.start + 1) - 1.2) < 1e-9);
  assert.ok(TL.zoomAt(punch, z.end - 0.01) < 1.05);
});

test('removeClip and removeItem', () => {
  const e = sample();
  assert.ok(TL.removeClip(e, 'c1'));
  assert.equal(TL.layout(e).duration, 10);
  assert.ok(TL.removeItem(e, 'z1'));
  assert.equal(e.zooms.length, 0);
  assert.equal(TL.removeItem(e, 'nope'), false);
});

// Cuts at output 10 and 20 (clips c1 0–10, c2 10–20, c3 20–30).
function cuts3() {
  const e = sample();
  e.clips = [{ id: 'c1', src: 'A1', in: 10, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 40, zoom: 1.1 }, { id: 'c3', src: 'A1', in: 50, out: 60 }];
  e.overlays = [];
  return e;
}
const broll = (id, t, dur, extra = {}) => ({ id, kind: 'broll', layer: 'full', file: `${id}.mov`, label: id, at: { src: 'A1', t }, dur, ...extra });

test('a full-frame overlay ending a few frames before a cut is a sliver, and is extended onto the cut', () => {
  const e = cuts3();
  e.overlays = [broll('b1', 16, 3.82)]; // output 6.00–9.82, cut at 10
  const s = TL.slivers(e);
  assert.deepEqual(s.map((x) => [x.id, x.edge, x.to]), [['b1', 'end', 10]]);
  assert.ok(TL.check(e).warnings.some((w) => /b1 ends 0\.18 s before a cut/.test(w)), TL.check(e).warnings.join('\n'));
  const done = TL.fixSlivers(e);
  assert.equal(done.length, 1);
  assert.equal(e.overlays[0].dur, 4);
  assert.deepEqual(TL.slivers(e), []);
});

test('an overlay starting just after a cut moves back onto it and keeps its end', () => {
  const e = cuts3();
  e.overlays = [broll('b1', 30.1, 3)]; // output 10.1–13.1
  TL.fixSlivers(e);
  const r = TL.resolveOverlays(e)[0];
  assert.ok(Math.abs(r.start - 10) < 1e-3 && Math.abs(r.end - 13.1) < 1e-3, `${r.start}–${r.end}`);
});

test('a short gap of face between two overlays closes; edges far from a cut stay', () => {
  const e = cuts3();
  e.overlays = [broll('b1', 31, 3), broll('b2', 34.3, 2), broll('b3', 52, 3)]; // 11–14, 14.3–16.3, 22–25
  assert.deepEqual(TL.slivers(e).map((x) => [x.id, x.other]), [['b1', 'b2']]);
  TL.fixSlivers(e);
  const [a, b] = TL.resolveOverlays(e);
  assert.ok(Math.abs(a.end - b.start) < 1e-3);
  assert.equal(e.overlays[2].dur, 3);
});

test('fixSlivers respects the file length, leaves overlays made by hand, and slides rendered graphics', () => {
  const e = cuts3();
  e.overlays = [broll('b1', 16, 3.82), broll('u1', 36, 3.8, { user: true }), { ...broll('g1', 52, 3.8), kind: 'graphic', scene: 'g.mjs', rendered: 3.8 }];
  // b1's file is only 3.9 s: it can't reach the cut. u1 is theirs. g1 (output 22–25.8, cut 30? no: 20–30 is c3) has no cut near.
  assert.deepEqual(TL.fixSlivers(e, { maxDur: { b1: 3.9 } }), []);
  assert.ok(TL.slivers(e).some((x) => x.id === 'u1'), 'still reported for theirs');
  const g = cuts3();
  g.overlays = [{ ...broll('g1', 15, 4.8), kind: 'graphic', scene: 'g.mjs', rendered: 4.8 }]; // 5–9.8, cut at 10
  TL.fixSlivers(g);
  const r = TL.resolveOverlays(g)[0];
  assert.equal(g.overlays[0].dur, 4.8, 'a rendered graphic keeps its length');
  assert.ok(Math.abs(r.end - 10) < 1e-3, `slid to end on the cut: ${r.start}–${r.end}`);
});
