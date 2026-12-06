// Callout beside the speaker: one big number or 1-2 words popping in on the empty side of the frame.
// props: { value?: 70, prefix?: "", unit?: "views", text?: "*free*", side: "right" | "left", decimals?: 0 }
export const meta = { duration: 3, layer: 'over', label: 'callout' };
export const fields = [
  { key: 'value', type: 'number', label: 'Number' },
  { key: 'unit', type: 'text', label: 'Unit' },
  { key: 'text', type: 'text', label: 'Or words' },
  { key: 'side', type: 'select', label: 'Side', options: [['right', 'Right'], ['left', 'Left']] },
];
export const defaults = { value: 70, unit: 'views', side: 'right' };

export default function render(ctx, t, api, p) {
  const { W, H } = api;
  const side = p.side || 'right';
  const x = side === 'right' ? W * 0.72 : W * 0.28, y = H * 0.52;
  const out = api.out(t, 0.45);
  if (out <= 0) return;
  // soft dark pool for contrast over footage
  ctx.save(); ctx.globalAlpha = Math.min(1, api.anim(t, 0, 0.6)) * out * 0.8;
  ctx.translate(x, y - 60); ctx.scale(380, 260);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1); g.addColorStop(0, 'rgba(11,10,9,.55)'); g.addColorStop(1, 'rgba(11,10,9,0)');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  if (p.value != null) {
    api.number(ctx, t, Number(p.value), x, y + 40, { start: 0.15, dur: 1.2, size: 200, prefix: p.prefix || '', unit: p.unit || '', decimals: p.decimals || 0, align: 'center', alpha: out });
  } else {
    const r = api.rise(t, 0.15, { dist: 40 });
    api.text(ctx, p.text, x, y + 30 + r.dy, { size: p.size || 110, align: 'center', alpha: r.alpha * out });
  }
}
