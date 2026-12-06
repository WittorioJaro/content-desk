// Number reveal (full frame): the number is the visual. Optional comparison: a tall faint bar (the alternative)
// next to a short orange one (this), landing when the number lands.
// props: { value: 9, prefix?: "", unit?: "€/mo", decimals?: 0, from?: 0, compare?: 0.18 (this / alternative, 0..1), invert?: false }
export const meta = { duration: 5, layer: 'full', label: 'number' };
export const fields = [
  { key: 'value', type: 'number', label: 'Number' },
  { key: 'prefix', type: 'text', label: 'Before' },
  { key: 'unit', type: 'text', label: 'Unit' },
];
export const defaults = { value: 9, unit: '€/mo' };

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.85 });
  const out = api.out(t, 0.6);
  ctx.save(); ctx.globalAlpha = out;
  const hasBars = p.compare != null;
  const x = hasBars ? 700 : api.W / 2, y = 640;
  api.number(ctx, t, Number(p.value), x, y, { start: 0.4, dur: 1.6, size: 260, prefix: p.prefix || '', unit: p.unit || '', decimals: p.decimals || 0, from: p.from || 0, align: hasBars ? 'center' : 'center' });
  if (hasBars) {
    const base = 760, bx = 1300;
    const tallK = api.anim(t, 0.6, 1.8, api.Ease.inOutCubic), shortK = api.anim(t, 1.6, 2.3, api.Ease.outBack);
    const thisV = Math.max(0.04, Math.min(1, p.compare));
    const [tallV, shortV] = p.invert ? [thisV, 1] : [1, thisV];
    api.bar(ctx, bx, base - 460, 64, 460, tallV, tallK, { color: 'cream', track: false });
    ctx.strokeStyle = api.cream(0.16); ctx.lineWidth = 1;
    api.bar(ctx, bx + 110, base - 460, 64, 460, shortV, shortK, { color: 'orange', track: false });
    ctx.strokeStyle = api.cream(0.13); api.line(ctx, bx - 40, base + 0.5, bx + 214, base + 0.5);
  }
  ctx.restore();
}
