// `cdedit captions …` and the captions operations of `cdedit batch`: the same changes the editor's Captions panel
// makes (app/ui/shared/caption-edit.mjs), named by a caption's id or by any moment it's on screen.
import fs from 'node:fs';
import path from 'node:path';
import { UserError, parseTime, tc } from './util.mjs';
import { loadWords } from './captions.mjs';
import { loadSettings, requireBrandKit } from './config.mjs';
import { ensureFonts } from './scene/runtime.mjs';
import { exportTitle, publishExport } from './export-file.mjs';
import { layout, srcToOut } from '../../app/ui/shared/timeline.mjs';
import { CAPTION_STYLES, CAPTION_POSITIONS } from '../../app/ui/shared/caption-rules.mjs';
import * as ED from '../../app/ui/shared/caption-edit.mjs';

export const CAPTION_LOOK_FLAGS = 'style position size color accent words upper';
export const CAPTION_USAGE = `usage: cdedit captions [show | list [--from T] [--to T] | on | off | set <id|time> --text "…" | add <time> --text "…"
  | split <id|time> [--at T] | merge <id|time> | hide <id|time> | reset <id|time|all> | fix "misheard"="Right" | srt [--out F]]`;
/** What `cdedit batch` accepts as a captions "action". */
export const CAPTION_ACTIONS = ['on', 'off', 'set', 'add', 'split', 'merge', 'hide', 'reset', 'fix'];

const need = (v, what) => { if (v == null || v === true || v === '') throw new UserError(what); return v; };
const number = (v, name) => { const n = Number(v); if (v === true || !Number.isFinite(n)) throw new UserError(`--${name} must be a number`); return n; };

/** The look options given as flags; "auto" puts one back to its default. */
function lookFlags(f) {
  const look = {};
  for (const k of CAPTION_LOOK_FLAGS.split(' ')) {
    if (f[k] == null) continue;
    const v = f[k];
    if (v === 'auto' && k !== 'style') look[k] = null;
    else if (k === 'size' || k === 'words') look[k] = number(v, k);
    else if (k === 'position') look[k] = CAPTION_POSITIONS.includes(v) ? v : number(v, k);
    else if (k === 'upper') look[k] = !(v === 'false' || v === 'no' || v === false);
    else look[k] = need(v, `--${k} needs a value`);
  }
  if (f['no-upper']) look.upper = false;
  if (look.style && !CAPTION_STYLES.includes(look.style)) throw new UserError(`--style is one of: ${CAPTION_STYLES.join(', ')}`);
  return look;
}

/** A moment in output seconds: "12.4", "1:23.4", "out@…" or a source moment "A1@83.2". */
function outTime(edit, lay, at) {
  const m = String(at).match(/^([A-Za-z]\w*)@(.+)$/);
  if (!m || m[1] === 'out') return parseTime(m ? m[2] : at);
  if (!edit.sources[m[1]]) throw new UserError(`no source ${m[1]}`);
  const r = srcToOut(lay, { src: m[1], t: parseTime(m[2]) });
  if (!r.kept) throw new UserError(`${at} was cut out of the video`);
  return r.t;
}
/** The caption an id or a moment names. */
function target(edit, lay, words, at) {
  need(at, 'which caption? Give its id or a time it’s on screen (cdedit captions list)');
  const list = ED.captionList(edit, words, { lay }), byId = list.find((c) => c.id === String(at));
  if (byId) return byId;
  if (/^k\d+$/.test(String(at))) throw new UserError(`no caption ${at} in the video (cdedit captions list)`);
  const T = outTime(edit, lay, at), hit = list.find((c) => !c.hidden && T >= c.start - 0.001 && T < c.end) || list.find((c) => T >= c.start - 0.001 && T < c.end);
  if (!hit) throw new UserError(`no caption at ${tc(T)} (cdedit captions list; add one there with: cdedit captions add ${at} --text "…")`);
  return hit;
}

const describe = (c) => `${c.id}  ${tc(c.start)}–${tc(c.end)}  ${c.text}${c.hidden ? '  (hidden)' : c.auto ? '' : c.free ? '  (added)' : '  (edited)'}`;

/** One change to the captions of `edit` (not saved or checked). Returns what it did, in words. */
export function captionOp(P, edit, action, at, f) {
  const words = loadWords(P, edit), lay = layout(edit), o = { lay };
  if (action === 'on') { ED.setCaptions(edit, { on: true, ...lookFlags(f) }); return `captions on (${edit.captions.style})`; }
  if (action === 'off') {
    ED.setCaptions(edit, { on: false });
    return `captions off${edit.captions ? ' (your changes to them are kept for when they’re on again)' : ''}`;
  }
  if (!ED.captionSettings(edit)) throw new UserError('captions are off (turn them on with: cdedit captions on)');
  const say = (id) => { const c = ED.captionList(edit, words, o).find((x) => x.id === id); return c ? describe(c) : id; };
  if (action === 'fix') {
    const pairs = f.words && typeof f.words === 'object' ? Object.entries(f.words) : [];
    for (const p of [at, ...(f.more || [])].filter((x) => x != null)) {
      const i = String(p).indexOf('=');
      if (i < 1) throw new UserError('usage: cdedit captions fix "misheard"="Right"   (nothing after the = removes the correction)');
      pairs.push([p.slice(0, i), p.slice(i + 1)]);
    }
    if (!pairs.length) throw new UserError('usage: cdedit captions fix "misheard"="Right"');
    return pairs.map(([from, to]) => {
      const n = ED.fixWord(edit, words, from.trim(), String(to).trim());
      if (n === false) throw new UserError(`nothing says "${from.trim()}" in the captions (cdedit find "${from.trim()}")`);
      return `${to ? `“${from.trim()}” is now “${String(to).trim()}”` : `“${from.trim()}” is no longer corrected`} (${n} caption${n === 1 ? '' : 's'})`;
    }).join('\n');
  }
  if (action === 'add') {
    const T = outTime(edit, lay, need(at ?? f.at, 'when? cdedit captions add <time> --text "…"'));
    const id = ED.addCue(edit, words, T, need(f.text, 'pass --text "…"'), { lay, ...(f.dur != null ? { dur: number(f.dur, 'dur') } : {}) });
    if (!id) throw new UserError(`there’s already a caption at ${tc(T)}, or no room for one before the next: change it with cdedit captions set ${T} --text "…"`);
    return `added ${say(id)}`;
  }
  if (action === 'reset' && at === 'all') {
    if (!ED.resetCue(edit)) throw new UserError('no caption was changed by hand');
    return 'every caption is automatic again (corrections made with fix stay)';
  }
  const c = target(edit, lay, words, at);
  if (action === 'set') {
    let id = c.id, did = false;
    const look = lookFlags(f), step = (r) => { if (r) { id = r; did = true; } };
    if ('words' in look) throw new UserError('--words is for all captions: cdedit captions on --words N');
    if (c.hidden && f.text == null) step(ED.showCue(edit, words, id));
    if (f.text != null) step(ED.setCueText(edit, words, id, need(f.text, '--text needs the words (to remove a caption: cdedit captions hide)'), o));
    if (Object.keys(look).length) step(ED.setCueLook(edit, words, id, look, o));
    if (f.start != null || f.end != null) {
      const s = ED.setCueTime(edit, words, id, { start: f.start != null ? outTime(edit, lay, f.start) : undefined, end: f.end != null ? outTime(edit, lay, f.end) : undefined }, o);
      if (!s) throw new UserError(`${c.id} can’t move there: a caption stays between the words of the ones beside it`);
      step(s);
    }
    if (!did) throw new UserError('nothing to change: pass --text "…", --start/--end T or a look option');
    return say(id);
  }
  if (action === 'split') {
    const r = ED.splitCue(edit, words, c.id, f.at != null ? outTime(edit, lay, f.at) : String(at) !== c.id ? outTime(edit, lay, at) : (c.start + c.end) / 2, o);
    if (!r) throw new UserError(`${c.id} has one word: nothing to split`);
    return `split:\n  ${say(r[0])}\n  ${say(r[1])}`;
  }
  if (action === 'merge') {
    const id = ED.mergeCue(edit, words, c.id, o);
    if (!id) throw new UserError(`nothing after ${c.id} to merge it with`);
    return `merged: ${say(id)}`;
  }
  if (action === 'hide') {
    const id = ED.hideCue(edit, words, c.id, o);
    if (!id) throw new UserError(`${c.id} is already hidden`);
    return `hid “${c.text}” at ${tc(c.start)}${c.free ? '' : ` (bring it back with: cdedit captions reset ${id})`}`;
  }
  if (action === 'reset') {
    if (!ED.resetCue(edit, c.id)) throw new UserError(`${c.id} is automatic already`);
    return `automatic again at ${tc(c.start)}`;
  }
  throw new UserError(CAPTION_USAGE);
}

/** The captions, readable: a summary (`show`) or every one with its id (`list`). */
export function describeCaptions(P, edit, { full = false, from, to, limit } = {}) {
  const lay = layout(edit), set = ED.captionSettings(edit);
  if (!set) return { text: `captions are off (turn them on with: cdedit captions on [--style ${CAPTION_STYLES.join('|')}])`, data: { captions: edit.captions || null } };
  const all = ED.captionList(edit, loadWords(P, edit), { lay });
  if (!all.length) throw new UserError('captions are on, but there are no words to show: run `cdedit transcribe` first');
  const a = from != null ? outTime(edit, lay, from) : 0, b = to != null ? outTime(edit, lay, to) : Infinity;
  const xs = all.filter((c) => c.end > a && c.start < b), n = Number(limit) || (full ? Infinity : 12);
  const changed = all.filter((c) => !c.auto).length, fixes = Object.entries(edit.captions.fix || {});
  const lines = [`captions on (${set.style}): ${all.filter((c) => !c.hidden).length} groups over ${tc(lay.duration)}${changed ? `, ${changed} changed by hand` : ''}, off while graphics, titles and lower thirds are up`];
  if (fixes.length) lines.push(`corrections: ${fixes.map(([k, v]) => `“${k}” → “${v}”`).join(', ')}`);
  for (const c of xs.slice(0, n)) lines.push(`  ${describe(c)}`);
  if (xs.length > n) lines.push(`  … (${xs.length - n} more: cdedit captions list)`);
  if (!full) lines.push('look at one with: cdedit frame --t <seconds>');
  const cues = xs.map(({ id, auto, hidden, free, text, start, end, words: ws }) => ({ id, start, end, text, auto, ...(hidden ? { hidden } : {}), ...(free ? { free } : {}), words: ws.map(({ w, t, e }) => ({ w, t, e })) }));
  return { text: lines.join('\n'), data: { captions: edit.captions, cues } };
}

/** Makes the font files captions are drawn with (once per brand kit). */
export const captionFonts = () => ensureFonts(requireBrandKit(loadSettings()));

/** Writes the captions as an SRT next to the exports. Returns its path. */
export async function writeSrt(P, edit, out) {
  const srt = ED.captionsSrt(edit, loadWords(P, edit));
  if (!srt) throw new UserError('there are no words to write: run `cdedit transcribe` first');
  const file = out ? path.resolve(String(out)) : path.join(P.exports, `${exportTitle(edit.title || P.title)}.srt`);
  await publishExport(file, async (temp) => fs.writeFileSync(temp, srt));
  return { file, count: srt.trim().split(/\n\n/).length };
}
