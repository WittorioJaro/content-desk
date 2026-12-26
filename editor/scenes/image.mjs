// Image: a logo, screenshot or photo of yours on the picture (from the project folder). Drag it where you want
// it in the editor; corners resize. props: { image: "/abs/path.png", width: 520 (logical px), frame: card | none,
// radius: 18 }
export const meta = { duration: 4, layer: 'over', label: 'image' };
export const cues = [{ kind: 'in', at: '.12' }];
export const fields = [
  { key: 'frame', type: 'select', label: 'Frame', options: [['card', 'Rounded, shadow'], ['none', 'As is']] },
  { key: 'radius', type: 'number', label: 'Corners', min: 0, max: 80, step: 2 },
];
export const defaults = { width: 660, frame: 'card', radius: 18 };

let img = null;
export async function setup(api, p, { dir }) {
  img = null;
  if (p.image) img = await api.loadImage(p.image.startsWith('/') ? p.image : `${dir}/${p.image}`);
}

export default function render(ctx, t, api, p0) {
  const p = { ...defaults, ...p0 };
  if (!img) return;
  const { W, H } = api;
  const w = Number(p.width) || 520, h = (w * img.height) / img.width;
  const r = api.rise(t, 0.1, { dist: 64, dur: 0.72 });
  const a = r.alpha * api.out(t, 0.32);
  if (a <= 0) return;
  const x = W / 2 - w / 2, y = H / 2 - h / 2 + r.dy, rad = p.frame === 'none' ? 0 : Number(p.radius ?? 18);
  ctx.save();
  ctx.globalAlpha = a;
  if (p.frame !== 'none') { ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 40; ctx.shadowOffsetY = 14; ctx.fillStyle = '#111'; api.rr(ctx, x, y, w, h, rad); ctx.fill(); ctx.shadowColor = 'transparent'; }
  api.rr(ctx, x, y, w, h, rad); ctx.clip();
  ctx.drawImage(img, x, y, w, h);
  ctx.restore();
}
