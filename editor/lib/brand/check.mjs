// The gate a brand has to pass before videos can use it, and its rendered examples.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { readJSON, writeJSON, UserError } from '../util.mjs';
import { EDITOR_ROOT } from '../config.mjs';
import { kitFonts } from './theme.mjs';
import { licensed, missingLetters } from './fonts.mjs';
import { checkBackground } from './background.mjs';
import { renderScene, renderScenesBatch, sceneStill } from '../scene/render.mjs';
import { parseTemplateFile } from '../motion-library.mjs';
import { BACKGROUNDS, CASES, DEFAULT_THEME, FEELS, SURFACES, contrast, rgbOf, toLab } from '../../../app/ui/shared/theme.mjs';
import { tokenName } from '../../../app/ui/shared/brand-presets.mjs';
import { SAMPLES, FILMED } from '../../../app/ui/shared/brand-samples.mjs';

const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Problems with what tokens.json says, before anything is drawn. */
export function checkTokens(t) {
  const errors = [];
  if (!t || typeof t !== 'object') return ['tokens.json is missing or isn’t JSON'];
  for (const role of Object.keys(DEFAULT_THEME.colors)) {
    const v = t.color?.[tokenName(role)]?.value;
    if (!/^#[0-9a-f]{6}$/i.test(v || '')) errors.push(`color.${tokenName(role)}.value must be a #rrggbb color (got ${JSON.stringify(v) ?? 'nothing'})`);
  }
  for (const role of ['display', 'body', 'mono']) if (typeof t.type?.families?.[role] !== 'string' || !t.type.families[role].trim()) errors.push(`type.families.${role} must name a font family`);
  const s = t.scene;
  if (!s || typeof s !== 'object') return [...errors, 'scene is missing: corner, surface, glow, case, tracking, weight, motion and background go there'];
  const within = (name, v, lo, hi) => { if (v != null && !(typeof v === 'number' && v >= lo && v <= hi)) errors.push(`scene.${name} must be a number from ${lo} to ${hi} (got ${JSON.stringify(v)})`); };
  const oneOf = (name, v, list) => { if (v != null && !list.includes(v)) errors.push(`scene.${name} must be one of ${list.join(', ')} (got ${JSON.stringify(v)})`); };
  within('corner', s.corner, 0, 64); within('glow', s.glow, 0, 1); within('tracking', s.tracking, -0.1, 0.2); within('weight', s.weight, 100, 900);
  oneOf('surface', s.surface, SURFACES); oneOf('case', s.case, CASES);
  oneOf('motion.feel', s.motion?.feel, FEELS); within('motion.speed', s.motion?.speed, 0.75, 1.8);
  oneOf('background.type', s.background?.type ?? null, BACKGROUNDS); within('background.loop', s.background?.loop, 4, 30);
  if (!s.background?.type) errors.push(`scene.background.type is missing (${BACKGROUNDS.join(', ')})`);
  for (const k of ['density', 'speed', 'intensity', 'scale', 'grain']) within(`background.${k}`, s.background?.[k], 0, 3);
  return errors;
}

/** Everything wrong with a kit: { errors, warnings, facts }. `quick` skips drawing the examples. */
export async function checkBrand(kit, { quick = false } = {}) {
  const tokens = readJSON(path.join(kit.root, 'tokens.json'), null), errors = checkTokens(tokens), warnings = [], facts = {};
  if (errors.length) return { errors, warnings, facts };
  const { theme } = kit, C = theme.colors;
  const need = (a, b, least, what) => {
    const r = contrast(a, b);
    facts[what] = Math.round(r * 10) / 10;
    if (r < least) errors.push(`${what} is ${r.toFixed(1)}:1, it needs ${least}:1 (${a} on ${b})`);
  };
  need(C.cream, C.ink, 7, 'text on the background');
  need(C.cream, C.ink800, 4.5, 'text on raised surfaces');
  need(C.orange, C.ink, 3, 'the accent on the background');
  if (facts['the accent on the background'] < 4.5) warnings.push('the accent is only legible big: keep it off small text');
  need(C.ok, C.ink, 2.2, '"ok" on the background'); need(C.err, C.ink, 2.2, '"err" on the background');
  const A = toLab(rgbOf(C.orange)), T = toLab(rgbOf(C.cream));
  if (Math.hypot(...A.map((v, i) => v - T[i])) < 0.12) errors.push(`the accent (${C.orange}) looks like the text color (${C.cream}): nothing can stand out`);

  const fonts = kitFonts(kit.root);
  for (const role of ['display', 'body', 'mono']) {
    const family = theme.fonts[role], mine = fonts.filter((f) => plain(f.family) === plain(family));
    if (!mine.length) { errors.push(`the ${role} font "${family}" isn’t in fonts/ (cdedit brand font "${family}" --role ${role})`); continue; }
    if (!licensed(kit.root, mine[0].family)) errors.push(`"${family}" has no license file in fonts/ (cdedit brand font fetches it with the font)`);
    const miss = [...new Set(mine.flatMap(missingLetters))];
    if (miss.length) errors.push(`"${family}" can’t write ${miss.join(' ')}: pick a family that covers Latin and Polish`);
  }
  if (theme.style.background.type === 'custom' && !theme.custom) errors.push('scene.background.type is "custom" but there’s no background/scene.mjs');
  if (!errors.length) {
    try {
      const b = await checkBackground(theme);
      errors.push(...b.errors); warnings.push(...b.warnings); facts['text on the moving background'] = b.contrast;
    } catch (e) { errors.push(`the background doesn’t draw: ${e.message}`); }
  }
  for (const f of ['README.md', '01-principles.md', '03-motion.md', '04-visual-vocabulary.md', '05-qa-checklist.md']) if (!fs.existsSync(path.join(kit.root, f))) errors.push(`${f} is missing (the editing agent reads it)`);
  if (!quick && !errors.length) {
    await inScratch(async (dir) => {
      const jobs = ['title', 'number', 'list', 'chapter', 'lower-third', 'bar-compare'].map((id) => ({ id, dir: sampleScene(dir, id), options: { kit, width: 1920, height: 1080, previewWidth: 640, fps: 12, previewOnly: true } }));
      for (const r of await renderScenesBatch(jobs, { concurrency: 3, settle: true })) if (!r.ok) errors.push(`the ${r.id} example fails: ${r.error.message.replace(/ \(inspect [^)]*\)/, '')}`);
    });
  }
  return { errors, warnings, facts };
}

async function inScratch(fn) {
  const dir = fs.mkdtempSync(path.join(process.env.CDEDIT_WORK || os.tmpdir(), 'brand-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** A built-in template with the Brand page's sample words, as a scene folder in `dir`. */
export function sampleScene(dir, id) {
  const from = ['mjs', 'html'].map((x) => path.join(EDITOR_ROOT, 'scenes', `${id}.${x}`)).find((f) => fs.existsSync(f));
  if (!from) throw new UserError(`no template ${id}`);
  const t = parseTemplateFile(from, { source: 'builtin', rootDir: path.dirname(from) }), s = SAMPLES[id] || {}, at = path.join(dir, id);
  fs.mkdirSync(at, { recursive: true });
  fs.copyFileSync(from, path.join(at, `scene${path.extname(from)}`));
  writeJSON(path.join(at, 'scene.json'), { duration: s.duration ?? t.duration, layer: t.layer, props: { ...t.defaults, ...(s.props || {}) } });
  return at;
}

/**
 * Renders the examples the window can't draw itself (HTML scenes) into previews/, for the page. `onItem(item)` is
 * called as each is ready.
 */
export async function exportPreviews(kit, { force = false, onItem = () => {}, dir = path.join(kit.root, 'previews') } = {}) {
  const index = path.join(dir, 'index.json'), key = kit.theme?.key || '', old = readJSON(index, null);
  if (!force && old?.key === key && old.items.length === FILMED.length && old.items.every((x) => fs.existsSync(path.join(dir, x.video)))) return old.items;
  fs.mkdirSync(dir, { recursive: true });
  const items = [];
  await inScratch(async (tmp) => {
    let next = 0;
    const worker = async () => {
      while (next < FILMED.length) {
        const id = FILMED[next++], at = sampleScene(tmp, id);
        await renderScene(at, { kit, width: 1920, height: 1080, previewWidth: 960, fps: 30, layer: 'full', quick: true, gallery: true });
        const item = { id, video: `${id}.mp4`, poster: `${id}.jpg` };
        fs.renameSync(path.join(at, 'preview.mp4'), path.join(dir, item.video)); fs.renameSync(path.join(at, 'poster.jpg'), path.join(dir, item.poster));
        items.push(item);
        writeJSON(index, { key, items: FILMED.map((x) => items.find((i) => i.id === x)).filter(Boolean) });
        onItem(item);
      }
    };
    await Promise.all([worker(), worker()]);
  });
  // Files of examples that are no longer made.
  for (const f of fs.readdirSync(dir)) if (/\.(mp4|jpg)$/.test(f) && f !== 'board.jpg' && !FILMED.includes(f.replace(/\.\w+$/, ''))) fs.rmSync(path.join(dir, f));
  return readJSON(index).items;
}

/** One picture of the whole brand: its examples side by side, for the agent (and anyone without the app). */
export async function brandBoard(kit, out, { t = 0.72 } = {}) {
  const ids = ['chapter', 'number', 'list', 'title', 'lower-third', 'callout', 'system', 'bar-compare', 'growth-curve', 'kinetic-title', 'chat-bubbles', 'funnel'];
  const w = 640, h = 360, cols = 3, gap = 8, cv = createCanvas(cols * (w + gap) - gap, Math.ceil(ids.length / cols) * (h + gap) - gap), c = cv.getContext('2d');
  c.fillStyle = '#000'; c.fillRect(0, 0, cv.width, cv.height);
  await inScratch(async (dir) => {
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const i = next++, at = sampleScene(dir, ids[i]), png = path.join(at, 'still.png');
        await sceneStill(at, readJSON(path.join(at, 'scene.json')).duration * t, png, { kit, width: 1280 });
        c.drawImage(await loadImage(fs.readFileSync(png)), (i % cols) * (w + gap), Math.floor(i / cols) * (h + gap), w, h);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, await cv.encode('jpeg', 88));
  return out;
}
