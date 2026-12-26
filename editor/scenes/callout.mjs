// Callout beside the speaker: one big number or 1-2 words popping in on the empty side of the frame.
// props: { value?: 70, prefix?: "", unit?: "views", text?: "*free*", side: "right" | "left", decimals?: 0 }  (text wins over value)
export const meta = { duration: 3, layer: 'over', label: 'callout' };
export const cues = [{ kind: 'pop', at: '.12' }];
export const fields = [
  { key: 'value', type: 'number', label: 'Number' },
  { key: 'unit', type: 'text', label: 'Unit' },
  { key: 'text', type: 'text', label: 'Or words' },
  { key: 'side', type: 'select', label: 'Side', options: [['right', 'Right'], ['left', 'Left']] },
];
export const defaults = { value: 70, unit: 'views', side: 'right' };

export default function render(ctx, t, api, p) {
  const { W, H } = api;
  const side = api.clearSide ? api.clearSide(p.side || 'auto', { avoidPip: false }) : (p.side || 'right');
  const fb = api.faceBox?.();
  // Place in the open half of the frame, guaranteed clear of the speaker's face when detected.
  let x = side === 'right' ? W * 0.75 : W * 0.25;
  if (fb) {
    if (side === 'right') x = Math.max(x, Math.min(W - 320, fb.x + fb.w + 260));
    else x = Math.min(x, Math.max(320, fb.x - 260));
  }
  const y = H * 0.52;
  const maxW = Math.max(320, Math.min(680, side === 'right' ? (W - x - 90) * 2 : (x - 90) * 2));
  const out = api.out(t, 0.32);
  if (out <= 0) return;
  // soft dark pool for contrast over footage
  ctx.save(); ctx.globalAlpha = Math.min(1, api.anim(t, 0, 0.6)) * out * 0.8;
  ctx.translate(x, y - 60); ctx.scale(Math.min(380, maxW * 0.65), 260);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1); g.addColorStop(0, 'rgba(11,10,9,.55)'); g.addColorStop(1, 'rgba(11,10,9,0)');
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, 1, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  // `value` has a default, so words win whenever there are any.
  const text = String(p.text ?? '').trim();
  if (text) {
    const r = api.rise(t, 0.15, { dist: 64, dur: 0.7 });
    api.text(ctx, text, x, y + 30 + r.dy, { size: p.size || 110, align: 'center', alpha: r.alpha * out, maxWidth: maxW, safeMargin: 80 });
  } else if (p.value != null) {
    api.number(ctx, t, Number(p.value), x, y + 40, { start: 0.08, dur: 1.45, size: 186, prefix: p.prefix || '', unit: p.unit || '', decimals: p.decimals || 0, align: 'center', alpha: out, maxWidth: maxW });
  }
}
