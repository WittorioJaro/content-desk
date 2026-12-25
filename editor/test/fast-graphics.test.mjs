// Fast graphic previews: preview-only renders, shared-browser batches, the browser lookup, the brand kit's cache,
// and the alpha the encoders are given.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { DEFAULTS, brandKit, dataRoot, mirrorBrandKit, requireBrandKit } from '../lib/config.mjs';
import { cachedBrowsers, launchHtmlBrowser } from '../lib/scene/html.mjs';
import { renderScene, renderScenesBatch } from '../lib/scene/render.mjs';
import { probe } from '../lib/media.mjs';
import { FFMPEG } from '../lib/util.mjs';
import * as callout from '../scenes/callout.mjs';

const kit = brandKit(DEFAULTS);
const HD = { kit, width: 3840, height: 2160, fps: 10 };

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-fast-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scene(root, id, { js, html, ...cfg }) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, html ? 'scene.html' : 'scene.mjs'), html || js);
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({ duration: 1, layer: 'full', ...cfg }));
  return dir;
}
const config = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
const has = (dir, f) => fs.existsSync(path.join(dir, f));

// A box that moves, and a still patch of half-transparent blue around (1000, 300).
const JS = `export default (ctx, t) => {
  ctx.fillStyle = '#ff7a3c'; ctx.fillRect(200, 200 + t * 300, 400, 300);
  ctx.fillStyle = 'rgba(40,120,240,.5)'; ctx.fillRect(800, 100, 600, 500);
};`;
const HTML = (move = true) => `<!doctype html><div id="a" style="position:absolute;left:200px;top:200px;width:400px;height:300px;background:#ff7a3c"></div>
<div style="position:absolute;left:800px;top:100px;width:600px;height:500px;background:rgba(40,120,240,.5)"></div>
<script>window.cdSeek = (t) => { ${move ? "document.getElementById('a').style.top = 200 + t * 300 + 'px';" : ''} };</script>`;
const FROZEN = "export default (ctx) => { ctx.fillStyle = '#ff7a3c'; ctx.fillRect(400, 400, 400, 200); };";

/** One pixel (at 960x540) of a video's frame at 0.5 s, straight RGBA. */
function pixel(file, x, y) {
  const raw = execFileSync(FFMPEG(), ['-v', 'error', '-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', 'scale=960:540', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 1e8 });
  return [...raw.subarray((y * 960 + x) * 4, (y * 960 + x) * 4 + 4)];
}
const near = (got, want, tol, what) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= tol, `${what}: got ${got}, want ${want}`));

let browser = null;
try { browser = await launchHtmlBrowser(); } catch { /* the HTML tests skip */ }
test.after(() => browser?.close());
const needsBrowser = { skip: browser ? false : 'no Chromium on this machine' };

test('callout: words win over the default number, blank words do not', () => {
  const drawn = (props) => {
    const calls = [];
    const api = { W: 1920, H: 1080, out: () => 1, anim: () => 1, rise: () => ({ dy: 0, alpha: 1 }), text: (c, s) => calls.push(s), number: (c, t, v) => calls.push(v) };
    callout.default(createCanvas(8, 8).getContext('2d'), 1, api, { ...callout.defaults, ...props });
    return calls;
  };
  assert.deepEqual(drawn({ text: 'GTX 1080' }), ['GTX 1080']);
  assert.deepEqual(drawn({}), [70]);
  assert.deepEqual(drawn({ text: '  ' }), [70]);
  assert.deepEqual(drawn({ text: '', value: 0 }), [0]);
  assert.deepEqual(drawn({ text: 'free', value: null }), ['free']);
});

test('a brand kit outside the data folder is read from a cached copy', (t) => {
  const root = tmp(t), prev = process.env.CONTENT_DESK_HOME;
  process.env.CONTENT_DESK_HOME = path.join(root, 'home');
  t.after(() => { if (prev == null) delete process.env.CONTENT_DESK_HOME; else process.env.CONTENT_DESK_HOME = prev; });
  const ext = path.join(root, 'Documents', 'kit');
  fs.cpSync(path.join(DEFAULTS.brandKit, 'fonts'), path.join(ext, 'fonts'), { recursive: true });
  const raw = brandKit({ brandKit: ext });
  fs.mkdirSync(path.dirname(raw.backgroundLoop), { recursive: true });
  fs.writeFileSync(raw.backgroundLoop, 'loop-1');

  const got = requireBrandKit({ brandKit: ext });
  const cache = path.join(dataRoot(), 'editor', 'kit-cache') + path.sep;
  for (const f of [...Object.values(got.fonts), got.backgroundLoop]) assert.ok(f.startsWith(cache) && fs.existsSync(f), f);
  assert.equal(fs.readFileSync(got.backgroundLoop, 'utf8'), 'loop-1');
  assert.equal(got.root, ext);
  assert.equal(got.backgroundStill, raw.backgroundStill, 'a missing file keeps its own path');

  // Unchanged: not copied again (a marker in the copy, with the same size and mtime, survives). Changed: refreshed.
  const st = fs.statSync(got.backgroundLoop);
  fs.writeFileSync(got.backgroundLoop, 'LOOP-1'); fs.utimesSync(got.backgroundLoop, st.atime, st.mtimeMs / 1000);
  assert.deepEqual(mirrorBrandKit(raw), got);
  assert.equal(fs.readFileSync(got.backgroundLoop, 'utf8'), 'LOOP-1');
  fs.writeFileSync(raw.backgroundLoop, 'loop-two');
  assert.equal(fs.readFileSync(mirrorBrandKit(raw).backgroundLoop, 'utf8'), 'loop-two');

  assert.equal(mirrorBrandKit(kit), kit, 'the bundled kit is used in place');
  const own = brandKit({ brandKit: path.join(dataRoot(), 'kit') });
  assert.equal(mirrorBrandKit(own), own, 'so is one in the data folder');
});

test('cached browsers: newest build first, the headless shell before full Chromium', (t) => {
  const root = tmp(t);
  const add = (...p) => { const f = path.join(root, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };
  const old = add('chromium_headless_shell-999', 'chrome-mac', 'headless_shell');
  const full = add('chromium-1259', 'chrome-mac', 'Chromium.app/Contents/MacOS/Chromium');
  const shell = add('chromium_headless_shell-1259', 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell');
  add('chromium_headless_shell-1300', 'INSTALLATION_COMPLETE'); // no executable
  add('ffmpeg-1013', 'ffmpeg-mac');
  assert.deepEqual(cachedBrowsers([root, undefined, path.join(root, 'missing')]), [shell, full, old]);
});

test('previewOnly renders a canvas scene at 960x540 without a final file, and keeps the final render on record', async (t) => {
  const dir = scene(tmp(t), 'g', { js: JS, rendered: 1, masterRendered: 1, renderedAt: 'before' });
  const info = await renderScene(dir, { ...HD, previewOnly: true });
  assert.equal(info.previewOnly, true);
  assert.equal(info.file, null);
  assert.ok(has(dir, 'preview.mp4') && has(dir, 'sheet.jpg') && has(dir, 'poster.jpg'));
  assert.ok(!has(dir, 'render.mp4') && !has(dir, 'render.mov'));
  const { video } = await probe(info.preview);
  assert.deepEqual([video.width, video.height], [960, 540]);
  const cfg = config(dir);
  assert.deepEqual([cfg.rendered, cfg.masterRendered, cfg.renderedAt], [1, 1, 'before']);
  assert.deepEqual([cfg.previewRendered, cfg.previewRenderedAt], [1, info.renderedAt]);
});

test('a final render writes both files and records itself; over scenes keep straight alpha', async (t) => {
  const dir = scene(tmp(t), 'g', { js: JS, layer: 'over' });
  const info = await renderScene(dir, { ...HD, width: 1920, height: 1080 });
  assert.equal(info.previewOnly, false);
  assert.equal(info.file, path.join(dir, 'render.mov'));
  assert.deepEqual([config(dir).rendered, config(dir).masterRendered, config(dir).previewRendered], [1, 1, undefined]);
  near(pixel(info.file, 550, 150), [40, 120, 240, 128], 4, 'final');
  near(pixel(info.preview, 550, 150), [40, 120, 240, 128], 14, 'preview');
  assert.equal(pixel(info.file, 900, 500)[3], 0);
});

test('previewOnly still enforces QA; force and the gallery\'s quick do not', async (t) => {
  const root = tmp(t), dir = scene(root, 'frozen', { js: FROZEN, duration: 1.5 });
  await assert.rejects(renderScene(dir, { ...HD, previewOnly: true }), /NO_MOTION/);
  await assert.rejects(renderScene(dir, { ...HD, previewOnly: true, quick: true }), /NO_MOTION/);
  assert.ok(has(dir, 'sheet.jpg'), 'the sheet is there to look at');
  assert.ok((await renderScene(dir, { ...HD, previewOnly: true, force: true })).qa.errors.length);
  const quick = await renderScene(dir, { ...HD, quick: true });
  assert.deepEqual([quick.previewOnly, quick.file, quick.width], [true, null, 960]);
});

test('a preview judges image sharpness at the final size', async (t) => {
  const dir = scene(tmp(t), 'blurry', { js: `let img;
    export const setup = async (api, props, { dir }) => { img = await api.loadImage(dir + '/small.png'); };
    export default (ctx, t) => { ctx.drawImage(img, t * 200, 100, 960, 540); };` });
  // Sharp enough for 960x540 (480 px drawn), 2x too small for 4K (1920 px drawn).
  const c = createCanvas(960, 540), x = c.getContext('2d');
  x.fillStyle = '#ff7a3c'; x.fillRect(100, 100, 400, 300);
  fs.writeFileSync(path.join(dir, 'small.png'), await c.encode('png'));
  await assert.rejects(renderScene(dir, { ...HD, previewOnly: true }), /UPSCALED_IMAGE.*2\.00×/);
});

test('HTML scenes: previewOnly size, alpha, QA gate, and a shared browser left open', needsBrowser, async (t) => {
  const root = tmp(t);
  const over = scene(root, 'over', { html: HTML(), layer: 'over' });
  const full = scene(root, 'full', { html: HTML() + '<style>body{background:#203040}</style>' });
  const a = await renderScene(over, { ...HD, browser, previewOnly: true });
  const b = await renderScene(full, { ...HD, browser, previewOnly: true });
  for (const [dir, info, name] of [[over, a, 'preview.mov'], [full, b, 'preview.mp4']]) {
    assert.deepEqual([info.previewOnly, info.file, info.html], [true, null, true]);
    assert.ok(has(dir, name) && has(dir, 'sheet.jpg') && has(dir, 'poster.jpg'));
    assert.ok(!has(dir, 'render.mov') && !has(dir, 'render.mp4'));
    const { video } = await probe(info.preview);
    assert.deepEqual([video.width, video.height], [960, 540]);
    assert.equal(config(dir).previewRendered, 1);
  }
  near(pixel(a.preview, 550, 150), [40, 120, 240, 128], 14, 'over');
  assert.equal(pixel(a.preview, 900, 500)[3], 0);
  near(pixel(b.preview, 550, 150), [36, 84, 152, 255], 8, 'full');
  near(pixel(b.preview, 900, 500), [32, 48, 64, 255], 6, 'full background');

  const frozen = scene(root, 'frozen', { html: HTML(false), duration: 1.5 });
  await assert.rejects(renderScene(frozen, { ...HD, browser, previewOnly: true }), /NO_MOTION/);
  assert.ok(browser.isConnected());
  assert.equal(browser.contexts().length, 0, 'every page is closed');
});

test('an HTML final render keeps straight alpha at full size', needsBrowser, async (t) => {
  const dir = scene(tmp(t), 'over', { html: HTML(), layer: 'over' });
  const info = await renderScene(dir, { ...HD, browser, width: 1920, height: 1080 });
  assert.equal((await probe(info.file)).video.width, 1920);
  near(pixel(info.file, 550, 150), [40, 120, 240, 128], 4, 'final');
  near(pixel(info.preview, 550, 150), [40, 120, 240, 128], 14, 'preview');
});

test('a batch returns results in order, and names every scene that failed after finishing the rest', async (t) => {
  const root = tmp(t);
  const jobs = [2, 1, 1.5].map((duration, i) => ({ id: `s${i}`, dir: scene(root, `s${i}`, { js: JS, duration }), options: { ...HD, previewOnly: true } }));
  if (browser) jobs.splice(1, 0, ...['h0', 'h1'].map((id) => ({ id, dir: scene(root, id, { html: HTML() }), options: { ...HD, previewOnly: true } })));
  const infos = await renderScenesBatch(jobs, { concurrency: 3 });
  assert.deepEqual(infos.map((i) => path.dirname(i.preview)), jobs.map((j) => j.dir));
  assert.deepEqual(infos.map((i) => i.duration), browser ? [2, 1, 1, 1, 1.5] : [2, 1, 1.5]);
  assert.deepEqual(await renderScenesBatch([]), []);

  const options = { ...HD, previewOnly: true };
  const last = scene(root, 'last', { js: JS });
  await assert.rejects(renderScenesBatch([
    { id: 'bad', dir: scene(root, 'bad', { js: FROZEN, duration: 1.5 }), options },
    { dir: scene(root, 'throws', { js: "export default () => { throw new Error('boom'); }" }), options },
    { id: 'last', dir: last, options },
  ], { concurrency: 1 }), (e) => /^bad: .*NO_MOTION/s.test(e.message) && /^throws: boom$/m.test(e.message));
  assert.ok(has(last, 'preview.mp4'));
});
