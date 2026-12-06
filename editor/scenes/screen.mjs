// Real UI in a Screen block (full frame): a screenshot rises in, slow push-in, one region highlighted with an
// orange outline that draws on. props: { image: "shot.png" (in this folder), highlight?: { x, y, w, h, at: 1.6 } (0..1 of the image), tilt?: 0 }
export const meta = { duration: 5, layer: 'full', label: 'screen' };

let img = null;
export async function setup(api, p, { dir }) {
  if (p.image) img = await api.loadImage(p.image.startsWith('/') ? p.image : `${dir}/${p.image}`);
}

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.5 });
  const out = api.out(t, 0.6);
  const ar = img ? img.width / img.height : 16 / 10;
  let w = 1400, h = w / ar;
  if (h > 800) { h = 800; w = h * ar; }
  const k = api.anim(t, 0.2, 1.2);
  const push = api.anim(t, 0.2, api.duration, api.Ease.linear);
  const hl = p.highlight ? { ...p.highlight, k: api.anim(t, p.highlight.at ?? 1.6, (p.highlight.at ?? 1.6) + 1.0, api.Ease.inOutCubic) } : null;
  api.screen(ctx, img, (api.W - w) / 2, (api.H - h) / 2, w, h, { k, push, tilt: p.tilt || 0, alpha: out, highlight: hl });
}
