// Phrase splitting, restart detection and the cut plan -> clips.
import test from 'node:test';
import assert from 'node:assert/strict';
import { phrases } from '../lib/analyze.mjs';
import { cutsMarkdown, planToClips, snapsInClips, unresolvedSnaps } from '../lib/cut.mjs';

/** Words spoken one after another (0.3 s each, `gap` between), and a 10 ms dB envelope that matches them. */
function take(text, { gap = 0.05, pauses = {} } = {}) {
  const words = [];
  let t = 1;
  text.split(' ').forEach((w, i) => {
    t += pauses[i] || 0;
    words.push({ w, s: t, e: t + 0.3, p: 0.9 });
    t += 0.3 + gap;
  });
  const n = Math.ceil((t + 2) * 100);
  const db = new Float32Array(n).fill(-70);
  for (const w of words) for (let k = Math.floor(w.s * 100); k < Math.ceil(w.e * 100); k++) db[k] = -18;
  return { transcript: { words, snaps: [] }, db, duration: t + 2 };
}

test('a pause splits phrases, a short gap does not', () => {
  const { transcript, db } = take('one two three four five six', { pauses: { 3: 0.8 } });
  const ps = phrases(transcript, db);
  assert.deepEqual(ps.map((p) => p.text), ['one two three', 'four five six']);
});

test('a restart is split where the redo begins and flagged', () => {
  const { transcript, db } = take('so most people tell you to start so most people tell you to scratch your own itch');
  const ps = phrases(transcript, db);
  assert.equal(ps[0].text, 'so most people tell you to start');
  assert.ok(ps[0].flags.some((f) => f.startsWith('restart:')), JSON.stringify(ps[0].flags));
});

test('planToClips drops phrases, merges touching ones and alternates punch-ins on jump cuts', () => {
  const { transcript, db, duration } = take('a b c d e f g h i', { pauses: { 3: 1, 6: 1 } });
  const ps = phrases(transcript, db);
  assert.equal(ps.length, 3);
  const edit = { sources: { A1: { duration } } };
  const analyses = { A1: { phrases: ps } };
  const clips = planToClips(edit, analyses, { A1: db }, { pace: 'tight', drop: [2], punchIns: true });
  assert.equal(clips.length, 2);
  assert.equal(clips[0].text, 'a b c');
  assert.equal(clips[1].text, 'g h i');
  assert.equal(clips[1].zoom, 1.1);
  assert.ok(clips[0].out <= clips[1].in);
  // Tight pace keeps a little air around the words, never inside the dropped phrase.
  assert.ok(clips[0].in < ps[0].start && clips[0].out > ps[0].end && clips[0].out < ps[1].start);
});

test('the plan refuses a phrase both dropped and kept', () => {
  const { transcript, db, duration } = take('a b c d', { pauses: { 2: 1 } });
  const ps = phrases(transcript, db);
  assert.throws(() => planToClips({ sources: { A1: { duration } } }, { A1: { phrases: ps } }, {}, { drop: [1], keep: { 1: 'a' } }), /pick one/);
});

test('a snap ends a phrase even when the speaker goes on right away, and flags the phrase before', () => {
  const { transcript, db } = take('so most people tell you to start so most people tell you to scratch your own itch', { gap: 0.04 });
  // the snap lands between "start" (word 6) and the redo, with no pause at all
  const t = (transcript.words[6].e + transcript.words[7].s) / 2;
  const ps = phrases({ ...transcript, words: transcript.words.map((w, i) => (i === 7 ? { ...w, w: 'nobody' } : w)) }, db, { snaps: [{ t, sure: true }] });
  assert.equal(ps[0].text, 'so most people tell you to start');
  assert.ok(ps[0].flags.includes('snap'), JSON.stringify(ps[0].flags));
  assert.equal(ps[0].snapAt, t);
});

test('an unsure click is flagged as a click, not a snap', () => {
  const { transcript, db } = take('one two three four five six', { pauses: { 3: 0.8 } });
  const ps = phrases(transcript, db, { snaps: [{ t: transcript.words[2].e + 0.3, sure: false }] });
  assert.ok(ps[0].flags.includes('click') && !ps[0].flags.includes('snap'), JSON.stringify(ps[0].flags));
});

test('a clip never starts on a snap just before its first word, nor ends on one after its last', () => {
  const { transcript, db, duration } = take('a b c d e f', { pauses: { 3: 1 } });
  const ps = phrases(transcript, db);
  const snapBefore = ps[1].start - 0.04, snapAfter = ps[1].end + 0.06;
  const analyses = { A1: { phrases: ps, snaps: [{ t: snapBefore, sure: true }, { t: snapAfter, sure: true }] } };
  const clips = planToClips({ sources: { A1: { duration } } }, analyses, { A1: db }, { pace: 'natural', drop: [1] });
  assert.equal(clips.length, 1);
  assert.ok(clips[0].in > snapBefore, `in ${clips[0].in} should be after the snap at ${snapBefore}`);
  assert.ok(clips[0].out < snapAfter, `out ${clips[0].out} should be before the snap at ${snapAfter}`);
  assert.deepEqual(snapsInClips(clips, analyses), []);
});

test('a sure snap left inside a kept clip is unresolved until the plan keeps it on purpose', () => {
  const { transcript, db, duration } = take('a b c d e f');
  const ps = phrases(transcript, db);
  const t = (transcript.words[2].e + transcript.words[3].s) / 2;
  const analyses = { A1: { phrases: ps, snaps: [{ t, sure: true }, { t: transcript.words[4].s + 0.1, sure: false }] } };
  const plan = { pace: 'tight' };
  const clips = planToClips({ sources: { A1: { duration } } }, analyses, { A1: db }, plan);
  assert.equal(unresolvedSnaps(clips, analyses, plan).length, 1, 'the click is only a warning');
  assert.equal(unresolvedSnaps(clips, analyses, { keepSnaps: [`A1@${t.toFixed(2)}`] }).length, 0);
});

test('Standard keeps a flowing take through breaths and only splits long pauses, even with a legacy plan', () => {
  const { transcript, db, duration } = take('one two three four five six seven eight', { pauses: { 2: 0.6, 4: 2.2, 6: 3.2 } });
  const clips = planToClips({ sources: { A1: { duration } } }, { A1: { phrases: phrases(transcript, db) } },
    { A1: db }, { pace: 'tight', punchIns: true }, 'standard');
  assert.deepEqual(clips.map(c => c.text), ['one two three four five six', 'seven eight']);
  assert.ok(clips.every(c => !c.zoom));
});

test('reviewing a short pause preserves speech and only tightens the selected boundary', () => {
  const { transcript, db, duration } = take('one two three four five six', { pauses: { 2: 1.4, 4: 1.4 } });
  const edit = { sources: { A1: { duration } } };
  const analyses = { A1: { phrases: phrases(transcript, db) } };
  assert.match(cutsMarkdown(edit, analyses), /Review before #2 .*one two ⟨1.45s⟩ three four/);
  const apply = tightenBefore => planToClips(edit, analyses, { A1: db }, { tightenBefore }, 'standard');
  assert.equal(apply([]).length, 1);
  assert.deepEqual(apply([2]).map(c => c.text), ['one two', 'three four five six']);
  assert.throws(() => apply([1]), /tightenBefore/);
});
