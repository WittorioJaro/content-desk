// `cdedit shorts`: vertical shorts cut from a finished video. The timeline part is app/ui/shared/shorts.mjs; here is
// what it takes on disk.
//
//   <Project>/Shorts/<slug>/Edit/edit.json     the short's own timeline; its sources point at ../../Recordings/…
//   <Project>/Edit/moments.json                what the agent proposed (`shorts propose`), checked
//
// Nothing large is made: the previews are hard links to the video's (the same bytes on disk, and still there when the
// video replaces its own), transcripts and filmstrips are small copies. The video's own files are only read.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, UserError } from './util.mjs';
import { proxyLosslessAudio } from './proxy.mjs';
import { layout, check } from '../../app/ui/shared/timeline.mjs';
import { sliceEdit, slugFor, checkMoments, momentsNow } from '../../app/ui/shared/shorts.mjs';

const DIR = 'Shorts';
const momentsFile = (P) => path.join(P.edit, 'moments.json');
/** This project is a short: its takes are its video's. */
export const isShort = (P) => path.basename(path.dirname(P.root)) === DIR && fs.existsSync(path.join(P.root, '..', '..', 'Edit'));

function needVideo(P) {
  if (isShort(P)) throw new UserError('This is a short already. Make shorts from the video it was cut from.');
}

/** Every word that is heard, on the output clock: [{ w, t, e }]. */
function spoken(P, edit) {
  const out = [], tr = {};
  for (const c of layout(edit).clips) {
    tr[c.src] ??= readJSON(path.join(P.transcripts, `${c.src}.json`), {})?.words || [];
    for (const w of tr[c.src]) if ((w.s + w.e) / 2 >= c.in && (w.s + w.e) / 2 < c.out) out.push({ w: w.w, t: c.start + (w.s - c.in), e: c.start + (w.e - c.in) });
  }
  return out;
}

function link(from, to) {
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE); }
  return true;
}
function copy(from, to) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
}

/** Makes one short. It appears whole or not at all (built beside the others, then renamed). */
export function createShort(P, video, { from, to, title }) {
  needVideo(P);
  if (!video.clips?.length) throw new UserError('This video has no edit yet. Edit it first, then make shorts from it.');
  const shorts = path.join(P.root, DIR);
  // A path inside the project is written as seen from the short, so both can be moved or renamed together.
  const place = (p) => { const rel = P.rel(P.abs(p)); return path.isAbsolute(rel) ? rel : path.join('..', '..', rel); };
  let cut;
  try { cut = sliceEdit(video, { from, to, title: String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120), place }); }
  catch (e) { if (e instanceof RangeError) throw new UserError(`Can't make that short: ${e.message}`); throw e; }
  const { edit, dropped } = cut;
  const missing = Object.values(video.sources).map((s) => P.abs(s.path)).filter((f) => !fs.existsSync(f));
  if (missing.length) throw new UserError(`The recording isn't on this Mac: ${missing.join(', ')}`);
  fs.mkdirSync(shorts, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(shorts, '.new-'));
  fs.chmodSync(tmp, 0o755);
  try {
    const at = path.join(tmp, 'Edit');
    for (const d of ['transcripts', 'analysis', 'proxies', 'luts', 'work']) fs.mkdirSync(path.join(at, d), { recursive: true });
    for (const [id, s] of Object.entries(edit.sources)) {
      const was = video.sources[id].proxy;
      if (was) {
        const file = P.abs(was), name = path.basename(file);
        if (link(file, path.join(at, 'proxies', name))) {
          link(proxyLosslessAudio(file), path.join(at, 'proxies', proxyLosslessAudio(name)));
          s.proxy = `Edit/proxies/${name}`;
        } else delete s.proxy;
      }
      for (const f of ['strip.json', 'strip.jpg', 'peaks.json']) copy(path.join(P.proxies, `${id}-${f}`), path.join(at, 'proxies', `${id}-${f}`));
      copy(path.join(P.transcripts, `${id}.json`), path.join(at, 'transcripts', `${id}.json`));
      for (const f of ['json', 'env.f32', 'ctc.json']) copy(path.join(P.analysis, `${id}.${f}`), path.join(at, 'analysis', `${id}.${f}`));
    }
    const { errors } = check(edit);
    if (errors.length) throw new UserError(`Can't make that short:\n- ${errors.join('\n- ')}`);
    writeJSON(path.join(at, 'sources.json'), Object.fromEntries(Object.entries(edit.sources).map(([id, s]) => [id, s.path])));
    writeJSON(path.join(at, 'edit.json'), { ...edit, rev: 1, updatedAt: new Date().toISOString() });
    for (;;) {
      const slug = slugFor(edit.title, fs.readdirSync(shorts));
      try { fs.renameSync(tmp, path.join(shorts, slug)); return { slug, title: edit.title, folder: path.join(shorts, slug), duration: layout(edit).duration, from: edit.short.from, to: edit.short.to, dropped }; }
      catch (e) { if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(e.code)) throw e; }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export function listShorts(P) {
  const dir = path.join(P.root, DIR), out = [];
  for (const slug of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    const e = !slug.startsWith('.') && readJSON(path.join(dir, slug, 'Edit', 'edit.json'), null);
    if (e?.clips) out.push({ slug, title: e.title || slug, folder: path.join(dir, slug), duration: layout(e).duration, from: e.short?.from ?? null, to: e.short?.to ?? null });
  }
  return out;
}

/** Saves an agent's proposals, or says what's wrong with them. Only checked fields are kept. */
export function propose(P, video, text) {
  needVideo(P);
  let list;
  try { list = JSON.parse(text); } catch (e) { throw new UserError(`not valid JSON: ${e.message}`); }
  const { moments, errors } = checkMoments(list, video, spoken(P, video));
  if (errors.length) throw new UserError(`nothing saved:\n- ${errors.join('\n- ')}`);
  writeJSON(momentsFile(P), { at: new Date().toISOString(), moments });
  return moments;
}
export function readMoments(P, video) {
  const saved = readJSON(momentsFile(P), null);
  return { at: saved?.at || null, moments: momentsNow(saved, video) };
}

/** Sets where the frame sits: for the whole short, or one clip. `x` null: follow the face again. */
export function reframe(edit, { x, clip }) {
  const target = clip ? edit.clips.find((c) => c.id === clip) : edit;
  if (!target) throw new UserError(`no clip "${clip}"`);
  if (x == null) delete target.reframe; else target.reframe = { x };
  return target;
}

export const SHORTS_USAGE = `usage: cdedit shorts [list]
       cdedit shorts add --from T --to T --title "…"       (output times of the video)
       cdedit shorts add --moments m1,m3                   (from the proposals)
       cdedit shorts propose --file F                      [{ "from", "to", "title", "reason" }]
       cdedit shorts moments
       cdedit shorts frame --x 0..1|auto [--clip ID]       (in a short: where the frame sits across the recording)`;

