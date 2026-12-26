// A brand's moving background: `api.background()` in canvas scenes, a canvas behind full HTML scenes, the Brand page
// and the loop file that framed recordings sit on all draw it with this code. Every generator is a pure function of
// t that comes back to its first frame after `loop` seconds: whatever moves goes round a whole number of times.
//
//   const paint = makeBackground(theme, { makeCanvas, custom });
//   paint(ctx, t, { opacity });                      // ctx in logical px, 1920x1080
//
// `opacity` is how present the pattern is (scenes turn it down behind dense content); the ground is always solid.
// `custom` is a brand's own background/scene.mjs: export default function (ctx, t, kit), with the same kit the
// generators below get. `makeCanvas(w, h)` gives an offscreen canvas, for grain; without it there's no grain.
import { mix, alpha, luminance, DEFAULT_THEME, DEFAULT_STYLE } from './theme.mjs';

export const W = 1920, H = 1080, TAU = Math.PI * 2;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a, b, k) => a + (b - a) * k;

/** A seeded random generator (mulberry32). */
export function random(seed) {
  let s = (seed * 0x9e3779b9) | 0;
  return () => { s = (s + 0x6d2b79f5) | 0; let x = Math.imul(s ^ (s >>> 15), 1 | s); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
}

/** What each generator is, for the page and the agent. */
export const GENERATORS = {
  network: { label: 'Network', about: 'nodes drifting, linking when they come close' },
  mesh: { label: 'Gradient mesh', about: 'soft pools of color sliding through each other' },
  sweep: { label: 'Light sweep', about: 'a band of light crossing a grainy ground' },
  grid: { label: 'Grid', about: 'a precise grid scrolling, cells lighting up' },
  paper: { label: 'Paper', about: 'printed stock: fibre, specks, a soft-lit sheet' },
  lines: { label: 'Flowing lines', about: 'contour lines breathing like a landscape' },
  shapes: { label: 'Shapes', about: 'large quiet geometry turning slowly' },
  halftone: { label: 'Halftone', about: 'print dots swelling in a slow wave' },
  bars: { label: 'Bars', about: 'hard slabs sliding in steps' },
  solid: { label: 'Solid', about: 'one flat color' },
};

const wash = (ctx, k, { x = 1350, y = -180, r = 1450, lift = 0.14 } = {}) => {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, mix(k.C.ink, k.dark ? k.C.cream : k.C.orange, k.dark ? lift : lift * 0.7)); g.addColorStop(0.7, mix(k.C.ink, k.C.ink800, 0.6)); g.addColorStop(1, k.C.ink);
  ctx.fillStyle = g; ctx.fillRect(-2, -2, W + 4, H + 4);
};
const flat = (ctx, color) => { ctx.fillStyle = color; ctx.fillRect(-2, -2, W + 4, H + 4); };

const draw = {
  solid(ctx, t, k) { flat(ctx, k.C.ink); },

  network(ctx, t, k) {
    wash(ctx, k);
    const r = random(k.seed), n = Math.round(54 * k.density), reach = 250 * k.scale;
    const pts = Array.from({ length: n }, () => {
      const x = r() * W, y = r() * H, ax = 30 + r() * 70, ay = 30 + r() * 60, p = r() * TAU, q = r() * TAU, d = r() < 0.5 ? 1 : -1;
      return { x: x + Math.cos(k.turn(d) + p) * ax, y: y + Math.sin(k.turn(d) + q) * ay, hub: r() < 0.12, s: 1.6 + r() * 1.6 };
    });
    ctx.lineWidth = 1.2;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y);
      if (d > reach) continue;
      ctx.strokeStyle = alpha(pts[i].hub || pts[j].hub ? k.C.orange : k.C.cream, (1 - d / reach) * 0.2 * k.amount);
      ctx.beginPath(); ctx.moveTo(pts[i].x, pts[i].y); ctx.lineTo(pts[j].x, pts[j].y); ctx.stroke();
    }
    for (const p of pts) {
      if (p.hub) { const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 34); g.addColorStop(0, alpha(k.C.orange, 0.3 * k.amount)); g.addColorStop(1, alpha(k.C.orange, 0)); ctx.fillStyle = g; ctx.fillRect(p.x - 34, p.y - 34, 68, 68); }
      ctx.fillStyle = alpha(p.hub ? k.C.orange : k.C.cream, (p.hub ? 0.8 : 0.4) * k.amount);
      ctx.beginPath(); ctx.arc(p.x, p.y, p.hub ? p.s * 1.8 : p.s, 0, TAU); ctx.fill();
    }
  },

  mesh(ctx, t, k) {
    flat(ctx, k.C.ink);
    const r = random(k.seed), tints = [k.C.orangeLo, k.C.orange, mix(k.C.ink, k.C.cream, 0.32), k.C.orangeHi, mix(k.C.ink, k.C.orange, 0.5)];
    const n = Math.max(3, Math.round(5 * k.density));
    for (let i = 0; i < n; i++) {
      const cx = W * (0.05 + 0.9 * r()), cy = H * (r() < 0.5 ? -0.05 + r() * 0.25 : 0.8 + r() * 0.3), d = i % 2 ? 1 : -1, p = r() * TAU, size = (560 + r() * 420) * k.scale;
      const x = cx + Math.cos(k.turn(d) + p) * 260, y = cy + Math.sin(k.turn(d) + p) * 130;
      const g = ctx.createRadialGradient(x, y, 0, x, y, size), c = tints[i % tints.length], a = (k.dark ? 0.42 : 0.5) * k.amount;
      // Eased stops: a plain two-stop gradient shows its edge as a ring.
      for (let s = 0; s <= 8; s++) { const q = s / 8; g.addColorStop(q, alpha(c, a * (1 - q * q * (3 - 2 * q)))); }
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }
  },

  sweep(ctx, t, k) {
    wash(ctx, k, { x: 300, y: -300, r: 1900, lift: 0.1 });
    const u = k.phase(1), rad = ((k.angle ?? 24) * Math.PI) / 180, span = W + 1800, x = -900 + u * span;
    // The band fades out at both ends, so the wrap is never seen.
    const a = Math.sin(Math.PI * u) ** 0.7 * k.amount;
    ctx.save(); ctx.translate(x, H / 2); ctx.rotate(rad);
    for (const [w, c, o] of [[620 * k.scale, k.C.orange, 0.2], [240 * k.scale, k.dark ? k.C.cream : '#ffffff', k.dark ? 0.12 : 0.5]]) {
      const g = ctx.createLinearGradient(-w, 0, w, 0);
      for (let s = 0; s <= 8; s++) { const q = s / 8; g.addColorStop(q, alpha(c, o * a * Math.sin(Math.PI * q) ** 2)); }
      ctx.fillStyle = g; ctx.fillRect(-w, -1700, w * 2, 3400);
    }
    ctx.restore();
  },

  grid(ctx, t, k) {
    flat(ctx, k.C.ink);
    const c = Math.round(96 * k.scale), off = (k.phase(2) * c * 2) % c, r = random(k.seed);
    ctx.fillStyle = alpha(k.C.cream, 0.1 * k.amount);
    for (let x = -c; x < W + c; x += c) ctx.fillRect(x + off, 0, 1.5, H);
    for (let y = -c; y < H + c; y += c) ctx.fillRect(0, y + off, W, 1.5);
    const n = Math.round(14 * k.density);
    for (let i = 0; i < n; i++) {
      // Cells travel with the grid and are dark whenever they'd have to jump.
      const gx = Math.floor(r() * (W / c + 1)), gy = Math.floor(r() * (H / c + 1)), u = (k.phase(1) + r()) % 1, drift = ((k.phase(2) * 2) % 1) * c, on = Math.max(0, Math.sin(TAU * u)) ** 3 * Math.sin(Math.PI * ((k.phase(2) * 2) % 1)) ** 0.5;
      ctx.fillStyle = alpha(i % 3 ? k.C.cream : k.C.orange, (i % 3 ? 0.09 : 0.42) * on * k.amount);
      ctx.fillRect((gx - 1) * c + drift + 1.5, (gy - 1) * c + drift + 1.5, c - 1.5, c - 1.5);
    }
  },

  paper(ctx, t, k) {
    flat(ctx, k.C.ink);
    const lx = W * (0.5 + 0.32 * Math.cos(k.turn(1))), ly = H * (0.2 + 0.12 * Math.sin(k.turn(1)));
    // Light and shade each fade to their own color at zero: one gradient between the two goes muddy halfway.
    for (const [c, near, far] of k.dark ? [[k.C.cream, 0.07, 0], ['#000000', 0, 0.22]] : [['#ffffff', 0.5, 0], [mix(k.C.ink, k.C.cream, 0.5), 0, 0.1]]) {
      const g = ctx.createRadialGradient(lx, ly, 0, lx, ly, 1500);
      g.addColorStop(0, alpha(c, near * k.amount)); g.addColorStop(1, alpha(c, far * k.amount));
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }
    // Fibres and specks sit in the sheet: a new sheet a few times a second, like stop-motion.
    const sheet = Math.floor(k.phase(1) * k.loop * 4), r = random(k.seed + sheet % 6);
    ctx.lineWidth = 1.1; ctx.lineCap = 'round';
    for (let i = 0; i < 150 * k.density; i++) {
      const x = r() * W, y = r() * H, a = r() * TAU, l = 6 + r() * 26, b = a + (r() - 0.5) * 1.6;
      ctx.strokeStyle = alpha(k.C.cream, (0.05 + r() * 0.09) * k.amount);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.quadraticCurveTo(x + Math.cos(a) * l * 0.5, y + Math.sin(a) * l * 0.5, x + Math.cos(b) * l, y + Math.sin(b) * l); ctx.stroke();
    }
    for (let i = 0; i < 26 * k.density; i++) {
      ctx.fillStyle = alpha(r() < 0.25 ? k.C.orange : k.C.cream, (0.12 + r() * 0.22) * k.amount);
      ctx.beginPath(); ctx.arc(r() * W, r() * H, 0.8 + r() * 1.8, 0, TAU); ctx.fill();
    }
  },

  lines(ctx, t, k) {
    wash(ctx, k, { x: 960, y: 1500, r: 1700, lift: 0.08 });
    const r = random(k.seed), n = Math.round(26 * k.density), waves = Array.from({ length: 3 }, (_, i) => ({ f: (0.7 + r() * 1.1) * (i + 1), a: (120 - i * 34) * k.scale, p: r() * TAU, d: i % 2 ? -1 : 1 }));
    for (let i = 0; i < n; i++) {
      const v = i / (n - 1), lit = i === Math.round(n * 0.62);
      ctx.strokeStyle = lit ? alpha(k.C.orange, 0.85 * k.amount) : alpha(k.C.cream, lerp(0.05, 0.22, v) * k.amount); ctx.lineWidth = lit ? 2.4 : 1.4;
      ctx.beginPath();
      for (let x = -20; x <= W + 20; x += 24) {
        let y = lerp(H * 0.12, H * 1.06, v);
        for (const w of waves) y += Math.sin((x / W) * TAU * w.f + w.p + v * 2.4 + k.turn(w.d)) * w.a * lerp(0.35, 1, v);
        x < 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  },

  shapes(ctx, t, k) {
    flat(ctx, k.C.ink);
    const r = random(k.seed), tints = k.dark ? [mix(k.C.ink, k.C.cream, 0.07), mix(k.C.ink, k.C.orange, 0.2), mix(k.C.ink, k.C.cream, 0.12), k.C.orange] : [k.C.ink800, mix(k.C.ink, k.C.orange, 0.13), mix(k.C.ink, '#ffffff', 0.5), k.C.orange];
    const spots = [[0.04, 0.12], [0.94, 0.86], [0.88, 0.06], [0.1, 0.98], [0.5, 1.08], [0.56, -0.1]], n = Math.min(spots.length, Math.max(3, Math.round(5 * k.density)));
    for (let i = 0; i < n; i++) {
      const [sx, sy] = spots[i], size = (i === 3 ? 170 : 300 + r() * 220) * k.scale, p = r() * TAU, d = i % 2 ? 1 : -1, kind = Math.floor(r() * 4);
      ctx.save();
      ctx.translate(sx * W + Math.cos(k.turn(d) + p) * 46, sy * H + Math.sin(k.turn(d) + p) * 34); ctx.rotate(p + k.turn(d));
      ctx.globalAlpha *= clamp(k.amount); ctx.fillStyle = tints[i % tints.length];
      ctx.beginPath();
      if (kind === 0) ctx.arc(0, 0, size, 0, TAU);
      else if (kind === 1) { ctx.moveTo(-size * 0.7, -size * 0.7); ctx.arc(-size * 0.7, -size * 0.7, size * 1.5, 0, Math.PI / 2); ctx.closePath(); }
      else if (kind === 2) { ctx.arc(0, 0, size, 0, TAU); ctx.arc(0, 0, size * 0.58, 0, TAU, true); }
      else ctx.roundRect(-size * 0.8, -size * 0.8, size * 1.6, size * 1.6, Math.min(size * 0.8, k.corner * 5));
      ctx.fill(); ctx.restore();
    }
  },

  halftone(ctx, t, k) {
    flat(ctx, k.C.ink);
    const c = 34 * k.scale, r = random(k.seed), p = r() * TAU, rad = ((k.angle ?? 20) * Math.PI) / 180, ux = Math.cos(rad), uy = Math.sin(rad);
    ctx.fillStyle = alpha(k.C.orange, 0.62 * k.amount);
    ctx.beginPath();
    for (let j = -1; j * c * 0.866 < H + c; j++) for (let i = -1; i * c < W + c; i++) {
      const x = i * c + (j % 2 ? c / 2 : 0), y = j * c * 0.866, s = (x * ux + y * uy) / 1500;
      const wave = 0.5 + 0.5 * Math.sin(s * TAU + p - k.turn(1)), edge = clamp((Math.hypot((x - W / 2) / (W / 2), (y - H / 2) / (H / 2)) - 0.62) / 0.75);
      const q = c * 0.5 * wave * edge;
      if (q > 0.5) { ctx.moveTo(x + q, y); ctx.arc(x, y, q, 0, TAU); }
    }
    ctx.fill();
  },

  bars(ctx, t, k) {
    flat(ctx, k.C.ink);
    const r = random(k.seed), n = Math.max(4, Math.round(9 * k.density)), beats = Math.max(4, Math.round(k.loop * 1.5));
    const u = k.phase(1) * beats, beat = Math.floor(u), f = clamp((u - beat) / 0.28), e = 1 - (1 - f) ** 4;
    const at = (row, b) => { const q = random(k.seed * 31 + row * 97 + (((b % beats) + beats) % beats) * 7); return { x: Math.round(q() * 12) / 12, w: (1 + Math.floor(q() * 3)) / 12 }; };
    const h = H / n;
    for (let i = 0; i < n; i++) {
      const hot = r() < 0.2, move = (b) => Math.floor((b + i) / 3) * 3, a = at(i, move(beat - 1)), b = at(i, move(beat)), x = lerp(a.x, b.x, e) * W, w = lerp(a.w, b.w, e) * W;
      // The middle rows stay quiet: that's where words go.
      const mid = 1 - 0.75 * Math.sin((Math.PI * (i + 0.5)) / n);
      ctx.fillStyle = hot ? alpha(k.C.orange, clamp((mid ** 2 * 1.4 - 0.02) * k.amount)) : alpha(k.C.cream, 0.11 * k.amount);
      ctx.fillRect(x, i * h, w, h + 0.5);
    }
  },
};

/** Grain: one noise tile per brand, shifted a dozen times a second. */
function grainTile(makeCanvas, light, seed) {
  const S = 256, cv = makeCanvas(S, S), c = cv.getContext('2d'), img = c.createImageData(S, S), r = random(seed + 501);
  for (let i = 0; i < img.data.length; i += 4) { const v = r(); img.data[i] = img.data[i + 1] = img.data[i + 2] = light ? 255 : 0; img.data[i + 3] = Math.floor(v * v * 255); }
  c.putImageData(img, 0, 0);
  return cv;
}

/** The painter for a theme's background. */
export function makeBackground(theme, { makeCanvas = null, custom = null } = {}) {
  const C = theme.colors || DEFAULT_THEME.colors, style = theme.style || DEFAULT_STYLE, bg = style.background;
  const loop = bg.loop || 12, dark = luminance(C.ink) < luminance(C.cream), rounds = Math.max(1, Math.round(bg.speed ?? 1));
  const grain = bg.grain ?? ({ sweep: 0.8, paper: 1, mesh: 0.5 }[bg.type] ?? 0);
  let tile = null;
  return (ctx, t, { opacity = 1 } = {}) => {
    const u = (((t % loop) + loop) % loop) / loop;
    const k = {
      W, H, TAU, C, dark, loop, corner: style.corner, seed: bg.seed ?? 7, density: bg.density ?? 1, scale: Math.max(0.3, bg.scale ?? 1), angle: bg.angle,
      amount: opacity * (bg.intensity ?? 1), clamp, lerp, mix, alpha, random, style, fonts: theme.fonts,
      /** 0..1, going round n times a loop. */ phase: (n = 1) => (u * n * rounds) % 1,
      /** An angle going round n times a loop (negative: backwards). */ turn: (n = 1) => TAU * u * n * rounds,
    };
    ctx.save();
    if (custom) custom(ctx, t, k); else (draw[bg.type] || draw.solid)(ctx, t, k);
    ctx.restore();
    if (grain > 0 && makeCanvas) {
      tile ||= grainTile(makeCanvas, dark, k.seed);
      const r = random(Math.floor(u * Math.round(loop * 12)) + 1), dx = Math.floor(r() * 256), dy = Math.floor(r() * 256);
      ctx.save(); ctx.globalAlpha *= (dark ? 0.1 : 0.055) * grain * opacity;
      ctx.translate(-dx, -dy); ctx.fillStyle = ctx.createPattern(tile, 'repeat'); ctx.fillRect(0, 0, W + 256, H + 256);
      ctx.restore();
    }
  };
}
