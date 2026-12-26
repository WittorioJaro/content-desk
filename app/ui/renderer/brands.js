// Brands in the window: asking the Mac that edits about them (brandjob.rs), and turning one into a "look" the scene
// host draws with. The Brand page and the editor share this, so both show a brand exactly as the export draws it.
import { makeBackground } from '../shared/backgrounds.mjs';

/** One request to the brand engine: 'run' { args }, 'start', 'stop', 'job', 'ref', 'logo', 'toolkit'. */
export const call = async (op, payload = {}) => {
  try { return await window.desk.brand.call(op, payload); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
};
/** `cdedit brand <args>`: { ok, data } or { ok: false, error }. */
export const run = (...args) => call('run', { args });

/** Media URLs for absolute paths, on this Mac or (through the local proxy) the one that edits. */
export const mediaFrom = (base) => (p, v) => `${base || 'cdmedia://localhost'}${p.split('/').map(encodeURIComponent).join('/')}${v ? `?v=${encodeURIComponent(v)}` : ''}`;

const faces = new Map(); // font name -> Promise; names carry the file's hash, so brands never mix
function loadFace(f, media) {
  if (!faces.has(f.name)) {
    const face = new FontFace(f.name, `url("${media(f.file)}")`);
    faces.set(f.name, face.load().then(() => { document.fonts.add(face); }, (e) => { faces.delete(f.name); throw e; }));
  }
  return faces.get(f.name);
}

const customs = new Map(); // theme key -> Promise of a brand's own background
function loadCustom(theme, media) {
  if (!theme.custom) return null;
  const key = theme.customKey || theme.key; // other colors on the same background, while one is being picked
  if (!customs.has(key)) customs.set(key, (async () => {
    const r = await fetch(media(theme.custom, key), { cache: 'no-store' });
    if (!r.ok) throw new Error(`${r.status} for the background`);
    const url = URL.createObjectURL(new Blob([await r.text()], { type: 'text/javascript' }));
    try { return (await import(url)).default; } finally { URL.revokeObjectURL(url); }
  })().catch((e) => { customs.delete(key); throw e; }));
  return customs.get(key);
}

/**
 * What the scene host draws a brand with: { key, theme, paint }. Null for the house look (no theme), which draws by
 * the original code. `theme` is what `cdedit brand show` says, or that with other colors while one is being picked.
 */
export async function lookOf(theme, media) {
  if (!theme) return null;
  const [custom] = await Promise.all([loadCustom(theme, media), ...theme.faces.map((f) => loadFace(f, media).catch((e) => console.warn('font', f.name, e)))]);
  return { key: theme.key, theme, paint: makeBackground(theme, { makeCanvas: (w, h) => new OffscreenCanvas(w, h), custom }) };
}
