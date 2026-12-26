// A small synthesizer for sound effects and music, used by the starter pack and by sound recipes (`cdedit sound
// make`). Everything is computed offline into arrays at 48 kHz: no clock, no randomness but the seeded kind, so the
// same code always makes the same file.
//
// A *signal* is a Float32Array (mono). A *mix* is what a recipe returns: { L, R }, made with `mix(seconds)` and
// filled with `add(m, signal, { at, gain, pan })`. Anything that changes over time (a pitch, a cutoff, a level) can
// be a number or a function of seconds.

export const SR = 48000;
const TAU = Math.PI * 2;
export const len = (sec) => Math.max(1, Math.round(sec * SR));
export const db = (x) => 10 ** (x / 20);
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, p) => a + (b - a) * p;
/** From a to b by equal ratios: how pitch and brightness are heard. */
export const glide = (a, b, p) => a * (b / a) ** clamp(p, 0, 1);
const at = (v, t) => (typeof v === 'function' ? v(t) : v);

/** Seeded random: rng() in 0..1, with helpers. */
export function rng(seed = 1) {
  let a = 0;
  for (const c of String(seed)) a = Math.imul(a ^ c.charCodeAt(0), 2654435761) >>> 0;
  const r = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  r(); r();
  r.range = (lo, hi) => lo + (hi - lo) * r();
  r.pick = (xs) => xs[Math.floor(r() * xs.length)];
  r.sign = () => (r() < 0.5 ? -1 : 1);
  return r;
}

// ---- notes -------------------------------------------------------------------------------------------------

const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** "A4", "F#3", "Bb2" (or a MIDI number) -> Hz. */
export function hz(note) {
  if (typeof note === 'number') return 440 * 2 ** ((note - 69) / 12);
  const m = /^([A-G])([#b]?)(-?\d)$/.exec(note);
  if (!m) throw new Error(`not a note: ${note} (like A4, F#3, Bb2)`);
  return hz(12 * (Number(m[3]) + 1) + STEP[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0));
}

// ---- making signals ----------------------------------------------------------------------------------------

/** A signal from a function of seconds. */
export function make(sec, f) {
  const x = new Float32Array(len(sec));
  for (let i = 0; i < x.length; i++) x[i] = f(i / SR, i);
  return x;
}

/** The rest of a naive step at phase p, subtracted so saws and squares don't alias. */
const blep = (p, d) => (p < d ? ((p /= d), p + p - p * p - 1) : p > 1 - d ? ((p = (p - 1) / d), p * p + p + p + 1) : 0);

/** An oscillator: 'sine' | 'tri' | 'saw' | 'square'. `freq` may move. `phase` 0..1. */
export function osc(type, sec, freq, { phase = 0 } = {}) {
  const x = new Float32Array(len(sec));
  let p = phase, tri = phase < 0.5 ? 4 * phase - 1 : 3 - 4 * phase;
  for (let i = 0; i < x.length; i++) {
    const d = Math.min(0.45, Math.max(0, at(freq, i / SR)) / SR);
    if (type === 'sine') x[i] = Math.sin(TAU * p);
    else if (type === 'saw') x[i] = 2 * p - 1 - blep(p, d);
    else {
      const q = (p + 0.5) % 1, sq = (p < 0.5 ? 1 : -1) + blep(p, d) - blep(q, d);
      if (type === 'square') x[i] = sq; else { tri = d * 4 * sq + (1 - d * 0.5) * tri; x[i] = tri; }
    }
    p += d; if (p >= 1) p -= 1;
  }
  return x;
}

/** Two-operator FM: a sine bent by another at `ratio` times its pitch, by `index` (which usually decays). */
export function fm(sec, freq, ratio, index) {
  let c = 0, m = 0;
  return make(sec, (t) => {
    const f = at(freq, t), y = Math.sin(TAU * c + at(index, t) * Math.sin(TAU * m));
    c = (c + f / SR) % 1; m = (m + (f * ratio) / SR) % 1;
    return y;
  });
}

/** 'white' | 'pink' | 'brown' noise. */
export function noise(sec, r, color = 'white') {
  let a = 0, b = 0, c = 0, w = 0;
  return make(sec, () => {
    const x = r() * 2 - 1;
    if (color === 'white') return x;
    if (color === 'brown') { w = 0.996 * w + 0.06 * x; return w; }
    a = 0.99765 * a + x * 0.099046; b = 0.963 * b + x * 0.2965164; c = 0.57 * c + x * 1.0526913;
    return (a + b + c + x * 0.1848) * 0.22;
  });
}

/** A plucked string (Karplus-Strong). `bright` 0..1, `ring` in seconds. */
export function pluck(sec, freq, r, { bright = 0.5, ring = 2 } = {}) {
  const size = SR / freq - 0.5, n = Math.floor(size), frac = size - n, d = new Float32Array(n + 2);
  let lp = 0;
  for (let i = 0; i < d.length; i++) { lp += (0.12 + 0.85 * bright) * (r() * 2 - 1 - lp); d[i] = lp; }
  let mean = 0; for (const v of d) mean += v / d.length;
  for (let i = 0; i < d.length; i++) d[i] -= mean;
  const fb = 0.001 ** (1 / (freq * ring));
  let i = 0, last = 0;
  return make(sec, () => {
    const x = d[i], y = lerp(d[(i + 1) % d.length], x, 1 - frac);
    d[i] = fb * (0.5 * y + 0.5 * last); last = y;
    i = (i + 1) % d.length;
    return y;
  });
}

// ---- envelopes ---------------------------------------------------------------------------------------------

/** Struck: rises in `a` seconds, then dies away (down 60 dB after `d`). */
export const hit = (a, d) => (t) => (t < 0 ? 0 : t < a ? Math.sin((Math.PI / 2) * (t / a)) : 0.001 ** ((t - a) / d));
/** Held: up in `a`, at 1 until `hold`, down in `r` seconds (smooth both ways). */
export const swell = (a, hold, r) => (t) => (t < a ? 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, t)) / a) : t < hold ? 1 : t < hold + r ? 0.5 + 0.5 * Math.cos((Math.PI * (t - hold)) / r) : 0);
/** Straight lines through [[t, v], …]. */
export const line = (pts) => (t) => {
  if (t <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) if (t < pts[i][0]) return lerp(pts[i - 1][1], pts[i][1], (t - pts[i - 1][0]) / (pts[i][0] - pts[i - 1][0]));
  return pts[pts.length - 1][1];
};

/** Multiplies a signal by a level (a number or an envelope), in place. */
export function gain(x, g) {
  for (let i = 0; i < x.length; i++) x[i] *= at(g, i / SR);
  return x;
}
/** Adds signals of any length together: layers([a, 1], [b, 0.3]). */
export function layers(...xs) {
  const out = new Float32Array(Math.max(...xs.map(([x]) => x.length)));
  for (const [x, g = 1] of xs) for (let i = 0; i < x.length; i++) out[i] += x[i] * g;
  return out;
}

// ---- shaping -----------------------------------------------------------------------------------------------

/** Filter: 'low' | 'high' | 'band' | 'notch', 12 dB/octave. `freq` may move freely. `q` 0.5 (soft) .. 12 (whistling). */
export function filter(x, type, freq, q = 0.707) {
  const y = new Float32Array(x.length);
  let a = 0, b = 0, g = 0, a1 = 0, a2 = 0, a3 = 0;
  const k = 1 / q, moving = typeof freq === 'function';
  for (let i = 0; i < x.length; i++) {
    if (i === 0 || (moving && i % 8 === 0)) {
      g = Math.tan(Math.PI * clamp(at(freq, i / SR), 10, SR * 0.45) / SR);
      a1 = 1 / (1 + g * (g + k)); a2 = g * a1; a3 = g * a2;
    }
    const v3 = x[i] - b, v1 = a1 * a + a2 * v3, v2 = b + a2 * a + a3 * v3;
    a = 2 * v1 - a; b = 2 * v2 - b;
    y[i] = type === 'low' ? v2 : type === 'band' ? v1 * k : type === 'high' ? x[i] - k * v1 - v2 : x[i] - k * v1;
  }
  return y;
}
/** A bell EQ: `dB` up or down around `freq`. */
export function bell(x, freq, dB, q = 0.9) {
  const A = 10 ** (dB / 40), w = (TAU * freq) / SR, al = Math.sin(w) / (2 * q), c = -2 * Math.cos(w), a0 = 1 + al / A;
  return biquad(x, [(1 + al * A) / a0, c / a0, (1 - al * A) / a0, c / a0, (1 - al / A) / a0]);
}
export function biquad(x, [b0, b1, b2, a1, a2]) {
  const y = new Float32Array(x.length);
  let z1 = 0, z2 = 0;
  for (let i = 0; i < x.length; i++) { const v = x[i], o = b0 * v + z1; z1 = b1 * v - a1 * o + z2; z2 = b2 * v - a2 * o; y[i] = o; }
  return y;
}
/** Warmth: soft clipping, at the same level for quiet parts. `drive` 1 (barely) .. 6 (thick). */
export function saturate(x, drive = 1.5) {
  const y = new Float32Array(x.length);
  let prev = 0;
  // Averaged with the midpoint between samples (2x oversampling, near enough), which keeps the harmonics clean.
  for (let i = 0; i < x.length; i++) { y[i] = (0.5 * (Math.tanh(x[i] * drive) + Math.tanh((x[i] + prev) * 0.5 * drive))) / drive; prev = x[i]; }
  return y;
}
export const reverse = (x) => Float32Array.from(x).reverse();
/** Fewer steps and a slower clock: digital dirt. */
export function crush(x, bits = 6, hold = 6) {
  const q = 2 ** (bits - 1);
  return x.map((_, i) => Math.round(x[i - (i % hold)] * q) / q);
}

// ---- the stereo mix ----------------------------------------------------------------------------------------

export function mix(sec) { return { L: new Float32Array(len(sec)), R: new Float32Array(len(sec)) }; }

/** Puts a signal (or another mix) into a mix at `at` seconds. `pan` -1..1 (may move), `width`: ms between the ears. */
export function add(m, x, { at: when = 0, gain: g = 1, pan = 0, width = 0 } = {}) {
  const o = Math.round(when * SR), xl = x.L || x, xr = x.R || x, late = Math.round((width / 1000) * SR);
  const fixed = typeof pan === 'number' && typeof g === 'number';
  let l = 0, r = 0;
  for (let i = 0; i < xl.length + late; i++) {
    if (!fixed || i === 0) { const p = ((clamp(at(pan, i / SR), -1, 1) + 1) * Math.PI) / 4, k = at(g, i / SR) * Math.SQRT2; l = Math.cos(p) * k; r = Math.sin(p) * k; }
    const j = o + i;
    if (j < 0) continue;
    if (j >= m.L.length) break;
    if (i < xl.length) m.L[j] += xl[i] * l;
    if (i >= late) m.R[j] += xr[i - late] * r;
  }
  return m;
}
/** Runs a signal function over both sides of a mix. */
export const both = (m, f) => ({ L: f(m.L), R: f(m.R) });

/**
 * A room: eight delays feeding each other, each losing its highs, slightly in motion. `time` is how long it rings
 * (s), `damp` Hz where the tail gets dull, `pre` seconds before it starts. Returns only the reverb, as a mix as
 * long as the input.
 */
export function reverb(m, { time = 1.8, damp = 5000, pre = 0.012, low = 180, size = 1 } = {}) {
  const base = [1423, 1777, 2137, 2539, 2903, 3307, 3691, 4153].map((n) => Math.round(n * size));
  const lines = base.map((n) => new Float32Array(n + 64)), pos = base.map(() => 0), lp = new Float64Array(8), v = new Float64Array(8);
  const fb = base.map((n) => 0.001 ** (n / (time * SR))), k = 1 - Math.exp((-TAU * damp) / SR), n = m.L.length, p = Math.round(pre * SR);
  const L = new Float32Array(n), R = new Float32Array(n);
  // Short all-passes smear the attack, so a click turns into a wash and not a row of echoes.
  const diffuse = (x, ds) => ds.reduce((y, d) => { const b = new Float32Array(d); let i = 0; return y.map((s) => { const z = b[i], o = z - 0.62 * s; b[i] = s + 0.62 * o; i = (i + 1) % d; return o; }); }, x);
  const il = diffuse(m.L, [241, 383, 577]), ir = diffuse(m.R, [263, 419, 541]);
  for (let i = 0; i < n; i++) {
    const a = i >= p ? il[i - p] : 0, b = i >= p ? ir[i - p] : 0;
    let sum = 0;
    for (let j = 0; j < 8; j++) {
      const d = lines[j], N = d.length, wob = j < 4 ? 12 + 11 * Math.sin(TAU * ((0.11 + j * 0.07) * (i / SR)) + j) : 16;
      const w = Math.floor(wob), f = wob - w, q = pos[j] + w;
      const s = d[q % N] * (1 - f) + d[(q + 1) % N] * f;
      lp[j] += k * (s - lp[j]); v[j] = lp[j] * fb[j]; sum += v[j];
    }
    sum *= 0.25;
    for (let j = 0; j < 8; j++) { const d = lines[j]; d[pos[j]] = v[j] - sum + (j & 1 ? b : a); if (++pos[j] === d.length) pos[j] = 0; }
    L[i] = (v[0] + v[2] - v[4] + v[6]) * 0.42; R[i] = (v[1] - v[3] + v[5] + v[7]) * 0.42;
  }
  return { L: filter(L, 'high', low), R: filter(R, 'high', low) };
}

/** Echoes going left and right, each duller than the last. Returns only the echoes. */
export function echo(m, { time = 0.375, feedback = 0.35, damp = 3000 } = {}) {
  const d = Math.max(1, Math.round(time * SR)), n = m.L.length, L = new Float32Array(n), R = new Float32Array(n), k = 1 - Math.exp((-TAU * damp) / SR);
  let a = 0, b = 0;
  for (let i = d; i < n; i++) { a += k * ((m.L[i - d] + m.R[i - d]) * 0.5 + R[i - d] * feedback - a); b += k * (L[i - d] - b); L[i] = a; R[i] = b * 0.9; }
  return { L, R };
}

/** Two slightly detuned, moving copies: makes a plain sound wide. */
export function chorus(x, { depth = 0.0035, rate = 0.35, mix: wet = 0.5 } = {}) {
  const one = (ph) => { const y = new Float32Array(x.length); for (let i = 0; i < x.length; i++) { const p = i - SR * (0.012 + depth * Math.sin(TAU * rate * (i / SR) + ph)), j = Math.floor(p), f = p - j; const w = j >= 0 ? x[j] * (1 - f) + (x[j + 1] || 0) * f : 0; y[i] = x[i] * (1 - wet * 0.5) + w * wet; } return y; };
  return { L: one(0), R: one(Math.PI * 0.6) };
}

// ---- instruments -------------------------------------------------------------------------------------------

/** Ready-made voices for music. Each returns a mono signal (pads: a mix) that rings out on its own. */
export const inst = {
  /** Soft electric piano. */
  keys(freq, dur, { vel = 0.7 } = {}) {
    const d = dur + 0.35, e = (t) => hit(0.004, 5.5 - Math.min(3, freq / 250))(t) * (t < dur ? 1 : Math.max(0, 1 - (t - dur) / 0.35) ** 2);
    const body = fm(d, freq, 1, (t) => vel * 1.5 * Math.exp(-t * 2.2) + 0.12), tine = fm(d, freq * 7, 2.01, (t) => 0.5 * Math.exp(-t * 14));
    return gain(layers([body, 1], [gain(tine, (t) => Math.exp(-t * 11)), 0.07 * vel]), (t) => e(t) * vel);
  },
  /** Felt piano: a muted hammer and partials that are a little sharp, as on real strings. */
  felt(freq, dur, r, { vel = 0.6 } = {}) {
    const ring = Math.min(6, 900 / freq + 1.6), d = Math.min(dur + 0.5, ring), out = new Float32Array(len(d));
    for (let h = 1; h <= 9; h++) {
      const f = freq * h * Math.sqrt(1 + 0.00035 * h * h);
      if (f > 5200) break;
      const a = (h === 1 ? 1 : 0.62 / h ** (1.5 - vel * 0.35)), ph = r() * 6.28, det = 1 + r.range(-0.0004, 0.0004), dec = 6.9 / (ring / (0.6 + h * 0.5));
      for (let i = 0; i < out.length; i++) { const t = i / SR; out[i] += a * Math.exp(-t * dec) * 0.5 * (Math.sin(TAU * f * t + ph) + Math.sin(TAU * f * det * t + ph)); }
    }
    const thump = gain(filter(noise(0.06, r), 'low', 700), hit(0.002, 0.05));
    return gain(layers([out, 1], [thump, 0.22]), (t) => vel * Math.min(1, t / 0.005) * (t < dur ? 1 : Math.max(0, 1 - (t - dur) / Math.max(0.01, d - dur)) ** 2));
  },
  /** Mallet: a wooden bar. */
  mallet(freq, r, { vel = 0.7, ring = 0.9 } = {}) {
    const s = make(ring, (t) => Math.sin(TAU * freq * t) * Math.exp((-t * 5.5) / ring) + 0.22 * vel * Math.sin(TAU * freq * 3.98 * t) * Math.exp((-t * 14) / ring) + 0.06 * vel * Math.sin(TAU * freq * 9.1 * t) * Math.exp(-t * 45));
    return gain(layers([s, 1], [gain(filter(noise(0.03, r), 'band', 1800, 0.8), hit(0.001, 0.02)), 0.18]), (t) => vel * Math.min(1, t / 0.0015) * Math.min(1, (ring - t) / 0.05));
  },
  /** Slow, wide pad. `cutoff` may move. */
  pad(freq, dur, r, { attack = 1.2, release = 1.8, cutoff = 900, voices = 5, detune = 0.004 } = {}) {
    const d = dur + release, m = mix(d), e = swell(attack, dur, release);
    for (let i = 0; i < voices; i++) {
      const p = voices > 1 ? (i / (voices - 1)) * 2 - 1 : 0, drift = r.range(0.05, 0.16), ph = r() * 6;
      add(m, osc('saw', d, (t) => freq * (1 + detune * p + 0.0009 * Math.sin(TAU * drift * t + ph)), { phase: r() }), { gain: 1 / voices, pan: p * 0.8 });
    }
    return both(m, (x) => gain(filter(filter(x, 'low', cutoff, 0.6), 'low', cutoff, 0.6), e));
  },
  /** Round bass. */
  bass(freq, dur, { vel = 0.8, tone = 0.3 } = {}) {
    const d = dur + 0.08, s = layers([osc('sine', d, freq), 1], [filter(osc('tri', d, freq), 'low', 500), tone]);
    return gain(saturate(s, 1.4), (t) => vel * Math.min(1, t / 0.008) * (0.7 + 0.3 * Math.exp(-t * 5)) * (t < dur ? 1 : Math.max(0, 1 - (t - dur) / 0.08)));
  },
  kick({ low = 48, punch = 1, ring = 0.32 } = {}) {
    let p = 0;
    return make(ring, (t) => { p += (low + 95 * punch * Math.exp(-t * 38)) / SR; return Math.sin(TAU * p) * Math.exp((-t * 5) / ring) * Math.min(1, t / 0.0015) * Math.min(1, (ring - t) / 0.03); });
  },
  snare(r, { tone = 190, bright = 5200, ring = 0.18 } = {}) {
    return layers([gain(osc('sine', ring, (t) => tone * (1 + 0.5 * Math.exp(-t * 60))), hit(0.001, ring * 0.7)), 0.5], [gain(filter(filter(noise(ring, r), 'high', 900), 'low', bright), hit(0.001, ring)), 0.6]);
  },
  hat(r, { ring = 0.05, freq = 7500 } = {}) { return gain(filter(filter(noise(ring, r), 'high', freq), 'low', 13000), hit(0.001, ring)); },
  shaker(r, { ring = 0.09 } = {}) { return gain(filter(noise(ring, r), 'band', 6200, 0.7), (t) => Math.sin(Math.PI * Math.min(1, t / ring)) ** 2 * (t < ring * 0.35 ? 0.7 : 1)); },
  snap(r) { const b = (g, f) => gain(filter(noise(0.12, r), 'band', f, 1.6), hit(0.001, g)); return layers([b(0.09, 1700), 0.9], [b(0.05, 2900), 0.5]); },
};

// ---- measuring ---------------------------------------------------------------------------------------------

const K1 = [1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585], K2 = [1, -2, 1, -1.99004745483398, 0.99007225036621];
/**
 * Loudness (LUFS, ITU BS.1770). `whole`: the gated average, for music. `peak`: the loudest 0.2 s, which is how loud
 * a short effect seems (one shorter than that counts as the quieter thing it is).
 */
export function loudness(m) {
  const hop = SR / 20, n = Math.max(1, Math.ceil(m.L.length / hop)), e = new Float64Array(n);
  for (const x of [m.L, m.R]) { const y = biquad(biquad(x, K1), K2); for (let i = 0; i < y.length; i++) e[Math.floor(i / hop)] += y[i] * y[i]; }
  const lufs = (v) => (v > 1e-12 ? -0.691 + 10 * Math.log10(v) : -120);
  const windows = (w) => { const out = []; for (let i = 0; i <= Math.max(0, n - w); i++) { let s = 0; for (let j = i; j < Math.min(n, i + w); j++) s += e[j]; out.push(s / (w * hop)); } return out; };
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  const loud = windows(8).filter((v) => lufs(v) > -70), gate = avg(loud) / 10;
  return { whole: lufs(avg(loud.filter((v) => v > gate))), peak: lufs(Math.max(...windows(4))) };
}
export const peak = (m) => { let p = 0; for (const x of [m.L, m.R]) for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > p) p = a; } return p; };

/** Makes a mix ready to save: no DC, no click at the ends, and as loud as `to` LUFS allows with peaks at -1.5 dB. */
export function finish(m, { to = -18, kind = 'sfx', fadeIn = 0.001, fadeOut = 0.012 } = {}) {
  let o = both(m, (x) => filter(x, 'high', 24));
  for (const x of [o.L, o.R]) {
    const a = len(fadeIn), b = Math.min(x.length, len(fadeOut));
    for (let i = 0; i < a && i < x.length; i++) x[i] *= i / a;
    for (let i = 0; i < b; i++) x[x.length - 1 - i] *= i / b;
  }
  const l = loudness(o)[kind === 'music' ? 'whole' : 'peak'], g = Math.min(db(to - l), db(-1.5) / Math.max(1e-6, peak(o)));
  for (const x of [o.L, o.R]) for (let i = 0; i < x.length; i++) x[i] *= g;
  return o;
}
