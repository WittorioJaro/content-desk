// Music and effects on the timeline (app/ui/shared/sounds.mjs): placement, edits, ducking and the gain the mix uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyEdit, layout, removeItem, moveItem, setDuration, removeRange, removeClip, check } from '../../app/ui/shared/timeline.mjs';
import * as S from '../../app/ui/shared/sounds.mjs';

const near = (a, b, tol = 0.002, m = '') => assert.ok(Math.abs(a - b) <= tol, `${m} ${a} vs ${b}`);
function project() {
  const e = emptyEdit({ title: 'T', fps: 30, width: 1280, height: 720 });
  e.sources = { A1: { path: 'a.mov', duration: 100, fps: 30, width: 1280, height: 720 } };
  e.clips = [{ id: 'c1', src: 'A1', in: 2, out: 22 }, { id: 'c2', src: 'A1', in: 30, out: 60 }];
  e.overlays = [{ id: 'g1', kind: 'graphic', layer: 'full', file: 'g.mov', at: { src: 'A1', t: 12 }, dur: 4, label: 'g' }];
  return e;
}
const at = (e, id) => S.resolveSounds(e).find((s) => s.id === id);
const music = { kind: 'music', file: 'Edit/sounds/m.flac', len: 12, lufs: -18, label: 'Music' };
const pop = { kind: 'sfx', file: 'Edit/sounds/p.flac', len: 0.4, lufs: -18, label: 'Pop' };
const words = (...spans) => ({ A1: spans.flatMap(([a, b]) => { const out = []; for (let t = a; t < b - 0.01; t += 0.5) out.push({ w: 'x', s: t, e: Math.min(b, t + 0.45) }); return out; }) });

test('an attached effect moves and goes away with its graphic', () => {
  const e = project();
  const s = S.addSound(e, { ...pop, on: 'g1', offset: 0.5 });
  near(at(e, s.id).start, 10.5);
  moveItem(e, 'g1', 14);
  near(at(e, s.id).start, 14.5);
  moveItem(e, s.id, 15);
  near(e.sounds[0].offset, 1);
  moveItem(e, s.id, 40); // can't leave its graphic
  assert.ok(at(e, s.id).start < 18);
  setDuration(e, 'g1', 1);
  e.sounds[0].offset = 2;
  assert.equal(at(e, s.id).off, 'past');
  assert.match(check(e).warnings.join('\n'), /s1 isn't heard/);
  assert.ok(removeItem(e, 'g1'));
  assert.equal(e.sounds, undefined);
});

test('freeing an effect leaves it where it was; attaching it does too', () => {
  const e = project(), s = S.addSound(e, { ...pop, on: 'g1', offset: 0.5 });
  S.attachSound(e, s.id, null);
  near(at(e, s.id).start, 10.5);
  assert.equal(e.sounds[0].on, undefined);
  S.attachSound(e, s.id, 'g1');
  near(at(e, s.id).start, 10.5);
  assert.equal(e.sounds[0].at, undefined);
});

test('a recut keeps effects on their words and music from the first frame to the last', () => {
  const e = project(), m = S.addSound(e, music), s = S.addSound(e, pop, { T: 25 }); // A1 @ 35
  near(at(e, m.id).end, 50);
  removeRange(e, 0, 5);
  removeRange(e, 5, 8);
  near(at(e, m.id).start, 0);
  near(at(e, m.id).end, 42);
  near(at(e, s.id).start, 17);
  assert.deepEqual(check(e).warnings.filter((w) => /sound/.test(w)), []);
  removeClip(e, 'c2');
  near(at(e, m.id).end, layout(e).duration);
  assert.match(check(e).warnings.join('\n'), /s1: its anchor .* was cut/);
});

test('music can be ended early, dragged back to the end, trimmed and duplicated', () => {
  const e = project(), m = S.addSound(e, music);
  setDuration(e, m.id, 20);
  assert.equal(e.sounds[0].toEnd, undefined);
  near(at(e, m.id).end, 20);
  setDuration(e, m.id, 50);
  assert.equal(e.sounds[0].toEnd, true);
  setDuration(e, m.id, 30);
  S.trimSoundStart(e, m.id, 3);
  near(at(e, m.id).start, 3); near(at(e, m.id).end, 30); near(e.sounds[0].trim, 3);
  S.trimSoundStart(e, m.id, 1);
  near(e.sounds[0].trim, 1);
  const id = S.duplicateSound(e, m.id);
  near(at(e, id).start, 30);
  // Without a loop a sound can't outlast its file.
  const p = S.addSound(e, pop, { T: 5 });
  setDuration(e, p.id, 9);
  near(e.sounds.find((x) => x.id === p.id).dur, 0.4);
  S.trimSoundStart(e, p.id, 5.1);
  near(e.sounds.find((x) => x.id === p.id).trim, 0.1);
});

test('loops: written loops ring out over the next round, others crossfade at equal power', () => {
  const s = { id: 'm', kind: 'music', loop: true, len: 12, loopAt: 10, start: 3, end: 28, trim: 4, dur: 25, gain: 0, lufs: -14 };
  const p = S.soundPieces(s);
  assert.deepEqual(p.map((x) => [x.start, x.media]), [[3, 4], [9, 0], [19, 0]]);
  near(p[0].end, 11); // rings 2 s over the next one
  near(S.gainAt(s, p[0], [], 10.5), 1);
  const x = { ...s, loopAt: undefined, trim: 0, start: 0, end: 40 }, q = S.soundPieces(x);
  near(q[1].start, 10); near(q[0].end, 12);
  for (const T of [10.2, 11, 11.8]) near(S.gainAt(x, q[0], [], T) ** 2 + S.gainAt(x, q[1], [], T) ** 2, 1, 1e-6, 'power');
  // No hole and no third voice anywhere in between.
  for (let T = 0.1; T < 39.9; T += 0.05) assert.ok([1, 2].includes(q.filter((k) => T >= k.start && T < k.end).length));
});

test('music goes down before the first word, stays down between sentences and comes up in a pause', () => {
  const e = project(), lay = layout(e), spans = S.speechSpans(e, words([4, 8], [9, 14], [30, 34]), lay);
  assert.equal(spans.length, 2); // the 1 s gap is bridged
  near(spans[0][0], 2); near(spans[0][1], 11.95);
  const m = S.addSound(e, { ...music, gain: -15 }), s = at(e, m.id), p = S.soundPieces(s)[0], db = (T) => 20 * Math.log10(S.gainAt(s, { ...p, end: 99, full: 99, xin: 0, xout: 0 }, spans, T) / S.levelOf(s));
  near(db(1.6), 0, 0.01);
  near(db(2), -S.DUCK.depth, 0.01);
  near(db(6.5), -S.DUCK.depth, 0.01);
  near(db(15), 0, 0.01);
  near(db(20), -S.DUCK.depth, 0.01);
  let prev = db(1.5);
  for (let T = 1.5; T < 16; T += 0.01) { const v = db(T); assert.ok(Math.abs(v - prev) < 0.6, `a jump at ${T}`); prev = v; }
  // A muted clip has nobody speaking in it.
  e.clips[0].gain = -40;
  assert.equal(S.speechSpans(e, words([4, 8]), layout(e)).length, 0);
});

test('the points the mixers draw between are the gain curve, with silent edges', () => {
  const e = project(), spans = S.speechSpans(e, words([4, 8], [12, 14], [31, 40]), layout(e));
  for (const x of [{ ...music, loopAt: 10 }, { ...music, trim: 3 }, { ...pop, fadeOut: 0.1 }]) {
    const id = S.addSound(e, { ...x }, { T: 1 }).id, s = at(e, id);
    for (const p of S.soundPieces(s)) {
      const pts = S.gainPoints(s, p, spans);
      if (p.start === s.start) near(pts[0].g, 0, 1e-6);
      near(pts.at(-1).g, 0, S.levelOf(s) * (p.end < s.end || p.end === s.end ? 0.001 : 1));
      let k = 0;
      for (let T = p.start; T < p.end; T += 0.003) {
        while (pts[k + 1].t < T) k++;
        const a = pts[k], b = pts[k + 1], g = a.g + ((b.g - a.g) * (T - a.t)) / (b.t - a.t);
        near(g, S.gainAt(s, p, spans, T), S.levelOf(s) * 0.02, `${x.kind} at ${T}`);
      }
      // A part of it (a draft of a range, playback from the middle) is the same curve.
      const mid = (p.start + p.end) / 2;
      near(S.gainPoints(s, p, spans, mid)[0].g, S.gainAt(s, p, spans, mid), 1e-9);
    }
  }
});

test('check: missing files and graphics, levels, pile-ups', () => {
  const e = project();
  S.addSound(e, music); S.addSound(e, { ...pop, on: 'g1' });
  assert.deepEqual(check(e, { files: {} }).errors, []);
  assert.match(check(e, { files: { [pop.file]: null } }).errors.join('\n'), /sound s1: file not found/);
  e.sounds[1].on = 'nope';
  assert.match(check(e).errors.join('\n'), /attached to nope/);
  e.sounds[1] = { ...pop, id: 'g1', at: { src: 'A1', t: 3 }, dur: 0.4 };
  assert.match(check(e).errors.join('\n'), /duplicate id "g1"/);
  e.sounds = [];
  S.addSound(e, { ...music, gain: -4 });
  assert.match(check(e).warnings.join('\n'), /music is 11 dB under the voice while someone speaks/);
  for (const T of [5, 5.05, 5.1]) S.addSound(e, pop, { T });
  assert.match(check(e).warnings.join('\n'), /three effects within a quarter second/);
  for (let i = 0; i < 9; i++) S.addSound(e, pop, { T: 20 + i });
  assert.match(check(e).warnings.join('\n'), /effects in the 10 s/);
  e.sounds[0].gain = 'loud';
  assert.match(check(e).errors.join('\n'), /gain is in dB/);
});
