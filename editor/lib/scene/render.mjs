// Renders a scene (graphics/<id>/scene.mjs + scene.json) to video, frame by frame on a Skia canvas.
//
//   graphics/<id>/
//     scene.json   { "duration": 5, "layer": "full" | "over", "label": "...", "props": {...}, "template"?: "number" }
//     scene.mjs    the scene (copied from a template, or written by hand)
//     render.mov   final, edit size: ProRes 4444 with alpha ("over") / render.mp4 HEVC 10-bit ("full")
//     preview.mov  960x540 for the app's player: HEVC with alpha ("over") / preview.mp4 H.264 ("full")
//     poster.jpg   the held frame, sheet.jpg  six frames for checking (over a grey plate when "over")
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, readJSON, writeJSON, UserError } from '../util.mjs';
import { ensureFonts, makeApi, drawElement, alphaBounds, holdTime, W, H } from './runtime.mjs';

function ffmpegSink(args) {
  const p = spawn(FFMPEG(), args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg (graphic) failed:\n' + err.trim().split('\n').slice(-10).join('\n')))));
  });
  // Swallow EPIPE so a failed encoder reports its own error instead of crashing the renderer.
  p.stdin.on('error', () => {});
  const write = (buf) => new Promise((res) => (p.stdin.write(buf) ? res() : p.stdin.once('drain', res)));
  return { write, end: () => { p.stdin.end(); return done; }, done };
}

export async function loadScene(dir) {
  const file = path.join(dir, 'scene.mjs');
  if (!fs.existsSync(file)) throw new UserError(`No scene.mjs in ${dir}`);
  const mod = await import(pathToFileURL(file).href + `?v=${fs.statSync(file).mtimeMs}`);
  if (typeof mod.default !== 'function') throw new UserError(`${file} must export a default render(ctx, t, api, props) function`);
  const cfg = readJSON(path.join(dir, 'scene.json'), {});
  return { mod, cfg };
}

/**
 * @param {string} dir   the graphic's folder
 * @param {object} o     { kit, width, height, fps, duration?, layer?, previewWidth?, quick? (preview + poster only),
 *                         props? (instead of scene.json's), element? { transform, anim } (the editor's changes) }
 */
export async function renderScene(dir, o) {
  const { mod, cfg } = await loadScene(dir);
  const duration = Number(o.duration ?? cfg.duration ?? mod.meta?.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? mod.meta?.layer ?? 'full';
  const fps = o.fps || 30;
  if (!(duration > 0.2 && duration < 120)) throw new UserError(`duration ${duration}s is out of range`);
  if (!['full', 'over'].includes(layer)) throw new UserError('layer must be "full" or "over"');
  ensureFonts(o.kit);
  const outW = o.width || 3840, outH = o.height || 2160;
  const scale = outW / W;
  const api = makeApi({ kit: o.kit, duration, fps, scale });
  const props = o.props || cfg.props || {};
  if (mod.setup) await mod.setup(api, props, { dir });
  const el = await elementFor(mod, o.element, props, { kit: o.kit, duration, fps });
  const canvas = createCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  const n = Math.max(1, Math.round(duration * fps));
  const pw = o.previewWidth || 960, ph = Math.round(pw * outH / outW / 2) * 2;
  const over = layer === 'over';
  const rawIn = ['-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${outW}x${outH}`, '-framerate', String(fps), '-i', '-'];
  const unpremul = over ? 'format=gbrap,unpremultiply=inplace=1,' : '';
  for (const f of ['render.mov', 'render.mp4', 'preview.mov', 'preview.mp4']) fs.rmSync(path.join(dir, f), { force: true });
  const finalFile = path.join(dir, over ? 'render.mov' : 'render.mp4');
  const previewFile = path.join(dir, over ? 'preview.mov' : 'preview.mp4');
  const sinks = [];
  if (!o.quick) {
    sinks.push(ffmpegSink([...rawIn, '-vf', over
      ? `${unpremul}scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le`
      : 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p10le,noise=c0s=3:allf=t',
    ...(over ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-qscale:v', '6', '-vendor', 'apl0'] : ['-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', '50M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le']),
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', finalFile]));
  }
  sinks.push(ffmpegSink([...rawIn, '-vf', `${unpremul}scale=${pw}:${ph}:flags=lanczos${over ? ',format=bgra' : ',scale=out_color_matrix=bt709:out_range=tv,format=nv12'}`,
    ...(over ? ['-c:v', 'hevc_videotoolbox', '-alpha_quality', '0.8', '-b:v', '6M', '-tag:v', 'hvc1'] : ['-c:v', 'h264_videotoolbox', '-b:v', '5M', '-g', '15']),
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', previewFile]));
  // Frames for the poster and the contact sheet.
  const holdT = cfg.posterAt ?? mod.meta?.posterAt ?? Math.max(0, Math.min(duration - 0.7, duration * 0.72));
  const sheetTs = [0.12, 0.3, 0.45, 0.6, 0.75, 0.92].map((k) => k * duration);
  const want = new Map([[Math.round(holdT * fps), 'poster'], ...sheetTs.map((t, i) => [Math.round(t * fps), `s${i}`])]);
  const stills = {};
  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, outW, outH);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalAlpha = 1; ctx.filter = 'none'; ctx.letterSpacing = '0px';
    if (el) drawElement(ctx, mod, t, api, props, el, scale); else mod.default(ctx, t, api, props);
    const buf = Buffer.from(canvas.data());
    for (const k of [...want.entries()].filter(([f]) => f === i).map(([, k]) => k)) stills[k] = await canvas.encode('png');
    await Promise.all(sinks.map((s) => s.write(buf)));
    if (o.onFrame) o.onFrame(i + 1, n);
  }
  await Promise.all(sinks.map((s) => s.end()));
  await writeStills(dir, stills, { over, outW, outH });
  const info = { duration, layer, fps, width: outW, height: outH, frames: n, seconds: Math.round((Date.now() - t0) / 100) / 10, file: o.quick ? null : finalFile, preview: previewFile };
  writeJSON(path.join(dir, 'scene.json'), { ...cfg, duration, layer, rendered: o.quick ? cfg.rendered ?? null : duration, renderedAt: o.quick ? cfg.renderedAt : new Date().toISOString() });
  return info;
}

/** The editor's changes as drawElement wants them, with the element's bounds (for pop / wipe). null: none. */
async function elementFor(mod, element, props, { kit, duration, fps }) {
  if (!element || (!element.transform && !element.anim)) return null;
  const cw = 480, ch = 270, cv = createCanvas(cw, ch), c = cv.getContext('2d');
  const small = makeApi({ kit, duration, fps, scale: cw / W });
  c.setTransform(cw / W, 0, 0, cw / W, 0, 0);
  mod.default(c, holdTime(duration), small, props);
  return { ...element, box: alphaBounds(c, cw, ch) || undefined };
}

async function writeStills(dir, stills, { over, outW, outH }) {
  const { loadImage } = await import('@napi-rs/canvas');
  const plate = (c, x, y, w, h) => { c.fillStyle = '#3c3f44'; c.fillRect(x, y, w, h); };
  if (stills.poster) {
    const img = await loadImage(stills.poster);
    const pw = 1280, ph = Math.round(pw * outH / outW);
    const cv = createCanvas(pw, ph), c = cv.getContext('2d');
    if (over) plate(c, 0, 0, pw, ph);
    c.drawImage(img, 0, 0, pw, ph);
    fs.writeFileSync(path.join(dir, 'poster.jpg'), await cv.encode('jpeg', 85));
  }
  const keys = ['s0', 's1', 's2', 's3', 's4', 's5'].filter((k) => stills[k]);
  if (keys.length) {
    const tw = 640, th = Math.round(tw * outH / outW), cols = 3, rows = Math.ceil(keys.length / cols);
    const cv = createCanvas(tw * cols + 8 * (cols - 1), th * rows + 8 * (rows - 1)), c = cv.getContext('2d');
    c.fillStyle = '#000'; c.fillRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < keys.length; i++) {
      const img = await loadImage(stills[keys[i]]);
      const x = (i % cols) * (tw + 8), y = Math.floor(i / cols) * (th + 8);
      if (over) plate(c, x, y, tw, th);
      c.drawImage(img, x, y, tw, th);
    }
    fs.writeFileSync(path.join(dir, 'sheet.jpg'), await cv.encode('jpeg', 82));
  }
}

/** One still of a scene at time t (PNG), for quick looks while writing it. */
export async function sceneStill(dir, t, out, o) {
  const { mod, cfg } = await loadScene(dir);
  const duration = Number(o.duration ?? cfg.duration ?? mod.meta?.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? mod.meta?.layer ?? 'full';
  ensureFonts(o.kit);
  const outW = o.width || 1920, outH = Math.round(outW * 9 / 16);
  const api = makeApi({ kit: o.kit, duration, fps: o.fps || 30, scale: outW / W });
  const props = o.props || cfg.props || {};
  if (mod.setup) await mod.setup(api, props, { dir });
  const el = await elementFor(mod, o.element, props, { kit: o.kit, duration, fps: o.fps || 30 });
  const cv = createCanvas(outW, outH), ctx = cv.getContext('2d');
  if (layer === 'over') { ctx.fillStyle = '#3c3f44'; ctx.fillRect(0, 0, outW, outH); }
  ctx.setTransform(outW / W, 0, 0, outW / W, 0, 0);
  if (el) drawElement(ctx, mod, t, api, props, el, outW / W); else mod.default(ctx, t, api, props);
  fs.writeFileSync(out, await cv.encode('png'));
  return out;
}

export { H };
