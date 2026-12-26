// Sequence with dimming (full frame): cards arrive one per beat (index number + icon + 2-4 words); the
// previous card dims instead of leaving; at the end all light up together.
// props: { items: [{ label: "my *server*", icon: "server" }, ...], beats?: [seconds per item], recap?: true }
export const meta = { duration: 8, layer: 'full', label: 'list' };
export const cues = [{ kind: 'in', at: '.12' }, { kind: 'beat', at: 'or(beats(i),.4+i*(D-2.4)/n)', each: 'items' }];

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.7 });
  const out = api.out(t, 0.42);
  const items = (p.items || [{label:'Capture'}, {label:'Edit'}, {label:'Publish'}]).slice(0, 5);
  const n = items.length || 1;
  const D = api.duration;
  const beats = p.beats || items.map((_, i) => 0.4 + i * ((D - 2.4) / n));
  const recapAt = p.recap === false ? Infinity : D - 1.6;
  const cardW = 1120, cardH = 150, gap = 36;
  const top = (api.H - (n * cardH + (n - 1) * gap)) / 2;
  const x = 400;
  ctx.save(); ctx.globalAlpha = out;
  items.forEach((it, i) => {
    const S = beats[i];
    const k = api.anim(t, S, S + 0.78);
    if (k <= 0) return;
    const next = beats[i + 1];
    const dim = next != null ? api.anim(t, next + 0.1, next + 0.8, api.Ease.travel) : 0;
    const recap = api.anim(t, recapAt + 0.0, recapAt + 0.8, api.Ease.travel);
    const opacity = (1 - 0.65 * dim * (1 - recap));
    const focus = (1 - dim) * (1 - recap * 0.6);
    const y = top + i * (cardH + gap) + (1 - k) * 60;
    ctx.save(); ctx.globalAlpha *= Math.min(1, k * 1.4) * opacity;
    ctx.fillStyle = api.cream(0.25);
    ctx.fillRect(x, y+cardH, cardW*k, 2);
    ctx.fillStyle = api.C.orange;
    ctx.fillRect(x, y+cardH, 124*focus, 4);
    api.text(ctx, String(i + 1).padStart(2, '0'), x + 48, y + cardH / 2 + 28, { size: 80, weight: 700, color: api.C.orange, alpha: 0.35 + 0.65 * focus + 0.65 * recap });
    if (it.icon) api.icon(ctx, it.icon, x + 250, y + cardH / 2, 54, 1);
    const labelX = x + (it.icon ? 320 : 220);
    const maxLabelW = x + cardW - 48 - labelX;
    api.text(ctx, it.label, labelX, y + cardH / 2 + 22, { size: 60, weight: 700, maxWidth: maxLabelW });
    ctx.restore();
  });
  ctx.restore();
}
