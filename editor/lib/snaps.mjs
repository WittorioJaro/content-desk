// Finger snaps in a take, found offline from the whole recording (16 kHz mono PCM).
//
// The speaker snaps right after a mistake to mark it. The Record step's live detector wants quiet around a snap
// (20-150 ms before, 40-100 ms after), so a quick "word, snap, word" slips through, and takes transcribed by
// Whisper have no snaps at all. This looks at the snap itself instead: a click whose energy is almost all above
// 2 kHz, rising within ~5 ms and gone within ~30 ms, much louder in that band than the speech around it.
// Speech that resumes right after doesn't hide it: sibilants rise slowly, plosives are quieter and low.

const SR = 16000, BLK = 40; // 2.5 ms blocks

function biquadHP(x, fc) {
  const w0 = (2 * Math.PI * fc) / SR, q = Math.SQRT1_2, al = Math.sin(w0) / (2 * q), cw = Math.cos(w0), a0 = 1 + al;
  const b0 = (1 + cw) / 2 / a0, b1 = -(1 + cw) / a0, b2 = b0, a1 = (-2 * cw) / a0, a2 = (1 - al) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

const db = (p) => 10 * Math.log10(p + 1e-12);

/** Per-block dB of the high band (> 2.5 kHz) and of the low band (< 1 kHz-ish: full minus high). */
export function blocks(pcm) {
  const hp = biquadHP(biquadHP(pcm, 2500), 2500);
  const n = Math.floor(pcm.length / BLK), H = new Float32Array(n), Fu = new Float32Array(n), Pk = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let h = 0, f = 0, pk = 0;
    for (let i = b * BLK; i < (b + 1) * BLK; i++) { h += hp[i] * hp[i]; f += pcm[i] * pcm[i]; pk = Math.max(pk, Math.abs(hp[i])); }
    H[b] = db(h / BLK); Fu[b] = db(f / BLK); Pk[b] = 20 * Math.log10(pk + 1e-9);
  }
  return { H, F: Fu, P: Pk, n };
}

function percentile(arr, p) {
  const a = Float32Array.from(arr).sort();
  return a[Math.min(a.length - 1, Math.max(0, Math.floor(p * a.length)))];
}

/**
 * Local windowed reference level (99.5th percentile of the high band over active blocks within ±22.5 s,
 * evaluated every 5 s and linearly interpolated). Keeps snap sensitivity consistent across long takes with
 * varying room tone or quiet stretches while staying identical to the global percentile on short takes.
 */
function localLoudHigh(H, F) {
  const n = H.length;
  const globalLoud = percentile(H, 0.995);
  const stride = Math.round(5 / (BLK / SR)); // 5 s = 2000 blocks
  const halfWin = Math.round(22.5 / (BLK / SR)); // ±22.5 s = 45 s window
  if (n <= halfWin * 2) return () => globalLoud;
  const floorF = percentile(F, 0.15);
  const activeThr = floorF + 8;
  const anchors = [];
  for (let c = 0; c < n; c += stride) {
    const a = Math.max(0, c - halfWin), b = Math.min(n, c + halfWin);
    const act = [];
    for (let i = a; i < b; i++) if (F[i] > activeThr) act.push(H[i]);
    // Need ≥ 4 s of active speech in the window, else blend back to globalLoud.
    let val = globalLoud;
    if (act.length >= 1600) {
      act.sort((x, y) => x - y);
      const p99 = act[Math.min(act.length - 1, Math.floor(0.992 * act.length))];
      // Guard against a cluster of claps/snaps pulling the reference way above speech sibilants.
      val = Math.min(p99, globalLoud + 4);
    }
    anchors.push({ c, val });
  }
  return (b) => {
    const idx = Math.floor(b / stride);
    if (idx <= 0) return anchors[0].val;
    if (idx >= anchors.length - 1) return anchors[anchors.length - 1].val;
    const a0 = anchors[idx], a1 = anchors[idx + 1];
    const k = (b - a0.c) / Math.max(1, a1.c - a0.c);
    return a0.val + (a1.val - a0.val) * k;
  };
}

/**
 * Snaps: [{ t, sure, strength, rise, decay, bright, conc, peak }] sorted by time. `sure` = a finger snap (a very
 * sharp click with some body below 2.5 kHz); the others are clicks that may be a quick snap or a mouse/keyboard
 * click during a demo. Measured on four of the speaker's takes against their own finished edits: 80-90% of all of
 * them sat in parts the edit cut, and nearly every one the edit kept was a bright click (bright > -1 dB).
 * `all` lists every candidate with its measures (for tuning).
 */
export function detectSnaps(pcm, { minStrength = -3, all = false } = {}) {
  const { H, F, P, n } = blocks(pcm);
  const loudAt = localLoudHigh(H, F);
  const out = [];
  for (let b = 8; b < n - 16; b++) {
    const h = H[b];
    const loudHigh = loudAt(b);
    if (h < loudHigh - 12) continue;
    // local max over ±10 ms
    let isMax = true;
    for (let k = -4; k <= 4; k++) if (k && H[b + k] > h) { isMax = false; break; }
    if (!isMax) continue;
    // sharp onset: 5-10 ms before is much quieter in the high band
    const before = Math.max(H[b - 3], H[b - 4]);
    const rise = h - before;
    // fast decay: 20-35 ms later the high band has dropped a lot (speech may already be back, but quieter there)
    let after = -200; for (let k = 8; k <= 14; k++) after = Math.max(after, H[b + k]);
    const decay = h - after;
    // bright: the click is mostly high band (a plosive or a bump carries its energy low)
    const bright = h - F[b];
    // narrow: energy concentrated in one or two blocks (crest across ±7.5 ms)
    let sum = 0; for (let k = -3; k <= 3; k++) sum += Math.pow(10, H[b + k] / 10);
    const conc = h - db(sum);
    const strength = h - loudHigh;
    const ok = rise >= 12 && decay >= 10 && bright >= -6 && conc >= -4 && strength >= minStrength;
    const sure = ok && rise >= 25 && bright <= -1;
    if (ok || all) out.push({ t: Math.round(((b + 0.5) * BLK / SR) * 1000) / 1000, sure, strength: +strength.toFixed(1), rise: +rise.toFixed(1), decay: +decay.toFixed(1), bright: +bright.toFixed(1), conc: +conc.toFixed(1), peak: +P[b].toFixed(1), ok });
  }
  // one snap per 150 ms (keep the strongest)
  const res = [];
  for (const c of out) {
    const p = res[res.length - 1];
    if (p && c.t - p.t < 0.15) { if (c.strength > p.strength) res[res.length - 1] = c; continue; }
    res.push(c);
  }
  return res;
}
