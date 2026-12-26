// `cdedit brand …`: for the Brand page, for the agent that designs a brand (its job sets CDEDIT_BRAND, and then every
// command means the draft of that brand), and by hand.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { UserError, readJSON, writeJSON } from '../util.mjs';
import { DEFAULTS, kitAt, requireBrandKit, loadSettings } from '../config.mjs';
import * as store from './store.mjs';
import { checkBrand, exportPreviews, brandBoard, sampleScene } from './check.mjs';
import { ensureLoop, backgroundStill } from './background.mjs';
import { installFamily } from './fonts.mjs';
import { sceneStill } from '../scene/render.mjs';
import { GENERATORS } from '../../../app/ui/shared/backgrounds.mjs';
import { PRESETS } from '../../../app/ui/shared/brand-presets.mjs';

export const BRAND_HELP = `Brands (looks for whole videos; made on the app's Brand page)
  brand list                                       the brands on this Mac
  brand show ID [--draft]                          its colors, type, style and files
  brand new NAME [--prompt "..."]                  an empty brand with a draft to design in
  brand preset ${PRESETS.map((p) => p.id).join('|')}   a finished starting point
  brand set ID key=value ... [--draft]             color.accent=#ff5500 font.display="Archivo" scene.corner=0 name="..."
  brand font "FAMILY" [--role display|body|mono] [--id ID]   an open-licensed Google font, with its license
  brand backgrounds                                the background generators and what they take
  brand check [ID] [--draft] [--quick]             the gate: contrast, fonts, looping background, examples
  brand preview [ID] [--draft]                     one picture of every example; --only a,b for single ones
  brand export-previews ID [--draft] [--force]     the rendered examples the Brand page plays
  brand finish --summary "..." [--name "..."]      check the draft and make it the brand's next version
  brand restore ID --version N | duplicate ID [--name N] | remove ID | unremove ID | logo ID [--file F] | use ID
  brand still ID [--t S] --out F | loop ID         the background as a file`;

/** Runs a job's own status line for the page: draft/../job.json is the app's, so the agent only adds messages. */
function status(id, message) {
  const file = path.join(store.ownDir(id), 'status.json'), cur = readJSON(file, { log: [] });
  writeJSON(file, { message, at: new Date().toISOString(), log: [...(cur.log || []), { at: new Date().toISOString(), message }].slice(-60) });
}

export async function brandCommand({ sub, pos, flags, out, log }) {
  const job = process.env.CDEDIT_BRAND || null;
  /** The brand a command is about: the one named, or the one this job is designing. */
  const target = (at = 2) => {
    const id = pos[at] || flags.id || job;
    if (!id) throw new UserError(`usage: cdedit brand ${sub} <id>`);
    if (job && id !== job) throw new UserError(`This job works on "${job}" only`);
    return String(id);
  };
  const draft = !!flags.draft || !!job;
  const kitOf = async (id) => {
    if (id === 'house' || id === 'kit') return requireBrandKit(loadSettings(), id);
    const dir = store.ownDir(id), root = draft ? path.join(dir, 'draft') : dir;
    if (!fs.existsSync(path.join(root, 'tokens.json'))) throw new UserError(draft ? 'There’s no draft of that style' : 'That style isn’t finished yet');
    return kitAt(root);
  };
  if (job && !['show', 'set', 'font', 'backgrounds', 'check', 'preview', 'export-previews', 'finish', 'status', 'still'].includes(sub)) throw new UserError(`"brand ${sub}" isn't part of designing a brand`);

  switch (sub) {
    case 'list': { const all = store.listBrands(); return out(all.map((b) => `${b.isDefault ? '●' : ' '} ${b.id.padEnd(20)} ${b.name}${b.version ? `, version ${b.version}` : ''}${b.ready ? '' : ' (not finished)'}`).join('\n'), all); }
    case 'show': { const b = store.describe(target(), { draft }); return out(JSON.stringify({ ...b, theme: b.theme && { ...b.theme, faces: b.theme.faces.length } }, null, 2), b); }
    case 'new': { const id = await store.newBrand(pos[2] || flags.name, { prompt: typeof flags.prompt === 'string' ? flags.prompt : process.env.CDEDIT_BRAND_PROMPT || '' }); return out(id, store.describe(id)); }
    case 'draft': { const id = target(); await store.startDraft(id, { fresh: !!flags.fresh }); return out(`draft of ${id}`, store.describe(id, { draft: true })); }
    case 'discard': { const id = target(); store.dropDraft(id); return out(`discarded the draft of ${id}`, store.describe(id)); }
    case 'preset': { const { id, notes } = await store.addPreset(pos[2]); for (const n of notes) log(n); return out(id, { ...store.describe(id), notes }); }
    case 'set': {
      const named = pos[2] && !pos[2].includes('='), id = named ? target() : target(99), values = {};
      for (const kv of pos.slice(named ? 3 : 2)) { const i = kv.indexOf('='); if (i < 1) throw new UserError(`expected key=value, got ${kv}`); values[kv.slice(0, i)] = kv.slice(i + 1); }
      if (!Object.keys(values).length) throw new UserError('usage: cdedit brand set <id> key=value …');
      if (values.name && job) throw new UserError('Name it when it’s done: cdedit brand finish --name "…"');
      await store.setValues(id, values, { draft });
      return out(`set ${Object.keys(values).join(', ')}`, store.describe(id, { draft }));
    }
    case 'font': {
      const id = target(99), role = flags.role || null;
      if (role) { await store.setValues(id, { [`font.${role}`]: pos[2] }, { draft }); return out(`${pos[2]} is the ${role} font`, store.describe(id, { draft })); }
      const root = path.join(store.ownDir(id), draft ? 'draft' : ''), r = await installFamily(root, pos[2], { cache: store.fontLibrary(), bundled: DEFAULTS.brandKit });
      return out(`${r.family}: ${r.fonts.map((f) => (f.variable && f.axes.wght ? `${f.min}–${f.max}` : f.weight) + (f.italic ? ' italic' : '')).join(', ')}${r.missing.length ? `\n✗ it can't write ${r.missing.join(' ')}: pick another` : ''}\nUse it: cdedit brand font "${r.family}" --role display`, { family: r.family, missing: r.missing });
    }
    case 'backgrounds': return out(Object.entries(GENERATORS).map(([id, g]) => `${id.padEnd(10)} ${g.about}`).join('\n') + '\ncustom     background/scene.mjs: export default function (ctx, t, kit)\n\nAll take seed, loop (s), density, intensity, scale, speed, grain; sweep and halftone also take angle.', GENERATORS);
    case 'check': {
      const id = target(), r = await checkBrand(await kitOf(id), { quick: !!flags.quick });
      const facts = Object.entries(r.facts).map(([k, v]) => `  ${k}: ${v}:1`).join('\n');
      const text = `${r.errors.length ? `✗ ${r.errors.length} to fix:\n- ${r.errors.join('\n- ')}` : '✓ passes'}${r.warnings.length ? `\nworth a look:\n- ${r.warnings.join('\n- ')}` : ''}${facts ? `\n${facts}` : ''}`;
      if (r.errors.length) process.exitCode = 1;
      return out(text, r);
    }
    case 'preview': {
      const id = target(), kit = await kitOf(id), dir = store.previewsDir(id, kit.root);
      if (flags.only) {
        const files = [], tmp = fs.mkdtempSync(path.join(process.env.CDEDIT_WORK || os.tmpdir(), 'look-'));
        fs.mkdirSync(dir, { recursive: true });
        try {
          for (const s of String(flags.only).split(',')) { const at = sampleScene(tmp, s), f = path.join(dir, `look-${s}.png`); await sceneStill(at, flags.t != null ? Number(flags.t) : readJSON(path.join(at, 'scene.json')).duration * 0.72, f, { kit, width: 1280 }); files.push(f); }
        } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
        return out(files.join('\n'), files);
      }
      const f = await brandBoard(kit, path.join(dir, 'board.jpg'));
      return out(f, { file: f });
    }
    case 'export-previews': {
      const id = target(), items = await exportPreviews(await kitOf(id), { force: !!flags.force, ...(id === 'house' || id === 'kit' ? { dir: store.previewsDir(id) } : {}), onItem: (x) => log(`rendered ${x.id}`) });
      return out(items.map((x) => x.video).join('\n'), store.describe(id, { draft }));
    }
    case 'status': { status(target(99), String(flags.message || '').slice(0, 200)); return out('ok'); }
    case 'finish': {
      const id = target(99), kit = kitAt(path.join(store.ownDir(id), 'draft')), r = await checkBrand(kit);
      if (r.errors.length) throw new UserError(`not finished yet:\n- ${r.errors.join('\n- ')}`);
      log('rendering the examples');
      await exportPreviews(kit);
      const v = store.publishDraft(id, { prompt: process.env.CDEDIT_BRAND_PROMPT || (typeof flags.prompt === 'string' ? flags.prompt : ''), summary: typeof flags.summary === 'string' ? flags.summary.slice(0, 600) : '', name: typeof flags.name === 'string' ? flags.name : null });
      return out(`✓ version ${v} is ready${r.warnings.length ? `\nworth a look:\n- ${r.warnings.join('\n- ')}` : ''}`, store.describe(id));
    }
    case 'restore': { const id = target(); store.restore(id, flags.version); return out(`back to version ${flags.version}`, store.describe(id)); }
    case 'duplicate': { const id = await store.duplicate(target(), typeof flags.name === 'string' ? flags.name : null); return out(id, store.describe(id)); }
    case 'remove': { const id = target(); store.remove(id); return out(`removed ${id} (cdedit brand unremove ${id} brings it back)`, { id }); }
    case 'unremove': { const id = target(); store.unremove(id); return out(`${id} is back`, store.describe(id)); }
    case 'logo': { const id = target(); store.setLogo(id, typeof flags.file === 'string' ? path.resolve(flags.file) : null); return out('ok', store.describe(id)); }
    case 'use': { const id = target(); store.useBrand(id); return out(`new videos start with ${id}`, store.describe(id)); }
    case 'still': { const kit = await kitOf(target()); if (!kit.theme) throw new UserError('That look has no generated background'); const f = path.resolve(typeof flags.out === 'string' ? flags.out : path.join(kit.root, 'previews', 'background.png')); await backgroundStill(kit.theme, f, { t: flags.t != null ? Number(flags.t) : 2 }); return out(f, { file: f }); }
    case 'loop': { const kit = await kitOf(target()); const f = kit.theme ? await ensureLoop(kit, { log }) : kit.backgroundLoop; return out(f, { file: f }); }
    default: throw new UserError(BRAND_HELP);
  }
}
