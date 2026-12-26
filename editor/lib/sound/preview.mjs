// Seeing sound, for an agent that can't listen: how far music and effects are under the voice (numbers and a
// picture), and a spectrogram of one file.
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, must, tc, UserError } from '../util.mjs';
import { context, renderAudio } from '../render.mjs';
import { loadWords } from '../captions.mjs';
import { resolveSounds, speechSpans } from '../../../app/ui/shared/sounds.mjs';
import { mixSounds, soundsIn } from './mix.mjs';
import { readMix } from './files.mjs';
import { loudness, SR } from './dsp.mjs';

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const mean = (xs) => (xs.length ? 10 * Math.log10(xs.reduce((a, b) => a + 10 ** (b / 10), 0) / xs.length) : null);

/** Loudness every 0.1 s, over 0.4 s: what a meter's needle would show. */
export function needle(m) {
  const out = [], step = SR / 10, w = step * 4;
  for (let i = 0; i < m.L.length; i += step) { const a = Math.max(0, i - w / 2), cut = { L: m.L.subarray(a, a + w), R: m.R.subarray(a, a + w) }; out.push(Math.max(-70, loudness(cut).peak)); }
  return out;
}

/**
 * Compares the voice with everything added to it: { voice, bed (LUFS while someone speaks), under (dB), pauses
 * (the bed's level between the words) }. `spans` is on the same clock as the two mixes.
 */
export function balance(voice, bed, spans) {
  const v = needle(voice), b = needle(bed), speaking = [], under = [], quiet = [];
  v.forEach((x, i) => {
    const t = i / 10, on = spans.some(([a, z]) => t >= a + 0.2 && t <= z - 0.2);
    if (on && x > -45) { speaking.push(x); if (b[i] != null) under.push(b[i]); } else if (!on && b[i] > -69 && !spans.some(([a, z]) => t > a - 0.6 && t < z + 1.4)) quiet.push(b[i]);
  });
  const vs = mean(speaking), bs = under.length ? mean(under) : null;
  return { voice: vs, bed: bs, under: vs != null && bs != null ? vs - bs : null, worst: speaking.length ? Math.min(...speaking.map((x, i) => x - (under[i] ?? -70)).sort((x, y) => x - y).slice(Math.floor(speaking.length * 0.05))) : null, pauses: median(quiet), v, b };
}

/** Mixes a stretch of the video and reports it. Returns { text, data }. */
export async function previewSounds(P, edit, { from = 0, dur = 12 } = {}) {
  const words = loadWords(P, edit), ctx = await context(P, edit, { draft: true });
  const { lay, ovs } = ctx, end = Math.min(lay.duration, from + dur), a = Math.max(0, Math.min(from, lay.duration - 0.5));
  if (!soundsIn(edit, lay, ovs, a, end).length) throw new UserError(`no music or effects between ${tc(a)} and ${tc(end)}`);
  fs.mkdirSync(P.work, { recursive: true });
  const id = process.pid, voiceF = path.join(P.work, `sound-${id}-voice.wav`), bedF = path.join(P.work, `sound-${id}-bed.wav`), both = path.join(P.work, 'sound-preview.wav');
  try {
    await renderAudio({ ...ctx, edit: { ...edit, sounds: undefined } }, voiceF, { from: a, to: end, cached: true });
    await mixSounds(P, edit, { lay, ovs, words, voice: null, out: bedF, from: a, end });
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', voiceF, '-i', bedF, '-filter_complex', 'amix=inputs=2:duration=first:normalize=0', '-c:a', 'pcm_s16le', both]);
    const spans = speechSpans(edit, words, lay).map(([x, y]) => [x - a, y - a]).filter(([x, y]) => y > 0 && x < end - a);
    const r = balance(await readMix(voiceF), await readMix(bedF), spans), here = resolveSounds(edit, lay, ovs).filter((s) => !s.off && s.start < end && s.end > a);
    const fx = here.filter((s) => s.kind === 'sfx').map((s) => { const i = Math.max(0, Math.round((s.start - a) * 10)), j = Math.min(r.b.length, Math.ceil((s.end - a) * 10) + 2); return { id: s.id, label: s.label, at: s.start, peak: Math.max(-70, ...r.b.slice(i, j)) }; });
    const picture = path.join(P.work, 'sound-preview.png');
    draw(picture, r, spans, here, a, end);
    const n = (x) => (x == null ? '–' : x.toFixed(1)), lines = [`${tc(a)}–${tc(end)}: voice ${n(r.voice)} LUFS; music and effects ${n(r.bed)} while someone speaks${r.under != null ? `, ${n(r.under)} dB under` : ''}; ${n(r.pauses)} in the pauses`];
    if (r.under != null && r.under < 14) lines.push('  ⚠ too close to the voice: lower the gain (aim for 18 dB or more)');
    if (r.under > 32) lines.push('  hardly audible under the voice: raise the gain a little, or leave it as a texture');
    for (const f of fx) lines.push(`  ${f.id} ${f.label || ''} at ${tc(f.at)}: peaks at ${n(f.peak)}${r.voice != null ? ` (${n(r.voice - f.peak)} dB under the voice)` : ''}`);
    lines.push(`  look at it: ${picture}`, `  sound: ${both}`);
    return { text: lines.join('\n'), data: { from: a, to: end, voice: r.voice, bed: r.bed, under: r.under, pauses: r.pauses, effects: fx, picture, file: both } };
  } finally { for (const f of [voiceF, bedF]) fs.rmSync(f, { force: true }); }
}

function draw(file, r, spans, sounds, a, end) {
  const W = 1400, H = 420, cv = createCanvas(W, H), g = cv.getContext('2d'), X = (t) => 50 + ((W - 70) * t) / (end - a), Y = (l) => 20 + ((H - 90) * Math.min(1, Math.max(0, (-6 - l) / 54)));
  g.fillStyle = '#121110'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#ffffff0d'; for (const [x, y] of spans) g.fillRect(X(Math.max(0, x)), 20, X(Math.min(end - a, y)) - X(Math.max(0, x)), H - 90);
  g.font = '12px Menlo, monospace';
  for (let l = -10; l >= -60; l -= 10) { g.fillStyle = '#ffffff18'; g.fillRect(50, Y(l), W - 70, 1); g.fillStyle = '#8d887f'; g.fillText(String(l), 14, Y(l) + 4); }
  for (const [xs, c] of [[r.b, '#6fb7a8'], [r.v, '#f0ece4']]) { g.strokeStyle = c; g.lineWidth = 2; g.beginPath(); xs.forEach((l, i) => g[i ? 'lineTo' : 'moveTo'](X(i / 10), Y(l))); g.stroke(); }
  g.fillStyle = '#f0ece4'; g.fillText('voice', 60, 36); g.fillStyle = '#6fb7a8'; g.fillText('music and effects', 110, 36); g.fillStyle = '#8d887f'; g.fillText('shaded: someone is speaking   (LUFS)', 250, 36);
  sounds.filter((s) => s.kind === 'sfx').forEach((s, i) => { g.fillStyle = '#e8a35c'; g.fillRect(X(s.start - a), 20, 1, H - 90); g.fillText(s.id, X(s.start - a) + 3, H - 52 + (i % 3) * 13); });
  g.fillStyle = '#8d887f'; for (let i = 0; i <= 6; i++) { const t = ((end - a) * i) / 6; g.fillText(tc(a + t, false), X(t) - 14, H - 8); }
  fs.writeFileSync(file, cv.toBuffer('image/png'));
}

/** A waveform over a spectrogram of one file. */
export async function picture(P, file, name) {
  fs.mkdirSync(P.work, { recursive: true });
  const out = path.join(P.work, `sound-${name}.png`);
  await must(FFMPEG(), ['-v', 'error', '-y', '-i', file, '-filter_complex', '[0:a]asplit[a][b];[a]aformat=channel_layouts=mono,showwavespic=s=1000x160:colors=#e8a35c,format=rgb24[w];[b]aformat=channel_layouts=mono,showspectrumpic=s=1000x320:legend=0:scale=log:stop=12000:color=magma:drange=80,format=rgb24[s];[w][s]vstack', '-frames:v', '1', out]);
  return out;
}
