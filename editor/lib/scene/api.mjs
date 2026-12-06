// The scene api: the brand kit (victorjaro motion kit) as drawing primitives, with nothing that needs Node, so
// the same scenes draw in the export (runtime.mjs, Skia) and live in the app's editor (a canvas in the window).
// A scene is a module:
//
//   export const meta = { duration: 5, layer: 'full' | 'over', label: 'cost: 9 €/mo', fields?: [...] };
//   export async function setup(api, props, { dir }) { /* optional: load images */ }
//   export default function render(ctx, t, api, props) { /* draw frame at t seconds, 1920x1080 logical */ }
//
// Every pixel is a pure function of t (and api.duration), so any frame renders on its own and the editor can
// re-render a graphic at a new length: anchor exits to the end with api.out(t) and let holds absorb the rest.
// `full` scenes paint the brand background (api.background); `over` scenes leave the frame transparent and sit
// on top of the A-roll.
//
// `meta.fields` describes the props a person can change in the editor: [{ key, type: 'text' | 'number' |
// 'select' | 'bool', label, options?, min?, max?, step? }].

export const W = 1920, H = 1080;
export const C = {
  ink: '#0b0a09', ink900: '#0f0f0f', ink850: '#121110', ink800: '#171717',
  cream: '#efe9e1', orange: '#ff7a3c', orangeHi: '#ff9a5c', orangeLo: '#ea580c', ok: '#6fcf97', online: '#4ade80', err: '#ff6b5e',
};
export const cream = (a) => `rgba(239,233,225,${a})`;
export const orange = (a) => `rgba(255,122,60,${a})`;
export const ink = (a) => `rgba(11,10,9,${a})`;

/** Named colors a person can pick for text in the editor. */
export const COLORS = { cream: C.cream, orange: C.orange, white: '#ffffff', ink: C.ink };
/** Text options from an element's props: { font: 'rubik' | 'rubik-italic' | 'mono', weight, color }. */
export const textStyle = (p, d = {}) => ({ mono: (p.font ?? d.font) === 'mono', italic: (p.font ?? d.font) === 'rubik-italic', weight: Number(p.weight ?? d.weight ?? 700), color: COLORS[p.color ?? d.color] || p.color || C.cream });

export const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, k) => a + (b - a) * k;
export const Ease = {
  outExpo: (t) => (t === 1 ? 1 : 1 - Math.pow(2, -10 * t)),
  inOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  outBack: (t, s = 1.70158) => 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2),
  inExpo: (t) => (t === 0 ? 0 : Math.pow(2, 10 * t - 10)),
  outCubic: (t) => 1 - Math.pow(1 - t, 3),
  linear: (t) => t,
};
/** Eased progress 0..1 between start and end (seconds). */
export const anim = (t, start, end, ease = Ease.outExpo) => ease(clamp((t - start) / Math.max(1e-6, end - start)));

// ---- fonts ------------------------------------------------------------------------------------------------
// Static instances of Rubik registered as "Rubik <weight>" / "Rubik Italic <weight>", Fira Mono as
// "Fira Mono 400|500": by runtime.mjs (Node, Skia) and by the app's editor (FontFace), so text matches.

export const WEIGHTS = [400, 500, 600, 700, 800], ITALICS = [500, 600, 700];
const nearest = (list, w) => list.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a));
/** CSS font string for Rubik (or Fira Mono with mono: true). */
export function font(size, { weight = 700, italic = false, mono = false } = {}) {
  if (mono) return `${size}px "Fira Mono ${weight >= 500 ? 500 : 400}"`;
  return italic ? `${size}px "Rubik Italic ${nearest(ITALICS, weight)}"` : `${size}px "Rubik ${nearest(WEIGHTS, weight)}"`;
}

// ---- api handed to scenes ---------------------------------------------------------------------------------

/**
 * The api handed to scenes. `NF` is the brand's network field (background/network-field.js), `loadImage` loads
 * an image for drawing (Skia in Node, an ImageBitmap in the app).
 */
export function makeApiCore({ NF, loadImage, duration, fps, scale }) {
  const fields = new Map();
  const fieldFor = (seed) => { if (!fields.has(seed)) fields.set(seed, NF.create({ seed, loop: 20 })); return fields.get(seed); };

  const rr = (ctx, x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
  const line = (ctx, x1, y1, x2, y2) => { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); };

  const api = {
    W, H, C, COLORS, textStyle, cream, orange, ink, clamp, lerp, Ease, anim, font, duration, fps, scale, rr, line,

    /** 1 while the scene is on, easing to 0 over the last `d` seconds (the exit). Multiply alphas by it. */
    out: (t, d = 0.6) => 1 - anim(t, duration - d, duration, Ease.inExpo),
    /** Entrance: rise in over 1 s from `start` (returns { k, dy }) */
    rise: (t, start, { dist = 60, dur = 1 } = {}) => { const k = anim(t, start, start + dur); return { k, dy: (1 - k) * dist, alpha: clamp(k * 1.4) }; },

    /** The brand background: ink, warm top-right glow, vignette, the drifting node network. `full` scenes only. */
    background(ctx, t, { opacity = 1, seed = 7, glow = 0.22 } = {}) {
      NF.drawBackdrop(ctx, { glow });
      NF.draw(ctx, fieldFor(seed), t, { scale, opacity });
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
    },

    /**
     * Text in the house type. `*word*` marks the one accent word (Rubik 600 italic, orange).
     * Returns the width. align: left | center | right.
     */
    text(ctx, str, x, y, { size = 64, weight = 700, color = C.cream, alpha = 1, align = 'left', tracking = -0.035, mono = false, italic = false, accent = C.orange, baseline = 'alphabetic' } = {}) {
      const parts = String(str).split(/(\*[^*]+\*)/).filter(Boolean).map((p) => (p.startsWith('*') && p.endsWith('*') ? { s: p.slice(1, -1), em: true } : { s: p, em: false }));
      ctx.save();
      ctx.globalAlpha *= alpha;
      ctx.textBaseline = baseline;
      ctx.letterSpacing = `${(mono ? 0.02 : tracking) * size}px`;
      const fontOf = (em) => (em ? font(size, { weight: 600, italic: true }) : font(size, { weight, mono, italic }));
      let total = 0;
      for (const p of parts) { ctx.font = fontOf(p.em); total += ctx.measureText(p.s).width; }
      let cx = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
      for (const p of parts) {
        ctx.font = fontOf(p.em);
        ctx.fillStyle = p.em ? accent : color;
        ctx.fillText(p.s, cx, y);
        cx += ctx.measureText(p.s).width;
      }
      ctx.restore();
      return total;
    },
    measure(ctx, str, opts = {}) {
      const size = opts.size || 64;
      ctx.save();
      ctx.letterSpacing = `${(opts.mono ? 0.02 : opts.tracking ?? -0.035) * size}px`;
      let total = 0;
      for (const p of String(str).split(/(\*[^*]+\*)/).filter(Boolean)) {
        const em = p.startsWith('*') && p.endsWith('*');
        ctx.font = em ? font(size, { weight: 600, italic: true }) : font(size, { weight: opts.weight || 700, mono: opts.mono, italic: opts.italic });
        total += ctx.measureText(em ? p.slice(1, -1) : p).width;
      }
      ctx.restore();
      return total;
    },

    /** Glass card (24 px radius, hairline, deep shadow). focus 0..1 brightens the border and adds the orange glow. */
    card(ctx, x, y, w, h, { radius = 24, focus = 0, alpha = 1, fill = 0.82 } = {}) {
      if (alpha <= 0) return;
      ctx.save();
      ctx.globalAlpha *= alpha;
      if (focus > 0) { ctx.shadowColor = orange(0.28 * focus); ctx.shadowBlur = 80; rr(ctx, x, y, w, h, radius); ctx.fillStyle = `rgba(15,15,15,${fill})`; ctx.fill(); }
      ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 60; ctx.shadowOffsetY = 20;
      rr(ctx, x, y, w, h, radius);
      ctx.fillStyle = `rgba(15,15,15,${fill})`; ctx.fill();
      ctx.shadowColor = 'transparent';
      const g = ctx.createLinearGradient(x, y, x + w, y + h);
      g.addColorStop(0, 'rgba(255,255,255,.04)'); g.addColorStop(1, 'rgba(255,255,255,.01)');
      ctx.fillStyle = g; ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = cream(0.09 + 0.4 * focus); ctx.stroke();
      ctx.restore();
    },

    /** Big node: rounded tile with a line icon. k = entrance 0..1 (pop), focus = orange ring + glow. */
    node(ctx, x, y, r, k, { icon: name, focus = 0, alpha = 1, led = false, t = 0 } = {}) {
      if (k <= 0 || alpha <= 0) return;
      ctx.save();
      ctx.globalAlpha *= alpha * clamp(k * 1.4);
      ctx.translate(x, y); const s = lerp(0.6, 1, k); ctx.scale(s, s);
      if (focus > 0) {
        const g = ctx.createRadialGradient(0, 0, r * 0.6, 0, 0, r * 2.6);
        g.addColorStop(0, orange(0.28 * focus)); g.addColorStop(1, orange(0));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, r * 2.6, 0, Math.PI * 2); ctx.fill();
      }
      ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 40; ctx.shadowOffsetY = 14;
      rr(ctx, -r, -r, r * 2, r * 2, r * 0.42);
      const fill = ctx.createLinearGradient(-r, -r, r, r);
      fill.addColorStop(0, 'rgba(32,30,28,.95)'); fill.addColorStop(1, 'rgba(15,15,15,.95)');
      ctx.fillStyle = fill; ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 1; ctx.strokeStyle = focus > 0 ? `rgba(255,154,92,${0.25 + 0.45 * focus})` : cream(0.12); ctx.stroke();
      if (name) api.icon(ctx, name, 0, 0, r * 0.95, 1);
      if (led) {
        const b = 0.6 + 0.4 * (0.5 + 0.5 * Math.sin(t * Math.PI));
        ctx.fillStyle = orange(b); ctx.shadowColor = orange(0.9); ctx.shadowBlur = 10;
        ctx.beginPath(); ctx.arc(r * 0.62, -r * 0.62, 4, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    },

    /** Line icon from the set below, cream strokes on a 24-unit grid, centered at x,y. */
    icon(ctx, name, x, y, size, alpha = 1, { color } = {}) {
      const draw = ICONS[name];
      if (!draw) throw new Error(`no icon "${name}" (have: ${Object.keys(ICONS).join(', ')})`);
      ctx.save();
      ctx.translate(x - size / 2, y - size / 2); ctx.scale(size / 24, size / 24);
      ctx.globalAlpha *= alpha;
      ctx.strokeStyle = color || cream(0.92); ctx.fillStyle = C.orange; ctx.lineWidth = 1.6; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      draw(ctx, { rr: (x0, y0, w0, h0, r0) => rr(ctx, x0, y0, w0, h0, r0), line: (a, b, c, d) => line(ctx, a, b, c, d) });
      ctx.restore();
    },
    icons: () => Object.keys(ICONS),

    /** Link between two points, drawn to k (0..1). */
    link(ctx, a, b, k, { alpha = 1, color = 'cream', width } = {}) {
      if (k <= 0) return;
      ctx.save(); ctx.globalAlpha *= alpha;
      ctx.strokeStyle = color === 'orange' ? orange(0.6) : cream(0.2); ctx.lineWidth = width || (color === 'orange' ? 2 : 1.4); ctx.lineCap = 'round';
      line(ctx, a.x, a.y, lerp(a.x, b.x, k), lerp(a.y, b.y, k));
      ctx.restore();
    },
    /** Orange pulse travelling a→b at p (0..1), fading at both ends. */
    pulse(ctx, a, b, p, alpha = 1) {
      const x = lerp(a.x, b.x, p), y = lerp(a.y, b.y, p), f = Math.sin(Math.PI * clamp(p)) * alpha;
      const g = ctx.createRadialGradient(x, y, 0, x, y, 16);
      g.addColorStop(0, orange(0.6 * f)); g.addColorStop(1, orange(0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 16, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = `rgba(255,154,92,${f})`; ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
    },

    /** Hero number counting up to `value` with the blur-rise pulse. Returns its width. */
    number(ctx, t, value, x, y, { start = 0, dur = 1.5, size = 240, from = 0, decimals = 0, prefix = '', unit = '', align = 'left', color = C.orange, alpha = 1 } = {}) {
      const k = anim(t, start, start + dur);
      if (k <= 0) return 0;
      const pk = anim(t, start, start + 0.5, Ease.outCubic);
      const v = lerp(from, value, k);
      const s = prefix + v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
      ctx.save();
      ctx.globalAlpha *= clamp(k * 2.5) * alpha;
      ctx.filter = pk < 1 ? `blur(${((1 - pk) * 7).toFixed(2)}px)` : 'none';
      ctx.font = font(size, { weight: 800 }); ctx.letterSpacing = `${-0.065 * size}px`;
      ctx.fillStyle = color; ctx.textBaseline = 'alphabetic';
      const finalW = (() => { const fs0 = prefix + value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }); return ctx.measureText(fs0).width; })();
      const nx = align === 'center' ? x - finalW / 2 : align === 'right' ? x - finalW : x;
      ctx.fillText(s, nx, y + (1 - pk) * 14);
      ctx.filter = 'none';
      ctx.restore();
      if (unit) {
        const uk = anim(t, start + dur * 0.8, start + dur * 0.8 + 0.6);
        api.text(ctx, unit, nx + finalW + size * 0.1 + (1 - uk) * 24, y - size * 0.02, { size: Math.round(size / 6), mono: true, color: cream(0.68), alpha: uk * alpha });
      }
      return finalW;
    },

    /** Pill bar (track + fill). value 0..1, k = grow progress. vertical by default. */
    bar(ctx, x, y, w, h, value, k, { vertical = true, color = 'orange', track = true, alpha = 1 } = {}) {
      ctx.save(); ctx.globalAlpha *= alpha;
      if (track) { rr(ctx, x, y, w, h, Math.min(w, h) / 2); ctx.fillStyle = cream(0.09); ctx.fill(); }
      const f = clamp(value) * k;
      if (f > 0.001) {
        const bw = vertical ? w : w * f, bh = vertical ? h * f : h, by = vertical ? y + h - bh : y;
        rr(ctx, x, by, Math.max(bw, Math.min(w, h)), Math.max(bh, Math.min(w, h)), Math.min(w, h) / 2);
        if (color === 'orange') { const g = ctx.createLinearGradient(0, by, 0, by + bh); g.addColorStop(0, C.orangeHi); g.addColorStop(1, C.orange); ctx.fillStyle = g; ctx.shadowColor = orange(0.5); ctx.shadowBlur = 30; }
        else ctx.fillStyle = cream(0.2);
        ctx.fill();
      }
      ctx.restore();
    },

    /** Check mark in a circle that pops in at `start`, ring flashing orange once. */
    check(ctx, t, x, y, { start = 0, r = 20, alpha = 1 } = {}) {
      const k = anim(t, start, start + 0.45, Ease.outBack);
      if (k <= 0) return;
      const flash = 1 - anim(t, start + 0.2, start + 0.9);
      ctx.save(); ctx.globalAlpha *= alpha * clamp(k * 1.5); ctx.translate(x, y); ctx.scale(lerp(0.6, 1, k), lerp(0.6, 1, k));
      ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fillStyle = 'rgba(15,15,15,.9)'; ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = flash > 0.01 ? orange(0.4 + 0.6 * flash) : cream(0.3); ctx.stroke();
      ctx.strokeStyle = C.cream; ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath(); ctx.moveTo(-r * 0.4, 0); ctx.lineTo(-r * 0.1, r * 0.32); ctx.lineTo(r * 0.45, -r * 0.3); ctx.stroke();
      ctx.restore();
    },

    /** Status dot (online green) with its soft ring. */
    statusDot(ctx, x, y, k = 1) {
      if (k <= 0) return;
      ctx.save(); ctx.globalAlpha *= k;
      ctx.fillStyle = 'rgba(74,222,128,.14)'; ctx.beginPath(); ctx.arc(x, y, 11, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = C.online; ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    },

    /** Screen block: an image (screenshot / frame) in a 16 px radius media frame, slow push-in, tilt ≤ 4°. */
    screen(ctx, img, x, y, w, h, { k = 1, push = 0, tilt = 0, alpha = 1, highlight } = {}) {
      if (k <= 0) return;
      ctx.save(); ctx.globalAlpha *= alpha * clamp(k * 1.4);
      ctx.translate(x + w / 2, y + h / 2 + (1 - k) * 60); ctx.rotate((tilt * Math.PI) / 180); ctx.scale(1 + 0.06 * push, 1 + 0.06 * push);
      ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 60; ctx.shadowOffsetY = 20;
      rr(ctx, -w / 2, -h / 2, w, h, 16); ctx.fillStyle = C.ink850; ctx.fill(); ctx.shadowColor = 'transparent';
      ctx.save(); rr(ctx, -w / 2, -h / 2, w, h, 16); ctx.clip();
      if (img) { const s = Math.max(w / img.width, h / img.height); ctx.drawImage(img, -img.width * s / 2, -img.height * s / 2, img.width * s, img.height * s); }
      ctx.restore();
      rr(ctx, -w / 2, -h / 2, w, h, 16); ctx.lineWidth = 1; ctx.strokeStyle = cream(0.12); ctx.stroke();
      if (highlight) { // { x, y, w, h } in 0..1 of the image box, k: draw progress
        const hk = highlight.k ?? 1;
        if (hk > 0) {
          const hx = -w / 2 + highlight.x * w, hy = -h / 2 + highlight.y * h, hw = highlight.w * w, hh = highlight.h * h;
          ctx.setLineDash([2 * (hw + hh) * hk, 1e5]); ctx.lineWidth = 2.5; ctx.strokeStyle = C.orange; ctx.shadowColor = orange(0.6); ctx.shadowBlur = 16;
          rr(ctx, hx, hy, hw, hh, 10); ctx.stroke(); ctx.setLineDash([]);
        }
      }
      ctx.restore();
    },

    /** Loads an image (PNG/JPEG/WebP/SVG) for drawing; call it in setup(). Paths are relative to the scene folder. */
    loadImage: (p) => loadImage(p),
  };
  return api;
}

// ---- icons: 1.5–2 px cream strokes, rounded, one optional orange detail (fillStyle is orange) ---------------

const ICONS = {
  laptop: (c, { rr, line }) => { rr(4, 5, 16, 11, 1.5); c.stroke(); line(2, 19, 22, 19); },
  phone: (c, { rr, line }) => { rr(7, 2.5, 10, 19, 2); c.stroke(); line(11, 18.5, 13, 18.5); },
  server: (c, { rr }) => { for (let i = 0; i < 3; i++) { rr(4, 3.5 + i * 6, 16, 4.6, 1.4); c.stroke(); c.beginPath(); c.arc(16.6, 5.8 + i * 6, 0.9, 0, 7); c.fill(); } },
  desktop: (c, { rr, line }) => { rr(3, 4, 18, 12, 1.5); c.stroke(); line(12, 16, 12, 20); line(8, 20, 16, 20); },
  film: (c, { rr }) => { rr(3, 5, 18, 14, 2); c.stroke(); c.beginPath(); c.moveTo(10, 9); c.lineTo(15, 12); c.lineTo(10, 15); c.closePath(); c.stroke(); },
  camera: (c, { rr }) => { rr(3, 7, 18, 12, 2); c.stroke(); c.beginPath(); c.moveTo(8, 7); c.lineTo(9.5, 4.5); c.lineTo(14.5, 4.5); c.lineTo(16, 7); c.stroke(); c.beginPath(); c.arc(12, 13, 3.4, 0, 7); c.stroke(); },
  mic: (c, { rr, line }) => { rr(9, 3, 6, 11, 3); c.stroke(); c.beginPath(); c.arc(12, 11, 6, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke(); line(12, 17, 12, 21); },
  house: (c) => { c.beginPath(); c.moveTo(3.5, 11); c.lineTo(12, 4); c.lineTo(20.5, 11); c.stroke(); c.beginPath(); c.moveTo(6, 9.5); c.lineTo(6, 20); c.lineTo(18, 20); c.lineTo(18, 9.5); c.stroke(); },
  shield: (c) => { c.beginPath(); c.moveTo(12, 3); c.lineTo(19.5, 6); c.lineTo(19.5, 12); c.quadraticCurveTo(19.5, 18, 12, 21); c.quadraticCurveTo(4.5, 18, 4.5, 12); c.lineTo(4.5, 6); c.closePath(); c.stroke(); c.beginPath(); c.moveTo(8.5, 12); c.lineTo(11, 14.5); c.lineTo(15.5, 9.5); c.stroke(); },
  lock: (c, { rr }) => { rr(5, 11, 14, 9, 2); c.stroke(); c.beginPath(); c.moveTo(8, 11); c.lineTo(8, 8); c.arc(12, 8, 4, Math.PI, 0); c.lineTo(16, 11); c.stroke(); c.beginPath(); c.arc(12, 15.5, 1.2, 0, 7); c.fill(); },
  spark: (c) => { c.beginPath(); c.moveTo(12, 3); c.quadraticCurveTo(13, 11, 21, 12); c.quadraticCurveTo(13, 13, 12, 21); c.quadraticCurveTo(11, 13, 3, 12); c.quadraticCurveTo(11, 11, 12, 3); c.stroke(); },
  code: (c, { line }) => { c.beginPath(); c.moveTo(8, 7); c.lineTo(3.5, 12); c.lineTo(8, 17); c.stroke(); c.beginPath(); c.moveTo(16, 7); c.lineTo(20.5, 12); c.lineTo(16, 17); c.stroke(); line(13.5, 5, 10.5, 19); },
  terminal: (c, { rr, line }) => { rr(3, 4.5, 18, 15, 2); c.stroke(); c.beginPath(); c.moveTo(7, 10); c.lineTo(10, 12.5); c.lineTo(7, 15); c.stroke(); line(12, 15.5, 16.5, 15.5); },
  user: (c) => { c.beginPath(); c.arc(12, 8.5, 4, 0, 7); c.stroke(); c.beginPath(); c.moveTo(4.5, 20.5); c.quadraticCurveTo(5.5, 14, 12, 14); c.quadraticCurveTo(18.5, 14, 19.5, 20.5); c.stroke(); },
  users: (c) => { c.beginPath(); c.arc(9, 9, 3.4, 0, 7); c.stroke(); c.beginPath(); c.moveTo(3, 19.5); c.quadraticCurveTo(3.8, 14, 9, 14); c.quadraticCurveTo(14.2, 14, 15, 19.5); c.stroke(); c.beginPath(); c.arc(16.5, 8, 2.8, -1.2, 2.4); c.stroke(); c.beginPath(); c.moveTo(17, 13.2); c.quadraticCurveTo(20.5, 13.6, 21, 18); c.stroke(); },
  money: (c, { rr }) => { rr(2.5, 6.5, 19, 11, 2); c.stroke(); c.beginPath(); c.arc(12, 12, 2.8, 0, 7); c.stroke(); c.beginPath(); c.arc(6, 12, 0.9, 0, 7); c.fill(); },
  coin: (c) => { c.beginPath(); c.arc(12, 12, 8.5, 0, 7); c.stroke(); c.beginPath(); c.moveTo(14.5, 9); c.quadraticCurveTo(12, 7.5, 10, 9); c.quadraticCurveTo(9, 11, 12, 12); c.quadraticCurveTo(15, 13, 14, 15); c.quadraticCurveTo(12, 16.5, 9.5, 15); c.stroke(); },
  chart: (c, { line }) => { line(4, 20, 20, 20); line(4, 20, 4, 4); c.beginPath(); c.moveTo(7, 16); c.lineTo(11, 11.5); c.lineTo(14, 14); c.lineTo(19.5, 7); c.stroke(); c.beginPath(); c.arc(19.5, 7, 1.2, 0, 7); c.fill(); },
  growth: (c, { line }) => { c.beginPath(); c.moveTo(3.5, 17.5); c.lineTo(9.5, 11.5); c.lineTo(13, 15); c.lineTo(20.5, 7.5); c.stroke(); c.beginPath(); c.moveTo(15.5, 7.5); c.lineTo(20.5, 7.5); c.lineTo(20.5, 12.5); c.stroke(); },
  clock: (c) => { c.beginPath(); c.arc(12, 12, 8.5, 0, 7); c.stroke(); c.beginPath(); c.moveTo(12, 7); c.lineTo(12, 12); c.lineTo(15.5, 14); c.stroke(); },
  calendar: (c, { rr, line }) => { rr(3.5, 5, 17, 15, 2); c.stroke(); line(3.5, 10, 20.5, 10); line(8, 3, 8, 7); line(16, 3, 16, 7); c.beginPath(); c.arc(15.5, 15, 1.2, 0, 7); c.fill(); },
  cloud: (c) => { c.beginPath(); c.moveTo(7, 18.5); c.quadraticCurveTo(2.5, 18.5, 3, 14.5); c.quadraticCurveTo(3.5, 11, 7.2, 11.2); c.quadraticCurveTo(8.5, 6, 13.5, 6.5); c.quadraticCurveTo(18, 7.2, 18, 11.5); c.quadraticCurveTo(21.5, 12, 21, 15.5); c.quadraticCurveTo(20.5, 18.5, 17, 18.5); c.closePath(); c.stroke(); },
  mail: (c, { rr }) => { rr(3, 5.5, 18, 13, 2); c.stroke(); c.beginPath(); c.moveTo(3.5, 7); c.lineTo(12, 13); c.lineTo(20.5, 7); c.stroke(); },
  chat: (c) => { c.beginPath(); c.moveTo(4, 5.5); c.lineTo(20, 5.5); c.quadraticCurveTo(21, 5.5, 21, 6.5); c.lineTo(21, 15); c.quadraticCurveTo(21, 16, 20, 16); c.lineTo(10, 16); c.lineTo(6, 19.5); c.lineTo(6, 16); c.lineTo(4, 16); c.quadraticCurveTo(3, 16, 3, 15); c.lineTo(3, 6.5); c.quadraticCurveTo(3, 5.5, 4, 5.5); c.stroke(); },
  globe: (c) => { c.beginPath(); c.arc(12, 12, 8.5, 0, 7); c.stroke(); c.beginPath(); c.ellipse(12, 12, 3.6, 8.5, 0, 0, 7); c.stroke(); c.beginPath(); c.moveTo(3.5, 12); c.lineTo(20.5, 12); c.stroke(); },
  search: (c, { line }) => { c.beginPath(); c.arc(10.5, 10.5, 6, 0, 7); c.stroke(); line(15, 15, 20, 20); },
  bolt: (c) => { c.beginPath(); c.moveTo(13.5, 3); c.lineTo(5.5, 13.5); c.lineTo(11.5, 13.5); c.lineTo(10.5, 21); c.lineTo(18.5, 10.5); c.lineTo(12.5, 10.5); c.closePath(); c.stroke(); },
  gear: (c) => { c.beginPath(); for (let i = 0; i < 16; i++) { const a = (i / 16) * Math.PI * 2, r = i % 2 ? 8.6 : 6.8; c.lineTo(12 + Math.cos(a) * r, 12 + Math.sin(a) * r); } c.closePath(); c.stroke(); c.beginPath(); c.arc(12, 12, 2.8, 0, 7); c.stroke(); },
  rocket: (c) => { c.beginPath(); c.moveTo(12, 2.5); c.quadraticCurveTo(17, 7, 16, 15); c.lineTo(8, 15); c.quadraticCurveTo(7, 7, 12, 2.5); c.stroke(); c.beginPath(); c.arc(12, 9, 1.8, 0, 7); c.stroke(); c.beginPath(); c.moveTo(8, 13); c.lineTo(5, 17); c.lineTo(8.5, 16.5); c.moveTo(16, 13); c.lineTo(19, 17); c.lineTo(15.5, 16.5); c.stroke(); c.beginPath(); c.moveTo(10.5, 17.5); c.lineTo(12, 21); c.lineTo(13.5, 17.5); c.stroke(); },
  doc: (c, { line }) => { c.beginPath(); c.moveTo(6, 3); c.lineTo(14, 3); c.lineTo(19, 8); c.lineTo(19, 21); c.lineTo(6, 21); c.closePath(); c.stroke(); c.beginPath(); c.moveTo(14, 3); c.lineTo(14, 8); c.lineTo(19, 8); c.stroke(); line(9, 13, 16, 13); line(9, 16.5, 14, 16.5); },
  folder: (c) => { c.beginPath(); c.moveTo(3.5, 7.5); c.quadraticCurveTo(3.5, 5.5, 5.5, 5.5); c.lineTo(9.5, 5.5); c.lineTo(11.5, 7.7); c.lineTo(18.5, 7.7); c.quadraticCurveTo(20.5, 7.7, 20.5, 9.7); c.lineTo(20.5, 17.5); c.quadraticCurveTo(20.5, 19.5, 18.5, 19.5); c.lineTo(5.5, 19.5); c.quadraticCurveTo(3.5, 19.5, 3.5, 17.5); c.closePath(); c.stroke(); },
  database: (c) => { c.beginPath(); c.ellipse(12, 6, 7, 2.6, 0, 0, 7); c.stroke(); c.beginPath(); c.moveTo(5, 6); c.lineTo(5, 18); c.ellipse(12, 18, 7, 2.6, 0, Math.PI, 0, true); c.lineTo(19, 6); c.stroke(); c.beginPath(); c.ellipse(12, 12, 7, 2.6, 0, 0, Math.PI); c.stroke(); },
  heart: (c) => { c.beginPath(); c.moveTo(12, 19.5); c.bezierCurveTo(2, 13, 4, 4.5, 9, 5.5); c.quadraticCurveTo(11, 6, 12, 8); c.quadraticCurveTo(13, 6, 15, 5.5); c.bezierCurveTo(20, 4.5, 22, 13, 12, 19.5); c.stroke(); },
  star: (c) => { c.beginPath(); for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? 3.8 : 8.6; c.lineTo(12 + Math.cos(a) * r, 12.5 + Math.sin(a) * r); } c.closePath(); c.stroke(); },
  play: (c) => { c.beginPath(); c.arc(12, 12, 8.5, 0, 7); c.stroke(); c.beginPath(); c.moveTo(10, 8.5); c.lineTo(15.5, 12); c.lineTo(10, 15.5); c.closePath(); c.stroke(); },
  ai: (c) => { c.beginPath(); c.moveTo(12, 4); c.quadraticCurveTo(12.6, 10.4, 19, 11); c.quadraticCurveTo(12.6, 11.6, 12, 18); c.quadraticCurveTo(11.4, 11.6, 5, 11); c.quadraticCurveTo(11.4, 10.4, 12, 4); c.stroke(); c.beginPath(); c.arc(18.5, 18, 1.4, 0, 7); c.fill(); },
  check: (c) => { c.beginPath(); c.moveTo(5, 12.5); c.lineTo(10, 17.5); c.lineTo(19.5, 7); c.stroke(); },
  x: (c, { line }) => { line(6, 6, 18, 18); line(18, 6, 6, 18); },
  arrow: (c, { line }) => { line(4, 12, 20, 12); c.beginPath(); c.moveTo(14, 6); c.lineTo(20, 12); c.lineTo(14, 18); c.stroke(); },
  link: (c) => { c.beginPath(); c.moveTo(10, 14); c.lineTo(14, 10); c.stroke(); c.beginPath(); c.moveTo(11, 7.5); c.lineTo(13, 5.5); c.arc(15.75, 8.25, 3.9, -2.36, 0.79); c.lineTo(16.5, 11); c.stroke(); c.beginPath(); c.moveTo(13, 16.5); c.lineTo(11, 18.5); c.arc(8.25, 15.75, 3.9, 0.79, 3.93); c.lineTo(7.5, 13); c.stroke(); },
  wifi: (c) => { for (const r of [3, 7, 11]) { c.beginPath(); c.arc(12, 19, r, -2.4, -0.74); c.stroke(); } c.beginPath(); c.arc(12, 19, 1.1, 0, 7); c.fill(); },
  battery: (c, { rr }) => { rr(2.5, 8, 17, 8, 2); c.stroke(); c.beginPath(); c.moveTo(21.5, 10.5); c.lineTo(21.5, 13.5); c.stroke(); rr(4.5, 10, 8, 4, 1); c.fill(); },
  youtube: (c, { rr }) => { rr(2.5, 5.5, 19, 13, 4); c.stroke(); c.beginPath(); c.moveTo(10, 9); c.lineTo(15, 12); c.lineTo(10, 15); c.closePath(); c.fill(); },
  pen: (c, { line }) => { c.beginPath(); c.moveTo(4, 20); c.lineTo(5, 15.5); c.lineTo(15.5, 5); c.lineTo(19, 8.5); c.lineTo(8.5, 19); c.closePath(); c.stroke(); line(13.5, 7, 17, 10.5); },
};

// ---- per-element changes from the editor ------------------------------------------------------------------

/** Entrance/exit styles a person can pick for an element ("default": the scene's own). */
export const ANIMS = ['default', 'none', 'fade', 'rise', 'pop', 'slide', 'wipe'];

/**
 * The bounds (logical 1920x1080 px) of what's drawn on a small canvas `cw` px wide (rendered at scale cw / W),
 * from its alpha. null when it's empty. Used for an element's handles in the editor and for pop / wipe.
 */
export function alphaBounds(ctx, cw, ch) {
  const d = ctx.getImageData(0, 0, cw, ch).data;
  let x0 = cw, y0 = ch, x1 = -1, y1 = -1;
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    if (d[(y * cw + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const k = W / cw;
  return { x: Math.round(x0 * k), y: Math.round(y0 * k), w: Math.round((x1 - x0 + 1) * k), h: Math.round((y1 - y0 + 1) * k) };
}

/** The moment a scene is "settled" (its poster frame): drawn while a picked entrance/exit plays. */
export const holdTime = (duration) => Math.max(0, Math.min(duration - 0.7, duration * 0.72));

/**
 * Draws a frame of a scene with the editor's changes to that element (over scenes):
 * - `el.transform` { x, y, scale }: moved and scaled (logical px, about the frame's top left);
 * - `el.anim` { in, out, inDur, outDur }: an entrance/exit style instead of the scene's own (the scene is held at
 *   its settled frame while the picked style plays);
 * - `el.box` { x, y, w, h }: the element's bounds before the transform (for pop and wipe).
 * `base` is the canvas transform for 1920x1080 logical (the output scale).
 */
export function drawElement(ctx, mod, t, api, props, el = {}, base = api.scale) {
  const D = api.duration, tr = el.transform, an = el.anim || {}, box = el.box || { x: 0, y: 0, w: W, h: H };
  const inS = an.in && an.in !== 'default' ? an.in : null, outS = an.out && an.out !== 'default' ? an.out : null;
  const hold = holdTime(D);
  let tt = t;
  if (inS && tt < hold) tt = hold;
  if (outS && tt > hold) tt = hold;
  const ease = Ease.outCubic;
  const kIn = inS ? (inS === 'none' ? 1 : ease(clamp(t / Math.max(0.05, an.inDur ?? 0.5)))) : 1;
  const kOut = outS ? (outS === 'none' ? (t < D - 1 / 30 ? 1 : 0) : ease(clamp((D - t) / Math.max(0.05, an.outDur ?? 0.4)))) : 1;
  ctx.save();
  ctx.setTransform(base, 0, 0, base, 0, 0);
  if (tr) { ctx.translate(tr.x || 0, tr.y || 0); ctx.scale(tr.scale || 1, tr.scale || 1); }
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const apply = (style, k, dir) => {
    if (k >= 1 || !style || style === 'none') return;
    if (style === 'fade') ctx.globalAlpha *= k;
    else if (style === 'rise') { ctx.globalAlpha *= clamp(k * 1.3); ctx.translate(0, (1 - k) * 46 * dir); }
    else if (style === 'slide') { ctx.globalAlpha *= clamp(k * 1.5); ctx.translate((1 - k) * -90 * dir, 0); }
    else if (style === 'pop') { const s = 0.82 + 0.18 * (dir > 0 ? Ease.outBack(k) : k); ctx.globalAlpha *= clamp(k * 1.6); ctx.translate(cx, cy); ctx.scale(s, s); ctx.translate(-cx, -cy); }
    else if (style === 'wipe') { ctx.beginPath(); ctx.rect(box.x - 20, box.y - 20, (box.w + 40) * k, box.h + 40); ctx.clip(); }
  };
  apply(inS, kIn, 1);
  apply(outS, kOut, -1);
  // Scenes set their own transforms with ctx.setTransform(scale…): give them one that includes ours.
  const m = ctx.getTransform();
  const api2 = tr || inS || outS ? { ...api, background: (c, ...a) => { api.background(c, ...a); c.setTransform(m); } } : api;
  mod.default(ctx, tt, api2, props);
  ctx.restore();
}
