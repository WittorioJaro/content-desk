// Before / after (full frame): a tangle of faint nodes with crossing links and a few red dots; a wipe moves
// left to right and leaves a clean hub and spokes with one orange hub. No labels: the wipe says it.
// props: { hub?: "server", spokes?: ["laptop","phone","cloud","film","house"], wipeAt?: 1.8 }
export const meta = { duration: 5, layer: 'full', label: 'before / after' };
export const cues = [{ kind: 'in', at: '.12' }, { kind: 'move', at: 'or(wipeAt,1.8)+.45' }];

function rng(seed) { return () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }; }

export default function render(ctx, t, api, p) {
  api.background(ctx, t, { opacity: 0.6 });
  const out = api.out(t, 0.42);
  const wipeAt = p.wipeAt ?? 1.8;
  const wx = api.lerp(-100, api.W + 100, api.anim(t, wipeAt, wipeAt + 1.14, api.Ease.travel));
  const r = rng(11);
  const mess = Array.from({ length: 22 }, () => ({ x: 420 + r() * 1080, y: 230 + r() * 620, bad: r() < 0.18 }));
  const appear = api.anim(t, 0.04, 0.78);
  ctx.save(); ctx.globalAlpha = out;
  // before (left of the wipe line)
  ctx.save(); ctx.beginPath(); ctx.rect(wx, 0, api.W, api.H); ctx.clip();
  ctx.globalAlpha *= appear;
  ctx.strokeStyle = api.cream(0.12); ctx.lineWidth = 1.2;
  for (let i = 0; i < mess.length; i++) for (let j = i + 1; j < mess.length; j += 3) api.line(ctx, mess[i].x, mess[i].y, mess[j].x, mess[j].y);
  for (const m of mess) { ctx.fillStyle = m.bad ? api.C.err : api.cream(0.3); ctx.beginPath(); ctx.arc(m.x, m.y, m.bad ? 6 : 5, 0, Math.PI * 2); ctx.fill(); }
  ctx.restore();
  // after
  ctx.save(); ctx.beginPath(); ctx.rect(0, 0, wx, api.H); ctx.clip();
  const HUB = { x: api.W / 2, y: api.H / 2 };
  const spokes = (p.spokes || ['laptop', 'phone', 'cloud', 'film', 'house']).map((icon, i, a) => {
    const ang = (-90 + (360 / a.length) * i) * Math.PI / 180;
    return { icon, x: HUB.x + Math.cos(ang) * 380, y: HUB.y + Math.sin(ang) * 300 };
  });
  for (const s of spokes) api.link(ctx, HUB, s, 1);
  for (const s of spokes) api.node(ctx, s.x, s.y, 44, 1, { icon: s.icon });
  api.node(ctx, HUB.x, HUB.y, 88, 1, { icon: p.hub || 'server', focus: api.anim(t, wipeAt + 0.6, wipeAt + 1.4), led: true, t });
  if (t > wipeAt + 1) spokes.forEach((s, i) => api.pulse(ctx, s, HUB, (((t - wipeAt - 1) / 1.6) + i * 0.29) % 1, api.anim(t, wipeAt + 1, wipeAt + 1.6)));
  ctx.restore();
  // wipe edge
  if (wx > 0 && wx < api.W) { ctx.strokeStyle = api.orange(0.5); ctx.lineWidth = 2; api.line(ctx, wx, 0, wx, api.H); }
  ctx.restore();
}
