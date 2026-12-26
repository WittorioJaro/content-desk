// The export's last audio step: music and effects under the finished voice. What plays when and how loud comes from
// app/ui/shared/sounds.mjs, the same functions the window's preview uses.
//
// Everything streams through in blocks, so an hour of video needs no more memory than a minute: only effects (short,
// and used again and again) are held decoded.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { FFMPEG, must, UserError } from '../util.mjs';
import { truePeakLimiter } from '../audio.mjs';
import { resolveSounds, soundPieces, speechSpans, gainPoints } from '../../../app/ui/shared/sounds.mjs';
import { readMix, interleave } from './files.mjs';

const SR = 48000;
const BLOCK = 9600; // frames (0.2 s)

/** Reads a file's sound in order, a block at a time. Past its end it gives silence. */
class Reader {
  constructor(file, from = 0) {
    this.p = spawn(FFMPEG(), ['-hide_banner', '-v', 'error', '-nostdin', ...(from > 0 ? ['-ss', from.toFixed(6)] : []), '-i', file, '-map', '0:a:0', '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.err = '';
    this.p.stderr.on('data', (d) => { this.err += d; });
    this.done = new Promise((resolve) => { this.p.on('close', resolve); this.p.on('error', (e) => { this.err += e.message; resolve(1); }); });
    this.it = this.p.stdout[Symbol.asyncIterator]();
    this.held = Buffer.alloc(0);
    this.ended = false;
  }

  /** Up to `frames` frames as interleaved floats; shorter only at the end. */
  async read(frames) {
    const want = frames * 8, parts = [this.held];
    let have = this.held.length;
    while (have < want && !this.ended) {
      const { value, done } = await this.it.next();
      if (done) { this.ended = true; if (await this.done) throw new Error(`reading sound failed: ${this.err.trim().split('\n').pop()}`); } else { parts.push(value); have += value.length; }
    }
    const all = parts.length === 1 ? parts[0] : Buffer.concat(parts), take = Math.min(want, all.length - (all.length % 8));
    this.held = all.subarray(take);
    const x = new Float32Array(take / 4);
    Buffer.from(x.buffer).set(all.subarray(0, take));
    return x;
  }

  close() { this.p.stdout.destroy(); this.p.kill(); }
}

/** The sounds heard in [from, end), as strips on the sample clock. */
function strips(P, sounds, spans, from, end) {
  const out = [];
  for (const s of sounds) for (const piece of soundPieces(s)) {
    const a = Math.max(piece.start, from), b = Math.min(piece.end, end);
    if (b - a < 1e-4) continue;
    const file = P.abs(s.file);
    if (!fs.existsSync(file)) throw new UserError(`the sound file of ${s.id} is missing: ${s.file}`);
    out.push({
      s, file, first: Math.round((a - from) * SR), last: Math.round((b - from) * SR), media: Math.round((piece.media + a - piece.start) * SR),
      points: gainPoints(s, piece, spans, a, b).map(({ t, g }) => ({ i: (t - from) * SR, g })),
    });
  }
  return out.sort((x, y) => x.first - y.first);
}

/** Adds one strip's part of a block. `x` holds the strip's samples from frame `x0` of the strip on. */
function blend(block, at, strip, x, x0) {
  const { points } = strip, n = block.length / 2;
  const a = Math.max(at, strip.first), b = Math.min(at + n, strip.last);
  let k = strip.k || 0;
  for (let i = a; i < b; i++) {
    while (k < points.length - 2 && points[k + 1].i <= i) k++;
    const p = points[k], q = points[k + 1], f = q ? Math.min(1, Math.max(0, (i - p.i) / (q.i - p.i))) : 0;
    const g = q ? p.g + (q.g - p.g) * f : p.g, j = (i - strip.first - x0) * 2, o = (i - at) * 2;
    if (j + 1 >= x.length) break;
    block[o] += x[j] * g; block[o + 1] += x[j + 1] * g;
  }
  strip.k = k;
}

/** Is there anything to mix in this part of the video? */
export function soundsIn(edit, lay, ovs, from = 0, end = Infinity) {
  return edit.sounds?.length ? resolveSounds(edit, lay, ovs).filter((s) => !s.off && s.end > s.start && s.start < end && s.end > from) : [];
}

/**
 * Mixes the sounds of [from, end) over `voice` (a WAV of that range) into `out` (32-bit float, before leveling).
 * `voice` null gives the sounds alone. Returns how many strips were played.
 */
export async function mixSounds(P, edit, { lay, ovs, words, voice, out, from = 0, end = lay.duration }) {
  const list = strips(P, soundsIn(edit, lay, ovs, from, end), speechSpans(edit, words, lay), from, end);
  const voiced = voice ? new Reader(voice) : null, frames = Math.round((end - from) * SR);
  const enc = spawn(FFMPEG(), ['-hide_banner', '-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', '-', '-c:a', 'pcm_f32le', '-rf64', 'auto', out], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  enc.stderr.on('data', (d) => { err += d; });
  enc.stdin.on('error', () => {});
  const written = new Promise((resolve, reject) => { enc.on('error', reject); enc.on('close', (c) => (c ? reject(new Error(`mixing failed: ${err.trim()}`)) : resolve())); });
  written.catch(() => {}); // reported where it's awaited
  const effects = new Map(), live = new Set();
  const decoded = (file) => { if (!effects.has(file)) effects.set(file, readMix(file).then((m) => { const b = interleave(m.L, m.R); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); })); return effects.get(file); };
  try {
    let next = 0;
    for (let at = 0; voiced || at < frames; at += BLOCK) {
      let block;
      if (voiced) { block = await voiced.read(BLOCK); if (!block.length) break; } else block = new Float32Array(Math.min(BLOCK, frames - at) * 2);
      const n = block.length / 2;
      while (next < list.length && list[next].first < at + n) {
        const s = list[next++];
        if (s.s.kind === 'music') { s.reader = new Reader(s.file, s.media / SR); s.read = 0; }
        live.add(s);
      }
      for (const s of [...live]) {
        if (s.reader) {
          const want = Math.min(at + n, s.last) - Math.max(at, s.first), x = want > 0 ? await s.reader.read(want) : null;
          if (x) { blend(block, at, s, x, s.read); s.read += want; }
        } else blend(block, at, s, await decoded(s.file), -s.media);
        if (s.last <= at + n) { s.reader?.close(); live.delete(s); }
      }
      if (!enc.stdin.write(Buffer.from(block.buffer, block.byteOffset, block.byteLength))) await Promise.race([new Promise((r) => { enc.stdin.once('drain', r); }), written]);
    }
    enc.stdin.end();
    await written;
    return list.length;
  } finally {
    voiced?.close();
    for (const s of live) s.reader?.close();
    if (enc.exitCode == null) enc.kill();
  }
}

/** Loudness, true peak and range of a file. ebur128 rather than loudnorm: the same numbers, several times faster. */
async function loudness(file) {
  const { stderr } = await must(FFMPEG(), ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-']);
  const last = stderr.slice(stderr.lastIndexOf('Summary:')), get = (k) => Number(new RegExp(`${k}:\\s+(-?[\\d.]+|-?inf)`).exec(last)?.[1]);
  return { i: get('I'), tp: get('Peak'), lra: get('LRA') };
}

/**
 * Brings a mix to the voice's loudness target and true-peak ceiling: a straight gain, then the limiter, checked and
 * corrected once more if the limiter took something away. `level` false (part of a longer video, already leveled as
 * a whole) only limits. Returns the measurements.
 */
export async function levelMix(raw, out, { lufs, truePeak, level = true }) {
  let gain = 0, m = null;
  if (level) {
    const { i } = await loudness(raw);
    // Far off means there's hardly a voice: turning quiet music up to the level of speech isn't what anyone wants.
    if (Number.isFinite(i) && Math.abs(lufs - i) <= 6) gain = lufs - i;
  }
  for (let pass = 0; pass < 2; pass++) {
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', raw, '-af', `volume=${gain.toFixed(3)}dB,${truePeakLimiter(truePeak)}`, '-c:a', 'pcm_s24le', '-rf64', 'auto', out]);
    if (!level) return null;
    m = await loudness(out);
    const off = lufs - m.i;
    if (!gain || !(Math.abs(off) > 0.15 && Math.abs(off) < 2)) break;
    gain += off;
  }
  return { after: m.i, truePeak: m.tp, lra: m.lra };
}
