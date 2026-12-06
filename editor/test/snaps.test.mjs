// The offline snap detector on synthetic audio: a snap is a click that rises in a few ms and is gone in ~30 ms,
// mostly above 2.5 kHz; speech sounds (a sibilant's slow hiss, a voiced vowel) are not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSnaps } from '../lib/snaps.mjs';
import { mergeSnaps } from '../lib/analyze.mjs';

const SR = 16000;
function rng(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296 - 0.5; }; }

/** 6 s: a voiced "vowel" hum with a slow hiss (sibilant) in it, and optionally a snap at `snapAt`. */
function take({ snapAt, speechAfter = false, click = false } = {}) {
  const r = rng(7), x = new Float32Array(SR * 6);
  for (let i = 0; i < x.length; i++) x[i] = 0.0005 * r(); // room
  const voice = (a, b) => { for (let i = a * SR; i < b * SR; i++) x[i] += 0.2 * Math.sin((2 * Math.PI * 150 * i) / SR) + 0.08 * Math.sin((2 * Math.PI * 450 * i) / SR); };
  voice(0.5, 1.5); voice(3.0, 3.6);
  for (let i = 1.6 * SR; i < 1.8 * SR; i++) { const env = Math.sin((Math.PI * (i - 1.6 * SR)) / (0.2 * SR)); x[i] += 0.15 * env * r(); } // "sss"
  if (speechAfter) voice(snapAt + 0.04, snapAt + 1.0);
  if (snapAt != null) {
    // a snap: broadband noise with a ~8 ms decay; a mouse click: the same, differenced (almost all high band)
    let prev = 0;
    for (let k = 0; k < 0.05 * SR; k++) { const n = r(); const v = (click ? n - prev : n) * 0.9 * Math.exp(-k / (0.008 * SR)); prev = n; x[Math.round(snapAt * SR) + k] += v; }
  }
  return x;
}

test('finds a snap and calls it sure', () => {
  const s = detectSnaps(take({ snapAt: 2.4 }));
  assert.equal(s.length, 1, JSON.stringify(s));
  assert.ok(Math.abs(s[0].t - 2.4) < 0.02 && s[0].sure, JSON.stringify(s[0]));
});

test('finds a snap when speech starts again 40 ms later', () => {
  const s = detectSnaps(take({ snapAt: 2.4, speechAfter: true }));
  assert.ok(s.some((x) => Math.abs(x.t - 2.4) < 0.02), JSON.stringify(s));
});

test('a click with nearly all its energy high up (a mouse) is found but not sure', () => {
  const s = detectSnaps(take({ snapAt: 2.4, click: true }));
  assert.equal(s.length, 1);
  assert.equal(s[0].sure, false);
});

test('speech alone (a vowel and a sibilant) has no snaps', () => {
  assert.deepEqual(detectSnaps(take()), []);
});

test('recorded and found snaps merge, one per 150 ms, sure wins', () => {
  assert.deepEqual(mergeSnaps([2.0], [{ t: 2.05, sure: false }, { t: 3, sure: false }]), [{ t: 2, sure: true }, { t: 3, sure: false }]);
});

test('a snap the speaker removed in the Record step stays out, even when the audio has it', () => {
  assert.deepEqual(mergeSnaps([5], [{ t: 2.02, sure: true }, { t: 5, sure: true }], [2.0]), [{ t: 5, sure: true }]);
});
