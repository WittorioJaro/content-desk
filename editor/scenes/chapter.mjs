// Chapter card (full frame): index number and a ≤ 6 word headline with one *accent* word. For moving to a new
// part of the video. props: { index: 2, text: "how much it *costs*", icon?: "coin" }
export const meta = { duration: 3, layer: 'full', label: 'chapter' };
export const cues = [{ kind: 'in', at: '.12' }];
export const fields = [
  { key: 'index', type: 'number', label: 'Number', min: 1, max: 99, step: 1 },
  { key: 'text', type: 'text', label: 'Headline' },
];
export const defaults = { index: 1, text: 'how it *started*' };

export default function render(ctx, t, api, p) {
  api.background(ctx, t);
  const out = api.out(t, 0.5);
  ctx.save(); ctx.globalAlpha = out;
  const k = api.anim(t, 0.06, 0.84);
  const title = api.rise(t, 0.32, { dist: 82, dur: 0.78 });
  ctx.fillStyle = api.C.orange;
  ctx.fillRect(164, 310, 1592 * k, 4);
  ctx.beginPath(); ctx.rect(150,314,1620,450); ctx.clip();
  if (p.icon) api.node(ctx, 360, 540, 102, k, { icon:p.icon });
  else api.text(ctx, String(p.index ?? 1).padStart(2,'0'), 158, 654 + 290*(1-k),
    { size: 306, weight: 500, tracking:-0.07, color:api.C.orange, maxWidth:465 });
  api.text(ctx, p.text, 686, 585 + title.dy, { size:100, weight:600, tracking:-0.045,
    alpha:title.alpha, maxWidth:1050, wrap:true, maxLines:2 });
  ctx.restore();
}
