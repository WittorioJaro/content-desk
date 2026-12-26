// Brands: what's drawn in them, what's kept apart, what the gate refuses, and that no name reaches outside their folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-styles-'));
process.env.CONTENT_DESK_HOME = home;
process.env.CDEDIT_FONTS_URL = 'http://127.0.0.1:9/'; // no network: only the bundled families
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const store = await import('../lib/brand/store.mjs');
const { checkTokens, checkBrand } = await import('../lib/brand/check.mjs');
const { brandCommand } = await import('../lib/brand/cli.mjs');
const { kitAt, kitForEdit, brandsDir, loadSettings, DEFAULTS } = await import('../lib/config.mjs');
const { restyleScript, restyleHtml, footageTheme } = await import('../../app/ui/shared/restyle.mjs');
const { DEFAULT_THEME, themeOf, contrast } = await import('../../app/ui/shared/theme.mjs');
const { captionFont } = await import('../../app/ui/shared/captions.mjs');
const { needsRender, renderKey, check, emptyEdit } = await import('../../app/ui/shared/timeline.mjs');
const { makeTokens } = await import('../../app/ui/shared/brand-presets.mjs');

const brand = async (name, values = {}) => {
  const id = await store.newBrand(name);
  await store.setValues(id, { 'color.accent': '#22cc88', ...values }, { draft: true });
  store.publishDraft(id, { summary: 'x' });
  return id;
};
const kitOf = (id) => kitAt(path.join(brandsDir(), id));

test('scenes written in the house colors draw in the brand, and not at all differently without one', () => {
  const src = 'ctx.fillStyle="#ff7a3c"; c="rgba(239,233,225,.7)"; ctx.font=`40px "Rubik 700"`; const id="#fade"; x="#ff5f57";';
  assert.equal(restyleScript(src, null), src);
  assert.equal(restyleScript(src, { ...DEFAULT_THEME }), src);
  const theme = { ...themeOf(makeTokens({ colors: { orange: '#22cc88', cream: '#ddeeff' }, fonts: {}, scene: { corner: 0 } })), faces: [{ role: 'display', weight: 800, italic: false, name: 'Archivo 800 abc' }] };
  assert.equal(restyleScript(src, theme), 'ctx.fillStyle="#22cc88"; c="rgba(221,238,255,.7)"; ctx.font=`40px "Archivo 800 abc"`; const id="#fade"; x="#ff5f57";');
  assert.match(restyleHtml('<i style="border-radius:24px">', theme), /border-radius:0px/);
  assert.equal(captionFont(theme, 'display', 50, 700), '50px "Archivo 800 abc"');
  assert.equal(captionFont(DEFAULT_THEME, 'display', 50, 700), '50px "Rubik 700"');
});

test('on footage a light brand turns over, so words stay light', () => {
  const light = themeOf(makeTokens({ colors: { ink: '#f4eee2', cream: '#1c1916', orange: '#c4321c' }, fonts: {}, scene: {} })), over = footageTheme(light);
  assert.equal(over.colors.cream, '#f4eee2');
  assert.ok(contrast(over.colors.orange, over.colors.ink) >= 4.5);
  assert.equal(footageTheme(DEFAULT_THEME), DEFAULT_THEME);
});

test('two brands never share a theme key, and a changed brand makes its graphics stale', async () => {
  const a = await brand('One'), b = await brand('Two', { 'color.accent': '#3355ff' }), key = kitOf(a).theme.key;
  assert.notEqual(key, kitOf(b).theme.key);
  assert.equal(key, kitOf(a).theme.key);
  const o = { id: 'g', scene: 's.mjs', preview: 'p.mp4', rendered: 5, dur: 5, brandKey: key };
  o.renderKey = renderKey(o);
  assert.equal(needsRender(o, key), false);
  assert.equal(needsRender(o, kitOf(b).theme.key), true);
  assert.equal(needsRender(o, ''), true, 'back to the house look');
  assert.equal(needsRender({ ...o, brandKey: undefined }, ''), false, 'what an old project rendered is current');
  await store.setValues(a, { 'scene.corner': 3 });
  assert.notEqual(kitOf(a).theme.key, key);
});

test('a video uses the brand it names; without one, or when it is gone, this Mac’s kit', async () => {
  const id = await brand('Named');
  assert.equal(kitForEdit({ brand: id }).theme.colors.orange, '#22cc88');
  assert.equal(kitForEdit({}).theme, null);
  store.useBrand(id);
  assert.equal(store.defaultBrand(), id);
  assert.equal(kitForEdit({}).theme, null, 'an old project keeps its look when the default changes');
  store.remove(id);
  assert.equal(loadSettings().brand ?? null, null);
  assert.equal(kitForEdit({ brand: id }).theme, null);
  store.unremove(id);
  assert.equal(store.describe(id).ready, true);
  const e = { ...emptyEdit(), brand: '../x' };
  assert.ok(check(e).errors.some((m) => /brand/.test(m)));
});

test('the person’s own kit is listed, active and never written to', async () => {
  const kit = fs.mkdtempSync(path.join(os.tmpdir(), 'own-kit-'));
  try {
    fs.cpSync(DEFAULTS.brandKit, kit, { recursive: true });
    fs.writeFileSync(path.join(home, 'editor.json'), JSON.stringify({ brandKit: kit }));
    const snap = () => fs.readdirSync(kit, { recursive: true }).sort().map((f) => { const s = fs.statSync(path.join(kit, f)); return `${f} ${s.size} ${s.mtimeMs}`; }).join('\n'), before = snap();
    const all = store.listBrands();
    assert.equal(all[0].id, 'kit'); assert.equal(all[0].isDefault, true); assert.equal(all[0].readOnly, true);
    assert.equal(all[0].theme, null, 'the same look as before brands');
    await assert.rejects(store.setValues('kit', { 'color.accent': '#000000' }), /Make a copy/);
    const copy = await store.duplicate('kit');
    assert.equal(store.describe(copy).kind, 'own');
    assert.equal(snap(), before);
  } finally { fs.rmSync(path.join(home, 'editor.json'), { force: true }); fs.rmSync(kit, { recursive: true, force: true }); }
});

test('names become safe folders and ids can’t leave them', async () => {
  assert.equal(await store.newBrand('Żółty / Łuk ../../x'), 'zolty-luk-x');
  assert.equal(await store.newBrand('kit'), 'kit-2');
  assert.equal(await store.newBrand('日本'), 'style');
  for (const id of ['../x', '..', '', 'a/b', '/etc', 'A', 'kit', 'house', '.refs']) assert.throws(() => store.ownDir(id), undefined, id);
  fs.symlinkSync(os.tmpdir(), path.join(brandsDir(), 'linked'));
  assert.throws(() => store.ownDir('linked'));
  const id = await brand('Values');
  for (const k of ['scene.__proto__.x', 'scene.nope', 'color.nope', 'x']) await assert.rejects(store.setValues(id, { [k]: '#000000' }));
  await assert.rejects(store.setValues(id, { 'color.accent': 'red;}' }), /#1a2b3c/);
});

test('versions: hand changes close together are one, going back loses nothing', async () => {
  const id = await brand('Versions');
  await store.setValues(id, { 'color.accent': '#ff0066' }); await store.setValues(id, { 'color.accent': '#ff00aa' });
  assert.equal(store.describe(id).version, 2);
  store.restore(id, 1);
  assert.equal(kitOf(id).theme.colors.orange, '#22cc88');
  store.restore(id, 2);
  assert.equal(kitOf(id).theme.colors.orange, '#ff00aa');
  assert.throws(() => store.restore(id, '../1'));
});

test('the gate says what is wrong', async () => {
  assert.match(checkTokens(null)[0], /missing/);
  assert.ok(checkTokens(makeTokens({ colors: { ink: 'red' }, fonts: {}, scene: { corner: 900, background: { type: 'plaid' } } })).length >= 3);
  const errors = async (values, touch) => { const id = await store.newBrand('Gate'), root = await store.startDraft(id); await store.setValues(id, values, { draft: true }); const { writeDocs } = await import('../lib/brand/docs.mjs'); writeDocs(root, { name: 'Gate' }); touch?.(root); return (await checkBrand(kitAt(root), { quick: true })).errors.join('\n'); };
  assert.equal(await errors({ 'color.accent': '#22cc88', 'scene.background.type': 'grid' }), '');
  assert.match(await errors({ 'color.text': '#555555' }), /text on the background is .*needs 7:1/);
  assert.match(await errors({ 'color.accent': '#efe9e2' }), /looks like the text color/);
  assert.match(await errors({}, (root) => { for (const f of fs.readdirSync(path.join(root, 'fonts'))) if (/\.txt$/i.test(f)) fs.rmSync(path.join(root, 'fonts', f)); }), /no license/);
  assert.match(await errors({}, (root) => fs.rmSync(path.join(root, '03-motion.md'))), /03-motion\.md is missing/);
  const custom = (body) => (root) => { const t = JSON.parse(fs.readFileSync(path.join(root, 'tokens.json'))); t.scene.background = { type: 'custom', loop: 8 }; fs.writeFileSync(path.join(root, 'tokens.json'), JSON.stringify(t)); fs.mkdirSync(path.join(root, 'background'), { recursive: true }); fs.writeFileSync(path.join(root, 'background/scene.mjs'), `export default function (ctx, t, k) { ctx.fillStyle = k.C.ink; ctx.fillRect(0, 0, k.W, k.H); ${body} }`); };
  assert.match(await errors({}, custom('ctx.fillStyle = "#fff"; ctx.fillRect(t * 200, 0, 300, 1080);')), /loop/i);
  assert.match(await errors({}, custom('ctx.fillStyle = k.C.cream; ctx.fillRect(400, 300, 1100, 500);')), /background/i);
});

test('a job can only touch its own brand, and only by the designing commands', async () => {
  const a = await brand('Mine'), b = await brand('Theirs');
  process.env.CDEDIT_BRAND = a;
  const go = (sub, pos = [], flags = {}) => brandCommand({ sub, pos: ['brand', sub, ...pos], flags, out() {}, log() {} });
  try {
    await assert.rejects(go('set', [b, 'color.accent=#000000']), /works on/);
    for (const sub of ['remove', 'use', 'restore', 'new', 'logo']) await assert.rejects(go(sub, [a]), /isn't part of designing/);
    await store.startDraft(a);
    await go('set', ['color.accent=#123456']);
    assert.equal(kitOf(a).theme.colors.orange, '#22cc88', 'the finished brand is untouched');
    assert.equal(store.describe(a, { draft: true }).theme.colors.orange, '#123456');
  } finally { delete process.env.CDEDIT_BRAND; }
});
