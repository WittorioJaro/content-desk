// Show one app delegating work to another. props: { items: ["OpenBot", "T3 Code"] }
export const meta = { duration: 6, layer: 'full', label: 'product handoff' };
export const cues = [{ kind: 'in', at: '.12' }, { kind: 'move', at: '.95' }, { kind: 'pop', at: '1.46' }];
export const catalog = {
  category: 'process', family: 'app-handoff', motion: 'arrow-reveal',
  tags: ['handoff', 'integration', 'apps', 'delegation', 'threads', 'workflow'],
  intents: ['one application starts a task in another'],
};
let logos;
export async function setup(api, p, { dir }) {
  logos = await Promise.all(p.items.map(item => api.loadImage(dir + '/' + item.image)));
}

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.6 });
  const step = 810;
  const k = api.anim(t, 0.48, 1.82, api.Ease.travel);
  ctx.save();
  ctx.globalAlpha = api.out(t, 0.32) * Math.min(1, k * 5);
  ctx.strokeStyle = api.C.orange;
  ctx.lineWidth = 8;
  ctx.lineCap = 'round';
  ctx.translate(api.W / 2 - 132, api.H / 2);
  ctx.beginPath();
  ctx.moveTo(0, 0); ctx.lineTo(264 * k, 0);
  ctx.lineTo(238 * k, -24); ctx.moveTo(264 * k, 0); ctx.lineTo(238 * k, 24);
  ctx.stroke(); ctx.restore();
  p.items.forEach(({ label, detail }, i) => {
    const k = api.anim(t, 0.08 + i * 1.36, 0.76 + i * 1.36);
    if (!k) return;
    const x = api.W / 2 + (i - 0.5) * step;
    const y = api.H / 2 + 86 * (1 - k);
    ctx.save();
    ctx.globalAlpha = k * api.out(t, 0.32);
    const w = 480;
    api.card(ctx, x - w / 2, y - 215, w, 430, { radius: 14 });
    const size = 172, left = x - size / 2, top = y - 151;
    ctx.fillStyle = '#fffaf3';
    ctx.beginPath(); ctx.roundRect(left, top, size, size, size * 0.24); ctx.fill();
    const pad = size * 0.11;
    const lift = api.anim(t, 0.2 + i * 0.19, 0.96 + i * 0.19);
    ctx.save(); ctx.translate(0, 10 * (1 - lift));
    ctx.drawImage(logos[i], left + pad, top + pad, size - pad * 2, size - pad * 2);
    ctx.restore();
    api.text(ctx, label, x, y + 108, { align: 'center', size: 54, weight: 600, maxWidth: w - 48 });
    if (detail) api.text(ctx, detail, x, y + 165, { align: 'center', size: 32, color: api.C.orange, maxWidth: w - 48 });
    ctx.restore();
  });
}
