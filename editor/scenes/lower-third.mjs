// Lower third: a name, a tool or a place, 1-3 words, on a small glass pill with one orange dot.
// props: { text: "Supabase", mono: false, icon?: "database", side: "left" | "right" }
export const meta = { duration: 4, layer: 'over', label: 'lower third' };
export const cues = [{ kind: 'in', at: '.12' }];
export const fields = [
  { key: 'text', type: 'text', label: 'Text' },
  { key: 'font', type: 'select', label: 'Font', options: [['rubik', 'Rubik'], ['rubik-italic', 'Rubik Italic'], ['mono', 'Fira Mono']] },
  { key: 'size', type: 'number', label: 'Size', min: 20, max: 90, step: 2 },
  { key: 'color', type: 'select', label: 'Color', options: [['cream', 'Cream'], ['orange', 'Orange'], ['white', 'White'], ['ink', 'Ink']] },
  { key: 'side', type: 'select', label: 'Side', options: [['left', 'Left'], ['right', 'Right']] },
];
export const defaults = { text: 'Your name', side: 'left' };

export default function render(ctx, t, api, p) {
  const { W, H } = api;
  const st = api.textStyle(p, { font: p.mono ? 'mono' : 'rubik', weight: 600 });
  const iconW = p.icon ? 56 : 0;
  const baseSize = Number(p.size) || 40;
  const maxTextW = W - 280 - baseSize * 1.5 - 34 - iconW;
  const size = api.fitSize ? api.fitSize(ctx, p.text, { size: baseSize, weight: st.weight, mono: st.mono, italic: st.italic, tracking: -0.02 }, maxTextW) : baseSize;
  const padX = size * 0.75, h = size * 2.1;
  const tw = api.measure(ctx, p.text, { size, weight: st.weight, mono: st.mono, italic: st.italic, tracking: -0.02 });
  const w = Math.min(W - 280, padX * 2 + tw + 34 + iconW);
  // Avoid colliding with the bottom-right PiP circle when active.
  const side = p.side === 'right' && !api.pipRect ? 'right' : 'left';
  const x = side === 'right' ? W - 140 - w : 140, y = H - 120 - h;
  const k = api.anim(t, 0.03, 0.68);
  const out = api.out(t, 0.32);
  const a = Math.min(1, k * 1.4) * out;
  if (a <= 0) return;
  const reveal = api.anim(t, 0.12, 0.67, api.Ease.travel);
  ctx.save();
  ctx.globalAlpha = a;
  ctx.translate((side === 'left' ? -1 : 1) * (1-k)*55, 0);
  api.card(ctx, x, y, w, h, { radius: 12, focus: 0 });
  // orange dot, the one focal point
  const dk = api.anim(t, 0.5, 0.95, api.Ease.settle);
  ctx.fillStyle = api.orange(0.25 * dk); ctx.beginPath(); ctx.arc(x + padX + 6, y + h / 2, 12 * dk, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = api.C.orange; ctx.beginPath(); ctx.arc(x + padX + 6, y + h / 2, 5.5 * dk, 0, Math.PI * 2); ctx.fill();
  if (p.icon) api.icon(ctx, p.icon, x + padX + 34 + 22, y + h / 2, 36, reveal);
  ctx.save();
  ctx.beginPath(); ctx.rect(x + padX + 30 + iconW, y, (tw + 20) * reveal, h); ctx.clip();
  api.text(ctx, p.text, x + padX + 34 + iconW, y + h / 2 + size * 0.35, { size, weight: st.weight, mono: st.mono, italic: st.italic, color: st.color, tracking: -0.02 });
  ctx.restore();
  ctx.restore();
}
