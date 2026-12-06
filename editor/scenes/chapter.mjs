// Chapter card (full frame): index number and a ≤ 6 word headline with one *accent* word. For moving to a new
// part of the video. props: { index: 2, text: "how much it *costs*", icon?: "coin" }
export const meta = { duration: 3, layer: 'full', label: 'chapter' };
export const fields = [
  { key: 'index', type: 'number', label: 'Number', min: 1, max: 99, step: 1 },
  { key: 'text', type: 'text', label: 'Headline' },
];
export const defaults = { index: 1, text: 'how it *started*' };

export default function render(ctx, t, api, p) {
  api.background(ctx, t);
  const out = api.out(t, 0.5);
  ctx.save(); ctx.globalAlpha = out;
  const cx = api.W / 2, cy = api.H / 2;
  const nk = api.anim(t, 0.15, 1.0, api.Ease.outBack);
  if (p.icon) api.node(ctx, cx, cy - 150, 64, nk, { icon: p.icon, focus: api.anim(t, 0.6, 1.4) });
  else if (p.index != null) api.text(ctx, String(p.index).padStart(2, '0'), cx, cy - 90, { size: 120, weight: 700, color: api.C.orange, align: 'center', alpha: Math.min(1, nk * 1.4) });
  const r = api.rise(t, 0.45);
  api.text(ctx, p.text, cx, cy + 70 + r.dy, { size: 84, align: 'center', alpha: r.alpha });
  ctx.restore();
}
