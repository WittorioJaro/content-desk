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
import { sheetTimestamps, inspectFrame, evaluateSceneQA, frameDiff } from './qa.mjs';
import { renderHtmlScene, htmlStill } from './html.mjs';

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
 *                         props? (instead of scene.json's), element? { transform, anim } (the editor's changes),
 *                         face?, pipRect?, backdropPng?, force?, id? }
 */
export async function renderScene(dir, o) {
  if (fs.existsSync(path.join(dir, 'scene.html'))) return renderHtmlScene(dir, o);
  const { mod, cfg } = await loadScene(dir);
  const duration = Number(o.duration ?? cfg.duration ?? mod.meta?.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? mod.meta?.layer ?? 'full';
  const fps = o.fps || 30;
  if (!(duration > 0.2 && duration < 120)) throw new UserError(`duration ${duration}s is out of range`);
  if (!['full', 'over'].includes(layer)) throw new UserError('layer must be "full" or "over"');
  ensureFonts(o.kit);
  const outW = o.width || 3840, outH = o.height || 2160;
  const scale = outW / W;
  const api = makeApi({ kit: o.kit, duration, fps, scale, face: o.face || null, pipRect: o.pipRect || null });
  const props = o.props || cfg.props || {};
  if (mod.setup) await mod.setup(api, props, { dir });
  const el = await elementFor(mod, o.element, props, { kit: o.kit, duration, fps, face: o.face || null, pipRect: o.pipRect || null });
  const canvas = createCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  // Track raster drawImage upscale ratios so blurry low-res crops are caught deterministically.
  const upscaled = new Map();
  const origDrawImage = ctx.drawImage.bind(ctx);
  ctx.drawImage = (...a) => {
    const img = a[0];
    if (img && img.width > 0 && img.height > 0) {
      const tr = ctx.getTransform();
      const sx = Math.hypot(tr.a, tr.b), sy = Math.hypot(tr.c, tr.d);
      let sw = img.width, sh = img.height, dw = img.width, dh = img.height;
      if (a.length === 5) { dw = a[3]; dh = a[4]; }
      else if (a.length === 9) { sw = a[3]; sh = a[4]; dw = a[7]; dh = a[8]; }
      const physW = Math.abs(dw) * sx, physH = Math.abs(dh) * sy;
      const ratio = Math.max(physW / Math.max(1, Math.abs(sw)), physH / Math.max(1, Math.abs(sh)));
      const key = `${img.width}x${img.height}`;
      const prev = upscaled.get(key);
      if (!prev || ratio > prev.ratio) upscaled.set(key, { natW: Math.round(Math.abs(sw)), natH: Math.round(Math.abs(sh)), drawW: physW, drawH: physH, ratio });
    }
    return origDrawImage(...a);
  };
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
  // Beat-aware frames for poster and contact sheet (Map<frameIdx, string[]> so colliding indices never drop poster.jpg).
  const holdT = cfg.posterAt ?? mod.meta?.posterAt ?? Math.max(0, Math.min(duration - 0.7, duration * 0.72));
  const sheetTs = sheetTimestamps(duration, props, fps);
  const want = new Map();
  const addWant = (fIdx, label) => {
    const f = Math.max(0, Math.min(n - 1, fIdx));
    const arr = want.get(f) || [];
    arr.push(label);
    want.set(f, arr);
  };
  addWant(Math.round(holdT * fps), 'poster');
  sheetTs.forEach((t, i) => addWant(Math.round(t * fps), `s${i}`));
  const stills = {}, stillTimes = {};
  sheetTs.forEach((t, i) => { stillTimes[`s${i}`] = t; });
  const qaSamples = [];
  const sampleStride = Math.max(1, Math.floor(n / 18));
  const openCheck1 = Math.min(n - 1, Math.round(0.35 * fps));
  const openCheck2 = Math.min(n - 1, Math.round(0.65 * fps));
  let frame0Buf = null;
  let openingPixelDiff = null;
  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, outW, outH);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalAlpha = 1; ctx.filter = 'none'; ctx.letterSpacing = '0px'; ctx.shadowColor = 'transparent';
    if (o.gallery && cfg.layer === 'over') {
      const wash = ctx.createLinearGradient(0,0,W,H);
      wash.addColorStop(0,'#444a52'); wash.addColorStop(1,'#181720');
      ctx.fillStyle=wash; ctx.fillRect(0,0,W,H);
    }
    if (el) drawElement(ctx, mod, t, api, props, el, scale); else mod.default(ctx, t, api, props);
    const buf = Buffer.from(canvas.data());
    if (i === 0) frame0Buf = Buffer.from(buf);
    else if (frame0Buf && (i === openCheck1 || i === openCheck2)) {
      const d = frameDiff(frame0Buf, buf, 6);
      openingPixelDiff = openingPixelDiff == null ? d : Math.max(openingPixelDiff, d);
    }
    const labels = want.get(i);
    if (labels) {
      const png = await canvas.encode('png');
      for (const k of labels) stills[k] = png;
    }
    if (labels || i % sampleStride === 0 || i === openCheck1 || i === openCheck2 || i === n - 1) {
      qaSamples.push(inspectFrame(buf, outW, outH, { t, over, face: o.face || null, pipRect: o.pipRect || null }));
    }
    await Promise.all(sinks.map((s) => s.write(buf)));
    if (o.onFrame) o.onFrame(i + 1, n);
  }
  await Promise.all(sinks.map((s) => s.end()));
  await writeStills(dir, stills, { over, outW, outH, stillTimes, backdropPng: o.backdropPng || null });
  const allowStatic = !!(mod.meta?.static || o.allowStatic || (o.element?.anim?.in === 'none' && o.element?.anim?.out === 'none'));
  const qa = evaluateSceneQA(qaSamples, { duration, over, allowStatic, upscaledImages: [...upscaled.values()], openingPixelDiff, id: o.id || path.basename(dir) });
  if (qa.errors.length && !o.force && !o.quick) {
    throw new UserError(`graphic QA failed (inspect ${path.join(dir, 'sheet.jpg')}):\n- ${qa.errors.join('\n- ')}`);
  }
  const renderedAt = o.quick ? cfg.renderedAt : new Date().toISOString();
  const info = { duration, layer, fps, width: outW, height: outH, frames: n, seconds: Math.round((Date.now() - t0) / 100) / 10, file: o.quick ? null : finalFile, preview: previewFile, renderedAt, qa };
  writeJSON(path.join(dir, 'scene.json'), { ...cfg, duration, layer, rendered: o.quick ? cfg.rendered ?? null : duration, renderedAt, qa: { warnings: qa.warnings, metrics: qa.metrics } });
  return info;
}

/** The editor's changes as drawElement wants them, with the element's bounds (for pop / wipe). null: none. */
async function elementFor(mod, element, props, { kit, duration, fps, face = null, pipRect = null }) {
  if (!element || (!element.transform && !element.anim)) return null;
  const cw = 480, ch = 270, cv = createCanvas(cw, ch), c = cv.getContext('2d');
  const small = makeApi({ kit, duration, fps, scale: cw / W, face, pipRect });
  c.setTransform(cw / W, 0, 0, cw / W, 0, 0);
  mod.default(c, holdTime(duration), small, props);
  return { ...element, box: alphaBounds(c, cw, ch) || undefined };
}

export async function writeStills(dir, stills, { over, outW, outH, stillTimes = {}, backdropPng = null }) {
  const { loadImage } = await import('@napi-rs/canvas');
  let backdrop = null;
  if (over && backdropPng && fs.existsSync(backdropPng)) {
    try { backdrop = await loadImage(fs.readFileSync(backdropPng)); } catch { backdrop = null; }
  }
  const plate = (c, x, y, w, h) => {
    if (backdrop) c.drawImage(backdrop, x, y, w, h);
    else { c.fillStyle = '#3c3f44'; c.fillRect(x, y, w, h); }
  };
  if (stills.poster) {
    const img = await loadImage(stills.poster);
    const pw = 1280, ph = Math.round(pw * outH / outW);
    const cv = createCanvas(pw, ph), c = cv.getContext('2d');
    if (over) plate(c, 0, 0, pw, ph);
    c.drawImage(img, 0, 0, pw, ph);
    fs.writeFileSync(path.join(dir, 'poster.jpg'), await cv.encode('jpeg', 85));
  }
  const keys = Object.keys(stills).filter((k) => /^s\d+$/.test(k)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (keys.length) {
    const tw = 640, th = Math.round(tw * outH / outW), cols = 3, rows = Math.ceil(keys.length / cols);
    const cv = createCanvas(tw * cols + 8 * (cols - 1), th * rows + 8 * (rows - 1)), c = cv.getContext('2d');
    c.fillStyle = '#000'; c.fillRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const img = await loadImage(stills[k]);
      const x = (i % cols) * (tw + 8), y = Math.floor(i / cols) * (th + 8);
      if (over) plate(c, x, y, tw, th);
      c.drawImage(img, x, y, tw, th);
      if (stillTimes[k] != null) {
        const lab = `t=${stillTimes[k].toFixed(2)}s`;
        c.fillStyle = 'rgba(0,0,0,0.68)';
        c.fillRect(x + 8, y + 8, 92, 24);
        c.fillStyle = '#efe9e1';
        c.font = '14px Menlo, monospace';
        c.fillText(lab, x + 14, y + 25);
      }
    }
    fs.writeFileSync(path.join(dir, 'sheet.jpg'), await cv.encode('jpeg', 82));
  }
}

/** One still of a scene at time t (PNG), for quick looks while writing it. */
export async function sceneStill(dir, t, out, o) {
  if (fs.existsSync(path.join(dir, 'scene.html'))) return htmlStill(dir, t, out, o);
  const { mod, cfg } = await loadScene(dir);
  const duration = Number(o.duration ?? cfg.duration ?? mod.meta?.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? mod.meta?.layer ?? 'full';
  ensureFonts(o.kit);
  const outW = o.width || 1920, outH = Math.round(outW * 9 / 16);
  const api = makeApi({ kit: o.kit, duration, fps: o.fps || 30, scale: outW / W, face: o.face || null, pipRect: o.pipRect || null });
  const props = o.props || cfg.props || {};
  if (mod.setup) await mod.setup(api, props, { dir });
  const el = await elementFor(mod, o.element, props, { kit: o.kit, duration, fps: o.fps || 30, face: o.face || null, pipRect: o.pipRect || null });
  const cv = createCanvas(outW, outH), ctx = cv.getContext('2d');
  if (layer === 'over') {
    if (o.backdropPng && fs.existsSync(o.backdropPng)) {
      const { loadImage } = await import('@napi-rs/canvas');
      ctx.drawImage(await loadImage(fs.readFileSync(o.backdropPng)), 0, 0, outW, outH);
    } else {
      ctx.fillStyle = '#3c3f44'; ctx.fillRect(0, 0, outW, outH);
    }
  }
  ctx.setTransform(outW / W, 0, 0, outW / W, 0, 0);
  if (el) drawElement(ctx, mod, t, api, props, el, outW / W); else mod.default(ctx, t, api, props);
  fs.writeFileSync(out, await cv.encode('png'));
  return out;
}

export { H };
