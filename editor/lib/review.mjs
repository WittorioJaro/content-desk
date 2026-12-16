// End-to-end pre-finish QA review: combines structural checks, visual continuity checks, post-cut acoustic
// join audits, transition contact strips (rendered via the exact export pipeline), and optional independent
// read-only VLM/agent review (adapted from Scarlet's watchReviewCheck.ts).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { tc, round3, writeText, readJSON, which } from './util.mjs';
import { renderFrame } from './render.mjs';
import { loadEnvelope } from './analyze.mjs';
import { auditCut } from './cut.mjs';
import { motionIssues } from './motion-edit.mjs';
import { loadMotionIndex } from './motion-library.mjs';
import { continuityChecks } from './scene/qa.mjs';
import { layout, resolveOverlays, check } from '../../app/ui/shared/timeline.mjs';

/**
 * Draws a 6-frame transition mini-strip around an overlay's entrance, hold, and exit using the REAL final
 * export pipeline (`renderFrame`), so sudden jumps, slivers, text-over-face, or bad fades are caught directly.
 */
export async function renderTransitionStrip(P, edit, o, outJpg, { width = 640 } = {}) {
  const lay = layout(edit);
  const times = [
    Math.max(0, o.start - 0.1),
    Math.min(lay.duration - 0.05, o.start + 0.05),
    Math.min(lay.duration - 0.05, o.start + Math.min(0.4, (o.end - o.start) * 0.2)),
    Math.min(lay.duration - 0.05, (o.start + o.end) / 2),
    Math.max(0, o.end - Math.min(0.2, (o.end - o.start) * 0.15)),
    Math.min(lay.duration - 0.05, o.end + 0.1),
  ];
  const labels = ['before', 'in', 'enter', 'hold', 'exit', 'after'];
  const tmpDir = path.join(P.work, 'review', `.tmp-${o.id}-${process.pid}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const imgs = [];
    for (let i = 0; i < times.length; i++) {
      const f = path.join(tmpDir, `f${i}.png`);
      const seen = new Set(resolveOverlays(edit, lay).filter((k) => times[i] >= k.start - 0.5 && times[i] < k.end + 0.5).map((k) => k.id));
      const one = { ...edit, overlays: (edit.overlays || []).filter((k) => seen.has(k.id)) };
      await renderFrame(P, one, times[i], f, { width });
      imgs.push(await loadImage(fs.readFileSync(f)));
    }
    const tw = imgs[0].width, th = imgs[0].height, cols = 3, rows = 2;
    const cv = createCanvas(tw * cols + 8 * (cols - 1), th * rows + 8 * (rows - 1));
    const c = cv.getContext('2d');
    c.fillStyle = '#000'; c.fillRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < imgs.length; i++) {
      const x = (i % cols) * (tw + 8), y = Math.floor(i / cols) * (th + 8);
      c.drawImage(imgs[i], x, y, tw, th);
      const tag = `${labels[i]} ${tc(times[i])}`;
      c.fillStyle = 'rgba(0,0,0,0.72)';
      c.fillRect(x + 6, y + 6, Math.max(115, tag.length * 9 + 14), 24);
      c.fillStyle = '#efe9e1';
      c.font = '14px Menlo, monospace';
      c.fillText(tag, x + 12, y + 23);
    }
    fs.mkdirSync(path.dirname(outJpg), { recursive: true });
    fs.writeFileSync(outJpg, await cv.encode('jpeg', 82));
    return outJpg;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Draws a visual Before/After energy-envelope strip around a flagged acoustic cut join (Scarlet's soundPicture
 * fallback for multimodal models without raw audio input).
 */
export async function renderJoinWaveform(db, thr, clipA, clipB, outPng) {
  if (!db || !db.length) return null;
  const W = 960, H = 220;
  const cv = createCanvas(W, H), c = cv.getContext('2d');
  c.fillStyle = '#111'; c.fillRect(0, 0, W, H);
  const drawHalf = (x0, w, centerT, title, isRight) => {
    const win = 0.8; // ±0.8 s around cut edge
    const tA = centerT - win, tB = centerT + win;
    const toY = (v) => H - 24 - Math.max(0, Math.min(1, (v + 70) / 70)) * (H - 54);
    c.fillStyle = '#19191b'; c.fillRect(x0, 26, w, H - 50);
    // Threshold line
    const ty = toY(thr);
    c.strokeStyle = 'rgba(255,122,60,0.5)'; c.setLineDash([4, 4]);
    c.beginPath(); c.moveTo(x0, ty); c.lineTo(x0 + w, ty); c.stroke(); c.setLineDash([]);
    // Envelope bars
    for (let px = 0; px < w; px++) {
      const t = tA + (px / w) * (tB - tA);
      const fi = Math.round(t / 0.01);
      if (fi < 0 || fi >= db.length) continue;
      const kept = isRight ? t >= centerT : t <= centerT;
      c.fillStyle = kept ? '#6fcf97' : 'rgba(239,233,225,0.22)';
      const y = toY(db[fi]);
      c.fillRect(x0 + px, y, 1, H - 24 - y);
    }
    // Cut line
    const cx = x0 + w / 2;
    c.strokeStyle = '#ff6b5e'; c.lineWidth = 2;
    c.beginPath(); c.moveTo(cx, 26); c.lineTo(cx, H - 24); c.stroke(); c.lineWidth = 1;
    c.fillStyle = '#efe9e1'; c.font = '13px Menlo, monospace';
    c.fillText(title, x0 + 8, 18);
  };
  if (clipA) drawHalf(10, 460, clipA.out, `${clipA.id} OUT @ ${clipA.src}@${clipA.out.toFixed(2)}s (green=kept)`, false);
  if (clipB) drawHalf(490, 460, clipB.in, `${clipB.id} IN @ ${clipB.src}@${clipB.in.toFixed(2)}s (green=kept)`, true);
  fs.mkdirSync(path.dirname(outPng), { recursive: true });
  fs.writeFileSync(outPng, await cv.encode('png'));
  return outPng;
}

/**
 * Full deterministic review packet: structural checks + visual continuity + post-cut acoustic audit + graphic QA
 * warnings + optional transition strips and join waveform images.
 */
export async function buildReviewPacket(P, edit, { files, strips = false, log = () => {} } = {}) {
  const lay = layout(edit);
  const ovs = resolveOverlays(edit, lay);
  const base = check(edit, { files });
  const continuity = continuityChecks(edit, lay);
  const analyses = {}, envs = {};
  for (const src of Object.keys(edit.sources || {})) {
    const af = path.join(P.analysis, `${src}.json`), ef = path.join(P.analysis, `${src}.env.f32`);
    if (fs.existsSync(af)) analyses[src] = readJSON(af);
    if (fs.existsSync(ef)) envs[src] = loadEnvelope(P, src);
  }
  const cutIssues = Object.keys(analyses).length ? auditCut(edit, edit.clips || [], analyses, envs) : [];
  const graphicWarnings = motionIssues(edit, P.root, loadMotionIndex({ save: false })).map(i => i.message);
  for (const o of edit.overlays || []) {
    if (!o.scene) continue;
    const scFile = path.join(path.dirname(P.abs(o.scene)), 'scene.json');
    if (fs.existsSync(scFile)) {
      const sc = readJSON(scFile, {});
      for (const w of sc.qa?.warnings || []) graphicWarnings.push(w);
    }
  }

  const reviewDir = path.join(P.work, 'review');
  fs.mkdirSync(reviewDir, { recursive: true });
  const transitionStrips = [];
  if (strips) {
    for (const o of ovs) {
      log(`review strip: ${o.id}`);
      const jpg = path.join(reviewDir, `${o.id}-transitions.jpg`);
      try {
        await renderTransitionStrip(P, edit, o, jpg);
        transitionStrips.push({ id: o.id, file: jpg });
      } catch (e) {
        log(`strip skipped for ${o.id}: ${e.message}`);
      }
    }
  }
  const joinImages = [];
  const clippedJoins = cutIssues.filter((x) => x.type === 'clippedEdge').slice(0, 8);
  for (const j of clippedJoins) {
    const idx = (edit.clips || []).findIndex((c) => c.id === j.clip);
    if (idx < 0) continue;
    const clipA = j.side === 'out' ? edit.clips[idx] : edit.clips[idx - 1];
    const clipB = j.side === 'in' ? edit.clips[idx] : edit.clips[idx + 1];
    const db = envs[j.src], thr = analyses[j.src]?.thresholdDb ?? -38;
    const png = path.join(reviewDir, `join-${j.clip}-${j.side}.png`);
    const made = await renderJoinWaveform(db, thr, clipA, clipB, png);
    if (made) joinImages.push({ clip: j.clip, side: j.side, file: made });
  }

  const lines = [
    `# Pre-finish review: ${edit.title || ''}`,
    `Duration: ${tc(lay.duration)} · ${(edit.clips || []).length} clips · ${ovs.length} overlays · ${(edit.zooms || []).length} zooms`,
    '',
    `## Errors (${base.errors.length})`,
    ...(base.errors.length ? base.errors.map((e) => `- ${e}`) : ['None.']),
    '',
    `## Acoustic & Cut Join Audit (${cutIssues.length})`,
    ...(cutIssues.length ? cutIssues.map((x) => `- [${x.type}] ${x.message}`) : ['Clean — no mid-word cut edges, stutter clips, or surviving doubled phrases detected.']),
    '',
    `## Visual Continuity & Timeline Warnings (${base.warnings.length + continuity.length})`,
    ...(base.warnings.length + continuity.length ? [...base.warnings, ...continuity].map((w) => `- ${w}`) : ['None.']),
    '',
    `## Graphic Pixel/Layout Warnings (${graphicWarnings.length})`,
    ...(graphicWarnings.length ? graphicWarnings.map((w) => `- ${w}`) : ['None.']),
  ];
  if (transitionStrips.length) {
    lines.push('', '## Transition Strips (open to inspect entrances, holds & exits)', ...transitionStrips.map((s) => `- ${s.id}: ${s.file}`));
  }
  if (joinImages.length) {
    lines.push('', '## Flagged Cut Join Waveforms', ...joinImages.map((s) => `- ${s.clip} (${s.side}): ${s.file}`));
  }
  const reportFile = path.join(reviewDir, 'review.md');
  writeText(reportFile, lines.join('\n') + '\n');
  return {
    reportFile,
    errors: base.errors,
    warnings: [...base.warnings, ...continuity],
    cutIssues,
    graphicWarnings,
    transitionStrips,
    joinImages,
  };
}

/**
 * Optional independent read-only VLM reviewer (adapted from Scarlet's watchReviewCheck.ts):
 * Spawns a fresh session to inspect ONLY `review.md`, `cdedit script`,
 * graphic `sheet.jpg` files, and transition strips to surface objective remaining defects.
 */
export async function runIndependentReview(P, review, { model } = {}) {
  const agent = process.env.CDEDIT_AGENT || 'claude';
  if (!['claude', 'codex', 'agy'].includes(agent)) return { ok: false, reason: 'Unknown review agent' };
  const executable = process.env.CDEDIT_AGENT_BIN || which(agent);
  if (!executable) return { ok: false, reason: `${agent} CLI not installed` };
  const selected = model || (agent === 'claude' ? 'sonnet' : process.env.CDEDIT_MODEL);
  const prompt = [
    `You are an independent read-only QA reviewer for a finished video edit in ${P.root}.`,
    `Read ${review.reportFile}, inspect the transition strips and any graphic sheet.jpg files listed in it (and run \`cdedit script\` if cut issues were flagged).`,
    `Report ONLY concrete, objective defects that would hurt the viewer (cut-off words, surviving bad takes/snaps, text overlapping faces or cut off at frame edges, frozen animations, sudden zoom/overlay jumps).`,
    `Be concise: either reply "PASS" or list numbered actionable fixes referencing exact overlay/clip IDs and timestamps. Do NOT edit any files.`,
  ].join('\n');
  return new Promise((resolve) => {
    const args = agent === 'codex' ? ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', prompt]
      : agent === 'agy' ? ['--sandbox', '--mode', 'plan', '-p', prompt] : ['-p', prompt, '--permission-mode', 'plan'];
    if (selected) args.push('--model', selected);
    const p = spawn(executable, args, { cwd: P.root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ ok: false, reason: e.message }));
    p.on('close', (code) => resolve(code === 0 ? { ok: true, verdict: out.trim() } : { ok: false, reason: err.trim().slice(-400) }));
  });
}
