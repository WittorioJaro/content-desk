// Grades and input transforms (the LUTs the export and the previews use).
import test from 'node:test';
import assert from 'node:assert/strict';
import { transform, cube, isIdentity, inputTransformFor } from '../lib/color.mjs';

const close = (a, b, eps = 1e-6) => a.every((x, i) => Math.abs(x - b[i]) < eps);

test('no look and no correction is the identity', () => {
  const f = transform({ look: 'none' });
  for (const c of [[0, 0, 0], [0.5, 0.2, 0.9], [1, 1, 1]]) assert.ok(close(f(c), c));
  assert.ok(isIdentity({ input: 'sdr', look: 'none', correction: {} }));
  assert.ok(!isIdentity({ input: 'sdr', look: 'warm-cinema', strength: 0.8 }));
});

test('warm-cinema stays in range, keeps tonal order and lifts the blacks a little', () => {
  const f = transform({ look: 'warm-cinema', strength: 1 });
  let prev = -1;
  for (let v = 0; v <= 1.0001; v += 0.05) {
    const o = f([v, v, v]);
    for (const x of o) assert.ok(x >= 0 && x <= 1);
    const y = 0.2126 * o[0] + 0.7152 * o[1] + 0.0722 * o[2];
    assert.ok(y >= prev - 1e-6, `luma must not go down (${v})`);
    prev = y;
  }
  const black = f([0, 0, 0]);
  assert.ok(Math.max(...black) > 0.01 && Math.max(...black) < 0.12, `matte black ${black}`);
});

test('skin keeps its hue under the look', () => {
  const skin = [0.78, 0.55, 0.45];
  const o = transform({ look: 'warm-cinema', strength: 1 })(skin);
  const hue = ([r, g, b]) => Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI;
  assert.ok(Math.abs(hue(o) - hue(skin)) < 8, `${hue(skin)} -> ${hue(o)}`);
});

test('HDR inputs get a tone-mapping transform; SDR none', () => {
  assert.equal(inputTransformFor({ transfer: 'arib-std-b67' }), 'hlg');
  assert.equal(inputTransformFor({ transfer: 'bt709' }), 'sdr');
  const hlg = transform({ input: 'hlg', look: 'none' });
  const white = hlg([0.75, 0.75, 0.75]); // HLG reference white
  assert.ok(white[0] > 0.6 && white[0] < 0.95, `reference white -> ${white[0]}`);
  assert.ok(hlg([1, 1, 1])[0] <= 1);
});

test('cube files have the header and size³ rows', () => {
  const text = cube((c) => c, 5);
  const lines = text.trim().split('\n');
  assert.equal(lines[1], 'LUT_3D_SIZE 5');
  assert.equal(lines.length, 4 + 125);
});
