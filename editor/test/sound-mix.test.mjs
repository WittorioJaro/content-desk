// The export's mix (editor/lib/sound/mix.mjs through renderAudio): the same as the preview's gain function says, at
// the right loudness, with the voice on top, and nothing at all changed for a video without sounds.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { renderAudio } from '../lib/render.mjs';
import { mixSounds } from '../lib/sound/mix.mjs';
import { balance } from '../lib/sound/preview.mjs';
import { readMix, writeFlac, measure } from '../lib/sound/files.mjs';
import { measureLoudness } from '../lib/audio.mjs';
import { probe } from '../lib/media.mjs';
import { project } from '../lib/config.mjs';
import * as d from '../lib/sound/dsp.mjs';
import { emptyEdit, layout, resolveOverlays } from '../../app/ui/shared/timeline.mjs';
import * as S from '../../app/ui/shared/sounds.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-mix-')), P = project(path.join(tmp, 'Video')), DUR = 24;
let edit, ctx, words;
const run = async (e, name, opts = {}) => { const f = path.join(tmp, name); const r = await renderAudio({ ...ctx, edit: e }, f, opts); return { f, r }; };
const sha = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');

before(async () => {
  for (const x of [P.sounds, P.transcripts, P.recordings]) fs.mkdirSync(x, { recursive: true });
  // A voice: buzzes shaped like syllables, in three sentences, with a 5 s pause.
  const r = d.rng('voice'), v = d.mix(DUR), list = [];
  for (const [a, b] of [[1, 5], [5.6, 9], [14, 21]]) for (let t = a; t < b; t += 0.25) {
    const f = r.range(105, 150), x = d.gain(d.layers([d.filter(d.osc('saw', 0.23, f), 'band', r.range(400, 900), 2), 1], [d.filter(d.osc('saw', 0.23, f), 'band', r.range(1400, 2400), 3), 0.5]), d.swell(0.03, 0.15, 0.05));
    d.add(v, x, { at: t, gain: 0.5 });
    list.push({ w: 'la', s: t, e: t + 0.22 });
  }
  await writeFlac(v, path.join(tmp, 'voice.flac'));
  const take = path.join(P.recordings, 'a.mov');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=s=64x36:r=30:d=${DUR}`, '-i', path.join(tmp, 'voice.flac'), '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le', take]);
  fs.writeFileSync(path.join(P.transcripts, 'A1.json'), JSON.stringify({ words: list }));
  words = { A1: list };
  // Music with a written loop, and a click whose first sample can be found again.
  const bed = d.mix(7); for (let b = 0; b < 12; b++) d.add(bed, d.inst.keys(d.hz(['D3', 'A3', 'F#4', 'E4'][b % 4]), 0.45), { at: b * 0.5, gain: 0.4 });
  const tick = d.mix(0.2); d.add(tick, d.gain(d.osc('sine', 0.15, 1800), d.hit(0.0005, 0.1)));
  await writeFlac(d.finish(bed, { kind: 'music' }), path.join(P.sounds, 'bed.flac'));
  await writeFlac(d.finish(tick), path.join(P.sounds, 'tick.flac'));
  edit = emptyEdit({ title: 'T', fps: 30, width: 1280, height: 720 });
  edit.sources.A1 = { path: 'Recordings/a.mov', duration: DUR, fps: 30, width: 64, height: 36 };
  edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 11 }, { id: 'c2', src: 'A1', in: 11.5, out: DUR }];
  edit.audio.preset = 'neutral';
  ctx = { P, edit, lay: layout(edit), ovs: resolveOverlays(edit), overlays: {}, sources: { A1: { file: take, probe: await probe(take) } }, fps: 30 };
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function withSounds() {
  const e = JSON.parse(JSON.stringify(edit)), bed = await measure(path.join(P.sounds, 'bed.flac'), 'music'), tick = await measure(path.join(P.sounds, 'tick.flac'), 'sfx');
  S.addSound(e, { kind: 'music', file: 'Edit/sounds/bed.flac', len: bed.len, lufs: bed.lufs, loopAt: 6, label: 'bed' });
  for (const T of [3, 11.2, 11.9]) S.addSound(e, { kind: 'sfx', file: 'Edit/sounds/tick.flac', len: tick.len, lufs: tick.lufs, label: 'tick' }, { T });
  return e;
}

test('a video without sounds exports the same samples, whatever the field says', async () => {
  const [a, b] = await Promise.all([run(edit, 'none.wav'), run({ ...edit, sounds: [] }, 'empty.wav')]);
  assert.equal(sha(a.f), sha(b.f));
  assert.deepEqual(a.r, b.r);
});

test('the mix is what the preview plays, sample for sample, also from the middle', async () => {
  const e = await withSounds(), lay = layout(e), files = { m: await readMix(path.join(P.sounds, 'bed.flac')), s: await readMix(path.join(P.sounds, 'tick.flac')) };
  const spans = S.speechSpans(e, words, lay), want = new Float32Array(Math.round(lay.duration * d.SR));
  for (const s of S.resolveSounds(e, lay)) for (const p of S.soundPieces(s)) {
    const src = files[s.id[0]].L, first = Math.round(p.start * d.SR), skip = Math.round(p.media * d.SR);
    for (let i = first; i < Math.min(want.length, Math.round(p.end * d.SR)); i++) want[i] += (src[skip + i - first] || 0) * S.gainAt(s, p, spans, i / d.SR);
  }
  await Promise.all([[0, lay.duration], [11.3, 19.77]].map(async ([from, end]) => {
    const f = path.join(tmp, `bed-${from}.wav`);
    await mixSounds(P, e, { lay, ovs: [], words, voice: null, out: f, from, end });
    const got = (await readMix(f)).L, o = Math.round(from * d.SR);
    assert.equal(got.length, Math.round((end - from) * d.SR));
    let off = 0, top = 0;
    for (let i = 0; i < got.length; i++) { off = Math.max(off, Math.abs(got[i] - want[o + i])); top = Math.max(top, Math.abs(want[o + i])); }
    assert.ok(off < top * 0.01, `differs by ${off} (peak ${top}) from ${from}`);
  }));
});

test('final mix: -14 LUFS, under -1 dBTP, no longer or shorter, and the voice clearly on top', async () => {
  const e = await withSounds(), [a, b] = await Promise.all([run(edit, 'plain.wav'), run(e, 'mixed.wav')]);
  const m = await measureLoudness(b.f);
  assert.ok(Math.abs(Number(m.input_i) + 14) < 0.35, `${m.input_i} LUFS`);
  assert.ok(Number(m.input_tp) <= -1, `${m.input_tp} dBTP`);
  // Two meters: ours (ebur128) rounds to 0.1 and reads up to 0.2 from loudnorm. The target above is checked with the other one.
  assert.ok(Math.abs(b.r.after - Number(m.input_i)) < 0.25, `${b.r.after} reported, ${m.input_i} measured`);
  const [plain, mixed] = [await readMix(a.f), await readMix(b.f)], lay = layout(e);
  assert.equal(plain.L.length, mixed.L.length);
  const f = path.join(tmp, 'only.wav');
  await mixSounds(P, e, { lay, ovs: [], words, voice: null, out: f });
  const r = balance(plain, await readMix(f), S.speechSpans(e, words, lay));
  assert.ok(r.under > 17 && r.under < 27, `${r.under} dB under the voice`);
  assert.ok(r.pauses > r.bed + 4, `comes up in the pause: ${r.pauses} vs ${r.bed}`);
});

test('a draft of a part has that part\'s sounds and isn\'t leveled on its own; a missing file says so', async () => {
  const e = await withSounds();
  const { f, r } = await run(e, 'part.wav', { from: 10, to: 13, cached: true });
  assert.ok(Math.abs((await readMix(f)).L.length / d.SR - 3) < 0.002);
  assert.ok(r.duration === 3);
  e.sounds[0].file = 'Edit/sounds/gone.flac';
  await assert.rejects(run(e, 'gone.wav'), /sound file of m1 is missing/);
});
