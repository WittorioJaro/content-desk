// Sound files on disk: writing a mix (dsp.mjs) as FLAC, reading one back, and measuring what the timeline needs to
// know about a file (its length and how loud it is).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FFMPEG, run, round3, UserError } from '../util.mjs';
import { probe } from '../media.mjs';
import { SR, loudness } from './dsp.mjs';

export const AUDIO_FILE = /\.(mp3|wav|m4a|aac|aiff?|flac|caf|ogg|opus)$/i;
/** Longer music than this is refused: the window decodes a whole file to play it. */
const LONGEST = 20 * 60;
const round1 = (x) => Math.round(x * 10) / 10;
const floats = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length - (b.length % 8))));

/** Interleaved 32-bit float, the way ffmpeg takes it. */
export function interleave(L, R, n = L.length) {
  const x = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { x[i * 2] = L[i]; x[i * 2 + 1] = R[i]; }
  return Buffer.from(x.buffer);
}

/** Runs ffmpeg with `input` on stdin; resolves with stdout as a buffer. */
function pipe(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG(), ['-hide_banner', '-v', 'error', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code ? reject(new Error(`ffmpeg failed: ${err.trim().split('\n').slice(-3).join(' ')}`)) : resolve(Buffer.concat(out))));
    p.stdin.on('error', () => {}); // it stopped reading: its exit code says why
    p.stdin.end(input);
  });
}

/** Saves a mix as 16-bit FLAC, 48 kHz stereo (written whole or not at all). */
export async function writeFlac(m, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp.flac`;
  try {
    await pipe(['-y', '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', '-', '-af', 'aresample=osf=s16:dither_method=triangular', '-c:a', 'flac', '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', tmp], interleave(m.L, m.R));
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

/** Decodes a file to { L, R } at 48 kHz (all of it in memory: for effects and checks, not for long music). */
export async function readMix(file, { from = 0, dur = null } = {}) {
  const x = floats(await pipe([...(from ? ['-ss', String(from)] : []), ...(dur ? ['-t', String(dur)] : []), '-i', file, '-map', '0:a:0', '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-']));
  const n = x.length / 2, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = x[i * 2]; R[i] = x[i * 2 + 1]; }
  return { L, R };
}

/** How a file looks from far away: `n` heights 0..1. */
function wave(xs, n = 48) {
  const out = [], per = xs.length / n;
  for (let k = 0; k < n; k++) {
    let s = 0, c = 0;
    for (let i = Math.floor(k * per); i < (k + 1) * per && i < xs.length; i++) { s += xs[i] * xs[i]; c++; }
    out.push(Math.sqrt(s / (c || 1)));
  }
  const top = Math.max(...out, 1e-6);
  return out.map((v) => Math.round((v / top) * 100) / 100);
}

async function probeSound(file) {
  if (!fs.existsSync(file)) throw new UserError(`no such file: ${file}`);
  let pr;
  try { pr = await probe(file); } catch { throw new UserError(`can't read ${path.basename(file)} as sound`); }
  if (!pr.audio) throw new UserError(`${path.basename(file)} has no sound in it`);
  return pr;
}

/**
 * { len, lufs, wave }. An effect is as loud as its loudest moment, music as its (gated) average, which is what
 * `gain` against the voice means in sounds.mjs.
 */
export async function measure(file, kind) {
  const pr = await probeSound(file);
  if (kind === 'sfx' || pr.duration < 90) {
    const m = await readMix(file), l = loudness(m);
    return { len: round3(m.L.length / SR), lufs: Math.max(-70, round1(kind === 'music' ? l.whole : l.peak)), wave: wave(m.L) };
  }
  const r = await run(FFMPEG(), ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'aformat=channel_layouts=stereo,ebur128', '-f', 'null', '-']);
  const lufs = Number([...r.stderr.matchAll(/\bI:\s*(-?[\d.]+) LUFS/g)].pop()?.[1]);
  const low = floats(await pipe(['-i', file, '-map', '0:a:0', '-f', 'f32le', '-ar', '2000', '-ac', '1', '-']));
  return { len: round3(pr.duration), lufs: Number.isFinite(lufs) ? lufs : -70, wave: wave(low) };
}

/** Music or an effect? By length, when nobody says. */
export const guessKind = (sec) => (sec > 15 ? 'music' : 'sfx');

/**
 * Brings someone's own file in as `<dir>/<name>.<ext>`. Stereo music in a compact format is copied as it is;
 * everything else becomes FLAC, so an effect starts on the same sample in the window and the export.
 */
export async function bringIn(file, dir, name, kind = null) {
  const pr = await probeSound(file);
  if (pr.duration > LONGEST) throw new UserError(`${path.basename(file)} is ${Math.round(pr.duration / 60)} minutes long. Cut out the part you want first (up to ${LONGEST / 60} minutes).`);
  if (pr.duration < 0.02) throw new UserError(`${path.basename(file)} is empty`);
  kind ||= guessKind(pr.duration);
  fs.mkdirSync(dir, { recursive: true });
  const asIs = kind === 'music' && pr.audio.channels === 2 && !pr.video && /\.(mp3|m4a|flac)$/i.test(file);
  const to = path.join(dir, `${name}${asIs ? path.extname(file).toLowerCase() : '.flac'}`), tmp = path.join(dir, `.${name}.${process.pid}.tmp${path.extname(to)}`);
  try {
    if (asIs) fs.copyFileSync(file, tmp, fs.constants.COPYFILE_FICLONE);
    else await pipe(['-y', '-i', file, '-map', '0:a:0', '-vn', '-ar', String(SR), '-ac', '2', '-map_metadata', '-1', '-c:a', 'flac', tmp]);
    fs.renameSync(tmp, to);
  } finally { fs.rmSync(tmp, { force: true }); }
  return { file: to, kind, ...(await measure(to, kind)) };
}
