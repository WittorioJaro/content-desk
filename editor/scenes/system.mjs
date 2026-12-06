// Build a system (full frame): a hub pops in, satellites pop in around it, links draw, pulses flow.
// props: { hub: "server", satellites: ["laptop", "phone", "film", "house"], label?: "my *homeserver*", beats?: [seconds when each satellite appears] }
export const meta = { duration: 6, layer: 'full', label: 'system' };

export default function render(ctx, t, api, p) {
  api.background(ctx, t);
  const out = api.out(t, 0.6);
  ctx.save(); ctx.globalAlpha = out;
  const HUB = { x: api.W / 2, y: p.label ? 500 : 540 };
  const sats = (p.satellites || ['laptop', 'phone', 'film', 'house', 'shield', 'cloud']).slice(0, 8);
  const n = sats.length;
  const pts = sats.map((icon, i) => {
    const a = (-150 + (300 / Math.max(1, n - 1)) * i) * Math.PI / 180 + (n === 1 ? Math.PI / 2 : 0);
    const r = 360 + ((i * 37) % 3) * 22;
    return { icon, i, x: HUB.x + Math.cos(a) * r * 1.2, y: HUB.y + Math.sin(a) * r * 0.72 };
  });
  const beats = p.beats || pts.map((_, i) => 1.2 + i * 0.12);
  const hubK = api.anim(t, 0.3, 1.1, api.Ease.outBack);
  pts.forEach((s, i) => api.link(ctx, HUB, s, api.anim(t, beats[i] + 0.3, beats[i] + 1.3, api.Ease.inOutCubic), { alpha: 1 }));
  const flowStart = Math.max(...beats) + 1.2;
  if (t > flowStart) {
    const f = api.anim(t, flowStart, flowStart + 0.8, api.Ease.inOutCubic);
    pts.forEach((s, i) => { const q = (((t - flowStart) / 1.6) + i * 0.37) % 1; i % 2 ? api.pulse(ctx, HUB, s, q, f) : api.pulse(ctx, s, HUB, q, f); });
  }
  pts.forEach((s, i) => api.node(ctx, s.x, s.y, 46, api.anim(t, beats[i], beats[i] + 0.5, api.Ease.outBack), { icon: s.icon }));
  api.node(ctx, HUB.x, HUB.y, 92, hubK, { icon: p.hub || 'server', focus: api.anim(t, 0.9, 1.9), led: true, t });
  if (p.label) {
    const r = api.rise(t, flowStart - 0.6, { dist: 26 });
    api.text(ctx, p.label, HUB.x, HUB.y + 170 + r.dy, { size: 40, weight: 600, align: 'center', tracking: -0.02, alpha: r.alpha });
  }
  ctx.restore();
}
