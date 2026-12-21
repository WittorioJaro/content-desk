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

test('a full-frame overlay ending a few frames before a cut is a hard error, and is extended onto the cut', () => {
  const e = cuts3();
  e.overlays = [broll('b1', 16, 3.82)]; // output 6.00–9.82, cut at 10
  const s = TL.slivers(e);
  assert.deepEqual(s.map((x) => [x.id, x.edge, x.to]), [['b1', 'end', 10]]);
  assert.ok(TL.check(e).errors.some((m) => /b1 ends 0\.18 s/.test(m)), TL.check(e).errors.join('\n'));
  const done = TL.fixSlivers(e);
  assert.equal(done.length, 1);
  assert.equal(e.overlays[0].dur, 4);
  assert.deepEqual(TL.slivers(e), []);
  assert.deepEqual(TL.check(e).errors, []);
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
  assert.ok(TL.check(e).errors.some((m) => m.includes('b1') && m.includes('b2')));
  TL.fixSlivers(e);
  const [a, b] = TL.resolveOverlays(e);
  assert.ok(Math.abs(a.end - b.start) < 1e-3);
  assert.equal(e.overlays[2].dur, 3);
  assert.deepEqual(TL.check(e).errors, []);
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

test('1-2 frame and sub-frame gaps between back-to-back B-rolls are rejected as errors and snapped on placement', () => {
  // 2 ms gap (the exact macmini -> homeserver case)
  const e1 = cuts3();
  e1.overlays = [broll('macmini', 31, 3.6), broll('homeserver', 34.602, 4)];
  assert.ok(TL.check(e1).errors.some((m) => m.includes('macmini') && m.includes('homeserver')), TL.check(e1).errors.join('\n'));
  // Placing only the second clip (only: ['homeserver']) pulls homeserver back onto macmini.end
  TL.fixSlivers(e1, { only: ['homeserver'] });
  assert.deepEqual(TL.check(e1).errors, []);

  // Sub-half-frame gap crossing a frame boundary at 30 fps (10.016 -> f300, 10.020 -> f301 => 1-frame A-roll flash)
  const e2 = cuts3();
  e2.overlays = [broll('b1', 31, 2.016), broll('b2', 33.02, 2)];
  const sl = TL.slivers(e2);
  assert.equal(sl.length, 1);
  assert.equal(sl[0].frames, 1);
  assert.ok(TL.check(e2).errors.some((m) => m.includes('1 frame')));
});

test('fadeOut/anim.out before another full overlay must overlap into the next B-roll instead of exposing A-roll', () => {
  const e = cuts3();
  // b1 ends at 14.0 with 0.4s fadeOut; b2 starts at 14.0 -> exposes A-roll during 13.6..14.0
  e.overlays = [broll('b1', 31, 3, { fadeOut: 0.4 }), broll('b2', 34, 3)];
  assert.ok(TL.check(e).errors.some((m) => m.includes('b1') && m.includes('b2') && m.includes('animates out into A-roll')), TL.check(e).errors.join('\n'));

  // Auto-fix overlaps b2 under b1's exit (b2 starts at 13.6, b1 draws above b2 so b1 fades out into b2)
  TL.fixSlivers(e);
  assert.deepEqual(TL.check(e).errors, []);
  const [r1, r2] = TL.resolveOverlays(e);
  assert.ok(Math.abs(r2.start - (r1.end - 0.4)) < 1e-3, `expected b2 to start at ${r1.end - 0.4}, got ${r2.start}`);
  const plan = TL.fullTransitionPlan([r1, r2], e.fps);
  assert.ok(plan.rank.get('b1') > plan.rank.get('b2'), 'outgoing fadeOut must composite above incoming opaque B-roll');

  // Simultaneous fadeOut + fadeIn overlapped: b2 draws above b1 and b1 fadeOut is suppressed (0% A-roll bleed)
  const cf = cuts3();
  cf.overlays = [broll('b1', 31, 3, { fadeOut: 0.4 }), broll('b2', 33.6, 3, { fadeIn: 0.4 })];
  assert.deepEqual(TL.check(cf).errors, []);
  const cfPlan = TL.fullTransitionPlan(TL.resolveOverlays(cf), cf.fps);
  assert.ok(cfPlan.rank.get('b2') > cfPlan.rank.get('b1'));
  assert.ok(cfPlan.suppressFadeOut.has('b1'));

  // Three-deep stacking on full layer is still rejected
  const tri = cuts3();
  tri.overlays = [
    broll('b1', 31, 3, { fadeOut: 0.5 }),
    broll('b2', 33.5, 0.8, { fadeOut: 0.5 }),
    broll('b3', 33.8, 3),
  ];
  assert.ok(TL.check(tri).errors.some((m) => m.includes('three-deep')), TL.check(tri).errors.join('\n'));
});

test('pipLayout and check validate configurable A-roll PiP corners, rounded cards, and size bounds', () => {
  const br = TL.pipLayout(1920, 1080, {});
  assert.equal(br.shape, 'circle');
  assert.equal(br.w, br.h);
  assert.ok(br.x > 1000 && br.y > 500);

  const tl = TL.pipLayout(1920, 1080, { pipPos: 'top-left', pipShape: 'rounded', pipSize: 0.32 });
  assert.equal(tl.shape, 'rounded');
  assert.ok(tl.w > tl.h, 'rounded card uses 4:3 aspect');
  assert.equal(tl.x, tl.margin);
  assert.equal(tl.y, tl.margin);

  const e = sample();
  e.overlays[0].style = 'pip';
  e.overlays[0].pipPos = 'bottom-left';
  e.overlays[0].pipShape = 'rounded';
  e.overlays[0].pipSize = 0.3;
  assert.deepEqual(TL.check(e).errors, []);

  e.overlays[0].pipPos = 'center';
  assert.ok(TL.check(e).errors.some((m) => m.includes('pipPos')));
  e.overlays[0].pipPos = 'bottom-left';
  e.overlays[0].pipSize = 0.8;
  assert.ok(TL.check(e).errors.some((m) => m.includes('pipSize')));
});

test('overlay speed: 0.5x allows 2x output duration, validates bounds, and scales setDuration and fixSlivers', () => {
  const e = cuts3();
  // 3s source clip played at 0.5x covers 6s of output cleanly
  e.overlays = [broll('b1', 31, 6, { speed: 0.5 })];
  assert.deepEqual(TL.check(e, { files: { 'b1.mov': { duration: 3 } } }).errors, []);
  // 6.5s at 0.5x needs 3.25s of source > 3.0s -> error
  e.overlays[0].dur = 6.5;
  assert.ok(TL.check(e, { files: { 'b1.mov': { duration: 3 } } }).errors.some((m) => m.includes('speed 0.5')));
  // setDuration clamps to (maxDur - trim) / speed
  e.overlays[0].trim = 1;
  TL.setDuration(e, 'b1', 10, { maxDur: 3 });
  assert.equal(e.overlays[0].dur, 4);
  // Invalid speed bounds / sync / image
  e.overlays[0].speed = 0.1;
  assert.ok(TL.check(e).errors.some((m) => m.includes('speed must be between')));
  e.overlays[0].speed = 0.5;
  e.overlays[0].kind = 'image';
  assert.ok(TL.check(e).errors.some((m) => m.includes('video overlays')));
});
