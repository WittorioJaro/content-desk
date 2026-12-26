// `cdedit sound …`: the library, the sounds on the timeline, and making new ones. The timeline actions are also a
// `cdedit batch` operation ({ "op": "sound", "action": "add", … }). cdedit.mjs passes in what it already has.
import fs from 'node:fs';
import path from 'node:path';
import { UserError, tc, round3, slug } from '../util.mjs';
import { layout, resolveOverlays, srcToOut } from '../../../app/ui/shared/timeline.mjs';
import {
  resolveSounds, addSound, moveSound, attachSound, setSoundDuration, dropSounds, duplicateSound, findSound, soundId, SOUND_DEFAULTS, DUCK,
} from '../../../app/ui/shared/sounds.mjs';
import * as library from './library.mjs';
import { bringIn, AUDIO_FILE, writeFlac, measure } from './files.mjs';
import { runRecipe, TEMPLATE } from './recipe.mjs';
import { autoSounds } from './auto.mjs';

/** The flags each timeline action takes (batch checks against this too). */
export const SOUND_FLAGS = 'sound file at say say-end nth on offset kind gain dur trim fade fade-in fade-out loop no-loop duck no-duck label to-end start';

const num = (v, name) => { const n = Number(v); if (v === true || !Number.isFinite(n)) throw new UserError(`--${name} must be a number`); return n; };
const yes = (v) => v === true || v === 'true' || v === '1';
const db = (g) => `${g > 0 ? '+' : ''}${round3(g)} dB`;

/** A line about a sound as it is on the timeline. */
export function describeSound(edit, id) {
  const s = resolveSounds(edit).find((x) => x.id === id);
  if (!s) return `${id} (removed again)`;
  const level = s.kind === 'music' && s.duck ? `${db(s.gain)}, ${db(s.gain - DUCK.depth)} while someone speaks` : db(s.gain);
  return `${s.id.padEnd(5)} ${s.kind.padEnd(5)} ${tc(s.start)}–${tc(s.end)}${s.toEnd ? ' (to the end)' : ''}  ${level}  ${s.label || path.basename(s.file)}${s.on ? `  on ${s.on} ${s.offset < 0 ? '' : '+'}${round3(s.offset || 0)}s` : ''}${s.loop ? '  loop' : ''}${s.off ? '  ⚠ not heard' : ''}`;
}

/** The entry fields for `what`: a library sound, or a file of this project (or anywhere, copied in). */
async function source(P, what, kind) {
  const file = path.isAbsolute(what) ? what : [path.resolve(what), P.abs(what)].find((f) => fs.existsSync(f));
  if (AUDIO_FILE.test(what) || (file && what.includes('/'))) {
    if (!file || !fs.existsSync(file)) throw new UserError(`no such file: ${what}`);
    if (path.dirname(file) === P.sounds) {
      const used = kind || ((await measure(file, 'music')).len > 15 ? 'music' : 'sfx');
      return { item: null, fields: library.entryFor(P, file, { kind: used, name: path.basename(file).replace(/\.[^.]+$/, '').replace(/-/g, ' '), ...(await measure(file, used)) }) };
    }
    let name = slug(path.basename(file).replace(/\.[^.]+$/, ''), 32), n = 2;
    const base = name;
    while (fs.existsSync(P.sounds) && fs.readdirSync(P.sounds).some((f) => f.replace(/\.[^.]+$/, '') === name)) name = `${base}-${n++}`;
    const got = await bringIn(file, P.sounds, name, kind);
    return { item: null, fields: library.entryFor(P, got.file, { ...got, name: path.basename(file).replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ') }) };
  }
  const item = await library.find(what);
  const made = !item && fs.existsSync(P.sounds) && fs.readdirSync(P.sounds).find((f) => AUDIO_FILE.test(f) && f.replace(/\.[^.]+$/, '') === what);
  if (made) return source(P, path.join(P.sounds, made), kind); // composed for this video
  if (!item) throw new UserError(`no sound "${what}" in the library (cdedit sound list "<words>" to search; for a file, give its path)`);
  return { item, fields: await library.useSound(P, item) };
}

function applyFields(s, f) {
  if (f.gain != null) s.gain = num(f.gain, 'gain');
  if (f.label != null) s.label = String(f.label);
  if (f.fade != null) { s.fadeIn = num(f.fade, 'fade'); s.fadeOut = num(f.fade, 'fade'); }
  if (f['fade-in'] != null) s.fadeIn = num(f['fade-in'], 'fade-in');
  if (f['fade-out'] != null) s.fadeOut = num(f['fade-out'], 'fade-out');
  for (const k of ['loop', 'duck']) { if (f[k] != null) { if (yes(f[k])) s[k] = true; else delete s[k]; } if (f[`no-${k}`] != null) s[k] = false; }
}

/**
 * One change to the sounds on the timeline: add | move | set | remove | attach | detach | duplicate. `f` has the
 * flags; `resolveAt(f)` turns --at/--say into a source moment. Returns the ids it touched.
 */
export async function applySound(P, edit, action, id, f, { resolveAt }) {
  const lay = layout(edit), there = () => { const s = findSound(edit, id); if (!s) throw new UserError(`no sound ${id} on the timeline (cdedit sound show)`); return s; };
  const overlay = (on) => { const o = resolveOverlays(edit, lay).find((x) => x.id === on); if (!o) throw new UserError(`no overlay ${on} to attach to`); return o; };
  if (action === 'add') {
    const what = f.sound || f.file;
    if (!what || what === true) throw new UserError('which sound? a library id or a file: cdedit sound add <id|file> --at … (or --on <overlay>)');
    if (id && [edit.clips, edit.overlays, edit.zooms, edit.sounds].some((l) => (l || []).some((x) => x.id === id))) throw new UserError(`${id} is already used: leave the id out and a free one is picked`);
    const { item, fields } = await source(P, String(what), f.kind);
    const kind = f.kind || fields.kind, hit = kind === 'sfx' && !f.start ? item?.hit || 0 : 0; // it lands on the moment you give
    const e = { ...fields, kind, ...(id ? { id } : {}) };
    applyFields(e, f);
    if (f.trim != null) e.trim = num(f.trim, 'trim');
    if (f.dur != null) e.dur = num(f.dur, 'dur');
    let s;
    if (f.on) {
      if (kind === 'music') throw new UserError('music has its own place: use --at');
      const o = overlay(f.on), from = num(f.offset ?? 0, 'offset') - hit, cut = Math.max(0, -(o.start + from));
      if (cut) e.trim = round3((e.trim || 0) + cut);
      s = addSound(edit, { ...e, on: o.id, offset: round3(from + cut) });
    } else {
      const at = f.at == null && !f.say && !f['say-end'] && kind === 'music' ? null : await resolveAt(f);
      const T = at ? srcToOut(lay, at).t : 0, cut = Math.max(0, hit - T);
      if (cut) e.trim = round3((e.trim || 0) + cut);
      s = addSound(edit, e, { T: T - hit + cut });
      if (at && !hit && T > 0.02) s.at = at;
    }
    if (f['to-end'] != null && yes(f['to-end'])) s.toEnd = true;
    return [s.id];
  }
  if (action === 'remove') { there(); dropSounds(edit, id); return []; }
  const s = there();
  if (action === 'move') {
    if (s.on) { if (f.offset == null) throw new UserError(`${id} is attached to ${s.on}: give --offset <seconds after it starts>, or \`cdedit sound detach ${id}\` first`); attachSound(edit, id, s.on, num(f.offset, 'offset')); } else {
      const at = await resolveAt(f), T = srcToOut(lay, at).t;
      moveSound(edit, id, T);
      if (T > 0.02) s.at = at;
    }
  } else if (action === 'attach') {
    if (s.kind === 'music') throw new UserError('music can\'t be attached to a graphic');
    if (!f.on) throw new UserError('attach to what? --to <overlay id>');
    attachSound(edit, id, overlay(f.on).id, f.offset != null ? num(f.offset, 'offset') : null);
  } else if (action === 'detach') attachSound(edit, id, null);
  else if (action === 'duplicate') return [duplicateSound(edit, id, f.at != null || f.say ? srcToOut(lay, await resolveAt(f)).t : null)];
  else if (action === 'set') {
    if (f.sound || f.file) { // another sound in its place
      const { fields } = await source(P, String(f.sound || f.file), s.kind);
      const keep = { gain: s.gain };
      for (const k of ['sound', 'loopAt', 'trim', 'len', 'lufs']) delete s[k];
      Object.assign(s, fields, { kind: s.kind }, keep);
      if (!s.loop && s.len) s.dur = round3(Math.min(s.kind === 'sfx' ? s.len : s.dur, s.len));
    }
    applyFields(s, f);
    if (f.trim != null) { const t = num(f.trim, 'trim'); if (t > 0) s.trim = t; else delete s.trim; }
    if (f.dur != null) setSoundDuration(edit, id, num(f.dur, 'dur'));
    if (f['to-end'] != null) { if (yes(f['to-end'])) s.toEnd = true; else delete s.toEnd; }
  } else throw new UserError(`sound action must be one of add, move, set, remove, attach, detach, duplicate (got ${action})`);
  return [id];
}

const row = (x) => `  ${x.id.padEnd(16)} ${x.kind.padEnd(5)} ${x.len.toFixed(x.kind === 'music' ? 0 : 1).padStart(4)}s  ${x.name}${x.favorite ? ' ★' : ''}  (${[x.mood, ...(x.tags || [])].filter(Boolean).join(', ')})${x.bpm ? `  ${x.bpm} bpm${x.key ? ` ${x.key}` : ''}` : ''}${x.uses ? `  used ${x.uses}×` : ''}`;

/** `cdedit sound api`: the exported functions of dsp.mjs with the comments above them. */
function api() {
  const src = fs.readFileSync(new URL('./dsp.mjs', import.meta.url), 'utf8').split('\n'), out = [];
  src.forEach((l, i) => {
    const m = /^export (?:function (\w+)\((.*)\) \{|const (\w+) = (?:\((.*?)\)|(\w+)) =>)/.exec(l);
    if (!m) return;
    const doc = [];
    for (let k = i - 1; k >= 0 && /^\s*(\/\*\*|\*)/.test(src[k]); k--) doc.unshift(src[k].replace(/^\s*(\/\*\*|\*\/|\*)\s?|\*\/$/g, '').trim());
    const text = doc.filter(Boolean).join(' ');
    out.push(`d.${m[1] || m[3]}(${m[2] ?? m[4] ?? m[5]})${text ? `\n    ${text}` : ''}`);
  });
  const inst = [...src.join('\n').matchAll(/^ {2}(\w+)\(([^\n]*?)\) \{(?:$| return)/gm)].filter((m) => !['if', 'for', 'while'].includes(m[1])).map((m) => `d.inst.${m[1]}(${m[2]})`);
  return `${out.join('\n')}\n\ninstruments:\n${[...new Set(inst)].map((x) => `  ${x}`).join('\n')}`;
}

export const HELP = `usage: cdedit sound <what>
 the library   list ["words"] [--kind music|sfx] [--tag T] [--mood M] [--favorite]
               import <file> [--name N] [--kind music|sfx] [--tags a,b] [--mood M] [--source URL] [--license "..."]
               edit <library id> [--name N] [--tags a,b] [--mood M] [--favorite|--no-favorite]    delete <library id>
 the timeline  show
               add <library id|file> --at T|--say "words"|--on OVERLAY [--offset S] [--gain dB] [--dur S] [--fade-in S] [--fade-out S] [--no-duck] [--no-loop]
               move <id> --at T | --offset S     set <id> [--gain dB] [--dur S] [--sound <library id>] ...     remove <id...>
               attach <id> --to OVERLAY [--offset S]     detach <id>
               auto [overlay ids]        fitting effects on the graphics' own beats
               preview [--at T] [--dur S]   how loud music and effects are against the voice, as numbers and a picture
 make your own new <name> [--kind music]    make <recipe.mjs> [--save]    api    save <timeline id> [--name N] [--tags a,b]
 gain is dB against the voice: 0 is as loud as the speaker.`;

/** `cdedit sound <sub> …`. `t` has the toolkit's own helpers. */
export async function soundCommand(sub, args, flags, t) {
  const { out, log } = t, opts = { log };
  if (!sub || sub === 'help') return out(HELP);
  if (sub === 'api') return out(api());
  if (sub === 'list') {
    const items = library.search(await library.list(opts), args.join(' '), { kind: flags.kind, tag: flags.tag, mood: flags.mood, favorite: !!flags.favorite });
    return out(items.length ? items.map(row).join('\n') : 'nothing found: try a broader word, or make one (cdedit sound new <name>)', { items, dir: library.libraryDir() });
  }
  if (sub === 'import') {
    if (!args[0]) throw new UserError('usage: cdedit sound import <file> [--name N] [--kind music|sfx] [--tags a,b] [--source URL] [--license "..."]');
    if (flags.kind && !['music', 'sfx'].includes(flags.kind)) throw new UserError('--kind is music or sfx');
    const P = t.projectOrNull(), file = path.isAbsolute(args[0]) ? args[0] : [path.resolve(args[0]), P?.abs(args[0])].find((f) => f && fs.existsSync(f)) || path.resolve(args[0]);
    const x = await library.addFile(file, { name: flags.name, kind: flags.kind, tags: flags.tags, mood: flags.mood, from: flags.source || path.basename(file), license: flags.license });
    return out(`in the library: ${x.id}\n${row(x)}${x.license ? '' : '\n  no license recorded: pass --license next time if it came from somewhere'}`, x);
  }
  if (sub === 'edit') {
    const x = await library.edit(args[0], { name: flags.name, tags: flags.tags === true ? '' : flags.tags, mood: flags.mood, license: flags.license, favorite: flags.favorite ? true : flags['no-favorite'] ? false : undefined });
    return out(row(x), x);
  }
  if (sub === 'delete') { const x = await library.remove(args[0]); return out(`deleted ${x.id} from the library (videos that use it keep their copy)`, { deleted: x.id }); }

  const P = t.project();
  if (sub === 'use') { // for the window, which puts it on the timeline itself
    const { item, fields } = await source(P, String(args[0]), flags.kind);
    return out(fields.file, { fields, hit: item?.hit || 0 });
  }
  if (sub === 'new') {
    const name = slug(args[0] || '', 32), kind = flags.kind === 'music' ? 'music' : 'sfx';
    if (!args[0]) throw new UserError('usage: cdedit sound new <name> [--kind music]');
    const file = path.join(P.sounds, `${name}.mjs`);
    if (fs.existsSync(file)) throw new UserError(`${P.rel(file)} is already there: edit it, or pick another name`);
    fs.mkdirSync(P.sounds, { recursive: true });
    fs.writeFileSync(file, TEMPLATE[kind]);
    return out(`a starting point: ${file}\n  change it, then: cdedit sound make ${P.rel(file)}`, { file });
  }
  if (sub === 'make') {
    if (!args[0]) throw new UserError('usage: cdedit sound make <recipe.mjs> [--save]');
    const recipe = [path.resolve(args[0]), P.abs(args[0])].find((f) => fs.existsSync(f)) || path.resolve(args[0]);
    const made = await runRecipe(recipe), name = slug(path.basename(recipe).replace(/\.[^.]+$/, ''), 32), file = path.join(P.sounds, `${name}.flac`), kept = path.join(P.sounds, `${name}.mjs`);
    await writeFlac(made.mix, file);
    if (path.resolve(recipe) !== kept) fs.copyFileSync(recipe, kept);
    const m = await measure(file, made.meta.kind), info = { ...m, ...made.meta, loopAt: made.loopAt || undefined, name: made.meta.name || name.replace(/-/g, ' ') };
    const saved = flags.save ? await library.addFile(file, { ...info, source: 'made', from: 'composed for a video', license: 'Made with Content Desk. Free to use in any video.', recipe: fs.readFileSync(recipe, 'utf8') }) : null;
    // Already on the timeline: it's the same file, with a new length and loudness.
    const edit = t.hasEdit(P) ? t.loadEdit(P) : null, on = (edit?.sounds || []).filter((s) => s.file === P.rel(file));
    for (const s of on) { s.len = m.len; s.lufs = m.lufs; if (made.loopAt) s.loopAt = round3(made.loopAt); else delete s.loopAt; if (!s.loop) s.dur = Math.min(s.dur, m.len); }
    if (on.length) t.saveEdit(P, edit);
    const peak = Math.max(...m.wave.slice(0, 6));
    return out([`made ${P.rel(file)}: ${m.len}s, ${made.meta.kind}${made.loopAt ? `, loops at ${round3(made.loopAt)}s` : ''}${peak < 0.02 && made.meta.kind === 'sfx' ? '  ⚠ starts with silence' : ''}`,
      `  look at it: ${await t.picture(P, file, name)}`, ...(saved ? [`  in the library as ${saved.id}`] : ['  keep it for other videos: add --save']), ...(on.length ? [`  updated on the timeline: ${on.map((s) => s.id).join(', ')}`] : [`  use it: cdedit sound add ${P.rel(file)} --kind ${made.meta.kind} --at ...`])].join('\n'), { file: P.rel(file), ...m, meta: made.meta, saved });
  }
  if (sub === 'preview') return t.preview(P, t.loadEdit(P));

  const edit = t.loadEdit(P);
  if (sub === 'show') {
    const all = resolveSounds(edit);
    return out(all.length ? all.map((s) => describeSound(edit, s.id)).join('\n') : 'no music or effects yet (cdedit sound list, cdedit sound auto)', all);
  }
  if (sub === 'save') {
    const s = findSound(edit, args[0]);
    if (!s) throw new UserError(`no sound ${args[0]} on the timeline`);
    const known = s.sound && (await library.find(s.sound));
    if (known) return out(`already in the library: ${known.id}`, known);
    const file = P.abs(s.file), recipe = file.replace(/\.[^.]+$/, '.mjs'), mine = fs.existsSync(recipe);
    const x = await library.addFile(file, { name: flags.name || s.label, kind: s.kind, tags: flags.tags, mood: flags.mood, loopAt: s.loopAt, gain: s.gain, source: mine ? 'made' : 'imported', from: flags.source || (mine ? 'composed for a video' : path.basename(file)), license: flags.license, ...(mine ? { recipe: fs.readFileSync(recipe, 'utf8') } : {}) });
    if (flags['no-link']) return out(`in the library: ${x.id}`, x); // the window records it itself, with undo
    for (const e of edit.sounds) if (e.file === s.file) e.sound = x.id;
    t.saveEdit(P, edit);
    return out(`in the library: ${x.id}`, x);
  }
  if (sub === 'auto') {
    for (const id of args) if (!(edit.overlays || []).some((o) => o.id === id && o.scene)) throw new UserError(`${id} isn't a graphic on the timeline`);
    const { added, skipped } = await autoSounds(P, edit, await library.list(opts), { ids: args, use: (x) => library.useSound(P, x) });
    t.finish(P, edit, added.map((s) => s.id));
    return out([added.length ? `✓ ${added.length} effect${added.length > 1 ? 's' : ''}` : 'no effects added', ...added.map((s) => `  ${describeSound(edit, s.id)}`), ...(skipped.length ? [`  left quiet: ${skipped.map((s) => s.id).join(', ')}`] : []), ...t.notes(edit, added.map((s) => s.id))].join('\n'), { added, skipped });
  }
  const f = { ...flags };
  let ids;
  if (sub === 'add') { f.sound = args[0]; ids = await applySound(P, edit, 'add', flags.id, f, t.at(P, edit)); } else {
    if (sub === 'attach') f.on = flags.to || flags.on;
    if (!args.length) throw new UserError(`which sound? cdedit sound ${sub} <id> (cdedit sound show lists them)`);
    ids = [];
    for (const id of args) ids.push(...await applySound(P, edit, sub, id, f, t.at(P, edit)));
  }
  t.finish(P, edit, ids);
  out([sub === 'remove' ? `removed ${args.join(', ')}` : `✓ ${ids.map((id) => describeSound(edit, id)).join('\n  ')}`, ...t.notes(edit, ids)].join('\n'), { ids, sounds: resolveSounds(edit).filter((s) => ids.includes(s.id)) });
}

export { SOUND_DEFAULTS, soundId };
