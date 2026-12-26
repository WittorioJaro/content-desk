// Makes a scene that was written in the house colors draw in another brand. Templates, and the scenes agents have
// already written into projects, are full of literals (`rgba(239,233,225,.7)`, `#ff9a5c`, "Rubik 700"), in CSS, SVG
// attributes and scripts alike, so the source is rewritten as it's loaded: the file on disk never changes, and with
// the house look it isn't touched at all. Shared by the export (editor/lib/scene) and the window (scenehost.js).
//
// Colors map by what they're for: the named roles exactly; other greys to the same step between the brand's
// background and text; other oranges to the same shade of the brand's accent. Everything else (a product's own
// blue, traffic lights, black shadows) is meant literally and stays.
import { DEFAULT_THEME, DEFAULT_STYLE, isHouse, rgbOf, hexOf, toLab, fromLab, mix, luminance, contrast } from './theme.mjs';

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const HOUSE = DEFAULT_THEME.colors;
const KEEP = new Set(['#000000', '#ff5f57', '#febc2e', '#28c840', '#ff5f56', '#ffbd2e', '#27c93f', '#fffaf3']); // #fffaf3: the plate under product logos

/** (rgb) => rgb for this theme. */
export function recolorer(theme) {
  const C = theme.colors, exact = new Map(Object.entries(HOUSE).map(([k, v]) => [v, rgbOf(C[k])]));
  exact.set('#ff9a5c', rgbOf(C.orangeHi)); exact.set('#4ade80', rgbOf(C.online));
  const ink0 = toLab(rgbOf(HOUSE.ink)), cream0 = toLab(rgbOf(HOUSE.cream)), acc0 = toLab(rgbOf(HOUSE.orange));
  const ink = toLab(rgbOf(C.ink)), cream = toLab(rgbOf(C.cream)), acc = toLab(rgbOf(C.orange));
  const hue0 = Math.atan2(acc0[2], acc0[1]), chroma0 = Math.hypot(acc0[1], acc0[2]);
  const memo = new Map();
  return (rgb) => {
    const hex = hexOf(rgb);
    if (KEEP.has(hex)) return rgb;
    if (exact.has(hex)) return exact.get(hex);
    if (memo.has(hex)) return memo.get(hex);
    const lab = toLab(rgb), c = Math.hypot(lab[1], lab[2]);
    let out = rgb;
    if (c < 0.045) {
      const p = clamp((lab[0] - ink0[0]) / (cream0[0] - ink0[0]));
      out = fromLab(ink.map((v, i) => v + (cream[i] - v) * p));
    } else if (Math.abs(Math.atan2(lab[2], lab[1]) - hue0) < 0.5) {
      const k = c / chroma0;
      out = fromLab([clamp(acc[0] + (lab[0] - acc0[0]) * 0.9), acc[1] * k, acc[2] * k]);
    }
    out = out.map(Math.round);
    memo.set(hex, out);
    return out;
  };
}

const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi;
const RGB = /\brgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/g;

function colors(src, theme) {
  const map = recolorer(theme);
  return src
    .replace(HEX, (m, at) => {
      const h = m.slice(1).toLowerCase(), short = h.length < 6;
      // `#fade` and `#add` are ids; `#fff` and `#ccc4` are colors. And `url(#…)`, `href="#…"` never are.
      if (short && /^[a-f]+$/.test(h) && !/^(.)\1\1/.test(h)) return m;
      if (/(?:url\(|href=["'])$/.test(src.slice(Math.max(0, at - 6), at))) return m;
      const full = short ? [...h].map((c) => c + c).join('') : h;
      return hexOf(map(rgbOf('#' + full.slice(0, 6)))) + full.slice(6);
    })
    .replace(RGB, (m, r, g, b) => m.slice(0, m.indexOf('(') + 1) + map([+r, +g, +b]).join(','));
}

const nearest = (faces, w) => faces.reduce((a, b) => (Math.abs(b.weight - w) < Math.abs(a.weight - w) ? b : a));
/** The registered name of a brand's face for a role: nearest weight, and upright when the family has no italic. */
export function faceName(theme, role, weight = 700, italic = false) {
  const all = (theme.faces || []).filter((f) => f.role === role);
  const list = all.filter((f) => !!f.italic === italic);
  const from = list.length ? list : all;
  return from.length ? nearest(from, weight).name : null;
}

/** How many times the house corner radius this brand uses. */
export const cornerRatio = (theme) => (theme.style ? theme.style.corner / DEFAULT_STYLE.corner : 1);

const footage = new WeakMap();
/**
 * The theme a canvas scene draws with. Words straight on the footage (a scene that lays a soft pool of ink behind
 * them) stay light on dark in a light brand too: a bright smudge over a face reads badly, whatever the brand.
 */
export function sceneTheme(theme, src) {
  if (isHouse(theme)) return theme;
  if (!/layer:\s*['"]over['"]/.test(src) || !/createRadialGradient/.test(src) || !/rgba\(11,\s*10,\s*9/.test(src)) return theme;
  return footageTheme(theme);
}
/** A light brand turned over: what draws straight on the picture (and captions, always) is light on dark. */
export function footageTheme(theme) {
  if (isHouse(theme) || luminance(theme.colors.ink) < luminance(theme.colors.cream)) return theme;
  if (!footage.has(theme)) {
    const C = theme.colors;
    footage.set(theme, { ...theme, colors: { ...C, ink: C.cream, ink900: C.cream, ink850: mix(C.cream, C.ink, 0.05), ink800: mix(C.cream, C.ink, 0.1), cream: C.ink, orange: legible(C.orange, C.cream), orangeHi: legible(C.orangeHi, C.cream) } });
  }
  return footage.get(theme);
}
/** `color`, lightened or darkened until it stands 4.5:1 off `ground`. */
export function legible(color, ground, want = 4.5) {
  const to = luminance(ground) < 0.18 ? '#ffffff' : '#000000';
  for (let k = 0; k <= 1; k += 0.05) { const c = mix(color, to, k); if (contrast(c, ground) >= want) return c; }
  return to;
}

/** The source of a canvas scene (scene.mjs) in this brand. */
export function restyleScript(src, theme) {
  if (isHouse(theme)) return src;
  return colors(src, theme)
    .replace(/Rubik Italic (\d00)/g, (m, w) => faceName(theme, 'display', +w, true) || m)
    .replace(/Rubik (\d00)/g, (m, w) => faceName(theme, 'display', +w) || m)
    .replace(/Fira Mono (\d00)/g, (m, w) => faceName(theme, 'mono', +w) || m);
}

/** The source of an HTML scene in this brand. Families keep their names: html.mjs points "Rubik" at the brand's files. */
export function restyleHtml(src, theme) {
  if (isHouse(theme)) return src;
  const k = cornerRatio(theme), t = theme.style?.tracking ?? DEFAULT_STYLE.tracking, tight = t < 0 ? t * 1.4 : t;
  return colors(src, theme)
    .replace(/(border-radius:\s*)([^;}"]+)/g, (m, head, v) => head + v.replace(/(\d*\.?\d+)px/g, (x, n) => (+n >= 100 ? (k === 0 ? '0px' : x) : `${Math.round(n * k * 10) / 10}px`)))
    .replace(/(letter-spacing:\s*)(-?\d*\.?\d+)em/g, (m, head, n) => (+n > 0 ? m : `${head}${Math.round(Math.max(+n + t - DEFAULT_STYLE.tracking, tight) * 1000) / 1000}em`))
    .replace(/Georgia\s*,\s*serif/g, '"Rubik",sans-serif');
}
