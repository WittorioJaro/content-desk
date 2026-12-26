// Transfer (full frame): two hubs across the frame; file packets lift from the source hub, orange pulses travel the
// curved link, and a check pops at the destination. For backups, syncing, deploying, shipping or moving data.
// props: { fromIcon?: "laptop", toIcon?: "server", fromLabel?: "local", toLabel?: "offsite", count?: 3, arriveAt?: 2.4 }
export const meta = { duration: 5.2, layer: 'full', label: 'transfer' };
export const cues = [{ kind: 'move', at: '.8' }, { kind: 'success', at: 'clamp(or(arriveAt,2.4),1.5,max(1.8,D-1.6))' }];
export const catalog = {
  kind: 'graphic',
  category: 'system',
  family: 'hub-transfer',
  motion: 'pulse-transfer',
  tags: ['transfer', 'sync', 'backup', 'deploy', 'upload', 'copy', 'move', 'files', 'data', 'nodes'],
  intents: ['files or data moving from A to B', 'offsite backup or cloud sync', 'deploying local work to a server'],
  propsSchema: {
    fromIcon: { type: 'string', description: 'source node icon name (default laptop)' },
    toIcon: { type: 'string', description: 'destination node icon name (default server)' },
    fromLabel: { type: 'string', description: 'optional 1-2 word source label' },
    toLabel: { type: 'string', description: 'optional 1-2 word destination label' },
    count: { type: 'number', description: 'number of packets (2-4, default 3)' },
    arriveAt: { type: 'number', description: 'seconds when packets land & check pops' },
  },
};
export const defaults = { fromIcon: 'laptop', toIcon: 'server', fromLabel: 'local', toLabel: 'backup', count: 3, arriveAt: 2.4 };

function quadAt(a, ctrl, b, u) {
  const m = 1 - u;
  return {
    x: m * m * a.x + 2 * m * u * ctrl.x + u * u * b.x,
    y: m * m * a.y + 2 * m * u * ctrl.y + u * u * b.y,
  };
}

export default function render(ctx, t, api, p0) {
  const p = { ...defaults, ...p0 };
  api.background(ctx, t, { opacity: 0.85, seed: 19 });
  const out = api.out(t, 0.55);
  if (out <= 0) return;

  const left = { x: 460, y: 540 };
  const right = { x: 1460, y: 540 };
  const ctrl = { x: 960, y: 310 };
  const arriveAt = Math.min(Math.max(1.5, Number(p.arriveAt ?? 2.4)), Math.max(1.8, api.duration - 1.6));
  const count = Math.max(2, Math.min(4, Math.round(Number(p.count ?? 3))));

  ctx.save();
  ctx.globalAlpha = out;

  const leftK = api.anim(t, 0.06, 0.8, api.Ease.settle);
  const rightK = api.anim(t, 0.7, 1.36, api.Ease.settle);
  const linkK = api.anim(t, 0.55, 1.45, api.Ease.travel);

  // Curved hairline link drawn incrementally via sampled polyline.
  if (linkK > 0) {
    const steps = 48;
    const maxI = Math.max(1, Math.round(steps * linkK));
    ctx.save();
    ctx.strokeStyle = api.cream(0.24);
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let i = 0; i <= maxI; i++) {
      const pt = quadAt(left, ctrl, right, i / steps);
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Traveling packet tiles + orange pulses.
  const travelStart = 0.95;
  const travelSpan = Math.max(0.8, arriveAt - travelStart);
  for (let i = 0; i < count; i++) {
    const s0 = travelStart + i * (travelSpan * 0.24);
    const dur = travelSpan * 0.72;
    const u = api.anim(t, s0, s0 + dur, api.Ease.travel);
    if (u > 0.01 && u < 0.99) {
      const pt = quadAt(left, ctrl, right, u);
      const fade = Math.sin(Math.PI * u);
      ctx.save();
      ctx.globalAlpha *= fade;
      api.card(ctx, pt.x - 26, pt.y - 26, 52, 52, { radius: 12, focus: 0.7 });
      api.icon(ctx, 'doc', pt.x, pt.y, 28, 1);
      ctx.restore();
      const g = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, 26);
      g.addColorStop(0, api.orange(0.45 * fade));
      g.addColorStop(1, api.orange(0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 26, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Gentle live pulse after transfer settles.
  if (t > arriveAt) {
    const u = ((t - arriveAt) / 1.8) % 1;
    const pt = quadAt(left, ctrl, right, u);
    const f = Math.sin(Math.PI * u) * api.anim(t, arriveAt, arriveAt + 0.5);
    const g = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, 18);
    g.addColorStop(0, api.orange(0.6 * f));
    g.addColorStop(1, api.orange(0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = `rgba(255,154,92,${f})`;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
    ctx.fill();
  }

  const destFocus = api.anim(t, arriveAt - 0.15, arriveAt + 0.65);
  api.node(ctx, left.x, left.y, 82, leftK, { icon: p.fromIcon || 'laptop', focus: 0 });
  api.node(ctx, right.x, right.y, 92, rightK, { icon: p.toIcon || 'server', focus: destFocus, led: true, t });
  api.check(ctx, t, right.x + 84, right.y - 84, { start: arriveAt, r: 24 });

  if (p.fromLabel) {
    const r1 = api.rise(t, 0.35, { dist: 20, dur: 0.7 });
    api.text(ctx, p.fromLabel, left.x, left.y + 150 + r1.dy, { size: 36, weight: 600, align: 'center', color: api.cream(0.68), alpha: r1.alpha });
  }
  if (p.toLabel) {
    const r2 = api.rise(t, 0.55, { dist: 20, dur: 0.7 });
    api.text(ctx, p.toLabel, right.x, right.y + 158 + r2.dy, { size: 36, weight: 600, align: 'center', color: api.C.cream, alpha: r2.alpha });
  }

  ctx.restore();
}
