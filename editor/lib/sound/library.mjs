// The sound library: music and effects kept for any video, in <data>/editor/sounds/.
//
//   index.json   { version, starter: <hash of the code that made the starter pack>, removed: [ids], items: [
//                  { id, name, kind: "music" | "sfx", file, tags, mood?, bpm?, key?, len, loopAt?, lufs, gain?, hit?, cues?,
//                    source: "starter" | "made" | "imported", from?, license?, favorite?, uses, usedIn: [titles], added, wave } ] }
//   music/, sfx/  the files; a sound that was composed keeps its recipe next to it (<id>.mjs)
//
// A project never points in here: a sound that's used is copied into its Edit/sounds/, so changing or deleting it
// in the library later doesn't touch the videos it's in, and an archived project is complete.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { dataRoot } from '../config.mjs';
import { readJSON, writeJSON, UserError, slug } from '../util.mjs';
import { SFX } from './starter-sfx.mjs';
import { MUSIC } from './starter-music.mjs';
import { bringIn } from './files.mjs';

export const libraryDir = () => path.join(dataRoot(), 'editor', 'sounds');
const indexFile = () => path.join(libraryDir(), 'index.json');
const ORDER = [...MUSIC, ...SFX].map((x) => x[0]);
const code = () => {
  const h = crypto.createHash('sha1');
  for (const f of ['dsp', 'starter-sfx', 'starter-music']) h.update(fs.readFileSync(new URL(`./${f}.mjs`, import.meta.url)));
  return h.digest('hex').slice(0, 12);
};
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const load = () => ({ version: 1, items: [], removed: [], ...readJSON(indexFile(), {}) });

/** One process at a time changes the index (the window and an agent may both be at it). */
async function locked(f) {
  const lock = path.join(libraryDir(), '.lock');
  fs.mkdirSync(libraryDir(), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = 0, age = 0;
      try { pid = Number(fs.readFileSync(lock, 'utf8')); age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; } // just released
      if ((pid && !alive(pid)) || (!pid && age > 5000)) { fs.rmSync(lock, { force: true }); continue; }
      if (i > 1200) throw new UserError('the sound library is busy: try again in a moment');
      await wait(100);
    }
  }
  try { return await f(); } finally { fs.rmSync(lock, { force: true }); }
}
const change = (f) => locked(async () => { const lib = load(), r = await f(lib); writeJSON(indexFile(), lib); return r; });

/** Makes the given starter sounds on a few threads. */
async function makeStarter(ids) {
  const queue = [...ids], made = [];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => new Promise((resolve, reject) => {
    const w = new Worker(new URL('./starter-worker.mjs', import.meta.url), { workerData: { dir: libraryDir() } });
    const next = () => w.postMessage(queue.shift() ?? null);
    w.on('message', (m) => {
      if (m.error) { reject(new Error(`starter sound ${m.id}: ${m.error}`)); w.terminate(); return; }
      made.push(m);
      next();
    });
    w.on('error', reject);
    w.on('exit', resolve);
    next();
  })));
  return made.sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
}

/**
 * Makes the starter pack when it's missing or its code has changed. Names, tags and favorites people gave to
 * starter sounds stay, and the ones they deleted stay deleted.
 */
export async function ensureStarter({ log = () => {} } = {}) {
  const want = code();
  if (load().starter === want) return;
  await change(async (lib) => {
    if (lib.starter === want) return; // made while we waited
    log('making the starter sounds (only the first time)');
    const old = new Map(lib.items.map((x) => [x.id, x]));
    const fresh = (await makeStarter(ORDER.filter((id) => !lib.removed.includes(id)))).map((m) => {
      const o = old.get(m.id) || {};
      return {
        ...m, source: 'starter', license: 'Made by Content Desk. Free to use in any video.',
        uses: o.uses || 0, usedIn: o.usedIn || [], added: o.added || new Date().toISOString(),
        ...(o.favorite ? { favorite: true } : {}), ...(o.edited ? { ...o.edited, edited: o.edited } : {}),
      };
    });
    lib.items = [...fresh, ...lib.items.filter((x) => x.source !== 'starter')];
    lib.starter = want;
  });
}

export const fileOf = (item) => path.join(libraryDir(), item.file);

export async function list(opts) { await ensureStarter(opts); return load().items; }

/** The library entry with this id (or exactly this name). */
export async function find(id, opts) {
  const items = await list(opts), q = String(id).toLowerCase();
  return items.find((x) => x.id === id) || items.find((x) => x.name.toLowerCase() === q) || null;
}

/** Best matches first; every word has to match something. Favorites win ties. */
export function search(items, query = '', { kind, tag, mood, favorite } = {}) {
  const words = String(query).toLowerCase().split(/[\s,]+/).filter(Boolean);
  const score = (x) => {
    const tags = [...(x.tags || []), x.mood, ...(x.cues || [])].filter(Boolean).map((t) => t.toLowerCase());
    let s = 1 + (x.favorite ? 0.4 : 0);
    for (const w of words) {
      const v = x.name.toLowerCase().includes(w) || x.id.includes(w) ? 3 : tags.includes(w) ? 2.5 : tags.some((t) => t.includes(w)) ? 1.5 : 0;
      if (!v) return 0;
      s += v;
    }
    return s;
  };
  return items.filter((x) => (!kind || x.kind === kind) && (!tag || (x.tags || []).includes(tag)) && (!mood || x.mood === mood) && (!favorite || x.favorite))
    .map((x) => [score(x), x]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).map(([, x]) => x);
}

function freeId(lib, name) {
  const base = slug(name, 32);
  let id = base, n = 2;
  while (lib.items.some((x) => x.id === id) || lib.removed.includes(id)) id = `${base}-${n++}`;
  return id;
}
const cleanTags = (t) => [...new Set([].concat(t || []).flatMap((x) => String(x).split(',')).map((x) => x.trim().toLowerCase()).filter(Boolean))].slice(0, 12);

/** Adds a file to the library. `info` may carry what's known about it (name, kind, tags, mood, license, loopAt…). */
export async function addFile(file, { name, kind, tags, source = 'imported', recipe, ...info } = {}) {
  await ensureStarter();
  return change(async (lib) => {
    name = String(name || path.basename(file).replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')).trim().slice(0, 80) || 'Sound';
    const id = freeId(lib, name), dir = path.join(libraryDir(), `.new-${process.pid}`);
    try {
      const got = await bringIn(file, dir, id, kind), rel = path.join(got.kind, path.basename(got.file)), to = path.join(libraryDir(), rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(got.file, to);
      if (recipe) fs.writeFileSync(to.replace(/\.[^.]+$/, '.mjs'), recipe);
      const item = { id, name, kind: got.kind, file: rel, tags: cleanTags(tags), len: got.len, lufs: got.lufs, source, uses: 0, usedIn: [], added: new Date().toISOString(), wave: got.wave };
      for (const k of ['mood', 'from', 'license', 'loopAt', 'hit', 'gain', 'bpm', 'key', 'cues']) if (info[k] != null && info[k] !== '') item[k] = info[k];
      lib.items.push(item);
      return item;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

const need = (lib, id) => {
  const x = lib.items.find((i) => i.id === id);
  if (!x) throw new UserError(`no sound "${id}" in the library`);
  return x;
};

/** Changes what the library says about a sound: name, tags, mood, license, favorite. */
export const edit = (id, patch) => change((lib) => {
  const x = need(lib, id), p = {};
  if (patch.name != null) { p.name = String(patch.name).trim().slice(0, 80); if (!p.name) throw new UserError('a sound needs a name'); }
  if (patch.tags != null) p.tags = cleanTags(patch.tags);
  for (const k of ['mood', 'license']) if (patch[k] != null) p[k] = String(patch[k]).trim();
  Object.assign(x, p);
  if (patch.favorite === true) x.favorite = true; else if (patch.favorite === false) delete x.favorite;
  if (x.source === 'starter' && Object.keys(p).length) x.edited = { ...(x.edited || {}), ...p };
  return x;
});

/** Deletes a sound from the library. Videos that use it keep their own copy. */
export const remove = (id) => change((lib) => {
  const x = need(lib, id), f = fileOf(x);
  lib.items = lib.items.filter((i) => i !== x);
  if (x.source === 'starter') lib.removed.push(id);
  for (const p of [f, f.replace(/\.[^.]+$/, '.mjs')]) fs.rmSync(p, { force: true });
  return x;
});

const markUsed = (id, title) => change((lib) => {
  const x = lib.items.find((i) => i.id === id);
  if (!x) return;
  x.uses = (x.uses || 0) + 1;
  x.usedIn = [...new Set([title, ...(x.usedIn || [])])].slice(0, 20);
});

const same = (a, b) => fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));

/** Copies a library sound into the project (once) and returns what a timeline entry needs to know about it. */
export async function useSound(P, item) {
  const from = fileOf(item), ext = path.extname(from);
  if (!fs.existsSync(from)) throw new UserError(`the library's file for "${item.name}" is missing`);
  fs.mkdirSync(P.sounds, { recursive: true });
  let to = path.join(P.sounds, `${item.id}${ext}`);
  for (let n = 2; fs.existsSync(to) && !same(from, to); n++) to = path.join(P.sounds, `${item.id}-${n}${ext}`); // changed since: this video keeps both
  if (!fs.existsSync(to)) {
    const tmp = `${to}.${process.pid}.tmp`;
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_FICLONE);
    fs.renameSync(tmp, to);
  }
  await markUsed(item.id, P.title);
  return entryFor(P, to, item);
}

/** The timeline fields that come from the file itself. */
export function entryFor(P, file, x) {
  const e = { kind: x.kind, file: P.rel(file), len: x.len, lufs: x.lufs };
  if (x.id && x.source) e.sound = x.id;
  if (x.loopAt) e.loopAt = Math.round(x.loopAt * 1e6) / 1e6;
  if (x.gain != null) e.gain = x.gain;
  if (x.name) e.label = x.name;
  return e;
}
