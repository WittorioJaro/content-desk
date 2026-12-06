// Syncing a recording made at the same time as the A-roll (a screen recording with the Mac's mic, a second
// camera) by its sound: both are reduced to a loudness envelope, cross-correlated (FFT) to find the offset, and
// the peak refined on a finer envelope. Different mics hear the same speech, so the envelopes line up even when
// the sound itself is quite different. The file name / creation time gives a second opinion.
//
// Result: { src, start, confidence, peakRatio, method } with file time = source time - start.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FFMPEG, hashKey, readJSON, writeJSON, round3 } from './util.mjs';
import { probe } from './media.mjs';

const RATE = 8000;

/** Mono float PCM of a file's first audio stream at `rate`. */
export function decodePCM(file, rate = RATE, { from = 0, seconds } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', ...(from ? ['-ss', String(from)] : []), '-i', file, ...(seconds ? ['-t', String(seconds)] : []), '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 'f32le', 'pipe:1'];
    const p = spawn(FFMPEG(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let err = '';
    p.stdout.on('data', (b) => chunks.push(b));
    p.stderr.on('data', (b) => { err += b; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg couldn't read the sound of ${file}: ${err.trim().split('\n').pop()}`));
      const buf = Buffer.concat(chunks);
      resolve(new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4)));
    });
  });
}

/** Log-energy envelope with `hop` samples per value, high-passed (minus a ~1 s moving average) and standardized. */
export function envelope(x, hop) {
  const n = Math.floor(x.length / hop), e = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const a = i * hop, b = Math.min(x.length, a + 2 * hop);
    for (let k = a; k < b; k++) s += x[k] * x[k];
    e[i] = Math.log(s / (b - a) + 1e-9);
  }
  const w = Math.max(3, Math.round(RATE / hop)); // ~1 s
  const out = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += e[i];
    if (i >= w) acc -= e[i - w];
    out[i] = e[i] - acc / Math.min(i + 1, w);
  }
  let m = 0, v = 0;
  for (const y of out) m += y;
  m /= n || 1;
  for (const y of out) v += (y - m) ** 2;
  const sd = Math.sqrt(v / (n || 1)) || 1;
  for (let i = 0; i < n; i++) out[i] = (out[i] - m) / sd;
  return out;
}

function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (inverse ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/** c[k] = sum_i a[i + k] * b[i] for every lag k in (-len(b), len(a)). Returns { at(k), lags }. */
export function xcorr(a, b) {
  let N = 1;
  while (N < a.length + b.length) N <<= 1;
  const ar = new Float64Array(N), ai = new Float64Array(N), br = new Float64Array(N), bi = new Float64Array(N);
  ar.set(a); br.set(b);
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < N; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i], m = ai[i] * br[i] - ar[i] * bi[i];
    ar[i] = r; ai[i] = m;
  }
  fft(ar, ai, true);
  return { at: (k) => ar[(k + N) % N], min: -(b.length - 1), max: a.length - 1 };
}

/** Pearson correlation of a[i + k] and b[i] over their overlap. */
function corrAt(a, b, k) {
  const i0 = Math.max(0, -k), i1 = Math.min(b.length, a.length - k);
  if (i1 - i0 < 10) return 0;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = i0; i < i1; i++) { const x = a[i + k], y = b[i]; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; }
  const n = i1 - i0, cov = sab - (sa * sb) / n, va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0;
}

/**
 * Offset of recording `b` inside source `a` (both PCM at RATE): b's time 0 is at a's `start` seconds.
 * Needs at least ~10 s of shared speech.
 */
export function findOffset(a, b) {
  const H1 = 80; // 10 ms
  const ea = envelope(a, H1), eb = envelope(b, H1);
  const c = xcorr(ea, eb);
  // Require a real overlap: at least 10 s or half the recording.
  const minOv = Math.min(eb.length * 0.5, 1000);
  let best = -Infinity, bk = 0;
  for (let k = c.min; k <= c.max; k++) {
    const ov = Math.min(ea.length, k + eb.length) - Math.max(0, k);
    if (ov < minOv) continue;
    const v = c.at(k) / ov;
    if (v > best) { best = v; bk = k; }
  }
  let second = -Infinity;
  for (let k = c.min; k <= c.max; k++) {
    if (Math.abs(k - bk) < 50) continue;
    const ov = Math.min(ea.length, k + eb.length) - Math.max(0, k);
    if (ov < minOv) continue;
    second = Math.max(second, c.at(k) / ov);
  }
  // Refine to ~1 ms on a finer envelope, near the coarse peak.
  const H2 = 8;
  const fa = envelope(a, H2), fb = envelope(b, H2);
  const center = bk * (H1 / H2);
  let fbest = -Infinity, fk = center;
  for (let k = center - 20; k <= center + 20; k++) {
    const v = corrAt(fa, fb, k);
    if (v > fbest) { fbest = v; fk = k; }
  }
  const confidence = corrAt(ea, eb, bk);
  return { start: round3((fk * H2) / RATE), confidence: round3(confidence), peakRatio: round3(second > 0 ? best / second : 99) };
}

/**
 * Start time (unix seconds) from the QuickTime creation date (when capture really began), else a name like
 * "Screen Recording 2024-12-12 at 21.31.38" (when the capture tool was opened, often a while earlier).
 */
export function wallClock(file, tags = {}) {
  const c = tags['com.apple.quicktime.creationdate'];
  const t = c ? Date.parse(c) : NaN;
  if (Number.isFinite(t)) return t / 1000;
  const m = path.basename(file).match(/(\d{4})-(\d{2})-(\d{2})[ _]at[ _](\d{1,2})[.:](\d{2})[.:](\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000;
  const u = tags.creation_time ? Date.parse(tags.creation_time) : NaN;
  return Number.isFinite(u) ? u / 1000 : null;
}

/**
 * Syncs `file` to source `src` of the edit. Cached per file and source in Edit/analysis/.
 * Returns { src, start, confidence, peakRatio, method, duration, clock? } or { error }.
 */
export async function syncFile(P, edit, file, src, { force = false } = {}) {
  const s = edit.sources[src];
  const srcFile = P.abs(s.path);
  const st = fs.statSync(file);
  const key = await hashKey(JSON.stringify([file, st.size, srcFile, fs.statSync(srcFile).size, 's2']));
  const cache = path.join(P.analysis, `sync-${src}-${key}.json`);
  if (!force && fs.existsSync(cache)) return readJSON(cache);
  const [pa, pb] = await Promise.all([probe(srcFile), probe(file)]);
  const ca = wallClock(srcFile, pa.tags), cb = wallClock(file, pb.tags);
  const clock = ca != null && cb != null ? round3(cb - ca) : null;
  let r;
  if (pb.audio && pa.audio) {
    const [a, b] = await Promise.all([decodePCM(srcFile), decodePCM(file)]);
    const o = findOffset(a, b);
    r = { src, ...o, method: 'sound', duration: round3(pb.duration), clock };
  } else if (clock != null) {
    r = { src, start: clock, confidence: 0, peakRatio: 0, method: 'clock', duration: round3(pb.duration), clock };
  } else {
    r = { src, error: 'no sound and no start time to sync by' };
  }
  fs.mkdirSync(P.analysis, { recursive: true });
  writeJSON(cache, r);
  return r;
}

/** A sync result is trustworthy: a clear correlation peak, or sound and clock agreeing within 3 s. */
export function isGood(r) {
  if (!r || r.error) return false;
  if (r.method === 'clock') return false;
  const agrees = r.clock != null && Math.abs(r.clock - r.start) < 3;
  return (r.confidence >= 0.3 && r.peakRatio >= 1.3) || (agrees && r.confidence >= 0.15);
}
