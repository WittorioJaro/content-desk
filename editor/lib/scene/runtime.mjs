// The scene runtime for Node (the export): the browser-safe api (api.mjs) plus the brand fonts registered with
// Skia and images loaded from disk. See api.mjs for what a scene is.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { GlobalFonts, loadImage as skLoadImage } from '@napi-rs/canvas';
import { dataRoot, brandKit, DEFAULTS } from '../config.mjs';
import { makeWhole } from '../shared-state.mjs';
import { makeApiCore, WEIGHTS, ITALICS } from './api.mjs';
import { restyleScript, sceneTheme } from '../../../app/ui/shared/restyle.mjs';
import { pathToFileURL } from 'node:url';

export * from './api.mjs';

let fontsReady = false;
const registered = new Set();

/** Where the static font instances live (also served to the app's editor). */
export function fontsDir() { return path.join(dataRoot(), 'editor', 'fonts'); }

/** Static instances of the kit's variable Rubik (Skia ignores the weight axis), made once with fonttools. */
export function ensureFonts(kit) {
  if (kit?.theme) {
    // Names carry the file's hash, so registering several brands in one process never mixes them.
    for (const f of kit.theme.faces) if (!registered.has(f.name)) { GlobalFonts.registerFromPath(f.file, f.name); registered.add(f.name); }
    kit = brandKit({ brandKit: DEFAULTS.brandKit }); // and the house fonts, under the names scenes have always used
  }
  if (fontsReady) return;
  const dir = fontsDir();
  fs.mkdirSync(dir, { recursive: true });
  const make = (src, w, out) => {
    if (fs.existsSync(out)) return;
    const r = makeWhole(out, (tmp) => spawnSync('uvx', ['--from', 'fonttools', 'fonttools', 'varLib.instancer', src, `wght=${w}`, '-o', tmp, '-q'], { encoding: 'utf8', env: { ...process.env, UV_HTTP_TIMEOUT: '120' } }));
    if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`Couldn't make a static Rubik ${w} (needs uv: brew install uv): ${r.stderr}`);
  };
  for (const w of WEIGHTS) { const f = path.join(dir, `Rubik-${w}.ttf`); make(kit.fonts.rubik, w, f); GlobalFonts.registerFromPath(f, `Rubik ${w}`); }
  for (const w of ITALICS) { const f = path.join(dir, `Rubik-Italic-${w}.ttf`); make(kit.fonts.rubikItalic, w, f); GlobalFonts.registerFromPath(f, `Rubik Italic ${w}`); }
  for (const [src, name] of [[kit.fonts.mono, 'FiraMono-500.ttf'], [kit.fonts.monoRegular, 'FiraMono-400.ttf']]) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) makeWhole(f, (tmp) => fs.copyFileSync(src, tmp));
  }
  GlobalFonts.registerFromPath(path.join(dir, 'FiraMono-500.ttf'), 'Fira Mono 500');
  GlobalFonts.registerFromPath(path.join(dir, 'FiraMono-400.ttf'), 'Fira Mono 400');
  fontsReady = true;
}

export function makeApi({ kit, duration, fps, scale, face = null, pipRect = null, theme = kit?.theme || null }) {
  return makeApiCore({ loadImage: (p) => skLoadImage(p), duration, fps, scale, face, pipRect, theme, background: kit?.theme?.paint || null });
}

/**
 * Imports a scene.mjs in a kit's brand. For the house look that's the file itself; otherwise a restyled copy beside
 * it (so its own relative imports work), gone again once it's loaded.
 */
export async function importScene(file, kit) {
  const stamp = fs.statSync(file).mtimeMs;
  if (!kit?.theme) return import(pathToFileURL(file).href + `?v=${stamp}`);
  const text = fs.readFileSync(file, 'utf8'), theme = sceneTheme(kit.theme, text);
  const api = `${new URL('./api.mjs', import.meta.url).href}?colors=${encodeURIComponent(JSON.stringify(theme.colors))}`;
  const src = restyleScript(text, theme)
    .replace(/(from\s*|import\s*\(\s*)(['"])[^'"]*\/scene\/(?:api|runtime)\.mjs\2/g, (m, head) => `${head}${JSON.stringify(api)}`);
  const copy = path.join(path.dirname(file), `.scene-${kit.theme.key}-${process.pid}-${++copies}.mjs`);
  fs.writeFileSync(copy, src);
  try { return await import(pathToFileURL(copy).href); } finally { fs.rmSync(copy, { force: true }); }
}
let copies = 0;
