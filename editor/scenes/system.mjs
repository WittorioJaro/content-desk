// Build a system (full frame): a hub pops in, satellites pop in around it, links draw, pulses flow.
// props: { hub: "server", satellites: ["laptop", "phone", "film", "house"], label?: "my *server*", beats?: [seconds when each satellite appears] }
export const meta = { duration: 6, layer: 'full', label: 'system' };
export const cues = [{ kind: 'in', at: '.1' }, { kind: 'pop', at: 'or(beats(i),.46+i*.24)+.4', each: 'satellites' }];

export default function render(ctx, t, api, p) {
  api.background(ctx, t);
  const out = api.out(t, 0.42);
  ctx.save(); ctx.globalAlpha = out;
  const HUB = { x: api.W / 2, y: p.label ? 460 : 540 };
  const sats = (p.satellites || ['laptop', 'phone', 'film', 'house', 'shield', 'cloud']).slice(0, 8);
  const n = sats.length;
  const pts = sats.map((icon, i) => {
    // Keep bottom-center clear for `p.label` by spanning upper/side arc when a label is present.
    const [startDeg, spanDeg] = p.label ? [-195, 210] : [-150, 300];
    const a = (startDeg + (spanDeg / Math.max(1, n - 1)) * i) * Math.PI / 180 + (n === 1 ? -Math.PI / 2 : 0);
    const r = 360 + ((i * 37) % 3) * 22;
    return { icon, i, x: HUB.x + Math.cos(a) * r * 1.2, y: HUB.y + Math.sin(a) * r * 0.72 };
  });
  const beats = p.beats || pts.map((_, i) => 0.46 + i * 0.24);
  const hubK = api.anim(t, 0.05, 0.85, api.Ease.settle);
  pts.forEach((s, i) => api.link(ctx, HUB, s, api.anim(t, beats[i], beats[i] + 0.85, api.Ease.travel), { alpha: 1 }));
  const flowStart = Math.max(...beats) + 1.2;
  if (t > flowStart) {
    const f = api.anim(t, flowStart, flowStart + 0.8, api.Ease.travel);
    pts.forEach((s, i) => { const q = (((t - flowStart) / 1.6) + i * 0.37) % 1; i % 2 ? api.pulse(ctx, HUB, s, q, f) : api.pulse(ctx, s, HUB, q, f); });
  }
  pts.forEach((s, i) => api.node(ctx, s.x, s.y, 46, api.anim(t, beats[i] + 0.36, beats[i] + 1, api.Ease.settle), { icon: s.icon }));
  api.node(ctx, HUB.x, HUB.y, 92, hubK, { icon: p.hub || 'server', focus: api.anim(t, 0.9, 1.9), led: true, t });
  if (p.label) {
    const r = api.rise(t, flowStart - 0.6, { dist: 26 });
    const labelY = Math.max(HUB.y + 210, Math.min(api.H - 110, HUB.y + 340));
    api.text(ctx, p.label, HUB.x, labelY + r.dy, { size: 48, weight: 600, align: 'center', tracking: -0.02, alpha: r.alpha, maxWidth: api.W - 280, safeMargin: 100 });
  }
  ctx.restore();
}
