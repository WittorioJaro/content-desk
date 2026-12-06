// Ground truth for the A-roll cut: which parts of the sources a finished video (an old manual edit, exported
// with music, EQ and loudness changes) actually kept. The reference's audio is matched back onto the sources:
// spectral-shape features per 10 ms frame, windows matched with continuity tracking, boundaries refined per frame.
//
//   alignReference(refPcm, { A1: pcm, A2: pcm }) -> { segments: [{ src, in, out, refStart, refEnd, score }], ... }
//
// Retakes say the same words twice, so text can't tell them apart; the sound of each take can.
import fs from 'node:fs';

const SR = 16000, HOP = 160, WIN = 512, FRAME = HOP / SR;
const NB = 40, FLO = 150, FHI = 6000;

/** Samples of a 16 kHz mono s16 WAV as floats. */
export function readWav16k(file) {
  const buf = fs.readFileSync(file);
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), len = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      const n = Math.floor(Math.min(len, buf.length - off - 8) / 2), out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(off + 8 + i * 2) / 32768;
      return out;
    }
    off += 8 + len + (len & 1);
  }
  throw new Error(`no audio data in ${file}`);
}

function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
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
}

/**
 * Unit-length spectral-shape vectors per frame (NB log bands, each band's long-term mean and each frame's mean
 * removed, so EQ and loudness don't matter). Quiet frames are all zeros: silence matches nothing.
 */
export function features(pcm) {
  const frames = Math.max(0, Math.floor((pcm.length - WIN) / HOP) + 1);
  const hann = new Float32Array(WIN).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)));
  const edges = [];
  for (let b = 0; b <= NB; b++) edges.push(Math.round((FLO * Math.pow(FHI / FLO, b / NB)) / (SR / WIN)));
  const F = new Float32Array(frames * NB), energy = new Float32Array(frames);
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  for (let f = 0; f < frames; f++) {
    const base = f * HOP;
    for (let i = 0; i < WIN; i++) { re[i] = pcm[base + i] * hann[i]; im[i] = 0; }
    fftInPlace(re, im);
    let tot = 0;
    for (let b = 0; b < NB; b++) {
      let p = 0;
      for (let k = edges[b]; k < Math.max(edges[b] + 1, edges[b + 1]); k++) p += re[k] * re[k] + im[k] * im[k];
      tot += p;
      F[f * NB + b] = Math.log10(p + 1e-9);
    }
    energy[f] = 10 * Math.log10(tot + 1e-12);
  }
  const sorted = Array.from(energy).sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? -120;
  const floor = pct(0.1), loud = pct(0.97);
  const thr = floor + Math.max(10, (loud - floor) * 0.3);
  const active = energy.map((e) => (e > thr ? 1 : 0));
  // band means over active frames (removes EQ)
  const mean = new Float64Array(NB);
  let na = 0;
  for (let f = 0; f < frames; f++) if (active[f]) { na++; for (let b = 0; b < NB; b++) mean[b] += F[f * NB + b]; }
  for (let b = 0; b < NB; b++) mean[b] /= Math.max(1, na);
  for (let f = 0; f < frames; f++) {
    const o = f * NB;
    if (!active[f]) { F.fill(0, o, o + NB); continue; }
    let m = 0;
    for (let b = 0; b < NB; b++) { F[o + b] -= mean[b]; m += F[o + b]; }
    m /= NB;
    let n2 = 0;
    for (let b = 0; b < NB; b++) { F[o + b] -= m; n2 += F[o + b] * F[o + b]; }
    const inv = n2 > 0 ? 1 / Math.sqrt(n2) : 0;
    for (let b = 0; b < NB; b++) F[o + b] *= inv;
  }
  return { F, frames, active };
}

/** Mean frame similarity of R[i..i+w) and S[j..j+w), counting only frames where the reference has sound. */
function winSim(R, S, i, j, w, step = 1) {
  let acc = 0, n = 0;
  for (let k = 0; k < w; k += step) {
    const a = (i + k) * NB, b = (j + k) * NB;
    let d = 0, ra = 0;
    for (let x = 0; x < NB; x++) { d += R[a + x] * S[b + x]; ra += R[a + x] * R[a + x]; }
    if (ra > 0) { acc += d; n++; }
  }
  return n >= (w / step) * 0.35 ? acc / n : -1;
}

const frameSim = (R, S, i, j) => { let d = 0; const a = i * NB, b = j * NB; for (let x = 0; x < NB; x++) d += R[a + x] * S[b + x]; return d; };

/**
 * Matches the reference onto the sources. Returns ranges of the sources the reference plays, in reference order.
 * `sources` is { id: Float32Array pcm }.
 */
export function alignReference(refPcm, sources, { log, win = 60, hop = 20, minScore = 0.42 } = {}) {
  const ref = features(refPcm);
  // All sources in one feature array, separated by silence so no window spans two.
  const ids = Object.keys(sources), parts = [], starts = {};
  let total = 0;
  for (const id of ids) { const f = features(sources[id]); parts.push(f); starts[id] = total + win; total += win + f.frames; }
  total += win;
  const S = new Float32Array(total * NB);
  ids.forEach((id, k) => S.set(parts[k].F, starts[id] * NB));
  const R = ref.F, nR = ref.frames, nS = total;
  const where = (j) => { let best = null; for (const id of ids) if (j >= starts[id]) best = id; return best; };

  const full = (i) => {
    // coarse: every 2nd offset, every 3rd frame; then refine the best few
    const cands = [];
    for (let j = 0; j + win < nS; j += 2) {
      const s = winSim(R, S, i, j, win, 3);
      if (s < minScore * 0.8) continue;
      cands.push([s, j]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    let best = -1, bj = -1, second = -1;
    const top = cands.slice(0, 12);
    const refined = [];
    for (const [, j0] of top) {
      for (let j = Math.max(0, j0 - 2); j <= Math.min(nS - win - 1, j0 + 2); j++) refined.push([winSim(R, S, i, j, win), j]);
    }
    refined.sort((a, b) => b[0] - a[0]);
    if (refined.length) { [best, bj] = refined[0]; second = (refined.find(([, j]) => Math.abs(j - bj) > 15) || [-1])[0]; }
    return { score: best, j: bj, second };
  };

  const wins = [];
  let prev = null, searches = 0;
  for (let i = 0; i + win <= nR; i += hop) {
    let act = 0;
    for (let k = 0; k < win; k++) act += ref.active[i + k];
    if (act < win * 0.35) { prev = null; continue; }
    let m = null;
    if (prev) {
      const pj = prev.j + (i - prev.i);
      let bs = -1, bj = -1;
      for (let j = pj - 3; j <= pj + 3; j++) { if (j < 0 || j + win >= nS) continue; const s = winSim(R, S, i, j, win); if (s > bs) { bs = s; bj = j; } }
      if (bs >= Math.max(minScore, prev.score * 0.7)) m = { i, j: bj, score: bs, tracked: true };
    }
    if (!m) {
      searches++;
      const r = full(i);
      if (r.score >= minScore && r.score - Math.max(0, r.second) >= 0.06) m = { i, j: r.j, score: r.score, tracked: false };
    }
    if (m) wins.push(m);
    prev = m;
  }
  log?.(`matched ${wins.length} windows (${searches} full searches)`);

  // Runs of windows with a steady offset -> segments in reference frames [a, b) with offset d (source = ref + d).
  const segs = [];
  for (const w of wins) {
    const d = w.j - w.i, s = segs[segs.length - 1];
    if (s && Math.abs(s.d - d) <= 2 && w.i - s.lastI <= hop * 3) { s.b = w.i + win; s.lastI = w.i; s.scores.push(w.score); s.d = d; continue; }
    segs.push({ a: w.i, b: w.i + win, d, lastI: w.i, scores: [w.score] });
  }
  // A lone window is weak evidence unless it's a strong match.
  const kept = segs.filter((s) => s.scores.length >= 2 || s.scores[0] >= 0.6);

  // Refine each boundary between neighbours frame by frame: where the reference stops following one and starts the other.
  const smooth = (arr, r = 3) => arr.map((_, i) => { let a = 0, n = 0; for (let k = -r; k <= r; k++) if (arr[i + k] != null) { a += arr[i + k]; n++; } return a / n; });
  for (let k = 1; k < kept.length; k++) {
    const A = kept[k - 1], B = kept[k];
    const lo = Math.max(A.a, Math.min(A.b, B.a) - win), hi = Math.min(B.b, Math.max(A.b, B.a) + win);
    if (hi <= lo) continue;
    const fa = [], fb = [];
    for (let f = lo; f < hi; f++) {
      fa.push(f + A.d >= 0 && f + A.d < nS ? frameSim(R, S, f, f + A.d) : 0);
      fb.push(f + B.d >= 0 && f + B.d < nS ? frameSim(R, S, f, f + B.d) : 0);
    }
    const sa = smooth(fa), sb = smooth(fb);
    let best = lo, bestV = -Infinity, accA = 0;
    const totB = sb.reduce((x, y) => x + y, 0);
    let accB = totB;
    for (let s = lo; s <= hi; s++) {
      const v = accA + accB;
      if (v > bestV) { bestV = v; best = s; }
      if (s < hi) { accA += sa[s - lo]; accB -= sb[s - lo]; }
    }
    A.b = best; B.a = best;
  }
  // Extend the outer edges of each segment while the reference still follows it (words at the start of a match).
  for (const s of kept) {
    for (let f = s.a - 1; f >= 0 && s.a - f < win; f--) {
      let v = 0, n = 0; for (let k = 0; k < 5; k++) if (f - k >= 0 && f - k + s.d >= 0) { v += frameSim(R, S, f - k, f - k + s.d); n++; }
      if (!(v / Math.max(1, n) > 0.35) || kept.some((o) => o !== s && f >= o.a && f < o.b)) break;
      s.a = f;
    }
    for (let f = s.b; f < nR && f - s.b < win; f++) {
      let v = 0, n = 0; for (let k = 0; k < 5; k++) if (f + k < nR && f + k + s.d < nS) { v += frameSim(R, S, f + k, f + k + s.d); n++; }
      if (!(v / Math.max(1, n) > 0.35) || kept.some((o) => o !== s && f >= o.a && f < o.b)) break;
      s.b = f + 1;
    }
  }
  const r3 = (x) => Math.round(x * 1000) / 1000;
  // A finished video can hold the same voice recorded elsewhere (a voice-over, another take): it half-matches the
  // takes (0.45-0.7) where real matches score 0.8-0.98. Keep only segments near this reference's typical match.
  const mean = (s) => s.scores.reduce((x, y) => x + y, 0) / s.scores.length;
  const byScore = kept.map((s) => [mean(s), s.b - s.a]).sort((x, y) => x[0] - y[0]);
  const totLen = byScore.reduce((x, y) => x + y[1], 0);
  let acc = 0, typical = 1;
  for (const [sc, len] of byScore) { acc += len; if (acc >= totLen * 0.8) { typical = sc; break; } }
  const floor = Math.max(0.62, typical - 0.2);
  const segments = kept.filter((s) => s.b - s.a >= 10 && mean(s) >= floor).map((s) => {
    const src = where(s.a + s.d);
    return { src, in: r3((s.a + s.d - starts[src]) * FRAME), out: r3((s.b + s.d - starts[src]) * FRAME), refStart: r3(s.a * FRAME), refEnd: r3(s.b * FRAME), score: r3(s.scores.reduce((x, y) => x + y, 0) / s.scores.length) };
  });
  const refSpeech = ref.active.reduce((x, y) => x + y, 0);
  let covered = 0;
  for (const s of segments) for (let f = Math.round(s.refStart / FRAME); f < Math.round(s.refEnd / FRAME); f++) covered += ref.active[f] || 0;
  return { segments, typicalScore: r3(typical), scoreFloor: r3(floor), refDuration: r3(refPcm.length / SR), refSpeechSeconds: r3(refSpeech * FRAME), matchedSpeechSeconds: r3(covered * FRAME) };
}
