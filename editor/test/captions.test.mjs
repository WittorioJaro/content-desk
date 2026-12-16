// Burned-in captions (app/ui/shared/captions.mjs) and the HTML renderer's determinism helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as TL from '../../app/ui/shared/timeline.mjs';
import * as CAP from '../../app/ui/shared/captions.mjs';
import { frameDiff } from '../lib/scene/qa.mjs';
import { localGsap } from '../lib/scene/html.mjs';

function sample(captions = { style: 'pop' }) {
  const e = TL.emptyEdit({ title: 't', fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 100 };
  e.clips = [{ id: 'c1', src: 'A1', in: 10, out: 20 }, { id: 'c2', src: 'A1', in: 30, out: 40 }];
  if (captions) e.captions = captions;
  return e;
}
// A word every 0.3 s (0.25 s long) across both kept ranges and the cut between them.
const words = { A1: Array.from({ length: 100 }, (_, i) => ({ w: `w${i}${i % 7 === 6 ? '.' : ''}`, s: 10 + i * 0.3, e: 10 + i * 0.3 + 0.25 })) };

test('captions are off unless the project turns them on', () => {
  assert.deepEqual(CAP.captionCues(sample(null), words), []);
  assert.equal(CAP.captionSettings(sample(null)), null);
});

test('only kept words, on the output clock', () => {
  const ws = CAP.outputWords(sample(), words);
  assert.ok(ws.every((w) => w.t >= 0 && w.t <= 20));
  assert.equal(ws[0].t, 0);
  // the word at source 30.1 (inside the cut, mid >= 30) lands just after the second clip starts (output 10)
  assert.ok(ws.some((w) => Math.abs(w.t - 10.1) < 0.01));
  assert.ok(!ws.some((w) => w.raw === 'w40')); // source 22.0: cut
});

test('groups: at most 3 words (pop), break after a sentence end, never overlapping, not at 0 s', () => {
  const cues = CAP.captionCues(sample(), words);
  assert.ok(cues.length > 10);
  assert.ok(cues[0].start >= 0.1);
  for (const c of cues) {
    assert.ok(c.words.length <= 3);
    assert.ok(c.end > c.start);
    assert.ok(!c.words.slice(0, -1).some((w) => /\.$/.test(w.w)), 'display words drop trailing periods');
  }
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i].start >= cues[i - 1].end - 1e-9);
  // "w6." ends a sentence: the next group starts at w7
  assert.ok(cues.some((c) => c.words[0].w === 'w7'));
});

test('karaoke groups are longer', () => {
  const cues = CAP.captionCues(sample({ style: 'karaoke' }), words);
  assert.ok(cues.some((c) => c.words.length > 3));
  assert.ok(cues.every((c) => c.words.length <= 6));
});

test('quiet while a graphic or title is on screen', () => {
  const e = sample();
  e.overlays = [{ id: 'g1', kind: 'graphic', layer: 'over', scene: 'graphics/g1/scene.mjs', file: 'g.mov', label: 'g', at: { src: 'A1', t: 12 }, dur: 3 }];
  const cues = CAP.captionCues(e, words);
  assert.ok(!cues.some((c) => c.end > 2.05 && c.start < 4.95));
  assert.ok(cues.some((c) => c.start >= 5));
});

test('cueAt and captionKey: held frames share a key, animating ones have none', () => {
  const cues = CAP.captionCues(sample(), words);
  const c = cues[3];
  assert.equal(CAP.cueAt(cues, c.start + 0.001), 3);
  assert.equal(CAP.cueAt(cues, -1), -1);
  assert.equal(CAP.captionKey(cues, c.start + 0.01), null); // popping in
  assert.equal(CAP.captionKey(cues, 25), ''); // past the end
});

test('check() rejects an unknown caption style', () => {
  const e = sample({ style: 'neon' });
  assert.ok(TL.check(e).errors.some((m) => /captions\.style/.test(m)));
  assert.ok(!TL.check(sample()).errors.some((m) => /captions/.test(m)));
});

test('frameDiff: share of pixels that changed beyond a tolerance', () => {
  const a = Buffer.alloc(16), b = Buffer.alloc(16);
  assert.equal(frameDiff(a, b), 0);
  b[0] = 200;
  assert.equal(frameDiff(a, b), 0.25);
  b[0] = 5;
  assert.equal(frameDiff(a, b), 0);
});

test('GSAP from a CDN is served from the local copy; anything else is not', () => {
  assert.match(localGsap('https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js'), /node_modules\/gsap\/dist\/gsap\.min\.js$/);
  assert.match(localGsap('https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/ScrollTrigger.min.js'), /ScrollTrigger\.min\.js$/);
  assert.equal(localGsap('https://example.com/app.js'), null);
});
