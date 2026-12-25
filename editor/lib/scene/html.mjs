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
import os from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { readJSON, UserError } from '../util.mjs';
import { ensureFonts, fontsDir, WEIGHTS, ITALICS, W, H, holdTime } from './runtime.mjs';
import { sheetTimestamps, inspectFrame, evaluateSceneQA, frameDiff } from './qa.mjs';
import { restyleHtml } from '../../../app/ui/shared/restyle.mjs';
import { rgbOf } from '../../../app/ui/shared/theme.mjs';
import { writeStills, renderSize, openEncoders, finishRender } from './render.mjs';

const require = createRequire(import.meta.url);
const GSAP_DIST = path.dirname(require.resolve('gsap/dist/gsap.min.js'));
/** A GSAP file on a CDN (jsDelivr, unpkg, cdnjs) -> the same file in the local copy, or null. */
export function localGsap(url) {
  const m = String(url).match(/\/gsap(?:@[\w.-]+)?\/dist\/([\w.-]+\.js)(?:\?.*)?$/) || String(url).match(/\/ajax\/libs\/gsap\/[\w.-]+\/([\w.-]+\.js)(?:\?.*)?$/);
  if (!m) return null;
  const f = path.join(GSAP_DIST, path.basename(m[1]));
  return fs.existsSync(f) ? f : null;
}

// No updater, crash reporter or background traffic: their helper processes outlive the browser and keep its pipes open.
const BROWSER_ARGS = [
  '--disable-gpu-vsync', '--font-render-hinting=none', '--allow-file-access-from-files',
  '--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-breakpad', '--disable-crash-reporter',
];
const BROWSER_BINARIES = [
  'chrome-headless-shell', 'headless_shell', 'Chromium.app/Contents/MacOS/Chromium',
  'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
];

/** Chromium executables in Playwright's browser caches, newest build first (the headless shell first within a build). */
export function cachedBrowsers(roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')]) {
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const found = [];
  for (const root of new Set(roots.filter(Boolean))) {
    for (const name of list(root)) {
      const m = name.match(/^chromium(_headless_shell)?-(\d+)$/);
      if (!m) continue;
      // <build>/<platform folder>/<binary>, e.g. chromium_headless_shell-1259/chrome-headless-shell-mac-arm64/…
      const file = list(path.join(root, name)).flatMap((p) => BROWSER_BINARIES.map((b) => path.join(root, name, p, b))).find((f) => fs.existsSync(f));
      if (file) found.push({ file, build: Number(m[2]), shell: !!m[1] });
    }
  }
  return found.sort((a, b) => b.build - a.build || b.shell - a.shell).map((f) => f.file);
}

/**
 * Launches the headless Chromium that HTML scenes render in: Playwright's pinned build, else any build in its cache,
 * else Google Chrome (last, because it starts its updater, which can hang the render). The caller closes it.
 */
export async function launchHtmlBrowser() {
  const { chromium } = await import('playwright');
  const launch = (o = {}) => chromium.launch({ headless: true, args: BROWSER_ARGS, ...o });
  try { return await launch(); } catch {}
  for (const executablePath of cachedBrowsers()) {
    try { return await launch({ executablePath }); } catch {}
  }
  return launch({ channel: 'chrome' });
}

/** @font-face CSS pointing to the static brand fonts prepared by ensureFonts(). */
function brandFontCss(kit) {
  if (kit?.theme) return themeCss(kit.theme);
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
  return rules.join('\n') + `\n:root{--ink:#0b0a09;--ink-900:#0f0f0f;--ink-850:#121110;--cream:#efe9e1;--orange:#ff7a3c;--orange-hi:#ff9a5c;--ok:#6fcf97;--err:#ff6b5e;--ink-rgb:11,10,9;--cream-rgb:239,233,225;--orange-rgb:255,122,60;--radius:24px;}
*{box-sizing:border-box;transition:none !important;}
html,body{margin:0;padding:0;width:1920px;height:1080px;overflow:hidden;font-family:"Rubik",sans-serif;color:var(--cream);-webkit-font-smoothing:antialiased;}`;
}

/**
 * The same for a brand: its colors under the same variable names, and "Rubik" / "Fira Mono" pointing at its own
 * fonts, so every scene written for the house look is set in the brand's type. New scenes can also say
 * var(--font-display), var(--font-body) and var(--font-mono).
 */
function themeCss(theme) {
  const C = theme.colors, st = theme.style, rules = [];
  const face = (family, f, weight = f.weight) => rules.push(`@font-face{font-family:"${family}";src:url("${pathToFileURL(f.file).href}");font-weight:${weight};font-style:${f.italic ? 'italic' : 'normal'};font-display:block;}`);
  for (const f of theme.faces) {
    face(`Brand ${f.role}`, f);
    if (f.role !== 'body') face(f.role === 'mono' ? 'Fira Mono' : 'Rubik', f);
    if (f.role === 'body' && f.family !== theme.fonts.display) face(f.family, f);
  }
  const heavy = theme.faces.some((f) => f.role === 'display' && f.weight >= 600);
  return `${rules.join('\n')}
:root{--ink:${C.ink};--ink-900:${C.ink900};--ink-850:${C.ink850};--ink-800:${C.ink800};--cream:${C.cream};--orange:${C.orange};--orange-hi:${C.orangeHi};--orange-lo:${C.orangeLo};--ok:${C.ok};--err:${C.err};--ink-rgb:${rgbOf(C.ink)};--cream-rgb:${rgbOf(C.cream)};--orange-rgb:${rgbOf(C.orange)};--radius:${st.corner}px;--font-display:"Brand display";--font-body:"Brand body";--font-mono:"Brand mono";}
*{box-sizing:border-box;transition:none !important;${heavy ? '' : 'font-synthesis:none;'}}
html,body{margin:0;padding:0;width:1920px;height:1080px;overflow:hidden;font-family:"Rubik",sans-serif;color:var(--cream);-webkit-font-smoothing:antialiased;${st.case === 'upper' ? 'text-transform:uppercase;' : st.case === 'lower' ? 'text-transform:lowercase;' : ''}}
#__cd-bg{position:fixed;inset:0;width:1920px;height:1080px;z-index:-1;}`;
}

/** The brand's timing for GSAP's eases, before the scene builds its timeline. Exits keep their own. */
const FEEL_EASES = (feel) => {
  const steps = (t) => (t >= 1 ? 1 : Math.floor(t * 5) / 5), back = window.gsap?.parseEase('back.out(1.4)');
  const by = { snappy: (t) => 1 - Math.pow(1 - t, 6), calm: (t) => Math.sin((t * Math.PI) / 2), bouncy: back, stepped: steps }[feel];
  if (by) for (const name of ['power2.out', 'power3.out', 'power4.out', 'expo.out', ...(feel === 'stepped' ? ['power3.inOut', 'back.out(1.5)', 'back.out(2)', 'back.out(2.4)'] : [])]) window.gsap.registerEase(name, by);
};

/** A full scene on the house background (or on plain ink) gets the brand's moving one instead. */
const HOUSE_BACKDROP = /body\s*\{[^}]*background:[^}]*(?:#3b342e|var\(--ink\))/;

/** The scene's page: the file itself, or for a brand a restyled copy beside it, gone once it's loaded. */
function scenePage(dir, kit) {
  const file = path.join(dir, 'scene.html');
  if (!kit?.theme) return { file, backdrop: false, done() {} };
  const src = fs.readFileSync(file, 'utf8'), copy = path.join(dir, `.scene-${kit.theme.key}-${process.pid}-${++copies}.html`);
  fs.writeFileSync(copy, restyleHtml(src, kit.theme));
  return { file: copy, backdrop: HOUSE_BACKDROP.test(src), done: () => fs.rmSync(copy, { force: true }) };
}
let copies = 0;

async function paintBackdrop(page, theme, scale) {
  await page.addStyleTag({ content: 'html{background:var(--ink) !important;}body{background:transparent !important;}' });
  await page.evaluate(async ({ url, custom, theme, scale }) => {
    const { makeBackground } = await import(url);
    const cv = document.createElement('canvas');
    cv.id = '__cd-bg'; cv.width = Math.round(1920 * scale); cv.height = Math.round(1080 * scale);
    document.body.prepend(cv);
    const ctx = cv.getContext('2d'), paint = makeBackground(theme, {
      makeCanvas: (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h }),
      custom: custom ? (await import(custom)).default : null,
    });
    window.__cdPaint = (t) => { ctx.setTransform(scale, 0, 0, scale, 0, 0); paint(ctx, t, { opacity: 0.85 }); };
  }, { url: new URL('../../../app/ui/shared/backgrounds.mjs', import.meta.url).href, custom: theme.custom ? pathToFileURL(theme.custom).href : null, theme: { colors: theme.colors, fonts: theme.fonts, style: theme.style }, scale });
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


async function preparePage(page, dir, { props, duration, fps, face, pipRect, layer, kit = null, scale = 1 }) {
  await page.addInitScript(CLOCK_GUARD, { props, duration, fps, face, pipRect, layer });
  await page.addInitScript({ path: path.join(GSAP_DIST, 'gsap.min.js') });
  if (kit?.theme) await page.addInitScript(FEEL_EASES, kit.theme.style.motion.feel);
  const blocked = [];
  await page.route(/^https?:/, (route) => {
    const url = route.request().url();
    const local = localGsap(url);
    if (local) return route.fulfill({ path: local, contentType: 'text/javascript' });
    blocked.push(url);
    return route.abort('blockedbyclient');
  });
  const src = scenePage(dir, kit);
  try { await page.goto(pathToFileURL(src.file).href, { waitUntil: 'load', timeout: 30000 }); } finally { src.done(); }
  if (blocked.length) throw new UserError(`HTML scene fetched from the network, which renders can't depend on: ${[...new Set(blocked)].slice(0, 4).join(', ')}. Put fonts, images and scripts in the graphic's folder and use relative paths`);
  await page.addStyleTag({ content: brandFontCss(kit) });
  if (src.backdrop && layer !== 'over') await paintBackdrop(page, kit.theme, scale);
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
    if (window.__cdPaint) window.__cdPaint(t);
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

// An opaque screenshot may come without an alpha channel: keep one pixel format for the whole stream.
const PNG_FRAMES = 'format=rgba,';

/**
 * Renders `graphics/<id>/scene.html` frame-by-frame into final video + preview + beat-aware sheet.jpg.
 * Takes renderScene's options, plus `browser`: a browser from launchHtmlBrowser() to share (left open).
 */
export async function renderHtmlScene(dir, o) {
  const cfg = readJSON(path.join(dir, 'scene.json'), {});
  const duration = Number(o.duration ?? cfg.duration ?? 5);
  const layer = o.layer ?? cfg.layer ?? 'full';
  const fps = o.fps || 30;
  if (!(duration > 0.2 && duration < 120)) throw new UserError(`duration ${duration}s is out of range`);
  if (!['full', 'over'].includes(layer)) throw new UserError('layer must be "full" or "over"');
  ensureFonts(o.kit);
  const size = renderSize(o), { outW, outH } = size;
  const scale = outW / W;
  const props = o.props || cfg.props || {};
  const n = Math.max(1, Math.round(duration * fps));
  const over = layer === 'over';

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

  const canvas = createCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  const pixels = async (png) => {
    ctx.clearRect(0, 0, outW, outH);
    ctx.drawImage(await loadImage(png), 0, 0, outW, outH);
    return Buffer.from(canvas.data());
  };
  let upscaledImages = [];
  // Purity: these frames are kept as played, then seeked to directly at the end and compared.
  const pureCheck = new Map([[Math.round(holdT * fps), null], [Math.min(n - 1, Math.round(Math.min(0.4, duration * 0.12) * fps)), null]]);
  const impure = [];
  const t0 = Date.now();
  const browser = o.browser || await launchHtmlBrowser();
  let page = null, enc = null;
  try {
    page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale, colorScheme: 'dark' });
    await preparePage(page, dir, { props, duration, fps, face: o.face || null, pipRect: o.pipRect || null, layer, kit: o.kit, scale });
    if (o.gallery && cfg.layer === 'over') await page.addStyleTag({ content:'body{background:linear-gradient(130deg,#444a52,#181720)!important}' });
    // The screenshots go to ffmpeg as they are: PNG alpha is straight, so unlike canvas pixels nothing is unpremultiplied.
    enc = openEncoders(dir, { ...size, over, fps, input: ['-f', 'image2pipe', '-c:v', 'png'], pre: PNG_FRAMES });
    const holdFrame = Math.round(holdT * fps);
    for (let i = 0; i < n; i++) {
      const t = i / fps;
      await seekPage(page, t, duration, props);
      if (i === holdFrame) upscaledImages = await measureHtmlImages(page, size.masterScale);
      const png = await page.screenshot({ type: 'png', omitBackground: over, animations: 'allow' });
      const labels = want.get(i);
      if (labels) for (const k of labels) stills[k] = png;
      const opening = i === openCheck1 || i === openCheck2;
      const sampled = labels || i % sampleStride === 0 || opening || i === n - 1;
      // Decoding a frame is slow at 4K, so only the ones QA looks at are.
      if (sampled || pureCheck.has(i)) {
        const buf = await pixels(png);
        if (i === 0) frame0Buf = buf;
        else if (opening) openingPixelDiff = Math.max(openingPixelDiff ?? 0, frameDiff(frame0Buf, buf, 6));
        if (pureCheck.has(i)) pureCheck.set(i, buf);
        if (sampled) qaSamples.push(inspectFrame(buf, outW, outH, { t, over, face: o.face || null, pipRect: o.pipRect || null }));
      }
      await enc.write(png);
      if (o.onFrame) o.onFrame(i + 1, n);
    }
    for (const [i, played] of [...pureCheck].sort((a, b) => b[0] - a[0])) {
      if (!played) continue;
      await seekPage(page, i / fps, duration, props);
      const share = frameDiff(played, await pixels(await page.screenshot({ type: 'png', omitBackground: over, animations: 'allow' })));
      if (share > 0.002) impure.push({ t: i / fps, share });
    }
    await enc.end();
  } finally {
    await enc?.abort();
    await page?.close().catch(() => {});
    if (!o.browser) await browser.close().catch(() => {});
  }
  await writeStills(dir, stills, { over, outW, outH, stillTimes, backdropPng: o.backdropPng || null });
  const qa = evaluateSceneQA(qaSamples, { duration, over, allowStatic: !!o.allowStatic, upscaledImages, impure, openingPixelDiff, id: o.id || path.basename(dir) });
  return finishRender(dir, o, { cfg, duration, layer, fps, size, frames: n, t0, enc, qa, html: true });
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
  const browser = await launchHtmlBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale, colorScheme: 'dark' });
    await preparePage(page, dir, { props, duration, fps: o.fps || 30, face: o.face || null, pipRect: o.pipRect || null, layer, kit: o.kit, scale });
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
