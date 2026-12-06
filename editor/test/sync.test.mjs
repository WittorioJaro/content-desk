// Synced recordings (screen recordings made alongside the A-roll): finding where they start by sound, and
// following the A-roll through the cuts. Also graphics' minimum length and the pip circle's framing.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as TL from '../../app/ui/shared/timeline.mjs';
import { findOffset, envelope } from '../lib/sync.mjs';
import { pipGeometry } from '../lib/render.mjs';

function edit() {
  const e = TL.emptyEdit({ title: 't', fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 100 };
  // Output 0-10 = A1 10-20, output 10-20 = A1 30-40.
  e.clips = [{ id: 'c1', src: 'A1', in: 10, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 40 }];
  // A screen recording that started at A1 5 s and runs 60 s, shown over output 8-14 (across the cut).
  e.overlays = [{ id: 's1', kind: 'screen', layer: 'full', file: 'screen.mov', label: 's', at: { src: 'A1', t: 18 }, dur: 6, sync: { src: 'A1', start: 5, duration: 60 }, style: 'pip' }];
  return e;
}

test('a synced recording follows the A-roll through a cut', () => {
  const e = edit(), lay = TL.layout(e);
  const o = TL.resolveOverlays(e, lay)[0];
  assert.deepEqual(TL.syncPieces(o, lay), [{ start: 8, end: 10, media: 13 }, { start: 10, end: 14, media: 25 }]);
  assert.equal(TL.syncTime(o, lay, 9), 14);
  assert.equal(TL.syncTime(o, lay, 12), 27);
  assert.deepEqual(TL.check(e).errors, []);
});

test('contiguous kept ranges merge; parts the recording does not cover are left out', () => {
  const e = edit();
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 10 }, { id: 'c2', src: 'A1', in: 10, out: 20 }];
  e.overlays[0].at = { src: 'A1', t: 2 }; e.overlays[0].dur = 10;
  const lay = TL.layout(e), o = TL.resolveOverlays(e, lay)[0];
  // Starts at A1 5 (output 5): output 2-5 has no picture yet.
  assert.deepEqual(TL.syncPieces(o, lay), [{ start: 5, end: 12, media: 0 }]);
  assert.equal(TL.syncTime(o, lay, 3), null);
  assert.ok(TL.check(e).warnings.some((w) => w.includes('covers only')));
});

test('a synced recording has no trim, and pip needs the full layer', () => {
  const e = edit();
  e.overlays[0].trim = 2;
  e.overlays[0].layer = 'over';
  const errs = TL.check(e).errors.join('\n');
  assert.match(errs, /no trim/);
  assert.match(errs, /needs layer "full"/);
});

test('a graphic cannot be shortened past its last beat', () => {
  const e = edit();
  e.overlays = [{ id: 'g1', kind: 'graphic', layer: 'full', file: 'g.mov', label: 'g', at: { src: 'A1', t: 12 }, dur: 8, minDur: 7.2 }];
  TL.setDuration(e, 'g1', 5);
  assert.equal(e.overlays[0].dur, 7.2);
  e.overlays[0].dur = 6;
  assert.match(TL.check(e).errors.join('\n'), /shorter than its animation needs/);
});

test('zooms and the pip circle aim at the detected face', () => {
  const e = edit();
  assert.deepEqual(TL.faceFocus(e, 'A1'), [0.5, 0.42]);
  e.sources.A1.face = { x: 0.6, y: 0.35, h: 0.3 };
  const lay = TL.layout(e);
  assert.deepEqual(TL.framingAt(e, lay, [], 1).focus, [0.6, 0.35]);
  const k = TL.pipCrop(e, e.overlays[0]);
  assert.equal(k.x, 0.6);
  assert.ok(Math.abs(k.q - 0.63) < 1e-9);
  const g = pipGeometry(3840, 2160, k);
  assert.equal(g.x + g.D + Math.round(2160 * TL.PIP.margin / 2) * 2, 3840);
  assert.ok(g.cx >= 0 && g.cx + g.q <= 3840 && g.cy >= 0 && g.cy + g.q <= 2160);
});

test('sound sync finds where a recording starts in the take', () => {
  // A "speech" envelope: random syllable bursts. The recording hears the same speech from another mic
  // (different gain, noise) starting 37.25 s into the take.
  const R = 8000, len = 120 * R, rec0 = Math.round(37.25 * R), recLen = 50 * R;
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const a = new Float32Array(len);
  let t = 0;
  while (t < len) { const on = Math.round((0.08 + rnd() * 0.25) * R), off = Math.round((0.05 + rnd() * 0.4) * R), amp = 0.1 + rnd() * 0.5; for (let i = t; i < Math.min(len, t + on); i++) a[i] = amp * Math.sin(i * 0.3 + rnd()); t += on + off; }
  const b = new Float32Array(recLen);
  for (let i = 0; i < recLen; i++) b[i] = 0.4 * a[rec0 + i] + 0.01 * (rnd() - 0.5);
  const r = findOffset(a, b);
  assert.ok(Math.abs(r.start - 37.25) < 0.01, `start ${r.start}`);
  assert.ok(r.confidence > 0.5 && r.peakRatio > 1.3, JSON.stringify(r));
  assert.equal(envelope(b, 80).length, Math.floor(recLen / 80));
});
