// Turning a transcript into decisions: an energy envelope of the audio (to find where speech really starts and
// stops), phrases split at pauses, and flags that suggest bad takes (restarts, snaps, low confidence).
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, round3 } from './util.mjs';
import { audio16k, whisper } from './transcribe.mjs';
import { readWav16k } from './refalign.mjs';
import { detectSnaps } from './snaps.mjs';
import { refineWordBoundaries, ctcAlignWords, recoverTranscriptHoles } from './align.mjs';

const FRAME = 0.01; // 10 ms
/** Bump when phrases or flags change, so cached analyses are made again (3: attempt spans, click scoring, gap sound, rephrase hints). */
export const ANALYSIS_VERSION = 3;

/** dB per 10 ms frame of a 16 kHz mono s16 WAV. */
export function envelopeFromWav(wavFile) {
  const buf = fs.readFileSync(wavFile);
  // Find the "data" chunk.
  let off = 12, dataOff = -1, dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), len = buf.readUInt32LE(off + 4);
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(len, buf.length - dataOff); break; }
    off += 8 + len + (len & 1);
  }
  if (dataOff < 0) throw new Error(`no audio data in ${wavFile}`);
  const n = Math.floor(dataLen / 2), per = 160;
  const frames = Math.floor(n / per);
  const db = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let acc = 0;
    const base = dataOff + f * per * 2;
    for (let i = 0; i < per; i++) { const v = buf.readInt16LE(base + i * 2) / 32768; acc += v * v; }
    db[f] = 10 * Math.log10(acc / per + 1e-10);
  }
  return db;
}

function percentile(arr, p) {
  const a = Array.from(arr).sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.floor(p * a.length)))];
}

/** Speech mask from the envelope: above an adaptive threshold, small gaps closed, blips dropped. */
export function speechMask(db) {
  const floor = percentile(db, 0.1), loud = percentile(db, 0.95);
  const thr = floor + Math.max(9, (loud - floor) * 0.28);
  const m = new Uint8Array(db.length);
  for (let i = 0; i < db.length; i++) m[i] = db[i] > thr ? 1 : 0;
  // close gaps < 120 ms, then drop islands < 60 ms
  const fill = (val, maxLen) => {
    let i = 0;
    while (i < m.length) {
      if (m[i] === val) { i++; continue; }
      let j = i; while (j < m.length && m[j] !== val) j++;
      if (val === 1 && i > 0 && j < m.length && j - i < maxLen) for (let k = i; k < j; k++) m[k] = 1;
      i = j;
    }
  };
  fill(1, 12);
  let i = 0;
  while (i < m.length) {
    if (!m[i]) { i++; continue; }
    let j = i; while (j < m.length && m[j]) j++;
    if (j - i < 6) for (let k = i; k < j; k++) m[k] = 0;
    i = j;
  }
  return { mask: m, floor, threshold: thr, loud };
}

/** The quietest moment in [a, b] (seconds): where a cut is least audible. */
export function quietest(db, a, b) {
  let fa = Math.max(0, Math.floor(a / FRAME)), fb = Math.min(db.length - 1, Math.ceil(b / FRAME));
  if (fb <= fa) return (a + b) / 2;
  let best = fa, bestV = Infinity;
  for (let f = fa; f <= fb; f++) {
    // a little smoothing so a single quiet sample between syllables doesn't win
    const v = (db[f - 1] ?? db[f]) + db[f] * 2 + (db[f + 1] ?? db[f]);
    if (v < bestV) { bestV = v; best = f; }
  }
  return round3(best * FRAME + FRAME / 2);
}

/** Tighten a word span to where the mask says there is sound (Whisper stretches words into silence). */
function tighten(mask, s, e) {
  const fa = Math.max(0, Math.floor((s - 0.05) / FRAME)), fb = Math.min(mask.length - 1, Math.ceil((e + 0.05) / FRAME));
  let first = -1, last = -1;
  for (let f = fa; f <= fb; f++) if (mask[f]) { if (first < 0) first = f; last = f; }
  if (first < 0) return null;
  return [Math.max(s - 0.05, first * FRAME), Math.min(e + 0.05, (last + 1) * FRAME)];
}

const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
const STOPWORDS = new Set(['the', 'and', 'that', 'this', 'with', 'from', 'have', 'just', 'like', 'they', 'them', 'then', 'what', 'when', 'where', 'which', 'will', 'would', 'could', 'should', 'about', 'into', 'your', 'youre', 'thats', 'there', 'their', 'here', 'been', 'were', 'also', 'some', 'more', 'very', 'really', 'actually', 'basically', 'going', 'gonna', 'want', 'make', 'thing', 'things', 'know', 'think', 'yeah', 'okay']);
const contentWords = (ws) => ws.filter((w) => w.length >= 4 && !STOPWORDS.has(w));

/** How alike the openings of two phrases are (0..1): shared words among the first few. */
function openingOverlap(a, b, n = 5) {
  const x = a.slice(0, n), y = b.slice(0, n);
  if (x.length < 2 || y.length < 2) return 0;
  let same = 0;
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] === y[i]) same++;
  const setY = new Set(y);
  const shared = x.filter((w) => setY.has(w)).length;
  return Math.max(same / Math.min(x.length, y.length), 0.8 * shared / Math.max(x.length, y.length));
}

/** Content-word overlap (0..1) for spotting rephrased retakes whose openings don't match literally. */
function contentOverlap(a, b) {
  const ca = new Set(contentWords(a)), cb = new Set(contentWords(b));
  if (ca.size < 3 || cb.size < 3) return { ratio: 0, shared: 0 };
  let shared = 0;
  for (const w of ca) if (cb.has(w)) shared++;
  return { ratio: shared / Math.min(ca.size, cb.size), shared };
}

/** Speaking-level sound inside [a, b] outside any snap click (±60 ms). Returns null if quiet. */
export function gapSpeech(mask, a, b, snaps = []) {
  if (b - a < 0.4) return null;
  const fa = Math.max(0, Math.ceil((a + 0.06) / FRAME));
  const fb = Math.min(mask.length - 1, Math.floor((b - 0.06) / FRAME));
  if (fb <= fa) return null;
  let active = 0, first = -1, last = -1;
  for (let f = fa; f <= fb; f++) {
    if (!mask[f]) continue;
    const t = f * FRAME;
    if (snaps.some((x) => Math.abs(x.t - t) <= 0.06)) continue;
    active++;
    if (first < 0) first = f;
    last = f;
  }
  const activeSeconds = round3(active * FRAME);
  if (activeSeconds < 0.12) return null;
  return { from: round3(first * FRAME), to: round3((last + 1) * FRAME), activeSeconds };
}

/**
 * Phrases: words grouped until a pause of `splitGap` seconds (sound-based). Each phrase gets flags:
 *  - restart:  its opening repeats in one of the next phrases (a false start or a redo: usually the bad one)
 *  - snap:     a ✂ finger snap follows it (the speaker marked it as a mistake). A snap always ends a phrase,
 *              even when the speaker talks again right away (no pause to split at).
 *  - click:    a click follows it that may be a quick snap (or a mouse click during a demo)
 *  - unsure:   Whisper's confidence is low (mumbled, or not words at all)
 *  - short:    under 3 words and followed by a long pause (often "okay", "um", "yeah", "wait")
 */
export function phrases(transcript, db, { splitGap = 0.3, sentenceGap = 0.1, maxLen = 20, snaps: found = [] } = {}) {
  const { mask } = speechMask(db);
  const snaps = mergeSnaps(transcript.snaps || [], found, transcript.dismissedSnaps);
  // Refine word bounds with wider adaptive envelope alignment for words not already CTC-aligned.
  const refined = refineWordBoundaries(transcript.words, db, mask, FRAME);
  const ws = [];
  for (let i = 0; i < transcript.words.length; i++) {
    const w = transcript.words[i], r = refined[i];
    const t = w.aligned ? [w.s, w.e] : (tighten(mask, r.s, r.e) || [r.s, r.e]);
    ws.push({ ...w, s0: w.s, e0: w.e, s: round3(t[0]), e: round3(t[1]), silent: !w.aligned && !tighten(mask, r.s, r.e), n: norm(w.w) });
  }
  // Where a speaker restarts mid-flow ("so most people tell you to start so most people tell you to scratch"):
  // a 3-word run that comes again within the next 14 words starts a new phrase where the redo begins.
  const restartAt = new Set();
  const matched = new Map(); // i -> j for a repeated 3-word run
  for (let i = 0; i + 2 < ws.length; i++) {
    const g = ws[i].n + ' ' + ws[i + 1].n + ' ' + ws[i + 2].n;
    if (!ws[i].n || !ws[i + 1].n) continue;
    for (let j = i + 3; j + 2 < ws.length && j <= i + 14; j++) {
      if (ws[j].n + ' ' + ws[j + 1].n + ' ' + ws[j + 2].n === g) {
        matched.set(i, j);
        if (matched.get(i - 1) !== j - 1) restartAt.add(j); // only where the redo begins, not every word of it
        break;
      }
    }
  }
  const out = [];
  let cur = null;
  ws.forEach((w, i) => {
    const prev = ws[i - 1];
    const gap = prev ? w.s - prev.e : Infinity;
    const sentenceEnd = prev && /[.?!]["')\]]?$/.test(prev.w);
    const snapBefore = prev && snaps.some((x) => x.t > (prev.s + prev.e) / 2 && x.t <= (w.s + w.e) / 2);
    const split = !cur || gap >= splitGap || (sentenceEnd && gap >= sentenceGap) || restartAt.has(i) || snapBefore;
    if (!split) { cur.words.push(w); cur.end = Math.max(cur.end, w.e); return; }
    if (cur) out.push(cur);
    cur = { words: [w], start: w.s, end: w.e };
  });
  if (cur) out.push(cur);
  // Still too long (a run-on with no pauses): split at the biggest gap until every phrase fits.
  for (let k = 0; k < out.length; k++) {
    const p = out[k];
    if (p.end - p.start <= maxLen || p.words.length < 6) continue;
    let best = -1, bestScore = -Infinity;
    for (let i = 3; i < p.words.length - 3; i++) {
      const a0 = p.words[i].s - p.start, b0 = p.end - p.words[i].s;
      if (a0 < 4 || b0 < 4) continue;
      const mid = 1 - Math.abs(a0 - b0) / (p.end - p.start); // prefer the middle when gaps tie
      const score = (p.words[i].s0 - p.words[i - 1].e0) * 4 + (/[.?!]$/.test(p.words[i - 1].w) ? 0.6 : /,$/.test(p.words[i - 1].w) ? 0.3 : 0)
        + (/^(so|and|but|because|which|then|now|okay)$/.test(p.words[i].n) ? 0.2 : 0) + mid * 0.25;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) continue;
    const a = p.words.slice(0, best), b = p.words.slice(best);
    out.splice(k, 1, { words: a, start: a[0].s, end: Math.max(...a.map((w) => w.e)) }, { words: b, start: b[0].s, end: Math.max(...b.map((w) => w.e)) });
    k--;
  }
  out.forEach((p, i) => {
    p.id = i + 1;
    p.text = p.words.map((w) => w.w).join(' ');
    p.norm = p.words.map((w) => norm(w.w)).filter(Boolean);
    p.pauseBefore = i ? round3(p.start - out[i - 1].end) : round3(p.start);
    const probs = p.words.map((w) => w.p).filter((v) => v != null);
    p.confidence = probs.length ? Math.round((probs.reduce((a, b) => a + b, 0) / probs.length) * 100) / 100 : null;
    p.start = round3(p.start); p.end = round3(p.end);
  });
  out.forEach((p, i) => {
    const flags = [];
    // Up to 4 phrases ahead for literal opening restarts.
    let hasRestart = false;
    for (let j = i + 1; j < Math.min(out.length, i + 5); j++) {
      if (openingOverlap(p.norm, out[j].norm) >= 0.6) { flags.push(`restart:${out[j].id}`); hasRestart = true; break; }
    }
    const next = out[i + 1];
    // After the middle of its last word, up to the middle of the next phrase's first word.
    const lw = p.words[p.words.length - 1], nw = next?.words[0];
    const after = snaps.filter((x) => x.t > (lw.s + lw.e) / 2 && (!nw || x.t <= (nw.s + nw.e) / 2));
    if (after.some((x) => x.sure)) {
      flags.push('snap');
    } else if (after.length) {
      // Auto-classify a click: if words before it repeat right after it, it's almost certainly a quick snap.
      const beforeWords = [...(out[i - 1]?.norm || []).slice(-4), ...p.norm.slice(-6)];
      const afterWords = [...(out[i + 1]?.norm || []).slice(0, 8), ...(out[i + 2]?.norm || []).slice(0, 5)];
      const beforeSet = new Set(contentWords(beforeWords));
      const repeated = afterWords.filter((w) => beforeSet.has(w)).length;
      const openSim = next ? openingOverlap(p.norm, next.norm) : 0;
      flags.push(repeated >= 2 || openSim >= 0.45 ? 'click:retake' : 'click');
    }
    if (after.length) {
      p.snapAt = after[0].t;
      p.snaps = after.map((x) => ({ t: x.t, sure: !!x.sure }));
    }
    // Rephrased retake hint: if a later phrase (up to 6 ahead) shares ≥ 50% of content words (≥ 3 words) and
    // there's a snap or a pause ≥ 1.8 s in between, flag it so rephrased full-passage retakes stand out.
    if (!hasRestart) {
      for (let j = i + 1; j < Math.min(out.length, i + 7); j++) {
        const separated = after.length > 0 || out.slice(i + 1, j + 1).some((k) => k.pauseBefore >= 1.8);
        if (!separated) continue;
        const ov = contentOverlap(p.norm, out[j].norm);
        if (ov.shared >= 3 && ov.ratio >= 0.5) { flags.push(`rephrase:${out[j].id}`); break; }
      }
    }
    // Unexplained speaking-level sound in the pause before this phrase (catches untranscribed false starts/mumbles).
    if (i > 0) {
      const gs = gapSpeech(mask, out[i - 1].end, p.start, snaps);
      if (gs) { p.gapSound = gs; flags.push('gapSound'); }
    }
    if (p.confidence != null && p.confidence < 0.45) flags.push('unsure');
    if (p.norm.length < 3 && next && next.start - p.end > 0.8) flags.push('short');
    p.flags = flags;
  });
  // For every snap (or click:retake), trace back to where the failed attempt likely began so cuts.md shows the span.
  out.forEach((p, i) => {
    if (!p.flags.includes('snap') && !p.flags.includes('click:retake')) return;
    let startIdx = i;
    for (let k = i - 1; k >= Math.max(0, i - 5); k--) {
      const curP = out[k + 1], prevP = out[k];
      if (prevP.flags.includes('snap')) break;
      if (curP.pauseBefore >= 1.8) break;
      if (/[.?!]["')\]]?$/.test(prevP.text) && curP.pauseBefore >= 0.5) break;
      startIdx = k;
    }
    if (startIdx < i) p.attemptFrom = out[startIdx].id;
  });
  return out.map(({ norm: _n, ...p }) => ({ ...p, words: p.words.map(({ w, s, e, p: pr }) => ({ w, s, e, p: pr })) }));
}

/**
 * Snaps from the Record step (times: heard live or marked by hand, so sure) and from the audio ({ t, sure }), one
 * per 150 ms, sure ones winning. Ones the speaker removed in the Record step (`dismissed`, within 0.2 s) stay out.
 */
export function mergeSnaps(recorded, found, dismissed = []) {
  const gone = (t) => (dismissed || []).some((d) => Math.abs(d - t) < 0.2);
  const all = [...recorded.map((t) => ({ t: typeof t === 'number' ? t : t.time ?? t.t, sure: true })), ...found.map((x) => ({ t: x.t, sure: !!x.sure }))]
    .filter((x) => Number.isFinite(x.t) && !gone(x.t)).sort((a, b) => a.t - b.t);
  const out = [];
  for (const x of all) {
    const p = out[out.length - 1];
    if (p && x.t - p.t < 0.15) { p.sure = p.sure || x.sure; continue; }
    out.push({ ...x });
  }
  return out;
}

/** Edit/analysis/<src>.json: envelope stats + phrases. Cached; the envelope itself is kept as a binary file. */
export async function analyzeSource(P, src, source, transcript, { force = false, align = true, recoverHoles = true, log } = {}) {
  const out = path.join(P.analysis, `${src}.json`), envFile = path.join(P.analysis, `${src}.env.f32`);
  const trFile = path.join(P.transcripts, `${src}.json`);
  if (!force && fs.existsSync(out) && fs.existsSync(envFile)) {
    const cached = readJSON(out);
    const newerTranscript = fs.existsSync(trFile) && fs.statSync(trFile).mtimeMs > fs.statSync(out).mtimeMs;
    if (cached.version === ANALYSIS_VERSION && !newerTranscript) return { ...cached, db: loadEnvelope(P, src) };
  }
  const wav = await audio16k(P, src, P.abs(source.path));
  const db = envelopeFromWav(wav);
  fs.mkdirSync(P.analysis, { recursive: true });
  fs.writeFileSync(envFile, Buffer.from(db.buffer));
  const sm = speechMask(db);
  let speech = 0; for (const v of sm.mask) speech += v;
  const found = detectSnaps(readWav16k(wav)).map(({ t, sure }) => ({ t, sure }));
  const snaps = mergeSnaps(transcript.snaps || [], found, transcript.dismissedSnaps);
  let tr = transcript;
  let recoveredCount = 0;
  if (recoverHoles && !tr.holesRecovered && tr.words?.length) {
    const hr = await recoverTranscriptHoles(wav, tr.words, sm.mask, source.duration, snaps, {
      workDir: P.work, src, language: tr.language || undefined, whisperFn: whisper, log,
    });
    recoveredCount = hr.recovered;
    if (recoveredCount > 0) {
      tr = { ...tr, words: hr.words, holesRecovered: true };
      if (fs.existsSync(trFile)) writeJSON(trFile, tr);
    }
  }
  let alignInfo = { words: tr.words, alignedCount: 0, model: null };
  if (align && tr.words?.length) {
    alignInfo = await ctcAlignWords(wav, tr.words, {
      language: tr.language || 'en',
      cacheFile: path.join(P.analysis, `${src}.ctc.json`),
      force,
      log,
    });
    if (alignInfo.alignedCount > 0) tr = { ...tr, words: alignInfo.words };
  }
  const ph = phrases(tr, db, { snaps });
  const res = {
    version: ANALYSIS_VERSION, src, frame: FRAME, floorDb: round3(sm.floor), thresholdDb: round3(sm.threshold),
    speechSeconds: round3(speech * FRAME), alignedWords: alignInfo.alignedCount, alignModel: alignInfo.model,
    recoveredWords: recoveredCount, snaps, phrases: ph,
  };
  writeJSON(out, res);
  return { ...res, db };
}

export function loadEnvelope(P, src) {
  const b = fs.readFileSync(path.join(P.analysis, `${src}.env.f32`));
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}
