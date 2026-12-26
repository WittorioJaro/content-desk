// The B-roll library: an index of every clip in the library folders (settings.brollLibrary), with a contact sheet
// per clip and a description the agent writes once after looking at the sheet. Kept per Mac in
// <data>/editor/broll/ (index.json, sheets/), keyed by the clip's path inside its library.
//
// Flow: `cdedit broll scan` probes new or changed clips and makes their sheets, then lists the ones without a
// description; the agent opens each sheet (an image) and runs `cdedit broll describe <id> ...`. Search is over
// descriptions, tags and file names.
import fs from 'node:fs';
import path from 'node:path';
import { dataRoot, loadSettings } from './config.mjs';
import { probe, isVideo, isImage } from './media.mjs';
import { FFMPEG, must, readJSON, writeJSON, hashKey, UserError, round3 } from './util.mjs';
import { withLock } from './shared-state.mjs';

export const brollDir = () => path.join(dataRoot(), 'editor', 'broll');
const indexFile = () => path.join(brollDir(), 'index.json');

export function loadIndex() { return readJSON(indexFile(), { version: 1, clips: {} }); }
export function saveIndex(ix) { writeJSON(indexFile(), ix); }

/** Changes the index as it is on disk now: other projects' agents describe and use clips at the same time. */
function updateIndex(change) {
  return withLock(indexFile(), () => {
    const ix = loadIndex();
    const r = change(ix);
    saveIndex(ix);
    return r;
  });
}

function walk(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('._')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (isVideo(e.name) || isImage(e.name)) out.push(p);
  }
  return out;
}

async function contactSheet(file, duration, out) {
  // 6 frames across the clip, 2 rows of 3, 1280 wide, with the time of each frame burned into the file name order.
  const n = 6, times = Array.from({ length: n }, (_, i) => Math.max(0, (duration * (i + 0.5)) / n));
  const tmp = `${out}.parts-${process.pid}`;
  fs.mkdirSync(tmp, { recursive: true });
  for (let i = 0; i < n; i++) {
    await must(FFMPEG(), ['-v', 'error', '-y', '-ss', times[i].toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=420:236:force_original_aspect_ratio=decrease,pad=420:236:(ow-iw)/2:(oh-ih)/2:color=black', path.join(tmp, `${i}.jpg`)]);
  }
  await must(FFMPEG(), ['-v', 'error', '-y', ...Array.from({ length: n }, (_, i) => ['-i', path.join(tmp, `${i}.jpg`)]).flat(),
    '-filter_complex', `${Array.from({ length: n }, (_, i) => `[${i}]`).join('')}xstack=inputs=${n}:layout=0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0:fill=black`, '-q:v', '4', out]);
  fs.rmSync(tmp, { recursive: true, force: true });
  return times.map(round3);
}

/** Probes new/changed clips and makes their sheets. Returns { added, changed, missing, undescribed: [...] }. */
export async function scan({ libraries = loadSettings().brollLibrary, log = () => {}, limit = Infinity } = {}) {
  const ix = loadIndex();
  fs.mkdirSync(path.join(brollDir(), 'sheets'), { recursive: true });
  let added = 0, changed = 0, done = 0;
  // What this scan found, merged into whatever the index holds by then (a scan can take minutes).
  let found = {};
  const commit = () => { const patch = found; found = {}; return updateIndex((now) => { for (const [id, c] of Object.entries(patch)) now.clips[id] = { ...now.clips[id], ...c }; return now; }); };
  const seen = new Set();
  for (const lib of libraries) {
    if (!fs.existsSync(lib)) { log(`library not reachable: ${lib} (is the Media volume mounted?)`); continue; }
    for (const file of walk(lib)) {
      const rel = path.relative(lib, file);
      const id = await hashKey(`${path.basename(lib)}/${rel}`);
      seen.add(id);
      let st; try { st = fs.statSync(file); } catch { continue; }
      const cur = ix.clips[id];
      if (cur && cur.size === st.size && Math.round(cur.mtime) === Math.round(st.mtimeMs) && cur.sheet && fs.existsSync(cur.sheet)) { if (cur.path !== file) found[id] = { path: file }; continue; }
      if (done >= limit) continue;
      try {
        const pr = await probe(file);
        const v = pr.video;
        const sheet = path.join(brollDir(), 'sheets', `${id}.jpg`);
        const duration = pr.image ? 0 : pr.duration;
        const sheetTimes = pr.image ? [] : await contactSheet(file, duration, sheet);
        if (pr.image) await must(FFMPEG(), ['-v', 'error', '-y', '-i', file, '-vf', 'scale=1280:-2', sheet]);
        found[id] = {
          id, path: file, library: lib, rel, name: path.basename(file), size: st.size, mtime: st.mtimeMs,
          kind: pr.image ? 'image' : 'video', duration: round3(duration), width: v?.width, height: v?.height, fps: v ? round3(v.fps) : null,
          orientation: v ? (v.width >= v.height ? 'landscape' : 'portrait') : null, hdr: v?.hdr || null, audio: !!pr.audio,
          sheet, sheetTimes, scannedAt: new Date().toISOString(),
        };
        if (cur) changed++; else added++;
        done++;
        log(`${cur ? 'updated' : 'added'} ${rel} (${Math.round(duration)} s)`);
        if (done % 5 === 0) commit();
      } catch (e) { log(`skipped ${rel}: ${e.message.split('\n')[0]}`); }
    }
  }
  Object.assign(ix, commit());
  const missing = Object.values(ix.clips).filter((c) => !seen.has(c.id) && libraries.some((l) => c.library === l && fs.existsSync(l)));
  for (const m of missing) { m.missing = true; found[m.id] = { missing: true }; }
  if (missing.length) commit();
  return { added, changed, missing: missing.length, total: Object.keys(ix.clips).length, undescribed: Object.values(ix.clips).filter((c) => !c.description && !c.missing).map((c) => ({ id: c.id, name: c.rel, sheet: c.sheet, duration: c.duration })) };
}

export function describe(id, { text, tags = [], good, avoid } = {}) {
  return updateIndex((ix) => {
    const c = ix.clips[id];
    if (!c) throw new UserError(`No B-roll clip ${id} (see cdedit broll list)`);
    if (!text || text.length < 8) throw new UserError('Describe what is in the shot in a sentence: subject, action, setting, light, camera move.');
    c.description = text.trim();
    c.tags = [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
    if (good) c.good = good; // [[start, end], ...] usable ranges (no shake, no focus hunting)
    if (avoid) c.avoid = avoid;
    c.describedAt = new Date().toISOString();
    return c;
  });
}

const tokens = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1);

/** Ranked clips for a query (words in description, tags and file name). */
export function search(query, { limit = 8, orientation = 'landscape', minDuration = 0 } = {}) {
  const q = tokens(query);
  const ix = loadIndex();
  const scored = [];
  for (const c of Object.values(ix.clips)) {
    if (c.missing) continue;
    if (orientation && c.orientation && c.orientation !== orientation) continue;
    if (c.kind === 'video' && c.duration < minDuration) continue;
    const hay = { d: tokens(c.description), t: (c.tags || []).flatMap(tokens), n: tokens(c.name.replace(/([a-z])([A-Z])/g, '$1 $2')) };
    let s = 0;
    for (const w of q) {
      const hit = (arr) => arr.some((x) => x === w || (w.length > 3 && (x.startsWith(w) || w.startsWith(x))));
      if (hit(hay.t)) s += 3;
      if (hit(hay.d)) s += 2;
      if (hit(hay.n)) s += 1.5;
    }
    if (s > 0) scored.push({ score: s, id: c.id, name: c.rel, path: c.path, duration: c.duration, fps: c.fps || null, orientation: c.orientation, hdr: c.hdr, description: c.description || '(not described yet)', tags: c.tags || [], good: c.good || null, uses: c.uses || 0 });
  }
  return scored.sort((a, b) => b.score - a.score || a.uses - b.uses).slice(0, limit);
}

/** Remember that a clip was used in a project (so the next video prefers fresh shots). */
export function markUsed(file, project) {
  if (!Object.values(loadIndex().clips).some((k) => k.path === file)) return;
  updateIndex((ix) => {
    const c = Object.values(ix.clips).find((k) => k.path === file);
    if (!c) return;
    c.usedIn = [...new Set([...(c.usedIn || []), project])];
    c.uses = c.usedIn.length;
  });
}

export function list() {
  return Object.values(loadIndex().clips).sort((a, b) => a.rel.localeCompare(b.rel));
}
