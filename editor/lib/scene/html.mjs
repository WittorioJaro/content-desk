// Clock-frozen HTML/CSS/SVG graphic renderer (adapted from Scarlet's chromeCdp.ts / graphic.ts).
// Renders `graphics/<id>/scene.html` at exact 1920x1080 logical coordinates (scaled to 4K / edit size via
// deviceScaleFactor) with Playwright Chromium, freezing rAF/setInterval/CSS transitions and stepping
// `window.cdSeek(t, duration)` deterministically frame by frame into ProRes 4444 (over) or 10-bit HEVC (full).
// Runs the same deterministic pixel QA gate (NO_MOTION, EMPTY_SCENE, UPSCALED_IMAGE, MISSING_FONT, EDGE_CLIP), plus
// NOT_PURE (a frame seeked to directly must match the frame played up to) and LOOSE_TWEEN.
//
// Scenes can animate three ways, all seeked to the same t every frame:
//   - `window.cdSeek(t, duration, props)`: hand-written, a pure function of t;
//   - GSAP: build ONE paused timeline and register it, `window.__timelines = { main: tl }` (the HyperFrames
//     convention, so their registry blocks drop in). GSAP is injected before the page's scripts (`window.gsap`),
//     and `<script src>` to GSAP on a CDN is served from the local copy;
//   - CSS animations/transitions, Web Animations and SMIL, paused and stepped.
// Determinism is enforced, not asked for: the page clock is virtual, Math.random is seeded, rAF/setInterval never
// fire, and any http(s) request fails the render (put assets in the graphic's folder).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { FFMPEG, readJSON, writeJSON, UserError } from '../util.mjs';
import { ensureFonts, fontsDir, WEIGHTS, ITALICS, W, H, holdTime } from './runtime.mjs';
import { sheetTimestamps, inspectFrame, evaluateSceneQA, frameDiff } from './qa.mjs';
import { writeStills } from './render.mjs';

function ffmpegSink(args) {
  const p = spawn(FFMPEG(), args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg (html graphic) failed:\n' + err.trim().split('\n').slice(-10).join('\n')))));
  });
  p.stdin.on('error', () => {});
  const write = (buf) => new Promise((res) => (p.stdin.write(buf) ? res() : p.stdin.once('drain', res)));
  return { write, end: () => { p.stdin.end(); return done; }, done };
}

const require = createRequire(import.meta.url);
const GSAP_DIST = path.dirname(require.resolve('gsap/dist/gsap.min.js'));
/** A GSAP file on a CDN (jsDelivr, unpkg, cdnjs) -> the same file in the local copy, or null. */
export function localGsap(url) {
  const m = String(url).match(/\/gsap(?:@[\w.-]+)?\/dist\/([\w.-]+\.js)(?:\?.*)?$/) || String(url).match(/\/ajax\/libs\/gsap\/[\w.-]+\/([\w.-]+\.js)(?:\?.*)?$/);
  if (!m) return null;
  const f = path.join(GSAP_DIST, path.basename(m[1]));
  return fs.existsSync(f) ? f : null;
}

async function launchBrowser() {
  const { chromium } = await import('playwright');
  const args = ['--disable-gpu-vsync', '--font-render-hinting=none', '--allow-file-access-from-files'];
  try { return await chromium.launch({ headless: true, args }); } catch {
    return chromium.launch({ channel: 'chrome', headless: true, args });
  }
}

/** @font-face CSS pointing to the static brand fonts prepared by ensureFonts(). */
function brandFontCss() {
  const fdir = fontsDir();
  const rules = [];
  const add = (family, file, weight = 400, style = 'normal') => {
    const abs = path.join(fdir, file);
    if (!fs.existsSync(abs)) return;
    const url = pathToFileURL(abs).href;
    rules.push(`@font-face{font-family:"${family}";src:url("${url}") format("truetype");font-weight:${weight};font-style:${style};font-display:block;}`);
  };
  for (const w of WEIGHTS) { add(`Rubik ${w}`, `Rubik-${w}.ttf`, 400, 'normal'); add('Rubik', `Rubik-${w}.ttf`, w, 'normal'); }
  for (const w of ITALICS) { add(`Rubik Italic ${w}`, `Rubik-Italic-${w}.ttf`, 400, 'normal'); add('Rubik', `Rubik-Italic-${w}.ttf`, w, 'italic'); }
  add('Fira Mono 400', 'FiraMono-400.ttf', 400, 'normal');
  add('Fira Mono 500', 'FiraMono-500.ttf', 400, 'normal');
  add('Fira Mono', 'FiraMono-400.ttf', 400, 'normal');
  add('Fira Mono', 'FiraMono-500.ttf', 500, 'normal');
  return rules.join('\n') + `\n:root{--ink:#0b0a09;--ink-900:#0f0f0f;--ink-850:#121110;--cream:#efe9e1;--orange:#ff7a3c;--orange-hi:#ff9a5c;--ok:#6fcf97;--err:#ff6b5e;}
*{box-sizing:border-box;transition:none !important;}
html,body{margin:0;padding:0;width:1920px;height:1080px;overflow:hidden;font-family:"Rubik",sans-serif;color:var(--cream);-webkit-font-smoothing:antialiased;}`;
}

/**
 * Injected BEFORE page navigation (Scarlet's GRAPHIC_CLOCK_GUARD): freezes rAF and timers so nothing drifts
 * past frame 0 before seeking, and exposes `window.__cdProps` / `window.__cdMeta`.
 */
const CLOCK_GUARD = ({ props, duration, fps, face, pipRect, layer }) => {
  window.__cdProps = props || {};
  window.__cdMeta = { duration, fps, W: 1920, H: 1080, face, pipRect, layer };
  let virtualMs = 0;
  window.__cdSetNow = (ms) => { virtualMs = ms; };
  const origPerfNow = performance.now.bind(performance);
  performance.now = () => virtualMs;
  Date.now = () => Math.round(1700000000000 + virtualMs);
  // Freeze wall-clock loops so frames depend purely on cdSeek(t) / Web Animations currentTime.
  window.requestAnimationFrame = () => 0;
  window.cancelAnimationFrame = () => {};
  window.setInterval = () => 0;
  window.clearInterval = () => {};
  window.__cdOrigPerfNow = origPerfNow;
  // Seeded randomness (mulberry32): the same "random" layout on every frame and every render.
  let seed = 0x9e3779b9;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  // The GSAP timelines the page registered: `window.__timelines` (object or array) and `window.__timeline`.
  window.__cdTimelines = () => {
    const r = window.__timelines;
    const out = r ? (Array.isArray(r) ? r : Object.values(r)).filter(Boolean) : [];
    if (window.__timeline) out.push(window.__timeline);
    return out;
  };
};


async function preparePage(page, dir, { props, duration, fps, face, pipRect, layer }) {
  await page.addInitScript(CLOCK_GUARD, { props, duration, fps, face, pipRect, layer });
  await page.addInitScript({ path: path.join(GSAP_DIST, 'gsap.min.js') });
  const blocked = [];
  await page.route(/^https?:/, (route) => {
    const url = route.request().url();
    const local = localGsap(url);
    if (local) return route.fulfill({ path: local, contentType: 'text/javascript' });
    blocked.push(url);
    return route.abort('blockedbyclient');
  });
  const htmlFile = path.join(dir, 'scene.html');
  await page.goto(pathToFileURL(htmlFile).href, { waitUntil: 'load', timeout: 30000 });
  if (blocked.length) throw new UserError(`HTML scene fetched from the network, which renders can't depend on: ${[...new Set(blocked)].slice(0, 4).join(', ')}. Put fonts, images and scripts in the graphic's folder and use relative paths`);
  await page.addStyleTag({ content: brandFontCss() });
  if (layer === 'over') {
    await page.addStyleTag({ content: 'html,body{background:transparent !important;}' });
  }
  const check = await page.evaluate(async () => {
    await document.fonts.ready;
    const failedFonts = [];
    for (const f of document.fonts) if (f.status === 'error') failedFonts.push(f.family);
    const imgs = [...document.querySelectorAll('img')];
    const brokenImgs = [];
    for (const img of imgs) {
      try {
        if (!img.complete) await new Promise((res, rej) => { img.onload = res; img.onerror = rej; setTimeout(res, 5000); });
        if (img.naturalWidth === 0) brokenImgs.push(img.getAttribute('src') || 'img');
        else if (img.decode) await img.decode().catch(() => {});
      } catch { brokenImgs.push(img.getAttribute('src') || 'img'); }
    }
    // GSAP tweens outside a registered timeline run on the global clock, which never ticks in a render.
    let looseTweens = 0;
    if (window.gsap?.globalTimeline) {
      const reg = new Set(window.__cdTimelines());
      looseTweens = window.gsap.globalTimeline.getChildren(false, true, true).filter((c) => !reg.has(c) && !c.paused() && c.duration() > 0).length;
    }
    return { failedFonts, brokenImgs, looseTweens };
  });
  if (check.failedFonts.length) throw new UserError(`HTML scene failed to load font(s): ${[...new Set(check.failedFonts)].join(', ')}`);
  if (check.brokenImgs.length) throw new UserError(`HTML scene has broken image(s): ${check.brokenImgs.join(', ')}`);
  if (check.looseTweens) throw new UserError(`LOOSE_TWEEN: ${check.looseTweens} GSAP tween(s) aren't on a registered timeline, so they never play in a render. Build one paused timeline, add every tween to it (tl.to/tl.from/tl.fromTo at a position), and register it: window.__timelines = { main: tl }`);
}

/** Step all deterministic animations + custom `window.cdSeek(t, duration)` to exact time `t`. */
async function seekPage(page, t, duration, props) {
  await page.evaluate(({ t, duration, props }) => {
    if (window.__cdSetNow) window.__cdSetNow(t * 1000);
    for (const a of document.getAnimations({ subtree: true })) {
      try { a.pause(); a.currentTime = t * 1000; } catch {}
    }
    for (const svg of document.querySelectorAll('svg')) {
      try { if (svg.pauseAnimations) { svg.pauseAnimations(); svg.setCurrentTime(t); } } catch {}
    }
    for (const tl of window.__cdTimelines ? window.__cdTimelines() : []) {
      try { tl.pause(); tl.seek(t, false); } catch {}
    }
    if (window.__hf && typeof window.__hf.seek === 'function') window.__hf.seek(t);
    if (typeof window.cdSeek === 'function') window.cdSeek(t, duration, props);
  }, { t, duration, props });
}

/** Check in-browser raster image upscale ratios (Scarlet's IMAGE_SAMPLES). */
async function measureHtmlImages(page, scale) {
  return page.evaluate((scale) => {
    const out = [];
    for (const img of document.querySelectorAll('img')) {
      if (!img.naturalWidth || !img.naturalHeight) continue;
      const r = img.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const drawW = r.width * scale, drawH = r.height * scale;
      const ratio = Math.max(drawW / img.naturalWidth, drawH / img.naturalHeight);
      out.push({ natW: img.naturalWidth, natH: img.naturalHeight, drawW, drawH, ratio });
    }
    return out;
  }, scale);
}

/**
 * Renders `graphics/<id>/scene.html` frame-by-frame into final video + preview + beat-aware sheet.jpg.
 */
export async function renderHtmlScene(dir, o) {
  const cfg = readJSON(path.join(dir, 'scene.json'), {});
  const duration = Number(o.duration ?? cfg.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? 'full';
  const fps = o.fps || 30;
  if (!(duration > 0.2 && duration < 120)) throw new UserError(`duration ${duration}s is out of range`);
  if (!['full', 'over'].includes(layer)) throw new UserError('layer must be "full" or "over"');
  ensureFonts(o.kit);
  const outW = o.width || 3840, outH = o.height || 2160;
  const scale = outW / W;
  const props = o.props || cfg.props || {};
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

  const holdT = cfg.posterAt ?? holdTime(duration);
  const sheetTs = sheetTimestamps(duration, props, fps);
  const want = new Map();
  const addWant = (fIdx, label) => {
    const f = Math.max(0, Math.min(n - 1, fIdx));
    const arr = want.get(f) || []; arr.push(label); want.set(f, arr);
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

  const browser = await launchBrowser();
  const canvas = createCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  let upscaledImages = [];
  // Purity: these frames are kept as played, then seeked to directly at the end and compared.
  const pureCheck = new Map([[Math.round(holdT * fps), null], [Math.min(n - 1, Math.round(Math.min(0.4, duration * 0.12) * fps)), null]]);
  const impure = [];
  const t0 = Date.now();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale, colorScheme: 'dark' });
    await preparePage(page, dir, { props, duration, fps, face: o.face || null, pipRect: o.pipRect || null, layer });
    if (o.gallery && cfg.layer === 'over') await page.addStyleTag({ content:'body{background:linear-gradient(130deg,#444a52,#181720)!important}' });
    const holdFrame = Math.round(holdT * fps);
    for (let i = 0; i < n; i++) {
      const t = i / fps;
      await seekPage(page, t, duration, props);
      if (i === holdFrame) upscaledImages = await measureHtmlImages(page, scale);
      const png = await page.screenshot({ type: 'png', omitBackground: over, animations: 'allow' });
      const img = await loadImage(png);
      ctx.clearRect(0, 0, outW, outH);
      ctx.drawImage(img, 0, 0, outW, outH);
      const buf = Buffer.from(canvas.data());
      if (i === 0) frame0Buf = Buffer.from(buf);
      else if (frame0Buf && (i === openCheck1 || i === openCheck2)) {
        const d = frameDiff(frame0Buf, buf, 6);
        openingPixelDiff = openingPixelDiff == null ? d : Math.max(openingPixelDiff, d);
      }
      if (pureCheck.has(i)) pureCheck.set(i, Buffer.from(buf));
      const labels = want.get(i);
      if (labels) for (const k of labels) stills[k] = png;
      if (labels || i % sampleStride === 0 || i === openCheck1 || i === openCheck2 || i === n - 1) {
        qaSamples.push(inspectFrame(buf, outW, outH, { t, over, face: o.face || null, pipRect: o.pipRect || null }));
      }
      await Promise.all(sinks.map((s) => s.write(buf)));
      if (o.onFrame) o.onFrame(i + 1, n);
    }
    for (const [i, played] of [...pureCheck].sort((a, b) => b[0] - a[0])) {
      if (!played) continue;
      await seekPage(page, i / fps, duration, props);
      const img = await loadImage(await page.screenshot({ type: 'png', omitBackground: over, animations: 'allow' }));
      ctx.clearRect(0, 0, outW, outH);
      ctx.drawImage(img, 0, 0, outW, outH);
      const share = frameDiff(played, canvas.data());
      if (share > 0.002) impure.push({ t: i / fps, share });
    }
  } finally {
    await Promise.all(sinks.map((s) => s.end())).catch(() => {});
    await browser.close().catch(() => {});
  }
  await writeStills(dir, stills, { over, outW, outH, stillTimes, backdropPng: o.backdropPng || null });
  const qa = evaluateSceneQA(qaSamples, { duration, over, allowStatic: !!o.allowStatic, upscaledImages, impure, openingPixelDiff, id: o.id || path.basename(dir) });
  if (qa.errors.length && !o.force && !o.quick) {
    throw new UserError(`HTML graphic QA failed (inspect ${path.join(dir, 'sheet.jpg')}):\n- ${qa.errors.join('\n- ')}`);
  }
  const renderedAt = o.quick ? cfg.renderedAt : new Date().toISOString();
  const info = { duration, layer, fps, width: outW, height: outH, frames: n, seconds: Math.round((Date.now() - t0) / 100) / 10, file: o.quick ? null : finalFile, preview: previewFile, renderedAt, html: true, qa };
  writeJSON(path.join(dir, 'scene.json'), { ...cfg, html: true, duration, layer, rendered: o.quick ? cfg.rendered ?? null : duration, renderedAt, qa: { warnings: qa.warnings, metrics: qa.metrics } });
  return info;
}

/** One still of an HTML/CSS/SVG scene at time t (PNG). */
export async function htmlStill(dir, t, out, o) {
  const cfg = readJSON(path.join(dir, 'scene.json'), {});
  const duration = Number(o.duration ?? cfg.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? 'full';
  ensureFonts(o.kit);
  const outW = o.width || 1920, outH = Math.round(outW * 9 / 16);
  const scale = outW / W;
  const props = o.props || cfg.props || {};
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale, colorScheme: 'dark' });
    await preparePage(page, dir, { props, duration, fps: o.fps || 30, face: o.face || null, pipRect: o.pipRect || null, layer });
    await seekPage(page, t, duration, props);
    const png = await page.screenshot({ type: 'png', omitBackground: layer === 'over', animations: 'allow' });
    if (layer === 'over') {
      const cv = createCanvas(outW, outH), ctx = cv.getContext('2d');
      if (o.backdropPng && fs.existsSync(o.backdropPng)) ctx.drawImage(await loadImage(fs.readFileSync(o.backdropPng)), 0, 0, outW, outH);
      else { ctx.fillStyle = '#3c3f44'; ctx.fillRect(0, 0, outW, outH); }
      ctx.drawImage(await loadImage(png), 0, 0, outW, outH);
      fs.writeFileSync(out, await cv.encode('png'));
    } else {
      fs.writeFileSync(out, png);
    }
    return out;
  } finally {
    await browser.close().catch(() => {});
  }
}
