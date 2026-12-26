// Status monitor (full frame): a centered focal hub with a breathing orange LED, a fine 360-degree uptime ring
// drawing closed around it, and a green online status dot popping in. For "always on", reliability or 24/7 systems.
// props: { icon?: "server", label?: "always on", readyAt?: 1.6 }
export const meta = { duration: 4.5, layer: 'full', label: 'status monitor' };
export const cues = [{ kind: 'in', at: '.12' }, { kind: 'success', at: 'clamp(or(readyAt,1.6),.9,max(1.2,D-1.5))' }];
export const catalog = {
  kind: 'graphic',
  category: 'system',
  family: 'uptime-ring',
  motion: 'ring-breathe',
  tags: ['uptime', 'status', 'online', 'always-on', '24-7', 'reliable', 'server', 'health', 'running'],
  intents: ['system always running 24/7', 'it just works reliably', 'service healthy and online'],
  propsSchema: {
    icon: { type: 'string', description: 'center hub icon name (default server)' },
    label: { type: 'string', description: 'optional 1-3 word label below ring' },
    readyAt: { type: 'number', description: 'seconds when ring closes & online dot pops' },
  },
};
export const defaults = { icon: 'server', label: 'always on', readyAt: 1.6 };

export default function render(ctx, t, api, p0) {
  const p = { ...defaults, ...p0 };
  api.background(ctx, t, { opacity: 0.9, seed: 23 });
  const out = api.out(t, 0.55);
  if (out <= 0) return;

  const cx = api.W / 2;
  const cy = p.label ? 480 : 540;
  const R = 210;
  const readyAt = Math.min(Math.max(0.9, Number(p.readyAt ?? 1.6)), Math.max(1.2, api.duration - 1.5));

  ctx.save();
  ctx.globalAlpha = out;

  // Faint circular track
  const trackK = api.anim(t, 0.04, 0.66);
  ctx.save();
  ctx.globalAlpha *= trackK;
  ctx.strokeStyle = api.cream(0.10);
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Drawing orange uptime arc
  const ringK = api.anim(t, 0.3, readyAt, api.Ease.travel);
  if (ringK > 0.001) {
    ctx.save();
    ctx.strokeStyle = api.C.orange;
    ctx.shadowColor = api.orange(0.45);
    ctx.shadowBlur = 22;
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ringK);
    ctx.stroke();
    ctx.restore();
  }

  // Center focal node with breathing orange LED
  const nodeK = api.anim(t, 0.12, 0.72, api.Ease.settle);
  const focus = api.anim(t, readyAt - 0.3, readyAt + 0.5);
  api.node(ctx, cx, cy, 104, nodeK, { icon: p.icon || 'server', focus, led: true, t });

  // Online green status dot pops once ring closes
  const dotK = api.anim(t, readyAt, readyAt + 0.45, api.Ease.settle);
  if (dotK > 0) {
    api.statusDot(ctx, cx + R * 0.72, cy - R * 0.72, dotK);
  }

  if (p.label) {
    const r = api.rise(t, readyAt - 0.35, { dist: 28, dur: 0.75 });
    api.text(ctx, p.label, cx, cy + R + 106 + r.dy, {
      size: 52,
      weight: 700,
      align: 'center',
      tracking: -0.025,
      alpha: r.alpha,
      maxWidth: api.W - 320,
      safeMargin: 120,
    });
  }

  ctx.restore();
}
