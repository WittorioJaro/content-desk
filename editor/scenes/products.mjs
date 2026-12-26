// Installed app icons or verified logos. props: { items: ["T3 Code", "OpenBot"] } or [{label, detail?, image?}] inside items.
export const meta = { duration: 6, layer: 'full', label: 'products' };
export const cues = [{ kind: 'pop', at: '.1+i*.19', each: 'items' }];
export const catalog = {
  category: 'ui', family: 'logo-cards', motion: 'staggered-cards',
  tags: ['brands', 'logos', 'product', 'subscriptions', 'apps', 'tools'],
  intents: ['introduce an app using its logo', 'compare AI subscriptions'],
};
let logos;
export async function setup(api, p, { dir }) {
  logos = await Promise.all(p.items.map(item => api.loadImage(dir + '/' + item.image)));
}

export default function render(ctx, t, api, p) {
  const count = p.items.length, single = count === 1;
  if (!single) api.background(ctx, t, { opacity: 0.6 });
  const step = Math.min(510, (api.W - 260) / count);
  p.items.forEach(({ label, detail }, i) => {
    const k = api.anim(t, 0.08 + i * 0.19, 0.76 + i * 0.19);
    if (!k) return;
    const x = single ? 150 : api.W / 2 + (i - (count - 1) / 2) * step;
    const y = (single ? api.H - 185 : api.H / 2) + 86 * (1 - k);
    ctx.save();
    ctx.globalAlpha = k * api.out(t, 0.32);
    const w = single ? 162 + api.measure(ctx, label, { size: 46, weight: 600 }) : step - 36;
    api.card(ctx, single ? x : x - w / 2, y - (single ? 66 : 215), w, single ? 132 : 430, { radius: 14 });
    const size = single ? 90 : 172, left = single ? x + 20 : x - size / 2, top = single ? y - 45 : y - 151;
    ctx.fillStyle = '#fffaf3';
    ctx.beginPath(); ctx.roundRect(left, top, size, size, size * 0.24); ctx.fill();
    const pad = size * 0.11;
    const lift = api.anim(t, 0.2 + i * 0.19, 0.96 + i * 0.19);
    ctx.save(); ctx.translate(0, 10 * (1 - lift));
    ctx.drawImage(logos[i], left + pad, top + pad, size - pad * 2, size - pad * 2);
    ctx.restore();
    api.text(ctx, label, single ? x + 128 : x, y + (single ? 16 : 108), { align: single ? 'left' : 'center', size: single ? 46 : 54, weight: 600, maxWidth: w - (single ? 148 : 48) });
    if (detail && !single) api.text(ctx, detail, x, y + 165, { align: 'center', size: 32, color: api.C.orange, maxWidth: w - 48 });
    ctx.restore();
  });
}
