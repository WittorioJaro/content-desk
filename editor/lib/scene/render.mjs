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
import { spawn, spawnSync } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, readJSON, writeJSON, UserError } from '../util.mjs';
import { ensureFonts, makeApi, importScene, drawElement, alphaBounds, holdTime, W, H } from './runtime.mjs';
import { backgroundOf } from '../brand/theme.mjs';
import { sceneTheme } from '../../../app/ui/shared/restyle.mjs';
import { sheetTimestamps, inspectFrame, evaluateSceneQA, frameDiff } from './qa.mjs';
import { renderHtmlScene, htmlStill, launchHtmlBrowser } from './html.mjs';

function ffmpegSink(args) {
  const p = spawn(FFMPEG(), args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg (graphic) failed:\n' + err.trim().split('\n').slice(-10).join('\n')))));
  });
  done.catch(() => {}); // reported by end(); an encoder dying mid-render must not be an unhandled rejection
  // Swallow EPIPE so a failed encoder reports its own error instead of crashing the renderer.
  p.stdin.on('error', () => {});
  // Resolves on 'close' too: a dead encoder never drains.
  const write = (buf) => new Promise((res) => {
    if (p.stdin.destroyed || p.stdin.write(buf)) return res();
    const go = () => { p.stdin.off('drain', go); p.stdin.off('close', go); res(); };
    p.stdin.on('drain', go); p.stdin.on('close', go);
  });
  return { write, end: () => { if (!p.stdin.writableEnded) p.stdin.end(); return done; } };
}

let unpremultiply = null;
/** Filters that turn canvas pixels (premultiplied) into straight alpha. Newer ffmpegs skip frames not tagged premultiplied. */
function unpremultiplyFilter() {
  if (unpremultiply == null) {
    const tag = /\balpha_mode\b/.test(spawnSync(FFMPEG(), ['-hide_banner', '-h', 'filter=setparams'], { encoding: 'utf8' }).stdout || '');
    unpremultiply = `${tag ? 'setparams=alpha_mode=premultiplied,' : ''}format=gbrap,unpremultiply=inplace=1,`;
  }
  return unpremultiply;
}

/**
 * The frame size a render draws at. A preview-only render (`previewOnly`, or the gallery's `quick`) draws straight
 * at the preview's size; `masterScale` stays the final render's, so image sharpness is judged for the real output.
 */
export function renderSize(o) {
  const width = o.width || 3840, height = o.height || 2160;
  const pw = o.previewWidth || 960, ph = Math.round(pw * height / width / 2) * 2;
  const preview = !!(o.previewOnly || o.quick);
  return { preview, pw, ph, outW: preview ? pw : width, outH: preview ? ph : height, masterScale: width / W };
}

/**
 * Opens the encoders for a graphic (the final file unless `preview`, and the preview) and removes the old files.
 * `input`: ffmpeg's input options for the piped frames; `pre`: filters that turn them into straight-alpha RGBA.
 */
export function openEncoders(dir, { input, pre = '', over, preview, outW, outH, pw, ph, fps }) {
  for (const f of ['render.mov', 'render.mp4', 'preview.mov', 'preview.mp4']) fs.rmSync(path.join(dir, f), { force: true });
  const finalFile = path.join(dir, over ? 'render.mov' : 'render.mp4');
  const previewFile = path.join(dir, over ? 'preview.mov' : 'preview.mp4');
  const open = (vf, codec, file) => ffmpegSink(['-hide_banner', '-v', 'error', '-y', ...input, '-framerate', String(fps), '-i', '-', '-vf', pre + vf, ...codec,
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', file]);
  const sinks = [];
  if (!preview) {
    sinks.push(open(`scale=${outW}:${outH}:out_color_matrix=bt709:out_range=tv,${over ? 'format=yuva444p10le' : 'format=yuv420p10le,noise=c0s=3:allf=t'}`,
      over ? ['-c:v', 'prores_ks', '-profile:v', '4444', '-qscale:v', '6', '-vendor', 'apl0'] : ['-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', '50M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le'], finalFile));
  }
  sinks.push(open(`scale=${pw}:${ph}:flags=lanczos${over ? ',format=bgra' : ',scale=out_color_matrix=bt709:out_range=tv,format=nv12'}`,
    over ? ['-c:v', 'hevc_videotoolbox', '-alpha_quality', '0.8', '-b:v', '6M', '-tag:v', 'hvc1'] : ['-c:v', 'h264_videotoolbox', '-b:v', '5M', '-g', '15'], previewFile));
  return {
    finalFile, previewFile,
    write: (buf) => Promise.all(sinks.map((s) => s.write(buf))),
    /** Finishes the files; throws if an encoder failed. */
    end: () => Promise.all(sinks.map((s) => s.end())),
    /** Lets the encoders exit after a failed render, so none is left holding the process open. */
    abort: () => Promise.allSettled(sinks.map((s) => s.end())),
  };
}

/** Enforces the QA gate, records the render in scene.json and returns its info. */
export function finishRender(dir, o, { cfg, duration, layer, fps, size, frames, t0, enc, qa, html }) {
  // The gallery's quick previews skip the gate; an agent's previews don't.
  if (qa.errors.length && !o.force && (o.previewOnly || !o.quick)) {
    throw new UserError(`${html ? 'HTML ' : ''}graphic QA failed (inspect ${path.join(dir, 'sheet.jpg')}):\n- ${qa.errors.join('\n- ')}`);
  }
  const renderedAt = new Date().toISOString();
  const kind = html ? { html: true } : {};
  const record = size.preview
    ? { rendered: cfg.rendered ?? null, previewRendered: duration, previewRenderedAt: renderedAt }
    : { rendered: duration, masterRendered: duration, renderedAt };
  writeJSON(path.join(dir, 'scene.json'), { ...cfg, ...kind, duration, layer, ...record, qa: { warnings: qa.warnings, metrics: qa.metrics } });
  return {
    duration, layer, fps, width: size.outW, height: size.outH, frames, seconds: Math.round((Date.now() - t0) / 100) / 10,
    previewOnly: size.preview, file: size.preview ? null : enc.finalFile, preview: enc.previewFile, renderedAt, ...kind, qa,
  };
}

export async function loadScene(dir, kit = null) {
  const file = path.join(dir, 'scene.mjs');
  if (!fs.existsSync(file)) throw new UserError(`No scene.mjs in ${dir}`);
  const mod = await importScene(file, kit);
  if (kit?.theme) kit.theme.paint = await backgroundOf(kit.theme);
  const theme = kit?.theme ? sceneTheme(kit.theme, fs.readFileSync(file, 'utf8')) : null;
  if (typeof mod.default !== 'function') throw new UserError(`${file} must export a default render(ctx, t, api, props) function`);
  const cfg = readJSON(path.join(dir, 'scene.json'), {});
  return { mod, cfg, theme };
}

/**
 * @param {string} dir   the graphic's folder
 * @param {object} o     { kit, width, height, fps, duration?, layer?, previewWidth?, previewOnly? (preview + stills at the
 *                         preview's size, no final file), quick? (the same without the QA gate, for the gallery),
 *                         props? (instead of scene.json's), element? { transform, anim } (the editor's changes),
 *                         face?, pipRect?, backdropPng?, force?, id? }
 */
export async function renderScene(dir, o) {
  if (fs.existsSync(path.join(dir, 'scene.html'))) return renderHtmlScene(dir, o);
  const { mod, cfg, theme } = await loadScene(dir, o.kit);
  const duration = Number(o.duration ?? cfg.duration ?? mod.meta?.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? mod.meta?.layer ?? 'full';
  const fps = o.fps || 30;
  if (!(duration > 0.2 && duration < 120)) throw new UserError(`duration ${duration}s is out of range`);
  if (!['full', 'over'].includes(layer)) throw new UserError('layer must be "full" or "over"');
  ensureFonts(o.kit);
  const size = renderSize(o), { outW, outH } = size;
  const scale = outW / W, toMaster = size.masterScale / scale;
  const api = makeApi({ kit: o.kit, theme, duration, fps, scale, face: o.face || null, pipRect: o.pipRect || null });
  const props = o.props || cfg.props || {};
  if (mod.setup) await mod.setup(api, props, { dir });
  const el = await elementFor(mod, o.element, props, { kit: o.kit, theme, duration, fps, face: o.face || null, pipRect: o.pipRect || null });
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
      const physW = Math.abs(dw) * sx * toMaster, physH = Math.abs(dh) * sy * toMaster;
      const ratio = Math.max(physW / Math.max(1, Math.abs(sw)), physH / Math.max(1, Math.abs(sh)));
      const key = `${img.width}x${img.height}`;
      const prev = upscaled.get(key);
      if (!prev || ratio > prev.ratio) upscaled.set(key, { natW: Math.round(Math.abs(sw)), natH: Math.round(Math.abs(sh)), drawW: physW, drawH: physH, ratio });
    }
    return origDrawImage(...a);
  };
  const n = Math.max(1, Math.round(duration * fps));
  const over = layer === 'over';
  const enc = openEncoders(dir, { ...size, over, fps,
    input: ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${outW}x${outH}`],
    pre: over ? unpremultiplyFilter() : '' });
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
  try {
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
      if (i === 0) frame0Buf = buf;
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
      await enc.write(buf);
      if (o.onFrame) o.onFrame(i + 1, n);
    }
    await enc.end();
  } catch (e) { await enc.abort(); throw e; }
  await writeStills(dir, stills, { over, outW, outH, stillTimes, backdropPng: o.backdropPng || null });
  const allowStatic = !!(mod.meta?.static || o.allowStatic || (o.element?.anim?.in === 'none' && o.element?.anim?.out === 'none'));
  const qa = evaluateSceneQA(qaSamples, { duration, over, allowStatic, upscaledImages: [...upscaled.values()], openingPixelDiff, id: o.id || path.basename(dir) });
  return finishRender(dir, o, { cfg, duration, layer, fps, size, frames: n, t0, enc, qa });
}

/**
 * Renders several scenes at once, HTML ones as pages of one shared browser.
 * @param {{ id?: string, dir: string, options?: object }[]} jobs  `options` as renderScene takes them
 * @returns the renders' infos, in the jobs' order. If any fail, the rest still finish, then it throws naming the failed ids.
 */
export async function renderScenesBatch(jobs, { concurrency = 4, settle = false } = {}) {
  const isHtml = (job) => fs.existsSync(path.join(job.dir, 'scene.html'));
  const results = new Array(jobs.length), failed = [];
  const browser = jobs.some((j) => isHtml(j) && !j.options?.browser) ? await launchHtmlBrowser() : null;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++, job = jobs[i], id = job.id || job.options?.id || path.basename(job.dir);
      try {
        results[i] = await renderScene(job.dir, { ...(isHtml(job) ? { browser } : {}), ...job.options, id });
      } catch (error) { failed.push({ i, id, error }); }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(jobs.length, Math.max(1, Math.floor(concurrency) || 1)) }, worker));
  } finally {
    await browser?.close().catch(() => {});
  }
  if (settle) {
    const errByIdx = new Map(failed.map((f) => [f.i, f.error]));
    return jobs.map((job, i) => {
      const id = job.id || job.options?.id || path.basename(job.dir);
      return errByIdx.has(i) ? { ok: false, id, error: errByIdx.get(i) } : { ok: true, id, info: results[i] };
    });
  }
  if (failed.length) {
    failed.sort((a, b) => a.i - b.i);
    const Kind = failed.every((f) => f.error instanceof UserError) ? UserError : Error;
    throw new Kind(failed.map((f) => `${f.id}: ${f.error.message}`).join('\n'), { cause: failed[0].error });
  }
  return results;
}

/** The editor's changes as drawElement wants them, with the element's bounds (for pop / wipe). null: none. */
async function elementFor(mod, element, props, { kit, theme, duration, fps, face = null, pipRect = null }) {
  if (!element || (!element.transform && !element.anim)) return null;
  const cw = 480, ch = 270, cv = createCanvas(cw, ch), c = cv.getContext('2d');
  const small = makeApi({ kit, theme, duration, fps, scale: cw / W, face, pipRect });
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
  const { mod, cfg, theme } = await loadScene(dir, o.kit);
  const duration = Number(o.duration ?? cfg.duration ?? mod.meta?.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? mod.meta?.layer ?? 'full';
  ensureFonts(o.kit);
  const outW = o.width || 1920, outH = Math.round(outW * 9 / 16);
  const api = makeApi({ kit: o.kit, theme, duration, fps: o.fps || 30, scale: outW / W, face: o.face || null, pipRect: o.pipRect || null });
  const props = o.props || cfg.props || {};
  if (mod.setup) await mod.setup(api, props, { dir });
  const el = await elementFor(mod, o.element, props, { kit: o.kit, theme, duration, fps: o.fps || 30, face: o.face || null, pipRect: o.pipRect || null });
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
