// Real UI in a Screen block (full frame): a screenshot rises in, slow push-in, one region highlighted with an
// orange outline that draws on. props: { image: "shot.png" (in this folder), highlight?: { x, y, w, h, at: 1.6 } (0..1 of the image), tilt?: 0 }
export const meta = { duration: 5, layer: 'full', label: 'screen' };
export const cues = [{ kind: 'in', at: '.12' }];

let img = null;
export async function setup(api, p, { dir }) {
  if (p.image) img = await api.loadImage(p.image.startsWith('/') ? p.image : `${dir}/${p.image}`);
}

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.5 });
  const out = api.out(t, 0.42);
  const ar = img ? img.width / img.height : 16 / 10;
  let w = 1520, h = w / ar;
  if (h > 800) { h = 800; w = h * ar; }
  const k = api.anim(t, 0.07, 1.1);
  const push = api.anim(t, 0.2, api.duration, api.Ease.inOutCubic);
  const hl = p.highlight ? { ...p.highlight, k: api.anim(t, p.highlight.at ?? 1.6, (p.highlight.at ?? 1.6) + 1.0, api.Ease.travel) } : null;
  api.screen(ctx, img, (api.W - w) / 2, (api.H - h) / 2, w, h, { k, push, tilt: p.tilt || 0, alpha: out, highlight: hl });
}
