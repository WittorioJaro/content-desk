// Draws scene graphics (titles, text, lower thirds, images, …) live in the editor's viewer, with the same code the
// export renders them with (editor/lib/scene/api.mjs + each graphic's scene.mjs), so typing, moving, resizing
// and picking an animation show at once. The rendered files catch up in the background (needsRender).
//
// Everything is loaded from disk through cdmedia:// (the toolkit, the brand kit and the static fonts are on the
// media allowlist): the api and scenes as blob modules, the fonts
// as FontFaces with the names the export registers ("Rubik 700", "Rubik Italic 600", "Fira Mono 500").

// A video in a brand draws with that brand's "look" (brands.js): the scene's source is restyled as it loads, and
// everything kept (scenes, apis) is kept per look.
import { restyleScript, sceneTheme } from '../shared/restyle.mjs';

let core = null;          // the api module
let brand = null;         // the look scenes are drawn in, null for the house look
let initP = null;
let failed = null;
let gen = 0;
const loadedFonts = [];
const scenes = new Map(); // key -> { mod, cfg, dir, fields, defaults, setupKey, setupP, boxes: Map }
const apis = new Map();

async function fetchRetry(url, init) {
  let lastErr;
  const delays = [0, 200, 600];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      const r = await fetch(url, init);
      if (r.ok) return r;
      if (r.status === 404 || r.status === 403 || r.status === 400) throw new Error(`${r.status} ${url}`);
      lastErr = new Error(`${r.status} ${url}`);
    } catch (e) {
      lastErr = e;
      if (/^(404|403|400) /.test(String(e?.message || ''))) throw e;
    }
  }
  throw lastErr;
}

async function text(url) {
  const r = await fetchRetry(url, { cache: 'no-store' });
  return r.text();
}
async function importText(src) {
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  try { return await import(url); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

/** Loads the api and the fonts once. `media(abs)` makes a cdmedia URL; `tk` is S.toolkit. */
export function init(media, tk) {
  if (initP) return initP;
  const myGen = gen;
  initP = (async () => {
    const mod = await importText(await text(media(`${tk.editor}/lib/scene/api.mjs`)));
    if (myGen !== gen) return false;
    core = mod;
    const faces = [
      ...core.WEIGHTS.map((w) => [`Rubik ${w}`, `Rubik-${w}.ttf`]),
      ...core.ITALICS.map((w) => [`Rubik Italic ${w}`, `Rubik-Italic-${w}.ttf`]),
      ['Fira Mono 500', 'FiraMono-500.ttf'], ['Fira Mono 400', 'FiraMono-400.ttf'],
    ];
    await Promise.all(faces.map(async ([family, file]) => {
      try {
        const f = new FontFace(family, `url("${media(`${tk.fonts}/${file}`)}")`);
        await f.load();
        if (myGen === gen) {
          document.fonts.add(f);
          loadedFonts.push(f);
        }
      } catch { /* that font isn't made yet: the export makes them on its first render */ }
    }));
    return myGen === gen;
  })().catch((e) => {
    if (myGen === gen) {
      failed = e;
      initP = null;
      setTimeout(() => { if (myGen === gen && !core) failed = null; }, 2000);
    }
    throw e;
  });
  return initP;
}
export const ready = () => !!core;
export const error = () => failed;
export function reset() {
  gen++;
  core = null;
  initP = null;
  failed = null;
  scenes.clear();
  apis.clear();
  while (loadedFonts.length) {
    try { document.fonts.delete(loadedFonts.pop()); } catch {}
  }
}
/** The look of the video being edited (null: the house look). */
export function setBrand(look) { brand = look; }
export const ANIMS = () => core?.ANIMS || ['default'];
export const holdTime = (d) => core.holdTime(d);

async function loadImage(media, p) {
  const r = await fetchRetry(media(p));
  return createImageBitmap(await r.blob());
}

function apiFor(media, duration, fps, scale, extra = {}, sc = null) {
  const { face = null, pipRect = null } = extra || {};
  const k = `${duration}|${fps}|${scale}|${face ? `${face.x},${face.y},${face.h}` : ''}|${pipRect ? `${pipRect.x},${pipRect.y}` : ''}|${sc?.look ? `${sc.look.key}${sc.theme === sc.look.theme ? '' : '|footage'}` : ''}`;
  if (!apis.has(k)) {
    if (apis.size > 60) apis.clear();
    apis.set(k, core.makeApiCore({ loadImage: (p) => loadImage(media, p), duration, fps, scale, face, pipRect, theme: sc?.theme || null, background: sc?.look?.paint || null }));
  }
  return apis.get(k);
}

export function prune(overlays = [], stampOf = null) {
  const active = new Set(overlays.filter(o => o.scene).map((o) => keyOf(o, stampOf?.(o))));
  for (const [key, entry] of scenes) if (!active.has(key) && !entry.pinned) scenes.delete(key);
}
const keyOf = (o, stamp = '', look = brand) => `${look?.key || ''}|${o.scene}|${o.rendered ?? ''}|${o.renderedAt ?? ''}|${o.file ?? ''}|${stamp || ''}`;

/**
 * The scene of an overlay, loading it if needed: { mod, cfg, dir, fields, defaults } or null while loading.
 * `folder` is the project folder (o.scene is relative to it). `onLoad` is called once it's there. `look`: another
 * look than the edited video's (the Brand page); such a scene stays until `forget`.
 */
export function scene(o, folder, media, onLoad, stamp = '', look = brand, pinned = false) {
  if (!core || !o.scene) return null;
  const k = keyOf(o, stamp, look);
  const cur = scenes.get(k);
  if (cur) return cur.mod ? cur : null;
  const entry = { mod: null, boxes: new Map(), look, theme: null, pinned };
  scenes.set(k, entry);
  (async () => {
    const file = o.scene.startsWith('/') ? o.scene : `${folder}/${o.scene}`;
    const dir = file.replace(/\/[^/]+$/, '');
    const bust = stamp || o.renderedAt || o.rendered || '';
    const [src, cfgText] = await Promise.all([text(media(file, bust)), text(media(`${dir}/scene.json`, bust)).catch(() => '{}')]);
    if (look) entry.theme = sceneTheme(look.theme, src);
    const mod = await importText(look ? restyleScript(src, entry.theme) : src);
    if (typeof mod.default !== 'function') throw new Error(`${o.scene} has no render function`);
    let cfg = {}; try { cfg = JSON.parse(cfgText); } catch {}
    Object.assign(entry, { mod, cfg, dir, fields: mod.fields || mod.meta?.fields || null, defaults: mod.defaults || {} });
    if (scenes.get(k) === entry) onLoad?.();
  })().catch((e) => {
    entry.error = e;
    console.warn('scene', o.id, e);
    setTimeout(() => { if (scenes.get(k) === entry) scenes.delete(k); }, 2000);
  });
  return null;
}
/** The house look's own background, on a canvas `scale` px per logical px. */
export const houseBackground = (ctx, t, scale) => apiFor(null, 20, 30, scale).background(ctx, t);
/** Lets go of the Brand page's scenes, all but those of the looks in `keep` (keys). */
export function forget(keep = []) {
  for (const [key, entry] of scenes) if (entry.pinned && !keep.includes(entry.look?.key || '')) scenes.delete(key);
}
export function sceneError(o, stamp = '') { return scenes.get(keyOf(o, stamp))?.error || null; }
/** Why a scene can't draw its current props (an image that isn't there), or null. */
export function setupError(o, stamp = '') { return scenes.get(keyOf(o, stamp))?.setupError || null; }

/** The props a scene draws an overlay with: its defaults, its scene.json, then the editor's changes. */
export function propsOf(o, sc) { return { ...(sc.defaults || {}), ...(sc.cfg?.props || {}), ...(o.props || {}) }; }

/** Runs a scene's setup (images) for these props; resolves when it can draw them. */
function setupFor(sc, o, props, media, fps) {
  if (!sc.mod.setup) return null;
  const k = JSON.stringify(props);
  if (sc.setupKey !== k) {
    sc.setupKey = k;
    sc.setupDone = false;
    sc.setupError = null;
    sc.setupP = Promise.resolve(sc.mod.setup(apiFor(media, o.dur, fps, 1, {}, sc), props, { dir: sc.dir }))
      .then(() => { sc.setupDone = true; sc.boxes.clear(); }, (e) => {
        sc.setupError = e;
        setTimeout(() => { if (sc.setupKey === k && !sc.setupDone) sc.setupKey = null; }, 2000);
        throw e;
      });
  }
  return sc.setupDone ? null : sc.setupP;
}

/**
 * The element's bounds before its transform (logical px), from its settled frame. Cached per props and length.
 * null when it draws nothing yet.
 */
export function box(o, sc, media, fps, extra) {
  const props = propsOf(o, sc);
  const wait = setupFor(sc, o, props, media, fps);
  if (wait) return null;
  const k = `${o.dur}|${JSON.stringify(props)}|${JSON.stringify(extra || null)}`;
  if (sc.boxes.has(k)) return sc.boxes.get(k);
  const cw = 480, ch = 270;
  const cv = new OffscreenCanvas(cw, ch), c = cv.getContext('2d', { willReadFrequently: true });
  c.setTransform(cw / core.W, 0, 0, cw / core.W, 0, 0);
  try { sc.mod.default(c, core.holdTime(o.dur), apiFor(media, o.dur, fps, cw / core.W, extra, sc), props); } catch (e) { console.warn(e); }
  const b = core.alphaBounds(c, cw, ch);
  if (sc.boxes.size > 30) sc.boxes.clear();
  sc.boxes.set(k, b);
  return b;
}

/**
 * Draws overlay `o` at local time `t` onto ctx (a canvas `scale` px per logical px). Returns false when it
 * can't draw yet (still loading). `onReady` is called when a pending setup finishes.
 */
export function draw(ctx, o, sc, t, scale, media, fps, onReady, extra) {
  const props = propsOf(o, sc);
  const wait = setupFor(sc, o, props, media, fps);
  if (wait) { wait.then(onReady, () => {}); return false; }
  const api = apiFor(media, o.dur, fps, scale, extra, sc);
  const el = o.transform || o.anim ? { transform: o.transform, anim: o.anim, box: box(o, sc, media, fps, extra) || undefined } : null;
  ctx.save();
  ctx.globalAlpha = 1; ctx.filter = 'none';
  try {
    if (el) core.drawElement(ctx, sc.mod, t, api, props, el, scale);
    else { ctx.setTransform(scale, 0, 0, scale, 0, 0); sc.mod.default(ctx, t, api, props); }
  } catch (e) { console.warn('draw', o.id, e); }
  ctx.restore();
  return true;
}
