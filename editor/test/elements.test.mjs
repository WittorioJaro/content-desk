// Elements made or changed by hand in the editor: what makes a graphic's render stale, how they may stack, the
// cut tools the shortcuts use, and the scene api's bounds (the handles on the picture, pop and wipe).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import * as TL from '../../app/ui/shared/timeline.mjs';
import { alphaBounds, drawElement, holdTime, W } from '../lib/scene/api.mjs';

function edit() {
  const e = TL.emptyEdit({ title: 't', fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 100 };
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 50 }];
  e.overlays = [{ id: 't1', kind: 'title', layer: 'over', file: 'g/t1/render.mov', scene: 'g/t1/scene.mjs', rendered: 3, label: 't', at: { src: 'A1', t: 5 }, dur: 3 }];
  return e;
}

test('a graphic re-renders when its length, props, place or animation change, and not otherwise', () => {
  const o = edit().overlays[0];
  assert.equal(TL.needsRender(o), false, 'an old render of the right length is fine');
  o.dur = 4;
  assert.equal(TL.needsRender(o), true, 'longer');
  o.renderKey = TL.renderKey(o);
  assert.equal(TL.needsRender(o), false);
  o.props = { text: 'hi' };
  assert.equal(TL.needsRender(o), true, 'new text');
  o.renderKey = TL.renderKey(o);
  o.transform = { x: 10, y: 0, scale: 1.2 };
  assert.equal(TL.needsRender(o), true, 'moved');
  o.renderKey = TL.renderKey(o);
  o.anim = { in: 'pop' };
  assert.equal(TL.needsRender(o), true, 'new entrance');
  assert.equal(TL.needsRender({ ...o, file: undefined }), true, 'never rendered');
  assert.equal(TL.needsRender({ id: 'b', kind: 'broll', file: 'x.mov' }), false, 'not a scene');
});

test('a new element waits for its render (a warning, not an error); a bad transform or animation is an error', () => {
  const e = edit();
  e.overlays.push({ id: 'u1', kind: 'title', layer: 'over', scene: 'g/u1/scene.mjs', label: 'u', at: { src: 'A1', t: 12 }, dur: 2, user: true });
  const r = TL.check(e);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => w.includes('u1') && w.includes('not rendered')));
  e.overlays[1].transform = { x: 0, y: 0, scale: 0 };
  e.overlays[1].anim = { in: 'spin' };
  const errs = TL.check(e).errors.join('\n');
  assert.match(errs, /transform\.scale/);
  assert.match(errs, /anim\.in/);
});

test('your elements stack on the top layer; the agent\'s may not overlap', () => {
  const e = edit();
  e.overlays.push({ id: 't2', kind: 'title', layer: 'over', file: 'x.mov', scene: 'g/t2/scene.mjs', rendered: 3, label: 'b', at: { src: 'A1', t: 6 }, dur: 3 });
  assert.ok(TL.check(e).errors.some((m) => m.includes('t1') && m.includes('t2')));
  e.overlays[1].user = true;
  assert.deepEqual(TL.check(e).errors, []);
});

test('the cut tools: blade, ripple delete of a range, trim to the playhead', () => {
  const e = edit();
  assert.ok(TL.splitClip(e, 5));
  assert.equal(e.clips.length, 3);
  assert.deepEqual(e.clips.map((c) => [c.in, c.out]), [[0, 5], [5, 20], [30, 50]]);
  const f = edit();
  assert.ok(TL.removeRange(f, 18, 22)); // across the cut: 18-20 of c1 and 30-32 of c2
  assert.equal(TL.layout(f).duration, 36);
  assert.deepEqual(f.clips.map((c) => [c.in, c.out]), [[0, 18], [32, 50]]);
  const g = edit();
  assert.ok(TL.trimToPlayhead(g, 25, 'start')); // 5 s into c2: it now starts at A1 35
  assert.deepEqual(g.clips.map((c) => [c.in, c.out]), [[0, 20], [35, 50]]);
  assert.ok(TL.trimToPlayhead(g, 10, 'end'));
  assert.deepEqual(g.clips.map((c) => [c.in, c.out]), [[0, 10], [35, 50]]);
  assert.notEqual(TL.cutsKey(g), TL.cutsKey(edit()), 'hand cuts change the fingerprint the agent checks');
});

test('an element\'s bounds come from what it draws, and drawElement moves and scales it', () => {
  const mod = { default: (ctx) => { ctx.fillStyle = '#fff'; ctx.fillRect(800, 500, 320, 80); } };
  const api = { duration: 3, scale: 0.25, background() {} };
  const cw = 480, ch = 270;
  const cv = createCanvas(cw, ch), c = cv.getContext('2d');
  c.setTransform(cw / W, 0, 0, cw / W, 0, 0);
  mod.default(c, holdTime(3), api, {});
  const b = alphaBounds(c, cw, ch);
  assert.deepEqual(b, { x: 800, y: 500, w: 320, h: 80 });
  // Moved by (-400, 100) and halved: (800, 500, 320x80) lands at (0, 350, 160x40), within a pixel of the
  // quarter-size canvas (4 logical px).
  const cv2 = createCanvas(cw, ch), c2 = cv2.getContext('2d');
  drawElement(c2, mod, 1.5, api, {}, { transform: { x: -400, y: 100, scale: 0.5 }, box: b }, cw / W);
  const m = alphaBounds(c2, cw, ch), want = { x: 0, y: 350, w: 160, h: 40 };
  for (const k of Object.keys(want)) assert.ok(Math.abs(m[k] - want[k]) <= 4, `${k}: ${m[k]} vs ${want[k]}`);
  // A picked fade-in: nearly invisible at its start, and the scene is held at its settled frame meanwhile.
  const seen = [];
  const mod2 = { default: (ctx, t) => { seen.push(t); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 100, 100); } };
  const cv3 = createCanvas(cw, ch), c3 = cv3.getContext('2d');
  drawElement(c3, mod2, 0.02, api, {}, { anim: { in: 'fade', inDur: 0.5 } }, cw / W);
  assert.ok(c3.getImageData(10, 10, 1, 1).data[3] < 40);
  assert.equal(seen[0], holdTime(3));
});
