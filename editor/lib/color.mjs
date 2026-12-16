// Color: one generated 3D LUT per (source format, correction, look). Applied with ffmpeg's lut3d, so the same
// numbers drive the app's previews (baked into proxies) and the export.
//
//   input transform  SDR BT.709 (as is) | HLG BT.2020 -> SDR | Apple Log BT.2020 -> SDR (tone mapped, gamut mapped)
//   correction       exposure (stops), temp (-1 cool … +1 warm), tint (-1 green … +1 magenta), per source
//   look             warm-cinema | clean | none, mixed in by `strength`
//
// The house look ("warm-cinema"): soft filmic contrast with a gentle highlight roll-off and slightly lifted,
// warm-neutral blacks; cool-teal hint in the shadows, warm highlights; colors a touch quieter except skin tones.
// It sits next to the brand's warm ink/cream/orange graphics without looking like a filter.
import fs from 'node:fs';
import path from 'node:path';
import { hashKey } from './util.mjs';
import { HOUSE_STYLE, LOOKS as HOUSE_LOOKS } from '../../app/ui/shared/house-style.mjs';

export const LOOKS = [...HOUSE_LOOKS];
export const COLOR_VERSION = HOUSE_STYLE.colorVersion;
const SIZE = 33;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a, b, k) => a + (b - a) * k;
const smooth = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); };
const luma709 = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

// ---- input transforms (all end in display-referred BT.709, gamma-encoded 0..1) ----------------------------

const M2020to709 = [
  [1.6605, -0.5876, -0.0728],
  [-0.1246, 1.1329, -0.0083],
  [-0.0182, -0.1006, 1.1187],
];
const mul = (m, [r, g, b]) => [m[0][0] * r + m[0][1] * g + m[0][2] * b, m[1][0] * r + m[1][1] * g + m[1][2] * b, m[2][0] * r + m[2][1] * g + m[2][2] * b];

/** Soft tone curve on linear light: 1:1 below the knee, smooth shoulder to 1.0 above it. */
function shoulder(x, knee = 0.62) {
  if (x <= knee) return x;
  const room = 1 - knee;
  return knee + room * (1 - Math.exp(-(x - knee) / room));
}

/** Linear BT.2020 (display-relative, 1.0 = SDR white) -> gamma-encoded BT.709, hue-preserving tone + gamut map. */
function linear2020ToSdr(rgb) {
  let [r, g, b] = mul(M2020to709, rgb);
  const y = Math.max(1e-6, luma709(r, g, b));
  const ty = shoulder(y);
  const k = ty / y;
  r *= k; g *= k; b *= k;
  // gamut: pull out-of-range channels toward luma
  const lo = Math.min(r, g, b), hi = Math.max(r, g, b);
  let t = 0;
  if (lo < 0) t = Math.max(t, -lo / (ty - lo + 1e-6));
  if (hi > 1) t = Math.max(t, (hi - 1) / (hi - ty + 1e-6));
  t = clamp01(t);
  r = mix(r, ty, t); g = mix(g, ty, t); b = mix(b, ty, t);
  const enc = (v) => Math.pow(clamp01(v), 1 / 2.4);
  return [enc(r), enc(g), enc(b)];
}

function hlgInverseOetf(e) {
  const a = 0.17883277, b = 0.28466892, c = 0.55991073;
  return e <= 0.5 ? (e * e) / 3 : (Math.exp((e - c) / a) + b) / 12;
}

function fromHLG([r, g, b]) {
  // HLG signal -> scene light -> display light (OOTF, 1000 nit peak, system gamma 1.2) -> relative to 203 nit reference white
  const R = hlgInverseOetf(r), G = hlgInverseOetf(g), B = hlgInverseOetf(b);
  const Ys = 0.2627 * R + 0.678 * G + 0.0593 * B;
  const gain = 1000 * Math.pow(Math.max(Ys, 1e-6), 0.2) / 203;
  return linear2020ToSdr([R * gain * 0.92, G * gain * 0.92, B * gain * 0.92]);
}

function appleLogToLinear(p) {
  const R0 = -0.05641088, Rt = 0.01, c = 47.28711236, beta = 0.00964052, gamma = 0.08550479, delta = 0.69336945;
  const Pt = c * (Rt - R0) * (Rt - R0);
  if (p >= Pt) return Math.pow(2, (p - delta) / gamma) - beta;
  if (p > 0) return Math.sqrt(p / c) + R0;
  return R0;
}

function fromAppleLog([r, g, b]) {
  // scene linear, 0.18 = mid grey; place mid grey at ~0.2 display-linear and roll off the rest
  const s = 1.15;
  return linear2020ToSdr([appleLogToLinear(r) * s, appleLogToLinear(g) * s, appleLogToLinear(b) * s]);
}

export function inputTransformFor(video) {
  if (!video) return 'sdr';
  if (video.transfer === 'arib-std-b67') return 'hlg';
  if (/log/i.test(video.transfer || '') || video.appleLog) return 'applelog';
  return 'sdr';
}

const INPUT = { sdr: (c) => c, hlg: fromHLG, applelog: fromAppleLog };

// ---- correction + look (gamma space) ------------------------------------------------------------------------

function correct([r, g, b], { exposure = 0, temp = 0, tint = 0 } = {}) {
  if (exposure) {
    const k = Math.pow(2, exposure);
    const lin = (v) => Math.pow(v, 2.4) * k;
    [r, g, b] = [r, g, b].map((v) => Math.pow(shoulder(lin(v), 0.8), 1 / 2.4));
  }
  if (temp || tint) {
    r *= 1 + 0.06 * temp + 0.02 * tint;
    g *= 1 - 0.04 * tint;
    b *= 1 - 0.07 * temp + 0.02 * tint;
  }
  return [clamp01(r), clamp01(g), clamp01(b)];
}

function rgbToHsl(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

function warmCinema([r, g, b]) {
  // 1. filmic contrast: lifted matte blacks, soft shoulder
  const curve = (x) => {
    const lifted = 0.035 + x * 0.955;
    const s = lifted < 0.5 ? 0.5 * Math.pow(2 * lifted, 1.18) : 1 - 0.5 * Math.pow(2 * (1 - lifted), 1.12);
    return Math.min(0.975, s);
  };
  let R = curve(r), G = curve(g), B = curve(b);
  // 2. split tone by luma: teal-ish shadows, warm highlights
  const y = luma709(R, G, B);
  const sh = 1 - smooth(0.05, 0.45, y), hi = smooth(0.45, 0.95, y);
  R += -0.012 * sh + 0.022 * hi;
  G += 0.004 * sh + 0.008 * hi;
  B += 0.014 * sh - 0.02 * hi;
  // 3. saturation: quieter overall, skin hues (orange, 10–50°) kept, greens and blues calmer still
  const [h, s] = rgbToHsl(clamp01(R), clamp01(G), clamp01(B));
  const dh = Math.abs(h - 28), hueDist = Math.min(dh, 360 - dh);
  const skin = s > 0.05 ? Math.max(0, 1 - hueDist / 30) : 0;
  const coolish = smooth(80, 140, h) * (1 - smooth(260, 300, h));
  const satK = mix(0.9, 1.0, clamp01(skin)) - 0.08 * coolish;
  const yy = luma709(R, G, B);
  R = yy + (R - yy) * satK; G = yy + (G - yy) * satK; B = yy + (B - yy) * satK;
  return [clamp01(R), clamp01(G), clamp01(B)];
}

function clean([r, g, b]) {
  const curve = (x) => (x < 0.5 ? 0.5 * Math.pow(2 * x, 1.08) : 1 - 0.5 * Math.pow(2 * (1 - x), 1.08));
  let R = curve(r), G = curve(g), B = curve(b);
  const y = luma709(R, G, B), k = 1.04;
  return [clamp01(y + (R - y) * k), clamp01(y + (G - y) * k), clamp01(y + (B - y) * k)];
}

const LOOK = { 'warm-cinema': warmCinema, clean, none: (c) => c };

export function transform({ input = 'sdr', correction = {}, look = HOUSE_STYLE.grade.look, strength = HOUSE_STYLE.grade.strength } = {}) {
  const inF = INPUT[input] || INPUT.sdr, lookF = LOOK[look] || LOOK.none;
  return (rgb) => {
    const base = correct(inF(rgb), correction);
    if (look === 'none' || !strength) return base;
    const l = lookF(base);
    return [mix(base[0], l[0], strength), mix(base[1], l[1], strength), mix(base[2], l[2], strength)];
  };
}

export function cube(fn, size = SIZE, title = 'content-desk') {
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const o = fn([r / (size - 1), g / (size - 1), b / (size - 1)]);
    lines.push(`${o[0].toFixed(6)} ${o[1].toFixed(6)} ${o[2].toFixed(6)}`);
  }
  return lines.join('\n') + '\n';
}

/** Path of the LUT for these settings, generated on first use (content-addressed, in Edit/luts/). */
export async function lutFile(dir, opts) {
  const o = { input: opts.input || 'sdr', correction: opts.correction || {}, look: opts.look || 'none', strength: opts.strength ?? HOUSE_STYLE.grade.strength };
  const key = await hashKey(JSON.stringify(o) + `:v${COLOR_VERSION}`);
  const f = path.join(dir, `${o.input}-${o.look}-${key}.cube`);
  if (!fs.existsSync(f)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(f, cube(transform(o), o.input === 'sdr' ? SIZE : 65, `${o.input} ${o.look}`));
  }
  return f;
}

/** True when the LUT would do nothing (SDR source, no correction, no look): skip lut3d entirely. */
export function isIdentity(opts) {
  const c = opts.correction || {};
  return (opts.input || 'sdr') === 'sdr' && !c.exposure && !c.temp && !c.tint && (opts.look === 'none' || !opts.strength);
}
