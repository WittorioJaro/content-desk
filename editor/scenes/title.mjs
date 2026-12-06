// Title over the A-roll: one line, ≤ 6 words, one *accent* word. Rises in, holds, eases out at the end.
// props: { text: "how much it *costs*", align: "left" | "center" | "right", y: 0.78 (0..1 of the frame height), size: 72 }
export const meta = { duration: 3.5, layer: 'over', label: 'title' };
export const fields = [
  { key: 'text', type: 'text', label: 'Text' },
  { key: 'font', type: 'select', label: 'Font', options: [['rubik', 'Rubik'], ['rubik-italic', 'Rubik Italic'], ['mono', 'Fira Mono']] },
  { key: 'weight', type: 'select', label: 'Weight', options: [[500, 'Medium'], [600, 'Semibold'], [700, 'Bold'], [800, 'Black']] },
  { key: 'size', type: 'number', label: 'Size', min: 24, max: 200, step: 2 },
  { key: 'color', type: 'select', label: 'Color', options: [['cream', 'Cream'], ['orange', 'Orange'], ['white', 'White'], ['ink', 'Ink']] },
  { key: 'align', type: 'select', label: 'Align', options: [['left', 'Left'], ['center', 'Center'], ['right', 'Right']] },
];
export const defaults = { text: 'how much it *costs*', align: 'left', y: 0.8, size: 72 };

export default function render(ctx, t, api, p) {
  const { W, H } = api;
  const size = p.size || 72, align = p.align || 'left';
  const x = align === 'left' ? 140 : align === 'right' ? W - 140 : W / 2;
  const y = H * (p.y ?? 0.8);
  const r = api.rise(t, 0.15, { dist: 40 });
  const out = api.out(t, 0.5);
  const a = r.alpha * out;
  if (a <= 0) return;
  // A soft dark falloff under the words so they read over any footage (no box).
  const st = api.textStyle(p);
  const w = api.measure(ctx, p.text, { size, weight: st.weight, mono: st.mono, italic: st.italic });
  const cx = align === 'left' ? x + w / 2 : align === 'right' ? x - w / 2 : x;
  ctx.save();
  ctx.globalAlpha = a * 0.75;
  ctx.translate(cx, y - size * 0.35);
  ctx.scale((w + size * 4) / 2, size * 1.9);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, 'rgba(11,10,9,.62)'); g.addColorStop(1, 'rgba(11,10,9,0)');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  api.text(ctx, p.text, x, y + r.dy, { size, align, alpha: a, weight: st.weight, mono: st.mono, italic: st.italic, color: st.color });
}
