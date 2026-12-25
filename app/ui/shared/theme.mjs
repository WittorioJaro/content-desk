// A brand as drawing values: what scenes, captions and the Brand page read colors and fonts from. Pure functions
// only (shared by the toolkit and the window). A brand kit's tokens.json becomes a theme with `themeOf`; anything a
// kit leaves out keeps the default, so the default theme is exactly the look the app always had.
//
//   { colors: { ink, ink900, ink850, ink800, cream, orange, orangeHi, orangeLo, ok, online, err },
//     fonts:  { display, body, mono } }
//
// The color keys are roles named after the first brand: `ink*` the backgrounds (darkest first), `cream` the main
// text, `orange*` the accent. A light brand simply has a light `ink` and a dark `cream`.

export const DEFAULT_THEME = Object.freeze({
  colors: Object.freeze({
    ink: '#0b0a09', ink900: '#0f0f0f', ink850: '#121110', ink800: '#171717',
    cream: '#efe9e1', orange: '#ff7a3c', orangeHi: '#ff9a5c', orangeLo: '#ea580c', ok: '#6fcf97', online: '#4ade80', err: '#ff6b5e',
  }),
  fonts: Object.freeze({ display: 'Rubik', body: 'Rubik', mono: 'Fira Mono' }),
});

/** Where each role lives in a kit's tokens.json (`color.<name>.value`). */
const TOKEN = {
  ink: 'ink-950', ink900: 'ink-900', ink850: 'ink-850', ink800: 'ink-800', cream: 'cream-100',
  orange: 'orange-500', orangeHi: 'orange-400', orangeLo: 'orange-600', ok: 'ok', online: 'online-dot', err: 'err',
};
const HEX = /^#[0-9a-f]{6}$/i;

const family = (v) => (typeof v === 'string' ? v.split(',')[0].replace(/["']/g, '').trim() : '');

/** The theme of a brand kit's tokens (or of nothing: the default). */
export function themeOf(tokens) {
  const colors = { ...DEFAULT_THEME.colors }, fonts = { ...DEFAULT_THEME.fonts };
  for (const [role, name] of Object.entries(TOKEN)) {
    const v = tokens?.color?.[name]?.value;
    if (typeof v === 'string' && HEX.test(v)) colors[role] = v.toLowerCase();
  }
  for (const k of Object.keys(fonts)) fonts[k] = family(tokens?.type?.families?.[k]) || fonts[k];
  // Only kits made here have a `scene` section, so a hand-made kit's theme stays exactly { colors, fonts }.
  return tokens?.scene && typeof tokens.scene === 'object' ? { colors, fonts, style: styleOf(tokens.scene) } : { colors, fonts };
}

// ---- how a brand draws (tokens.json `scene`) ----------------------------------------------------------------

export const FEELS = ['smooth', 'snappy', 'calm', 'bouncy', 'stepped'];
export const SURFACES = ['glass', 'flat', 'outline', 'hard'];
export const CASES = ['sentence', 'upper', 'lower'];
export const BACKGROUNDS = ['network', 'mesh', 'sweep', 'grid', 'paper', 'lines', 'shapes', 'halftone', 'bars', 'solid', 'custom'];

/** What a brand can say about how graphics draw, with the values the house look has. */
export const DEFAULT_STYLE = Object.freeze({
  corner: 24,            // px at 1080p on a card; everything rounded scales with it, 0 is square
  surface: 'glass',      // glass | flat | outline | hard (solid with a hard offset shadow)
  glow: 1,               // 0..1: how much the accent glows
  case: 'sentence',      // display text: sentence | upper | lower
  tracking: -0.035,      // em, on display text
  weight: 700,           // the display weight
  motion: Object.freeze({ feel: 'smooth', speed: 1 }),
  background: Object.freeze({ type: 'network' }),
});

const num = (v, d, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const one = (v, list, d) => (list.includes(v) ? v : d);

/** A kit's `scene` tokens with everything filled in and kept in range. */
export function styleOf(scene = {}) {
  const D = DEFAULT_STYLE, m = scene.motion || {}, b = scene.background || {};
  const bg = { type: one(b.type, BACKGROUNDS, 'network'), seed: Math.round(num(b.seed, 7, 0, 9999)), loop: num(b.loop, 12, 4, 30) };
  for (const k of ['density', 'speed', 'intensity', 'scale', 'grain', 'angle']) if (typeof b[k] === 'number' && Number.isFinite(b[k])) bg[k] = k === 'angle' ? num(b[k], 0, -180, 180) : num(b[k], 1, 0, 3);
  return {
    corner: num(scene.corner, D.corner, 0, 64), surface: one(scene.surface, SURFACES, D.surface), glow: num(scene.glow, D.glow, 0, 1),
    case: one(scene.case, CASES, D.case), tracking: num(scene.tracking, D.tracking, -0.1, 0.2), weight: num(scene.weight, D.weight, 100, 900),
    motion: { feel: one(m.feel, FEELS, 'smooth'), speed: num(m.speed, 1, 0.75, 1.8) },
    background: bg,
  };
}

/** True when a theme is the look the app has without any brand: everything then draws by the original code. */
export function isHouse(theme) {
  return !theme || (!theme.style && ['colors', 'fonts'].every((g) => Object.keys(DEFAULT_THEME[g]).every((k) => theme[g]?.[k] === DEFAULT_THEME[g][k])));
}

/** `#rrggbb` with an alpha, as rgba(). */
export function alpha(hex, a) {
  const n = parseInt(String(hex).slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}

// ---- color math ---------------------------------------------------------------------------------------------

export const rgbOf = (hex) => { const n = parseInt(String(hex).slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
export const hexOf = (rgb) => '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const gam = (v) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.max(0, v) ** (1 / 2.4) - 0.055);

/** sRGB (0..255) to OKLab, where equal steps look equal: mixes stay clean and lightness means lightness. */
export function toLab([r, g, b]) {
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B), m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B), s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function fromLab([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [gam(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), gam(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), gam(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)]
    .map((v) => Math.min(255, Math.max(0, v)));
}
/** `a` to `b` (hex), k 0..1. */
export function mix(a, b, k) {
  const A = toLab(rgbOf(a)), B = toLab(rgbOf(b));
  return hexOf(fromLab(A.map((v, i) => v + (B[i] - v) * k)));
}
/** WCAG relative luminance and contrast ratio. */
export const luminance = (hex) => { const [r, g, b] = rgbOf(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export function contrast(a, b) { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
/** The lighter of a brand's text and background: for a line drawn on footage, like the speaker's ring. */
export const lighter = (theme) => (luminance(theme.colors.cream) >= luminance(theme.colors.ink) ? theme.colors.cream : theme.colors.ink);
