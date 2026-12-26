// The brands on this Mac. Each is a kit folder in <data>/editor/brands/<id>/, laid out like a hand-made kit:
//
//   brand.json        { id, name, prompt, created, updated, version, history: [{ version, at, by, prompt?, summary? }] }
//   tokens.json, fonts/, background/, brand/ (logo), README.md + 01…05 docs     what videos are drawn with
//   previews/         rendered examples for the Brand page
//   versions/<n>/     every finished version, whole
//   draft/            the next version while an agent works on it; videos never see it
//   refs/             pictures given along with a request
//
// Two more brands are listed that aren't in there: 'house' (the look built into the app) and 'kit' (the folder set as
// this Mac's brand kit, when that's one of the person's own). Neither is ever written to: changing one makes a copy.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, UserError } from '../util.mjs';
import { DEFAULTS, brandsDir, isBrandId, kitAt, mirrorBrandKit, loadSettings, saveSettings, dataRoot } from '../config.mjs';
import { installFamily, pruneFonts } from './fonts.mjs';
import { writeDocs } from './docs.mjs';
import { DEFAULT_THEME, DEFAULT_STYLE, themeOf, mix, luminance } from '../../../app/ui/shared/theme.mjs';
import { PRESETS, makeTokens, tokenName } from '../../../app/ui/shared/brand-presets.mjs';

const RESERVED = new Set(['house', 'kit', 'none', 'default', 'draft']);
/** What makes up a version (and a draft). */
const PARTS = ['tokens.json', 'fonts', 'background', 'brand', 'previews', 'README.md', '01-principles.md', '02-design-tokens.md', '03-motion.md', '04-visual-vocabulary.md', '05-qa-checklist.md'];
const now = () => new Date().toISOString();
export const fontLibrary = () => path.join(dataRoot(), 'editor', 'fonts', 'library');

/** The folder of a brand made here. Throws for anything that isn't one, so no command can write anywhere else. */
export function ownDir(id) {
  if (!isBrandId(id) || RESERVED.has(id)) throw new UserError(id === 'house' || id === 'kit' ? 'That look isn’t changed from here. Make a copy first: cdedit brand duplicate ' + id : `There’s no brand "${String(id).slice(0, 60)}"`);
  const dir = path.join(brandsDir(), id);
  if (!fs.existsSync(path.join(dir, 'brand.json'))) throw new UserError(`There’s no brand "${id}"`);
  // A folder that is a link would let a brand's files be written somewhere else.
  if (fs.lstatSync(dir).isSymbolicLink()) throw new UserError(`"${id}" isn’t a brand folder`);
  return dir;
}

const copyParts = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const p of PARTS) {
    fs.rmSync(path.join(to, p), { recursive: true, force: true });
    if (fs.existsSync(path.join(from, p))) fs.cpSync(path.join(from, p), path.join(to, p), { recursive: true, dereference: true, mode: fs.constants.COPYFILE_FICLONE });
  }
};

function newId(name) {
  const base = String(name).normalize('NFKD').replace(/ł/g, 'l').replace(/Ł/g, 'L').replace(/[^\x00-\x7f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '') || 'style';
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!RESERVED.has(id) && !fs.existsSync(path.join(brandsDir(), id))) return id;
  }
}
const cleanName = (name, fallback = 'New style') => String(name || '').replace(/\s+/g, ' ').trim().slice(0, 48) || fallback;

const meta = (dir) => readJSON(path.join(dir, 'brand.json'), {});
const saveMeta = (dir, m) => { writeJSON(path.join(dir, 'brand.json'), { ...m, updated: now() }); return m; };

// ---- reading ------------------------------------------------------------------------------------------------

/** This Mac's kit, when it's a folder of the person's own. */
const ownKit = (s) => (path.resolve(s.brandKit) === path.resolve(DEFAULTS.brandKit) ? null : s.brandKit);
/** The brand new videos start with. */
export function defaultBrand(s = loadSettings()) {
  if (s.brand === 'house' || (isBrandId(s.brand) && s.brand !== 'kit' && fs.existsSync(path.join(brandsDir(), s.brand, 'tokens.json')))) return s.brand;
  return ownKit(s) ? 'kit' : 'house';
}

/** A kit's theme as the window needs it: plain values and file paths. */
export function themeJson(kit) {
  const t = kit.theme;
  return t && { key: t.key, colors: t.colors, fonts: t.fonts, style: t.style, custom: t.custom, faces: t.faces.map(({ role, family, weight, italic, name, file }) => ({ role, family, weight, italic, name, file })) };
}
const logoIn = (root) => {
  const dir = path.join(root, 'brand');
  let files = [];
  try { files = fs.readdirSync(dir); } catch {}
  const f = files.find((x) => /^logo\.(svg|png|webp|jpe?g)$/i.test(x)) || files.find((x) => /(mark|logo)[^/]*\.(svg|png|webp)$/i.test(x));
  return f ? path.join(dir, f) : null;
};

/** One brand for the window. `draft`: the version being worked on instead of the finished one. */
export function describe(id, { draft = false, settings = loadSettings() } = {}) {
  const special = id === 'house' || id === 'kit';
  const dir = special ? (id === 'house' ? DEFAULTS.brandKit : settings.brandKit) : ownDir(id);
  const m = special ? {} : meta(dir), root = draft ? path.join(dir, 'draft') : dir;
  const ready = special || fs.existsSync(path.join(root, 'tokens.json'));
  const kit = ready ? (special ? mirrorBrandKit(kitAt(root)) : kitAt(root)) : null, tokens = readJSON(path.join(root, 'tokens.json'), null);
  const shotsDir = previewsDir(id, root), shots = readJSON(path.join(shotsDir, 'index.json'), null), key = kit?.theme?.key || '';
  return {
    id, name: id === 'house' ? 'Content Desk' : id === 'kit' ? 'My brand kit' : m.name || id,
    kind: special ? id : 'own', readOnly: special, ready, draft, root, version: m.version || 0, history: m.history || [], prompt: m.prompt || '',
    hasDraft: !special && fs.existsSync(path.join(dir, 'draft', 'tokens.json')), isDefault: defaultBrand(settings) === id,
    key, theme: kit && themeJson(kit), look: themeOf(tokens), logo: logoIn(root),
    loop: special && fs.existsSync(kit.backgroundLoop) ? kit.backgroundLoop : null,
    previews: shots ? { current: shots.key === key, items: shots.items.map((x) => ({ ...x, video: path.join(shotsDir, x.video), poster: path.join(shotsDir, x.poster) })) } : null,
  };
}

/** Where a brand's rendered examples are. The looks that are never written to have theirs beside the others. */
export const previewsDir = (id, root) => (id === 'house' || id === 'kit' ? path.join(brandsDir(), '.previews', id) : path.join(root, 'previews'));

export function listBrands(settings = loadSettings()) {
  let ids = [];
  try { ids = fs.readdirSync(brandsDir()).filter((d) => isBrandId(d) && !RESERVED.has(d) && fs.existsSync(path.join(brandsDir(), d, 'brand.json'))); } catch {}
  const made = ids.map((id) => { try { return describe(id, { settings }); } catch { return null; } }).filter(Boolean)
    .sort((a, b) => String(meta(path.join(brandsDir(), b.id)).created).localeCompare(String(meta(path.join(brandsDir(), a.id)).created)));
  return [...(ownKit(settings) ? [describe('kit', { settings })] : []), describe('house', { settings }), ...made];
}

// ---- making and changing --------------------------------------------------------------------------------------

/** Keeps what's in the brand's folder as a version. Hand edits close together are one version. */
export function keepVersion(id, { by, prompt, summary }) {
  const dir = ownDir(id), m = meta(dir), last = m.history?.at(-1);
  const same = by === 'hand' && last?.by === 'hand' && last.version === m.version && Date.now() - Date.parse(last.at) < 10 * 60e3;
  const version = same ? m.version : Math.max(0, ...(m.history || []).map((h) => h.version)) + 1;
  copyParts(dir, path.join(dir, 'versions', String(version)));
  const entry = { version, at: now(), by, ...(prompt ? { prompt } : {}), ...(summary ? { summary } : {}) };
  m.history = [...(m.history || []).filter((h) => h.version !== version), entry];
  m.version = version;
  saveMeta(dir, m);
  return version;
}

function makeFolder(name, prompt = '') {
  const id = newId(name), dir = path.join(brandsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  saveMeta(dir, { id, name: cleanName(name), prompt, created: now(), version: 0, history: [] });
  return { id, dir };
}

/** A starting point as a finished brand. Fonts that can't be fetched now fall back to the bundled ones. */
export async function addPreset(presetId) {
  const p = PRESETS.find((x) => x.id === presetId);
  if (!p) throw new UserError(`No such starting point: ${presetId} (${PRESETS.map((x) => x.id).join(', ')})`);
  const { id, dir } = makeFolder(p.name, p.prompt), notes = [];
  try {
    const fonts = { ...p.fonts };
    for (const [role, family] of Object.entries(p.fonts)) {
      try { await installFamily(dir, family, { cache: fontLibrary(), bundled: DEFAULTS.brandKit }); }
      catch (e) { if (!(e instanceof UserError)) throw e; notes.push(e.message); fonts[role] = DEFAULT_THEME.fonts[role]; await installFamily(dir, fonts[role], { cache: fontLibrary(), bundled: DEFAULTS.brandKit }); }
    }
    writeJSON(path.join(dir, 'tokens.json'), makeTokens({ ...p, fonts }));
    writeDocs(dir, { name: p.name, prompt: p.prompt });
    keepVersion(id, { by: 'start', prompt: p.prompt });
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  return { id, notes };
}

/** An empty brand with a draft to work in, for the agent. */
export async function newBrand(name, { prompt = '' } = {}) {
  const { id } = makeFolder(name, prompt);
  await startDraft(id);
  return id;
}

/** The brand's draft folder, made from its finished version (or from the house look) unless one is there. */
export async function startDraft(id, { fresh = false } = {}) {
  const dir = ownDir(id), draft = path.join(dir, 'draft');
  if (fresh) fs.rmSync(draft, { recursive: true, force: true });
  if (!fs.existsSync(path.join(draft, 'tokens.json'))) {
    if (fs.existsSync(path.join(dir, 'tokens.json'))) copyParts(dir, draft);
    else {
      fs.mkdirSync(draft, { recursive: true });
      for (const f of ['Rubik', 'Fira Mono']) await installFamily(draft, f, { cache: fontLibrary(), bundled: DEFAULTS.brandKit });
      writeJSON(path.join(draft, 'tokens.json'), makeTokens({ colors: {}, fonts: {}, scene: { ...DEFAULT_STYLE } }));
    }
  }
  return draft;
}
export function dropDraft(id) { fs.rmSync(path.join(ownDir(id), 'draft'), { recursive: true, force: true }); }

/** The draft becomes the brand, as a new version. */
export function publishDraft(id, { prompt, summary, name } = {}) {
  const dir = ownDir(id), draft = path.join(dir, 'draft');
  if (!fs.existsSync(path.join(draft, 'tokens.json'))) throw new UserError('There’s no draft to finish');
  const fonts = themeOf(readJSON(path.join(draft, 'tokens.json'))).fonts;
  pruneFonts(draft, Object.values(fonts));
  copyParts(draft, dir);
  if (name) saveMeta(dir, { ...meta(dir), name: cleanName(name) });
  const version = keepVersion(id, { by: 'agent', prompt, summary });
  fs.rmSync(draft, { recursive: true, force: true });
  return version;
}

/** Back to an earlier version. Nothing is lost: what's current is a version too. */
export function restore(id, version) {
  const dir = ownDir(id), from = path.join(dir, 'versions', String(Number(version)));
  if (!/^\d+$/.test(String(version)) || !fs.existsSync(path.join(from, 'tokens.json'))) throw new UserError(`There’s no version ${version}`);
  copyParts(from, dir);
  saveMeta(dir, { ...meta(dir), version: Number(version) });
}

/** A copy to change, of any brand (this is how the built-in look and the person's own kit are changed). */
export async function duplicate(id, name) {
  const src = describe(id), from = src.root;
  if (!src.ready) throw new UserError('That style isn’t finished yet');
  const made = makeFolder(name || `${src.name} copy`, src.prompt), dir = made.dir;
  try {
    if (src.readOnly) {
      // Only what a brand is made of comes along, not whatever else is in the person's folder.
      const t = readJSON(path.join(from, 'tokens.json'), null), look = themeOf(t);
      fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
      for (const f of fs.readdirSync(path.join(from, 'fonts')).filter((x) => /\.(ttf|otf|txt)$/i.test(x))) fs.copyFileSync(path.join(from, 'fonts', f), path.join(dir, 'fonts', f));
      writeJSON(path.join(dir, 'tokens.json'), makeTokens({ colors: look.colors, fonts: look.fonts, scene: look.style || { ...DEFAULT_STYLE, background: { type: 'network', seed: 7, loop: 20 } } }));
      if (src.logo) { fs.mkdirSync(path.join(dir, 'brand'), { recursive: true }); fs.copyFileSync(src.logo, path.join(dir, 'brand', `logo${path.extname(src.logo).toLowerCase()}`)); }
      writeDocs(dir, { name: cleanName(name || src.name) });
    } else copyParts(from, dir);
    keepVersion(made.id, { by: 'copy', summary: `Copied from ${src.name}` });
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  return made.id;
}

const HEX = /^#[0-9a-f]{6}$/i;
/**
 * Changes values by name, `{ 'color.accent': '#…', 'scene.corner': 0, 'font.display': 'Archivo' }`, in the finished
 * brand (by hand: a new version) or its draft. The shades that follow a color follow it.
 */
export async function setValues(id, values, { draft = false } = {}) {
  const dir = ownDir(id), root = draft ? path.join(dir, 'draft') : dir, file = path.join(root, 'tokens.json'), t = readJSON(file, null);
  if (!t) throw new UserError('That style isn’t finished yet');
  const put = (role, v) => { (t.color ||= {})[tokenName(role)] = { ...(t.color[tokenName(role)] || {}), value: v.toLowerCase() }; };
  const ALIAS = { accent: 'orange', background: 'ink', text: 'cream' };
  let name = null;
  for (const [k, raw] of Object.entries(values)) {
    const [group, ...rest] = k.split('.'), key = rest.join('.');
    if (k === 'name') { name = cleanName(raw); continue; }
    if (group === 'color') {
      const role = ALIAS[key] || key, v = String(raw);
      if (!tokenName(role)) throw new UserError(`No color "${key}". Colors: ${Object.keys(DEFAULT_THEME.colors).join(', ')}`);
      if (!HEX.test(v)) throw new UserError(`${key} must be a color like #1a2b3c (got ${v.slice(0, 30)})`);
      put(role, v);
      if (role === 'orange' && values['color.orangeHi'] == null) { put('orangeHi', mix(v, '#ffffff', 0.28)); if (values['color.orangeLo'] == null) put('orangeLo', mix(v, '#000000', 0.22)); }
      if (role === 'ink' && values['color.ink800'] == null) { const to = luminance(v) < 0.18 ? '#ffffff' : '#000000'; put('ink900', mix(v, to, 0.025)); put('ink850', mix(v, to, 0.05)); put('ink800', mix(v, to, 0.09)); }
    } else if (group === 'font') {
      if (!['display', 'body', 'mono'].includes(key)) throw new UserError('Fonts are font.display, font.body and font.mono');
      const got = await installFamily(root, String(raw), { cache: fontLibrary(), bundled: DEFAULTS.brandKit });
      ((t.type ||= {}).families ||= {})[key] = got.family;
    } else if (group === 'scene') {
      const v = typeof raw === 'string' && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw, at = rest.slice(0, -1).reduce((o, p) => { if (['__proto__', 'constructor', 'prototype'].includes(p)) throw new UserError(`Unknown setting ${k}`); return (o[p] ||= {}); }, (t.scene ||= {}));
      const leaf = rest.at(-1), known = rest.length === 1 ? ['corner', 'surface', 'glow', 'case', 'tracking', 'weight'] : rest[0] === 'motion' ? ['feel', 'speed'] : rest[0] === 'background' ? ['type', 'seed', 'loop', 'density', 'speed', 'intensity', 'scale', 'grain', 'angle'] : [];
      if (!known.includes(leaf)) throw new UserError(`Unknown setting ${k}`);
      at[leaf] = v;
    } else throw new UserError(`Unknown setting ${k}`);
  }
  if (Object.keys(values).some((k) => k !== 'name')) {
    writeJSON(file, t);
    if (!draft) { pruneFonts(root, Object.values(themeOf(t).fonts)); keepVersion(id, { by: 'hand' }); }
  }
  if (name) saveMeta(dir, { ...meta(dir), name });
}

/** Sets or removes the logo (draft and finished brand alike: it isn't the agent's to design). */
export function setLogo(id, file) {
  const dir = ownDir(id), ext = file ? path.extname(file).toLowerCase() : null;
  if (file && !['.svg', '.png', '.webp', '.jpg', '.jpeg'].includes(ext)) throw new UserError('A logo is an SVG, PNG, WebP or JPEG');
  for (const root of [dir, path.join(dir, 'draft')]) {
    if (root !== dir && !fs.existsSync(root)) continue;
    const to = path.join(root, 'brand');
    fs.mkdirSync(to, { recursive: true });
    for (const f of fs.readdirSync(to)) if (/^logo\./.test(f)) fs.rmSync(path.join(to, f));
    if (file) fs.copyFileSync(file, path.join(to, `logo${ext}`));
  }
}

/** Takes a brand off the list; `unremove` brings it back. Videos that used it fall back to this Mac's kit. */
export function remove(id) {
  const dir = ownDir(id), bin = path.join(brandsDir(), '.removed');
  fs.mkdirSync(bin, { recursive: true });
  fs.rmSync(path.join(bin, id), { recursive: true, force: true });
  fs.renameSync(dir, path.join(bin, id));
  if (loadSettings().brand === id) saveSettings({ brand: null });
}
export function unremove(id) {
  if (!isBrandId(id) || !fs.existsSync(path.join(brandsDir(), '.removed', id, 'brand.json'))) throw new UserError('That style is gone');
  if (fs.existsSync(path.join(brandsDir(), id))) throw new UserError('Another style has that name now');
  fs.renameSync(path.join(brandsDir(), '.removed', id), path.join(brandsDir(), id));
}

/** The brand new videos start with. */
export function useBrand(id) {
  const b = describe(id);
  if (!b.ready) throw new UserError('That style isn’t finished yet');
  saveSettings({ brand: id });
}
