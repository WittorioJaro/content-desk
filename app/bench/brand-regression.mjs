// Proves that theming didn't move a pixel for the looks that existed before it: draws the built-in templates and
// the speaker's circle with the code at a base commit and with the working copy, and compares them. (Not covered: framed
// screen recordings, and the templates that need product images.)
//
//   node app/bench/brand-regression.mjs [--base <commit>] [--only number,title] [--keep]
//
// Two kits: the built-in one, and a synthetic kit laid out like a hand-made one (own folder, its own tokens.json
// with the house colors plus sections the app doesn't read).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const TIMES = [0.6, 2.4];

if (process.argv[2] === '--worker') await worker(...process.argv.slice(3));
else await main();

/** Draws everything with the toolkit at `root` into `out`. */
async function worker(root, kitDir, out, only, html) {
  const load = (p) => import(pathToFileURL(path.join(root, p)).href);
  const { brandKit } = await load('editor/lib/config.mjs');
  const R = await load('editor/lib/scene/render.mjs');
  const { pipAssets } = await load('editor/lib/render.mjs');
  const kit = brandKit({ brandKit: kitDir });
  const scenes = path.join(root, 'editor/scenes');
  for (const f of fs.readdirSync(scenes).sort()) {
    const [name, ext] = [path.basename(f, path.extname(f)), path.extname(f)];
    if (only !== '-' && !only.split(',').includes(name)) continue;
    if (['image', 'screen', 'products', 'product-handoff'].includes(name) || (ext === '.html' && html !== 'html')) continue; // need files of their own
    const dir = path.join(out, 'g', name);
    fs.mkdirSync(dir, { recursive: true });
    const src = fs.readFileSync(path.join(scenes, f), 'utf8');
    fs.writeFileSync(path.join(dir, `scene${ext}`), src);
    const meta = ext === '.html' ? JSON.parse(src.match(/id="cd-meta">([\s\S]*?)<\/script>/)?.[1] || '{}') : (await import(pathToFileURL(path.join(scenes, f)).href));
    fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({ duration: meta.duration ?? meta.meta?.duration ?? 4, layer: meta.layer ?? meta.meta?.layer, props: { text: 'draw it *once*', ...(meta.defaults || {}) } }));
    for (const t of ext === '.html' ? TIMES.slice(1) : TIMES) await R.sceneStill(dir, t, path.join(out, `${name}-${t}.png`), { kit, width: 960 });
  }
  for (const [k, o] of [['circle', {}], ['card', { pip: { shape: 'rounded', pos: 'tl' } }]]) {
    const { ring } = pipAssets(path.join(out, 'luts'), 1920, 1080, o);
    fs.copyFileSync(ring, path.join(out, `pip-${k}.png`));
  }
}

async function main() {
  const base = arg('base', 'fe44af8');
  let only = arg('only', '-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-brand-regression-'));
  const { createCanvas, loadImage } = createRequire(path.join(REPO, 'editor/'))('@napi-rs/canvas');
  try {
    const old = path.join(tmp, 'base');
    fs.mkdirSync(old);
    const tar = spawnSync('sh', ['-c', `git -C "${REPO}" archive ${base} editor app/ui/shared | tar -x -C "${old}"`], { encoding: 'utf8' });
    if (tar.status !== 0) throw new Error(tar.stderr);
    fs.symlinkSync(path.join(REPO, 'editor/node_modules'), path.join(old, 'editor/node_modules'));

    const own = path.join(tmp, 'own-kit');
    fs.cpSync(path.join(REPO, 'editor/kit'), own, { recursive: true });
    const v = (value) => ({ value, usage: 'synthetic' });
    fs.writeFileSync(path.join(own, 'tokens.json'), JSON.stringify({
      frame: { fps: 30 },
      color: { 'ink-950': v('#0b0a09'), 'ink-925': v('#0d0c0b'), 'ink-900': v('#0f0f0f'), 'ink-850': v('#121110'), 'ink-800': v('#171717'), 'cream-100': v('#efe9e1'), 'orange-500': v('#ff7a3c'), 'orange-400': v('#ff9a5c'), 'orange-600': v('#ea580c'), ok: v('#6fcf97'), 'online-dot': v('#4ade80'), err: v('#ff6b5e') },
      type: { families: { display: 'Rubik, sans-serif', body: 'Rubik', mono: '"Fira Mono", monospace' } },
      radius: { card: v(24) }, motion: { ease: { enter: { css: 'cubic-bezier(.16,1,.3,1)' } }, duration: { enter: 1 } },
    }));

    // Both sides share one font cache: the static instances aren't what's being compared.
    const home = path.join(tmp, 'home');
    const run = (root, kit, out, html) => new Promise((res, rej) => {
      fs.mkdirSync(out, { recursive: true });
      const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker', root, kit, out, only, html], { env: { ...process.env, CONTENT_DESK_HOME: home }, stdio: ['ignore', 'inherit', 'inherit'] });
      p.on('close', (c) => (c === 0 ? res() : rej(new Error(`drawing with ${root} failed`))));
    });
    const kitOf = (root) => path.join(root, 'editor/kit');
    await run(old, kitOf(old), path.join(tmp, 'a-default'), 'html');
    await Promise.all([run(REPO, kitOf(REPO), path.join(tmp, 'b-default'), 'html'), run(old, own, path.join(tmp, 'a-own'), ''), run(REPO, own, path.join(tmp, 'b-own'), '')]);

    const px = async (file) => {
      const img = await loadImage(fs.readFileSync(file));
      const c = createCanvas(img.width, img.height), x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      return Buffer.from(c.data());
    };
    let n = 0, bad = [];
    for (const k of ['default', 'own']) for (const f of fs.readdirSync(path.join(tmp, `a-${k}`)).filter((x) => x.endsWith('.png'))) {
      n++;
      const seen = { a: [await px(path.join(tmp, `a-${k}`, f))], b: [await px(path.join(tmp, `b-${k}`, f))] };
      if (!seen.a[0].equals(seen.b[0])) bad.push({ k, f, seen, name: f.replace(/-[\d.]+\.png$/, '') });
    }
    // Chromium rasters a glyph edge a shade differently now and then, on the same code too. So an HTML frame that
    // differs is drawn a few more times on both sides: unchanged code produces the same frame on both before long.
    const same = (x) => x.seen.a.some((a) => x.seen.b.some((b) => a.equals(b)));
    for (let round = 0; round < 6 && bad.some((x) => x.k === 'default' && fs.existsSync(path.join(tmp, 'a-default/g', x.name, 'scene.html'))); round++) {
      only = [...new Set(bad.map((x) => x.name))].join(',');
      await Promise.all([run(old, kitOf(old), path.join(tmp, 'a2'), 'html'), run(REPO, kitOf(REPO), path.join(tmp, 'b2'), 'html')]);
      for (const x of bad) if (x.k === 'default') for (const side of ['a', 'b']) if (fs.existsSync(path.join(tmp, `${side}2`, x.f))) x.seen[side].push(await px(path.join(tmp, `${side}2`, x.f)));
      bad = bad.filter((x) => !same(x));
    }
    bad = bad.map((x) => `${x.k}/${x.f}`);
    console.log(bad.length ? `✗ ${bad.length} of ${n} frames changed since ${base}:\n  ${bad.join('\n  ')}` : `✓ ${n} frames are identical to ${base} (built-in kit and a hand-made one)`);
    if (process.argv.includes('--keep')) console.log(tmp);
    process.exitCode = bad.length ? 1 : 0;
  } finally {
    if (!process.argv.includes('--keep')) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
