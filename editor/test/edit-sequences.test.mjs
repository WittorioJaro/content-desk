import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyEdit, layout, outToSrc, removeRange, splitClip } from '../../app/ui/shared/timeline.mjs';

// Independent reference: each tenth of a second has a unique source index.
// Splitting must preserve all indices. Ripple delete must remove exactly the requested ones.
test('10,000 seeded blade, ripple delete and reload steps preserve source mapping', () => {
  for (let seed = 1; seed <= 250; seed++) {
    let state = seed;
    const pick = n => Math.floor(((state = state * 16807 % 2147483647) / 2147483647) * n);
    let edit = emptyEdit();
    edit.sources.A1 = { path: 'a.mov', duration: 60 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 60 }];
    const kept = Array.from({ length: 600 }, (_, i) => i);
    for (let step = 0; step < 40; step++) {
      const where = 'seed ' + seed + ', step ' + step;
      const a = pick(kept.length);
      if (step % 5 === 4) edit = JSON.parse(JSON.stringify(edit));
      else if (pick(2)) splitClip(edit, a / 10);
      else {
        const count = 1 + pick(Math.min(12, kept.length - a));
        assert(removeRange(edit, a / 10, (a + count) / 10), where);
        kept.splice(a, count);
      }
      const lay = layout(edit);
      assert(Math.abs(lay.duration - kept.length / 10) < 1e-6, where);
      assert.equal(new Set(edit.clips.map(c => c.id)).size, edit.clips.length, where);
      for (const i of [0, a - 1, a, pick(kept.length), kept.length - 1]) {
        if (i < 0 || i >= kept.length) continue;
        assert.equal(outToSrc(lay, (i + 0.5) / 10).t, (kept[i] + 0.5) / 10, where);
      }
    }
  }
});

test('one frame at a cut removes exactly that frame and preserves both source mappings', () => {
  for (const fps of [24, 25, 29.97, 30, 50, 59.94, 60]) {
    const edit = emptyEdit({ fps });
    edit.clips = [{ id: 'a', src: 'A', in: 3, out: 5 }, { id: 'b', src: 'B', in: 10, out: 12, gain: -3 }];
    const frame = 1 / fps;
    assert.equal(removeRange(edit, 2, 2 + frame), true, String(fps));
    assert.deepEqual(edit.clips[0], { id: 'a', src: 'A', in: 3, out: 5 });
    assert.equal(edit.clips[1].in, Math.round((10 + frame) * 1000) / 1000);
    assert.equal(edit.clips[1].gain, -3);
    assert.equal(edit.rev, 1);
  }
});

test('a ripple delete near a cut removes both sides and rejected edits change nothing', () => {
  const edit = emptyEdit();
  edit.clips = [{ id: 'a', src: 'A', in: 0, out: 1 }, { id: 'b', src: 'B', in: 2, out: 4 }];
  assert.equal(removeRange(edit, 0.969, 1.4), true);
  assert.deepEqual(edit.clips.map(c => [c.in, c.out]), [[0, 0.969], [2.4, 4]]);
  const snapshot = structuredClone(edit);
  for (const [a, b] of [[0, 99], [1, 1.00001], [NaN, 1], [1, Infinity], [-4, -1]]) {
    assert.equal(removeRange(edit, a, b), false);
    assert.deepEqual(edit, snapshot);
  }
});
