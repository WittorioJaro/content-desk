// A brand kit on disk as a theme to draw with: its colors and style from tokens.json, and its fonts as faces, one
// static file per weight (Skia ignores a variable font's weight axis). A kit that has the house look gets no theme at
// all, so everything draws by the code and fonts it always did.
//
//   kit.theme = { colors, fonts, style, faces: [{ role, family, weight, italic, name, file }], custom, key }
//
// `key` stands for everything that changes how the brand draws. It's '' for the house look; renders remember it.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { readJSON } from '../util.mjs';
import { readFont } from './fontfile.mjs';
import { themeOf, isHouse, styleOf } from '../../../app/ui/shared/theme.mjs';
import { makeBackground } from '../../../app/ui/shared/backgrounds.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);
const WANT = { display: [400, 500, 600, 700, 800, 900], body: [400, 500, 600, 700], mono: [400, 500] };
const same = (a, b) => a.toLowerCase().replace(/[^a-z0-9]/g, '') === b.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Every font in a kit's fonts/ folder. */
export function kitFonts(root) {
  const dir = path.join(root, 'fonts');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.(ttf|otf)$/i.test(f)).sort(); } catch {}
  return files.map((f) => readFont(path.join(dir, f))).filter(Boolean);
}

/** The faces each role of a theme draws with: { role, family, weight, italic, name, src, variable }. */
export function facesFor(theme, fonts, fallback) {
  const out = [];
  for (const role of ['display', 'body', 'mono']) {
    const family = theme.fonts[role];
    // A family the kit doesn't have draws in the bundled one, so a half-made brand still shows.
    let mine = fonts.filter((f) => same(f.family, family));
    if (!mine.length) mine = fallback.filter((f) => same(f.family, role === 'mono' ? 'Fira Mono' : 'Rubik'));
    for (const italic of [false, true]) {
      if (italic && role !== 'display') continue;
      const own = mine.filter((f) => f.italic === italic), seen = new Set();
      const add = (f, weight) => {
        if (seen.has(weight)) return;
        seen.add(weight);
        // The file's hash is in the name: two brands with different cuts of a family never draw with each other's.
        out.push({ role, family: f.family, weight, italic, name: `${f.family}${italic ? ' Italic' : ''} ${weight} ${f.hash}`, src: f.file, variable: f.variable, axes: f.axes, hash: f.hash });
      };
      for (const f of own.filter((x) => !x.variable || !x.axes.wght)) add(f, f.weight);
      for (const f of own.filter((x) => x.axes?.wght)) for (const w of WANT[role]) if (w >= f.min && w <= f.max) add(f, w);
    }
  }
  return out;
}

const INSTANCER = `
import json, sys
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
for j in json.load(sys.stdin):
    f = instantiateVariableFont(TTFont(j["src"]), j["at"])
    f.save(j["out"])
`;

/** Makes the static files the faces need into `dir` (named by content, so brands share them safely) and sets `file`. */
export function materializeFaces(faces, dir) {
  const jobs = [];
  for (const f of faces) {
    if (!f.variable) { f.file = f.src; continue; }
    f.file = path.join(dir, `${f.family.replace(/[^\w]+/g, '')}-${f.weight}${f.italic ? 'i' : ''}-${f.hash}.ttf`);
    if (!fs.existsSync(f.file) && !jobs.some((j) => j.dest === f.file)) {
      jobs.push({ src: f.src, dest: f.file, out: `${f.file}.${process.pid}.tmp`, at: Object.fromEntries(Object.entries(f.axes).map(([k, a]) => [k, k === 'wght' ? f.weight : a.def])) });
    }
  }
  if (jobs.length) {
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync('uvx', ['--from', 'fonttools', 'python', '-c', INSTANCER], { input: JSON.stringify(jobs), encoding: 'utf8', env: { ...process.env, UV_HTTP_TIMEOUT: '120' } });
    for (const j of jobs) if (r.status === 0 && fs.existsSync(j.out)) fs.renameSync(j.out, j.dest); else fs.rmSync(j.out, { force: true });
    // Without uv (offline on a new Mac) the variable file itself still draws, in its default weight.
    for (const f of faces) if (f.variable && !fs.existsSync(f.file)) f.file = f.src;
  }
  return faces;
}

const HELPERS = { makeCanvas: (w, h) => createCanvas(w, h) };
const loaded = new Map();
/** The painter for a theme's background, custom ones included. */
export async function backgroundOf(theme) {
  if (!theme) return null;
  if (!loaded.has(theme.key)) loaded.set(theme.key, (async () => {
    let custom = null;
    if (theme.custom) {
      custom = (await import(`${pathToFileURL(theme.custom).href}?v=${theme.key}`)).default;
      if (typeof custom !== 'function') throw new Error(`${theme.custom} must export default function (ctx, t, kit)`);
    }
    return makeBackground(theme, { ...HELPERS, custom });
  })());
  return loaded.get(theme.key);
}

/** The theme of the kit at `root`, or null for the house look. `fontCache`: where static instances go. */
export function kitTheme(root, { fontCache, bundled }) {
  const theme = themeOf(readJSON(path.join(root, 'tokens.json'), null));
  if (isHouse(theme)) return null;
  theme.style ||= styleOf({});
  const custom = path.join(root, 'background', 'scene.mjs');
  theme.custom = theme.style.background.type === 'custom' && fs.existsSync(custom) ? custom : null;
  theme.faces = facesFor(theme, kitFonts(root), kitFonts(bundled));
  theme.key = sha(JSON.stringify([2, theme.colors, theme.fonts, theme.style, theme.faces.map((f) => [f.role, f.name]), theme.custom ? fs.readFileSync(custom, 'utf8') : null]));
  materializeFaces(theme.faces, fontCache);
  return theme;
}
