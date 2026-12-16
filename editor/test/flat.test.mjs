// The flat preview (lib/flat.mjs): every clip a whole number of frames, laid end to end, so the app maps
// timeline time to file time exactly; 29.97 is the exact NTSC rate (a rounded one drifts a frame a minute).
import test from 'node:test';
import assert from 'node:assert/strict';
import { rate, plan } from '../lib/flat.mjs';

test('NTSC rates are exact rationals', () => {
  assert.equal(rate(29.97).arg, '30000/1001');
  assert.equal(rate(59.94).arg, '60000/1001');
  assert.equal(rate(23.976).arg, '24000/1001');
  assert.equal(rate(25).arg, '25');
});

test('clips become whole frames, laid end to end, with no drift', () => {
  const clips = Array.from({ length: 200 }, (_, i) => ['p.mp4', i * 3, i * 3 + 1.2345]);
  const segs = plan(clips, 29.97);
  const r = 30000 / 1001;
  for (const [i, g] of segs.entries()) {
    assert.ok(Number.isInteger(g.frames) && g.frames >= 1);
    assert.ok(Math.abs(g.dur - g.frames / r) < 1e-9);
    if (i) assert.ok(Math.abs(g.start - (segs[i - 1].start + segs[i - 1].dur)) < 1e-9);
    assert.ok(Math.abs(g.dur - 1.2345) <= 0.5 / r + 1e-9, 'within half a frame of the clip');
  }
  const frames = segs.reduce((n, g) => n + g.frames, 0);
  assert.ok(Math.abs(segs.at(-1).start + segs.at(-1).dur - frames / r) < 1e-6);
});

test('a clip shorter than a frame still gets one', () => {
  assert.equal(plan([['p.mp4', 1, 1.001]], 30)[0].frames, 1);
});
