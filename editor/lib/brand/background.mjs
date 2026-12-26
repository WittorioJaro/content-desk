// A brand's background as files and as a check: the loop that framed recordings sit on, stills, and whether it loops
// without a jump and leaves words readable.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, readJSON, writeJSON } from '../util.mjs';
import { backgroundOf } from './theme.mjs';
import { contrast, hexOf } from '../../../app/ui/shared/theme.mjs';

/** Draws the background at t on a canvas `w` px wide. */
async function frame(theme, t, w, canvas = createCanvas(w, Math.round(w * 9 / 16))) {
  const paint = await backgroundOf(theme), ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(w / 1920, 0, 0, w / 1920, 0, 0);
  paint(ctx, t);
  return canvas;
}

export async function backgroundStill(theme, out, { t = 2, width = 1920 } = {}) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, await (await frame(theme, t, width)).encode('png'));
  return out;
}

/**
 * The brand's loop as a file (2560x1440, one round of it), made the first time something needs one and again when
 * the brand changes. A hand-made kit that brings its own loop keeps it.
 */
export async function ensureLoop(kit, { log = () => {}, width = 2560, fps = 30 } = {}) {
  const file = kit.backgroundLoop, stampFile = file.replace(/\.mp4$/, '.json'), stamp = readJSON(stampFile, null);
  if (fs.existsSync(file) && (!stamp || (stamp.key === kit.theme.key && stamp.width === width))) return file;
  log('drawing the brand background');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const loop = kit.theme.style.background.loop || 12, h = Math.round(width * 9 / 16), tmp = file.replace(/\.mp4$/, `.${process.pid}.part.mp4`);
  const p = spawn(FFMPEG(), ['-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${h}`, '-framerate', String(fps), '-i', '-',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p10le,noise=c0s=2:allf=t', '-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', '24M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', tmp], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res, rej) => { p.on('error', rej); p.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg (background) failed: ${err.trim()}`)))); });
  done.catch(() => {});
  p.stdin.on('error', () => {});
  const canvas = createCanvas(width, h);
  try {
    for (let i = 0; i < Math.round(loop * fps); i++) {
      await frame(kit.theme, i / fps, width, canvas);
      const buf = Buffer.from(canvas.data());
      if (!p.stdin.write(buf)) await Promise.race([new Promise((r) => p.stdin.once('drain', r)), done]);
    }
    p.stdin.end();
    await done;
    fs.renameSync(tmp, file);
    writeJSON(stampFile, { key: kit.theme.key, width });
  } finally { p.stdin.end(); fs.rmSync(tmp, { force: true }); }
  return file;
}

/** What's wrong with a background: { errors, warnings, contrast } (contrast: the worst it leaves text, in the middle). */
export async function checkBackground(theme) {
  const errors = [], warnings = [], w = 320, loop = theme.style.background.loop || 12, fps = 30;
  // Grain changes a dozen times a second on purpose: judge the pattern without it.
  const still = { ...theme, key: `${theme.key}-still`, style: { ...theme.style, background: { ...theme.style.background, grain: 0 } } };
  const px = async (t) => Buffer.from((await frame(still, t, w)).data());
  const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4) / 3; };
  const steps = [];
  let worst = Infinity;
  for (const at of [0, 0.17, 0.34, 0.5, 0.67, 0.83]) {
    const a = await px(at * loop), b = await px(at * loop + 1 / fps);
    steps.push(diff(a, b));
    for (let i = 3; i < a.length; i += 4) if (a[i] < 255) { errors.push('the background leaves see-through pixels: paint the whole frame first'); break; }
    // Words sit in the middle; the edges may be as loud as they like. 3% of outliers (a node, a line) don't matter.
    const ratios = [];
    for (let y = 50; y < 130; y += 3) for (let x = 60; x < 260; x += 3) { const i = (y * w + x) * 4; ratios.push(contrast(theme.colors.cream, hexOf([a[i], a[i + 1], a[i + 2]]))); }
    ratios.sort((x, y) => x - y);
    worst = Math.min(worst, ratios[Math.floor(ratios.length * 0.03)]);
  }
  if (diff(await px(1.234), await px(1.234)) > 0) errors.push('the background draws differently each time: use kit.random(seed), never Math.random or the clock');
  const usual = Math.max(...steps), seam = diff(await px(loop - 1 / fps), await px(0));
  if (seam > usual * 2.5 + 0.6) errors.push(`the background jumps when it loops (${seam.toFixed(1)} against ${usual.toFixed(1)} between ordinary frames): use kit.turn(n) and kit.phase(n) for everything that moves`);
  if (worst < 4.5) errors.push(`words in the middle of the background only get ${worst.toFixed(1)}:1 contrast, 4.5 is the least: turn its intensity down or keep the pattern to the edges`);
  if (theme.style.background.type !== 'solid' && Math.max(...steps) < 0.002) warnings.push('the background barely moves');
  return { errors: [...new Set(errors)], warnings, contrast: Math.round(worst * 10) / 10 };
}
