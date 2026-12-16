// Forced acoustic word alignment (wav2vec2 CTC via torchaudio MMS_FA + pure-JS adaptive energy refinement),
// spoken-number expansion (so digits like "$7.63" or "70" align cleanly instead of collapsing to 50 ms),
// and transcript hole recovery (re-transcribing speaking-level audio hidden inside ASR pause gaps).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EDITOR_ROOT } from './config.mjs';
import { FFMPEG, must, which, readJSON, writeJSON, round3 } from './util.mjs';
import { readWav16k } from './refalign.mjs';

const CTC_SCRIPT = path.join(EDITOR_ROOT, 'native', 'ctc_align.py');

// ---- spoken-number expansion (adapted from Scarlet's ctcAlign.ts) -----------------------------------------

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function intToWords(n) {
  n = Math.floor(Math.abs(n));
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '');
  if (n < 1000) return ONES[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + intToWords(n % 100) : '');
  if (n < 1_000_000) return intToWords(Math.floor(n / 1000)) + ' thousand' + (n % 1000 ? ' ' + intToWords(n % 1000) : '');
  if (n < 1_000_000_000) return intToWords(Math.floor(n / 1_000_000)) + ' million' + (n % 1_000_000 ? ' ' + intToWords(n % 1_000_000) : '');
  return String(n);
}

/**
 * Expands a token containing digits (e.g. "70", "$7.63", "€9", "5.5", "100%", "2026") into spoken-word
 * variants so CTC forced aligners don't collapse numeric words into tiny bursts.
 */
export function expandSpokenNumber(token) {
  const raw = String(token || '').trim().replace(/^[,.;:!?("']+|[,.;:!?)"']+$/g, '');
  if (!/\d/.test(raw)) return [raw];
  const out = new Set();
  const curMap = { '$': 'dollars', '€': 'euros', '£': 'pounds' };
  const curMatch = raw.match(/^([$€£])([\d,]+(?:\.(\d+))?)$/);
  if (curMatch) {
    const [, sym, numStr, dec] = curMatch;
    const whole = Number(numStr.replace(/,/g, '').split('.')[0]);
    const unit = whole === 1 ? curMap[sym].replace(/s$/, '') : curMap[sym];
    if (dec) {
      const dNum = Number(dec);
      out.add(`${intToWords(whole)} ${intToWords(dNum)}`);
      out.add(`${intToWords(whole)} ${unit} and ${intToWords(dNum)} cents`);
      out.add(`${intToWords(whole)} point ${dec.split('').map((d) => ONES[Number(d)]).join(' ')}`);
    } else {
      out.add(`${intToWords(whole)} ${unit}`);
      out.add(intToWords(whole));
    }
    return [...out];
  }
  const pctMatch = raw.match(/^([\d,]+(?:\.(\d+))?)%$/);
  if (pctMatch) {
    const whole = Number(pctMatch[1].replace(/,/g, '').split('.')[0]);
    const dec = pctMatch[2];
    if (dec) out.add(`${intToWords(whole)} point ${dec.split('').map((d) => ONES[Number(d)]).join(' ')} percent`);
    else out.add(`${intToWords(whole)} percent`);
    return [...out];
  }
  const decMatch = raw.match(/^([\d,]+)\.(\d+)$/);
  if (decMatch) {
    const whole = Number(decMatch[1].replace(/,/g, ''));
    const dec = decMatch[2];
    out.add(`${intToWords(whole)} point ${dec.split('').map((d) => ONES[Number(d)]).join(' ')}`);
    if (dec.length <= 2) out.add(`${intToWords(whole)} ${intToWords(Number(dec))}`);
    return [...out];
  }
  const intMatch = raw.match(/^([\d,]+)$/);
  if (intMatch) {
    const n = Number(intMatch[1].replace(/,/g, ''));
    if (n >= 1900 && n <= 2099) {
      const hi = Math.floor(n / 100), lo = n % 100;
      if (lo === 0) out.add(`${intToWords(hi)} hundred`);
      else if (lo < 10) out.add(`${intToWords(hi)} oh ${ONES[lo]}`);
      else out.add(`${intToWords(hi)} ${intToWords(lo)}`);
    }
    out.add(intToWords(n));
    return [...out];
  }
  // Ordinal like "1st", "2nd", "3rd", "4th" or mixed like "v3"
  const digits = raw.replace(/\d+/g, (m) => ` ${intToWords(Number(m))} `).replace(/\s+/g, ' ').trim();
  if (digits) out.add(digits);
  return out.size ? [...out] : [raw];
}

// ---- pure-JS adaptive acoustic word-boundary refinement ---------------------------------------------------

/**
 * Tightens ASR word boundaries against the 10 ms dB envelope and speech mask (up to ±180 ms, constrained so
 * adjacent words never invert or steal each other's audio). Fixes Whisper's habit of stretching words across
 * following silences or lagging 80–120 ms behind a phrase onset.
 */
export function refineWordBoundaries(words, db, mask, frame = 0.01) {
  if (!words?.length || !db?.length || !mask?.length) return words || [];
  const out = words.map((w) => ({ ...w }));
  const n = out.length;
  for (let i = 0; i < n; i++) {
    const w = out[i], prev = out[i - 1], next = out[i + 1];
    // Search window bounded by neighbor midpoints so we never cross into an adjacent word.
    const minS = prev ? Math.max(prev.e - 0.01, (prev.s + prev.e) / 2) : 0;
    const maxE = next ? Math.min(next.s + 0.01, (next.s + next.e) / 2) : db.length * frame;
    const winLo = Math.max(minS, w.s - 0.16);
    const winHi = Math.min(maxE, w.e + 0.16);
    const fa = Math.max(0, Math.floor(winLo / frame));
    const fb = Math.min(mask.length - 1, Math.ceil(winHi / frame));
    let first = -1, last = -1;
    // Prefer active frames inside the original span first; expand outward only at phrase edges (large pause).
    const origFa = Math.max(0, Math.floor((w.s - 0.05) / frame));
    const origFb = Math.min(mask.length - 1, Math.ceil((w.e + 0.05) / frame));
    for (let f = origFa; f <= origFb; f++) {
      if (mask[f]) { if (first < 0) first = f; last = f; }
    }
    if (first < 0) {
      for (let f = fa; f <= fb; f++) {
        if (mask[f]) { if (first < 0) first = f; last = f; }
      }
    } else {
      // If word sits after a pause (>= 0.25s) and sound starts slightly earlier in [fa, origFa], pull start back.
      if (!prev || w.s - prev.e >= 0.25) {
        let f = first;
        while (f > fa && mask[f - 1]) f--;
        first = f;
      }
      // If word sits before a pause (>= 0.25s) and sound trails slightly past origFb (e.g. trailing "s"), extend end.
      if (!next || next.s - w.e >= 0.25) {
        let f = last;
        while (f < fb && mask[f + 1]) f++;
        last = f;
      }
    }
    if (first >= 0 && last >= first) {
      const ns = round3(Math.max(minS, first * frame));
      const ne = round3(Math.min(maxE, (last + 1) * frame));
      if (ne > ns + 0.015) { w.s = ns; w.e = ne; }
    }
  }
  return out;
}

// ---- wav2vec2 CTC forced alignment (torchaudio via uv) ----------------------------------------------------

function runUvPython(script, stdinJson, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const uv = which('uv');
    if (!uv) return resolve({ ok: false, reason: 'uv not installed' });
    const p = spawn(uv, ['run', '--quiet', '--with', 'torch', '--with', 'torchaudio', '--with', 'numpy', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, UV_HTTP_TIMEOUT: '120' },
    });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve({ ok: false, reason: 'timeout' }); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, reason: e.message }); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve({ ok: false, reason: err.trim().split('\n').slice(-4).join(' ') });
      try { resolve({ ok: true, data: JSON.parse(out) }); } catch (e) { resolve({ ok: false, reason: e.message }); }
    });
    p.stdin.on('error', () => {});
    p.stdin.end(JSON.stringify(stdinJson));
  });
}

/**
 * Runs wav2vec2 CTC forced alignment when enabled and available (cached per source in Edit/analysis/<src>.ctc.json).
 * Falls back gracefully without failing the pipeline if PyTorch/torchaudio isn't available offline.
 */
export async function ctcAlignWords(wavFile, words, { language = 'en', cacheFile = null, force = false, enabled = process.env.CDEDIT_CTC_ALIGN !== '0', log } = {}) {
  if (!enabled || !words?.length || !fs.existsSync(CTC_SCRIPT)) return { words, alignedCount: 0, model: null };
  if (cacheFile && !force && fs.existsSync(cacheFile)) {
    try {
      const c = readJSON(cacheFile);
      if (c.wordCount === words.length && c.words?.length === words.length) return c;
    } catch {}
  }
  log?.(`aligning ${words.length} words with wav2vec2 CTC`);
  const payload = {
    wav: wavFile,
    language,
    words: words.map((w) => ({ w: w.w, s: w.s, e: w.e, variants: expandSpokenNumber(w.w) })),
  };
  const r = await runUvPython(CTC_SCRIPT, payload);
  if (!r.ok || !Array.isArray(r.data?.words) || r.data.words.length !== words.length) {
    log?.(`ctc alignment skipped (${r.reason || 'unavailable'}); using acoustic envelope alignment`);
    return { words, alignedCount: 0, model: null };
  }
  let alignedCount = 0;
  const merged = words.map((w, i) => {
    const a = r.data.words[i];
    if (a?.aligned) {
      alignedCount++;
      return { ...w, s: a.s, e: a.e, ctcScore: a.score, aligned: true };
    }
    return w;
  });
  const res = { model: r.data.model, wordCount: words.length, alignedCount, words: merged };
  if (cacheFile) writeJSON(cacheFile, res);
  return res;
}

// ---- transcript hole recovery (adapted from Scarlet's transcriptHoles.ts) ---------------------------------

/** Writes a 16 kHz mono s16le WAV buffer from Float32Array samples. */
export function writeWav16k(file, samples) {
  const dataLen = samples.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
}

/**
 * Finds gaps >= `minGap` seconds between transcribed words (and leading/trailing margins) that contain at least
 * `minSpeech` seconds of above-threshold sound (outside ±60 ms of any snap).
 */
export function findTranscriptHoles(words, mask, duration, snaps = [], { frame = 0.01, minGap = 0.8, minSpeech = 0.22 } = {}) {
  const gaps = [];
  if (!words?.length) {
    if (duration >= minGap) gaps.push([0, duration]);
  } else {
    if (words[0].s >= minGap) gaps.push([0, words[0].s]);
    for (let i = 1; i < words.length; i++) {
      if (words[i].s - words[i - 1].e >= minGap) gaps.push([words[i - 1].e, words[i].s]);
    }
    if (duration - words[words.length - 1].e >= minGap) gaps.push([words[words.length - 1].e, duration]);
  }
  const holes = [];
  for (const [a, b] of gaps) {
    const fa = Math.max(0, Math.ceil((a + 0.06) / frame));
    const fb = Math.min(mask.length - 1, Math.floor((b - 0.06) / frame));
    let active = 0, first = -1, last = -1;
    for (let f = fa; f <= fb; f++) {
      if (!mask[f]) continue;
      const t = f * frame;
      if (snaps.some((x) => Math.abs(x.t - t) <= 0.06)) continue;
      active++;
      if (first < 0) first = f;
      last = f;
    }
    if (active * frame >= minSpeech) {
      holes.push({
        gapStart: round3(a),
        gapEnd: round3(b),
        from: round3(Math.max(a, first * frame - 0.12)),
        to: round3(Math.min(b, (last + 1) * frame + 0.12)),
        activeSeconds: round3(active * frame),
      });
    }
  }
  return holes;
}

/**
 * Re-transcribes all detected transcript holes in a single batched Whisper call (< 2 s) and splices recovered
 * words back into `words` in chronological order, marked with `recovered: true`.
 */
export async function recoverTranscriptHoles(wavFile, words, mask, duration, snaps, { workDir, src = 'A1', language, whisperFn, log } = {}) {
  const holes = findTranscriptHoles(words, mask, duration, snaps);
  if (!holes.length || !whisperFn || !which('mlx_whisper')) return { words, holes, recovered: 0 };
  const pcm = readWav16k(wavFile);
  const SR = 16000, PAD_SIL = Math.round(0.6 * SR);
  const segments = [];
  let totalSamples = PAD_SIL;
  for (const h of holes) {
    const s0 = Math.max(0, Math.floor(h.from * SR));
    const s1 = Math.min(pcm.length, Math.ceil(h.to * SR));
    if (s1 - s0 < SR * 0.2) continue;
    segments.push({ hole: h, s0, s1, concatStart: totalSamples / SR, dur: (s1 - s0) / SR });
    totalSamples += (s1 - s0) + PAD_SIL;
  }
  if (!segments.length) return { words, holes, recovered: 0 };
  const outPcm = new Float32Array(totalSamples);
  for (const seg of segments) {
    const dst = Math.round(seg.concatStart * SR);
    outPcm.set(pcm.subarray(seg.s0, seg.s1), dst);
  }
  fs.mkdirSync(workDir, { recursive: true });
  const holeWav = path.join(workDir, `${src}_holes_16k.wav`);
  writeWav16k(holeWav, outPcm);
  log?.(`${src}: checking ${segments.length} transcript hole${segments.length > 1 ? 's' : ''} with Whisper`);
  let j;
  try {
    j = await whisperFn(holeWav, { language, log: () => {} });
  } catch {
    return { words, holes, recovered: 0 };
  }
  const recoveredWords = [];
  for (const seg of j?.segments || []) {
    for (const w of seg.words || []) {
      const txt = String(w.word || '').trim();
      if (!txt) continue;
      if (w.probability != null && w.probability < 0.25) continue;
      const mid = (w.start + w.end) / 2;
      const match = segments.find((s) => mid >= s.concatStart - 0.05 && mid <= s.concatStart + s.dur + 0.05);
      if (!match) continue;
      const srcS = round3(Math.max(match.hole.gapStart + 0.01, match.hole.from + (w.start - match.concatStart)));
      const srcE = round3(Math.min(match.hole.gapEnd - 0.01, match.hole.from + (w.end - match.concatStart)));
      if (srcE <= srcS + 0.02) continue;
      recoveredWords.push({ w: txt, s: srcS, e: srcE, p: w.probability != null ? Math.round(w.probability * 100) / 100 : null, recovered: true });
    }
  }
  if (!recoveredWords.length) return { words, holes, recovered: 0 };
  const merged = [...words, ...recoveredWords].sort((a, b) => a.s - b.s);
  return { words: merged, holes, recovered: recoveredWords.length };
}
