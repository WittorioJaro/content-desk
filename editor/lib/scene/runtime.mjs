// The scene runtime for Node (the export): the browser-safe api (api.mjs) plus the brand fonts registered with
// Skia and images loaded from disk. See api.mjs for what a scene is.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { GlobalFonts, loadImage as skLoadImage } from '@napi-rs/canvas';
import { dataRoot } from '../config.mjs';
import { makeApiCore, WEIGHTS, ITALICS } from './api.mjs';

export * from './api.mjs';

let fontsReady = false;

/** Where the static font instances live (also served to the app's editor). */
export function fontsDir() { return path.join(dataRoot(), 'editor', 'fonts'); }

/** Static instances of the kit's variable Rubik (Skia ignores the weight axis), made once with fonttools. */
export function ensureFonts(kit) {
  if (fontsReady) return;
  const dir = fontsDir();
  fs.mkdirSync(dir, { recursive: true });
  const make = (src, w, out) => {
    if (fs.existsSync(out)) return;
    const r = spawnSync('uvx', ['--from', 'fonttools', 'fonttools', 'varLib.instancer', src, `wght=${w}`, '-o', out, '-q'], { encoding: 'utf8', env: { ...process.env, UV_HTTP_TIMEOUT: '120' } });
    if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`Couldn't make a static Rubik ${w} (needs uv: brew install uv): ${r.stderr}`);
  };
  for (const w of WEIGHTS) { const f = path.join(dir, `Rubik-${w}.ttf`); make(kit.fonts.rubik, w, f); GlobalFonts.registerFromPath(f, `Rubik ${w}`); }
  for (const w of ITALICS) { const f = path.join(dir, `Rubik-Italic-${w}.ttf`); make(kit.fonts.rubikItalic, w, f); GlobalFonts.registerFromPath(f, `Rubik Italic ${w}`); }
  for (const [src, name] of [[kit.fonts.mono, 'FiraMono-500.ttf'], [kit.fonts.monoRegular, 'FiraMono-400.ttf']]) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) fs.copyFileSync(src, f);
  }
  GlobalFonts.registerFromPath(path.join(dir, 'FiraMono-500.ttf'), 'Fira Mono 500');
  GlobalFonts.registerFromPath(path.join(dir, 'FiraMono-400.ttf'), 'Fira Mono 400');
  fontsReady = true;
}

export function makeApi({ kit, duration, fps, scale }) {
  const require = createRequire(import.meta.url);
  if (!globalThis.VJNetworkField) require(kit.network);
  return makeApiCore({ NF: globalThis.VJNetworkField, loadImage: (p) => skLoadImage(p), duration, fps, scale });
}
