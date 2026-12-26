// Text: your own words on the picture, in the house type. Drag it where you want it in the editor; corners
// resize. props: { text: "your *words*" (a second line after \n), font: rubik | rubik-italic | mono, weight,
// size, color: cream | orange | white | ink, align, backdrop: shadow | pill | none }
export const meta = { duration: 3, layer: 'over', label: 'text' };
export const cues = [{ kind: 'in', at: '.12' }];
export const fields = [
  { key: 'text', type: 'text', label: 'Text', multiline: true },
  { key: 'font', type: 'select', label: 'Font', options: [['rubik', 'Rubik'], ['rubik-italic', 'Rubik Italic'], ['mono', 'Fira Mono']] },
  { key: 'weight', type: 'select', label: 'Weight', options: [[400, 'Regular'], [500, 'Medium'], [600, 'Semibold'], [700, 'Bold'], [800, 'Black']] },
  { key: 'size', type: 'number', label: 'Size', min: 16, max: 320, step: 2 },
  { key: 'color', type: 'select', label: 'Color', options: [['cream', 'Cream'], ['orange', 'Orange'], ['white', 'White'], ['ink', 'Ink']] },
  { key: 'align', type: 'select', label: 'Align', options: [['left', 'Left'], ['center', 'Center'], ['right', 'Right']] },
  { key: 'backdrop', type: 'select', label: 'Behind', options: [['shadow', 'Soft shadow'], ['pill', 'Pill'], ['none', 'Nothing']] },
];
export const defaults = { text: 'Your *text*', font: 'rubik', weight: 600, size: 106, color: 'cream', align: 'center', backdrop: 'shadow' };

export default function render(ctx, t, api, p0) {
  const p = { ...defaults, ...p0 };
  const { W, H } = api;
  const st = api.textStyle(p), size = Number(p.size) || 88, align = p.align || 'center';
  const lines = String(p.text ?? '').split('\n');
  const lh = size * 1.12, x = W / 2, y0 = H / 2 - ((lines.length - 1) * lh) / 2 + size * 0.35;
  const r = api.rise(t, 0.1, { dist: 58, dur: 0.67 });
  const a = r.alpha * api.out(t, 0.32);
  if (a <= 0) return;
  const widths = lines.map((l) => api.measure(ctx, l, { size, weight: st.weight, mono: st.mono, italic: st.italic }));
  const wMax = Math.max(1, ...widths);
  const left = align === 'left' ? x - wMax / 2 : align === 'right' ? x + wMax / 2 : x;
  ctx.save();
  if (p.backdrop === 'pill') {
    const padX = size * 0.5, padY = size * 0.32, bh = lines.length * lh + padY * 2 - (lh - size);
    ctx.globalAlpha = a;
    api.card(ctx, x - wMax / 2 - padX, y0 - size * 0.95 - padY + r.dy, wMax + padX * 2, bh, { radius: Math.min(bh / 2, size * 0.6), focus: 0 });
  } else if (p.backdrop !== 'none') {
    ctx.globalAlpha = a * 0.7;
    ctx.translate(x, H / 2 + r.dy);
    ctx.scale((wMax + size * 3) / 2, (lines.length * lh + size * 1.6) / 2);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, 'rgba(11,10,9,.6)'); g.addColorStop(1, 'rgba(11,10,9,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
  lines.forEach((l, i) => api.text(ctx, l, align === 'center' ? x : left, y0 + i * lh + r.dy, { size, align, alpha: a, weight: st.weight, mono: st.mono, italic: st.italic, color: st.color }));
}
