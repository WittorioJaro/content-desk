// Number reveal (full frame): the number is the visual. Optional comparison: a tall faint bar (the alternative)
// next to a short orange one (this), landing when the number lands.
// props: { value: 9, prefix?: "", unit?: "€/mo", decimals?: 0, from?: 0, compare?: 0.18 (this / alternative, 0..1), invert?: false }
export const meta = { duration: 5, layer: 'full', label: 'number' };
export const cues = [{ kind: 'count', at: '.2', len: '1.35' }, { kind: 'land', at: '1.6' }];
export const fields = [
  { key: 'value', type: 'number', label: 'Number' },
  { key: 'prefix', type: 'text', label: 'Before' },
  { key: 'unit', type: 'text', label: 'Unit' },
];
export const defaults = { value: 9, unit: '€/mo' };

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.85 });
  const out = api.out(t, 0.42);
  ctx.save(); ctx.globalAlpha = out;
  const hasBars = p.compare != null;
  const x = hasBars ? 620 : api.W / 2, y = 640;
  const maxNumW = hasBars ? 720 : api.W - 320;
  if (!hasBars) {
    for(let i=0;i<=60;i++){
      const k=api.anim(t,0.04+i*0.018,0.75+i*0.018);
      ctx.fillStyle=i%10 ? api.cream(0.38) : api.C.orange;
      ctx.fillRect(240+24*i, 790, i%10 ? 2 : 4, -(i%10 ? 18 : 48)*k);
    }
  }
  const numW = api.number(ctx, t, Number(p.value), x, y, { start: 0.15, dur: 1.65, size: 296, prefix: p.prefix || '', unit: p.unit || '', decimals: p.decimals || 0, from: p.from || 0, align: 'center', maxWidth: maxNumW });
  if (hasBars) {
    const base = 760;
    const unitW = p.unit ? api.measure(ctx, p.unit, { size: 44, mono: true }) + 40 : 0;
    const bx = Math.min(1480, Math.max(1260, Math.round(x + numW / 2 + unitW + 90)));
    const tallK = api.anim(t, 0.6, 1.8, api.Ease.travel), shortK = api.anim(t, 1.6, 2.3, api.Ease.settle);
    const thisV = Math.max(0.04, Math.min(1, p.compare));
    const [tallV, shortV] = p.invert ? [thisV, 1] : [1, thisV];
    api.bar(ctx, bx, base - 460, 64, 460, tallV, tallK, { color: 'cream', track: false });
    ctx.strokeStyle = api.cream(0.16); ctx.lineWidth = 1;
    api.bar(ctx, bx + 110, base - 460, 64, 460, shortV, shortK, { color: 'orange', track: false });
    ctx.strokeStyle = api.cream(0.13); api.line(ctx, bx - 40, base + 0.5, bx + 214, base + 0.5);
  }
  ctx.restore();
}
