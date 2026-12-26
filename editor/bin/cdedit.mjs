#!/usr/bin/env node
// cdedit: the editing toolkit for Content Desk's Edit step. Run by the editing agent (and by the app).
// `cdedit help` lists the commands; the workflow is agents/content-desk-edit/SKILL.md.
import fs from 'node:fs';
import { archive } from '../lib/archive.mjs';
import { getKit, saveKit, draftKit } from '../lib/publish.mjs';
import path from 'node:path';
import { loadMotionIndex, loadMotionUsage, planMotionSequence, materializeMotionGraphic, searchMotionLibrary } from '../lib/motion-library.mjs';
import { galleryList, preview, publishDesign } from '../lib/gallery.mjs';
import { motionIssues, motionPlacements } from '../lib/motion-edit.mjs';
import { requireProject, loadSettings, saveSettings, requireBrandKit, brandKit, kitForEdit, isBrandId, EDITOR_ROOT } from '../lib/config.mjs';
import { brandCommand, BRAND_HELP } from '../lib/brand/cli.mjs';
import { defaultBrand, describe as describeBrand } from '../lib/brand/store.mjs';
import { trackEdit, saveEdit } from '../lib/timeline-store.mjs';
import { UserError, readJSON, writeJSON, writeText, tc, parseTime, round3, which, FFMPEG, must } from '../lib/util.mjs';
import { claimSourceIds } from '../lib/source-ids.mjs';
import { probe } from '../lib/media.mjs';
import { transcribeAll, audio16k } from '../lib/transcribe.mjs';
import { analyzeSource, loadEnvelope } from '../lib/analyze.mjs';
import { cutsMarkdown, planToClips, readPlan, summary as cutSummary, numbered, snapsInClips, unresolvedSnaps, auditCut, PACES } from '../lib/cut.mjs';
import { render, renderFrame } from '../lib/render.mjs';
import { captionOp, captionFonts, describeCaptions, writeSrt, CAPTION_ACTIONS, CAPTION_LOOK_FLAGS, CAPTION_USAGE } from '../lib/caption-cli.mjs';
import { createShort, listShorts, propose, readMoments, reframe, isShort, SHORTS_USAGE } from '../lib/shorts.mjs';
import { makeProxies, mapLimit } from '../lib/proxy.mjs';
import { makeFlat } from '../lib/flat.mjs';
import * as sceneRender from '../lib/scene/render.mjs';
import { cachedBrowsers } from '../lib/scene/html.mjs';
import { continuityChecks } from '../lib/scene/qa.mjs';
import { buildReviewPacket, runIndependentReview } from '../lib/review.mjs';
import { makeStrips } from '../lib/strip.mjs';
import * as broll from '../lib/broll.mjs';
import { recordWeb, recordNative, frameRecording, listNativeWindows, inspectNative, inspectWeb, scanBlur } from '../lib/screen.mjs';
import { update as jobUpdate, finishJob, readJob, PHASES } from '../lib/job.mjs';
import { brandItems, productLabels } from '../lib/brands.mjs';
import { inventory, assetSheet } from '../lib/assets.mjs';
import { syncFile, isGood } from '../lib/sync.mjs';
import { findFace } from '../lib/face.mjs';
import { readWav16k, alignReference } from '../lib/refalign.mjs';
import { mergeRanges, scoreCut, scoreMarkdown } from '../lib/cutscore.mjs';
import { emptyEdit, layout, resolveOverlays, resolveZooms, outToSrc, srcToOut, check, fixSlivers, fixPushZooms, sceneContext, removeItem, syncPieces, splitClip, removeRange, removeClip, trimClip, cutsKey, needsRender, needsMasterRender, renderKey, VERSION, KINDS, OVERLAY_STYLES, PIP_POSITIONS, PIP_SHAPES, CAPTION_STYLES } from '../../app/ui/shared/timeline.mjs';
import { resolveSounds } from '../../app/ui/shared/sounds.mjs';
import { soundCommand, applySound, describeSound, SOUND_FLAGS } from '../lib/sound/commands.mjs';
import { previewSounds, picture as soundPicture } from '../lib/sound/preview.mjs';
import { HOUSE_STYLE, defaultStyleFields, isStylePath, houseValueForPath, validateStyleValue, inspectHouseStyle, recordStyleOverride, resetToHouseStyle } from '../../app/ui/shared/house-style.mjs';

// ---- args -----------------------------------------------------------------------------------------------

// Flags that never take a value, so `graphic render --preview g1` doesn't swallow the id.
const SWITCHES = new Set(['draft', 'fresh', 'all-stale', 'preview', 'quick', 'full', 'force', 'no-changes', 'no-upper', 'no-loop', 'no-duck', 'to-end', 'favorite', 'no-favorite', 'no-link']);

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = (eq > 0 ? a.slice(2, eq) : a.slice(2));
      let v = eq > 0 ? a.slice(eq + 1) : (!SWITCHES.has(k) && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
      if (flags[k] !== undefined) flags[k] = [].concat(flags[k], v); else flags[k] = v;
    } else pos.push(a);
  }
  return { pos, flags };
}

const { pos, flags } = parseArgs(process.argv.slice(2));
const cmd = pos[0] || 'help';
const sub = pos[1];
const JSON_OUT = !!flags.json;
const out = (human, data) => { if (JSON_OUT) console.log(JSON.stringify(data ?? human, null, flags.json === 'compact' ? 0 : 2)); else console.log(human); };
const log = (m) => { if (!JSON_OUT) console.error(`· ${m}`); };
function editStyle(P) {
  const brief = fs.existsSync(P.brief) ? fs.readFileSync(P.brief, 'utf8') : '';
  if (brief.startsWith('**Revision**')) return;
  return /^Style:\s*\*\*(standard|full|raw)\*\*/im.exec(brief)?.[1].toLowerCase();
}

/** The brand the brief names (`Brand: **Signal** (signal)`), when it's one that exists. */
function briefBrand(P) {
  const id = fs.existsSync(P.brief) ? /^Brand:\s.*\(([a-z0-9-]+)\)\s*$/im.exec(fs.readFileSync(P.brief, 'utf8'))?.[1] : null;
  if (!id || !isBrandId(id)) return null;
  try { return describeBrand(id).ready ? id : null; } catch { return null; }
}

function checkMotion(P, edit, report) {
  if (!editStyle(P)) return;
  for (const issue of motionIssues(edit, P.root, loadMotionIndex({ save: false }))) {
    const target = issue.code === 'ADJACENT_TEMPLATE' ? report.errors : report.warnings;
    target.push(issue.message + '. Vary the treatment with cdedit graphic search or omit the insert.');
  }
}

const projectDir = () => flags.project || process.env.CDEDIT_PROJECT || process.cwd();
const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n)) throw new UserError(`--${name} must be a number`); return n; };
const jsonFlag = (v, name) => { if (v == null || v === true) return undefined; try { return JSON.parse(v); } catch (e) { throw new UserError(`--${name} is not valid JSON: ${e.message}`); } };

function loadEdit(P) {
  if (!fs.existsSync(P.timeline)) throw new UserError(`No edit.json in ${P.edit}. Run: cdedit init --project "${P.root}"`);
  const e = readJSON(P.timeline);
  if (e.version !== VERSION) throw new UserError(`edit.json version ${e.version} (expected ${VERSION})`);
  return trackEdit(e);
}

/** --at: "A1@83.2" / "A1@1:23.2" (source moment) or "83.2" / "out@1:23" (output time), or --say "words". */
/** A file on a drive that isn't connected (/Volumes/<name> missing): unavailable right now, not a broken edit. */
const onOfflineDrive = (abs) => { const m = abs.match(/^\/Volumes\/([^/]+)\//); return !!m && !fs.existsSync(`/Volumes/${m[1]}`); };
/** What check() needs to know about the overlays' files, and which are on a drive that isn't connected. */
async function overlayFiles(P, edit) {
  const files = {}, offline = [];
  await mapLimit((edit.overlays || []).filter((o) => o.file), 4, async (o) => {
    // Until its master is made, a graphic is as long as its preview (`file` may still be an older master).
    const f = P.abs(o.previewOnly && o.preview ? o.preview : o.file);
    if (!fs.existsSync(f)) { if (onOfflineDrive(f)) offline.push(`${o.id} (${o.file})`); else files[o.file] = null; return; }
    try { const pr = await probe(f); files[o.file] = { duration: pr.duration, image: pr.image }; } catch { files[o.file] = null; }
  });
  for (const s of edit.sounds || []) if (s.file && !fs.existsSync(P.abs(s.file))) files[s.file] = null;
  return { files, offline };
}
/** How long each overlay's file is (id -> seconds), so snapping its edges never runs past the end of it. */
function fileLengths(edit, files) {
  const maxDur = {};
  for (const o of edit.overlays || []) if (o.file && files[o.file]?.duration && !files[o.file].image) maxDur[o.id] = files[o.file].duration;
  return maxDur;
}
const offlineWarning = (offline) => (offline.length ? [`on a drive that isn't connected (fine to edit; connect it to export): ${offline.join(', ')}`] : []);
/** An id nothing on the timeline uses yet: prefix + the lowest free number. */
function freeId(edit, prefix) {
  const ids = new Set([...(edit.overlays || []), ...(edit.zooms || []), ...(edit.clips || []), ...(edit.sounds || [])].map((x) => x.id));
  let n = 1;
  while (ids.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}
/** Re-using an id moves what's there: only on purpose (--move), never by picking a taken id for something new. */
function guardMove(prev, at, what, f) {
  if (!prev || f.move) return;
  if (prev.at?.src === at.src && Math.abs((prev.at?.t ?? -1) - at.t) < 0.05) return;
  throw new UserError(`${what} ${prev.id} already exists, at ${prev.at?.src}@${prev.at?.t}. To add a new one, leave the id out (a free one is picked) or use an unused id; to move ${prev.id} here, add --move.`);
}

async function resolveAt(P, edit, f) {
  const { at, say, 'say-end': sayEnd } = f;
  if (say || sayEnd) {
    const hits = findPhrase(P, edit, String(say || sayEnd));
    if (!hits.length) throw new UserError(`couldn't find "${say || sayEnd}" in the transcript (cdedit find "<words>" to check)`);
    const kept = hits.filter((h) => h.kept);
    const h = (kept.length ? kept : hits)[Number(f.nth || 1) - 1] || hits[0];
    return { src: h.src, t: sayEnd ? h.end : h.start };
  }
  if (at == null || at === true) throw new UserError('where? pass --at A1@83.2 (source time), --at out@45.2 (output time) or --say "words"');
  const s = String(at);
  const m = s.match(/^([A-Za-z]\w*)@(.+)$/);
  if (m && m[1] !== 'out') {
    if (!edit.sources[m[1]]) throw new UserError(`no source ${m[1]} (have ${Object.keys(edit.sources).join(', ')})`);
    return { src: m[1], t: round3(parseTime(m[2])) };
  }
  const T = parseTime(m ? m[2] : s);
  const r = outToSrc(layout(edit), T);
  if (!r) throw new UserError('the timeline has no clips yet');
  return { src: r.src, t: r.t };
}

function transcripts(P, edit) {
  const all = {};
  for (const src of Object.keys(edit.sources)) {
    const f = path.join(P.transcripts, `${src}.json`);
    if (fs.existsSync(f)) all[src] = readJSON(f);
  }
  return all;
}

const normW = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
function findPhrase(P, edit, phrase) {
  const q = phrase.split(/\s+/).map(normW).filter(Boolean);
  const lay = layout(edit), hits = [];
  for (const [src, t] of Object.entries(transcripts(P, edit))) {
    const ws = t.words.map((w) => ({ ...w, n: normW(w.w) }));
    for (let i = 0; i + q.length <= ws.length; i++) {
      if (q.every((x, k) => ws[i + k].n === x || (x.length > 3 && ws[i + k].n.startsWith(x)))) {
        const start = ws[i].s, end = ws[i + q.length - 1].e;
        const o = srcToOut(lay, { src, t: start });
        hits.push({ src, start, end, out: round3(o.t), kept: o.kept, context: ws.slice(Math.max(0, i - 4), i + q.length + 6).map((w) => w.w).join(' ') });
      }
    }
  }
  return hits;
}

function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  o[keys[keys.length - 1]] = value;
}

/**
 * The shortest a graphic can be: its last timed beat (props named `…At`, or `beats`, in seconds from its start, or
 * meta.minDur in the scene) plus time to read it and exit. null when it has no timed beats.
 */
function minDuration(dir, props = {}) {
  const src = fs.existsSync(path.join(dir, 'scene.mjs')) ? fs.readFileSync(path.join(dir, 'scene.mjs'), 'utf8') : '';
  const m = src.match(/export const meta = (\{[^}]*\})/);
  let meta = {}; try { meta = m ? Function(`return (${m[1]})`)() : {}; } catch {}
  if (meta.minDur) return Number(meta.minDur);
  const ts = [];
  for (const [k, v] of Object.entries(props)) {
    if (/At$/.test(k) && typeof v === 'number') ts.push(v);
    if (k === 'beats' && Array.isArray(v)) for (const b of v) ts.push(typeof b === 'number' ? b : Number(b?.t ?? b?.at));
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.at === 'number') ts.push(v.at);
  }
  const last = Math.max(...ts.filter(Number.isFinite));
  return Number.isFinite(last) ? round3(last + 1.8) : null;
}

// ---- timeline operations (one command each, or several in `cdedit batch`) -----------------------------------

/** A graphic's files on disk, and whether only its preview is current (the master is missing, or older than it). */
function graphicFiles(dir, sc, prev) {
  const find = (name) => ['mov', 'mp4'].map((ext) => path.join(dir, `${name}.${ext}`)).find((f) => fs.existsSync(f));
  const master = find('render'), preview = find('preview');
  // A full render writes both together: a preview made well after the master is from a later change.
  const newer = () => fs.statSync(preview).mtimeMs - fs.statSync(master).mtimeMs > 5000;
  const previewOnly = !!preview && (!master || !!prev?.previewOnly || !!(sc.previewRendered && !sc.masterRendered) || newer());
  return { master, preview, previewOnly };
}

/** Puts an overlay on the timeline (no snapping, no checks yet). Returns { id, used }: used = library B-roll to mark. */
async function applyPlace(P, edit, wanted, f) {
  const id = wanted || (f.file ? freeId(edit, f.kind === 'image' ? 'i' : f.sync != null && f.sync !== 'false' ? 'r' : 'b') : null);
  if (!id || !/^[A-Za-z][\w-]{0,31}$/.test(id)) throw new UserError('usage: cdedit place [<id>] --at ... (id: letters, digits, - or _; leave it out with --file for a new one)');
  const at = await resolveAt(P, edit, f);
  const gdir = path.join(P.graphics, id), sdir = path.join(P.screens, id);
  const prev = (edit.overlays || []).find((o) => o.id === id);
  guardMove(prev, at, 'overlay', f);
  let used = null;
  let o = { ...(prev || {}), id, at };
  if (fs.existsSync(path.join(gdir, 'scene.json'))) {
    const sc = readJSON(path.join(gdir, 'scene.json'));
    const { master, preview, previewOnly } = graphicFiles(gdir, sc, prev);
    if (!master && !preview) throw new UserError(`graphic ${id} isn't rendered yet: cdedit graphic render ${id}`);
    const sceneEntry = fs.existsSync(path.join(gdir, 'scene.html')) ? 'scene.html' : 'scene.mjs';
    Object.assign(o, { kind: sc.kind || 'graphic', layer: sc.layer, file: P.rel(previewOnly ? preview : master), scene: P.rel(path.join(gdir, sceneEntry)), rendered: previewOnly ? sc.previewRendered ?? sc.duration : sc.rendered, dur: f.dur ? num(f.dur, 'dur') : sc.duration, label: f.label || sc.label || o.label });
    if (preview) o.preview = P.rel(preview);
    if (previewOnly) o.previewOnly = true; else delete o.previewOnly;
    if (sc.minDur) o.minDur = sc.minDur; else delete o.minDur;
  } else if (fs.existsSync(path.join(sdir, 'screen.json'))) {
    const framed = path.join(sdir, 'framed.mp4'), rec = path.join(sdir, 'recording.mp4');
    const file = fs.existsSync(framed) ? framed : rec;
    const pr = await probe(file);
    Object.assign(o, { kind: 'screen', layer: 'full', file: P.rel(file), dur: f.dur ? num(f.dur, 'dur') : round3(pr.duration - (Number(f.trim) || 0)), label: f.label || o.label || readJSON(path.join(sdir, 'screen.json')).url || id });
  } else {
    if (!f.file && !prev) throw new UserError(`nothing called ${id} in graphics/ or screens/: pass --file <path> --kind broll|image`);
    const file = f.file ? path.resolve(String(f.file)) : P.abs(prev.file);
    const pr = await probe(file);
    const kind = f.kind || prev?.kind || (pr.image ? 'image' : f.sync != null && f.sync !== 'false' ? 'screen' : 'broll');
    if (!KINDS.includes(kind)) throw new UserError(`--kind must be one of ${KINDS.join(', ')}`);
    Object.assign(o, { kind, layer: f.layer || prev?.layer || 'full', file: P.rel(file), dur: f.dur ? num(f.dur, 'dur') : prev?.dur ?? 3, label: f.label || prev?.label || path.basename(file) });
    if (kind === 'broll') used = file;
  }
  if (f.layer) o.layer = f.layer;
  if (f.trim != null) o.trim = num(f.trim, 'trim');
  if (f.speed != null) {
    if (String(f.speed).toLowerCase() === 'auto') {
      const pf = o.file ? await probe(P.abs(o.file)).catch(() => null) : null;
      const clipFps = pf?.video?.fps || 0;
      const tlFps = edit.fps || 30;
      if (clipFps > tlFps * 1.25) {
        let sp = Math.max(0.25, Math.min(1, tlFps / clipFps));
        for (const clean of [0.25, 0.5, 0.75]) if (Math.abs(sp - clean) < 0.025) sp = clean;
        o.speed = round3(sp);
      } else {
        delete o.speed;
      }
    } else {
      const sp = num(f.speed, 'speed');
      if (sp === 1) delete o.speed; else o.speed = sp;
    }
  }
  if (f.fade != null) { o.fadeIn = num(f.fade, 'fade'); o.fadeOut = num(f.fade, 'fade'); }
  if (f['fade-in'] != null) o.fadeIn = num(f['fade-in'], 'fade-in');
  if (f['fade-out'] != null) o.fadeOut = num(f['fade-out'], 'fade-out');
  if (f.fit) o.fit = f.fit;
  if (f.motion) o.motion = f.motion === 'none' ? undefined : f.motion;
  if (f.volume != null) o.volume = num(f.volume, 'volume');
  if (f.note) o.note = String(f.note);
  if (f.focus) o.focus = String(f.focus).split(',').map(Number);
  if (f.sync != null && f.sync !== 'false') {
    const file = P.abs(o.file);
    const srcs = f.sync === true ? Object.keys(edit.sources) : [String(f.sync)];
    let best = null;
    for (const src of srcs) {
      if (!edit.sources[src]) throw new UserError(`--sync: no source ${src}`);
      const r = await syncFile(P, edit, file, src);
      if (isGood(r) && (!best || r.confidence > best.confidence)) best = r;
    }
    if (f['sync-start'] != null) best = { src: srcs[0], start: num(f['sync-start'], 'sync-start') };
    if (!best) throw new UserError(`${path.basename(file)} doesn't line up with the A-roll by sound (cdedit sync "${o.file}" shows why). Place it unsynced, or pass --sync-start <source seconds> if you know where it starts`);
    o.sync = { src: best.src, start: best.start, duration: round3((await probe(file)).duration) };
    delete o.trim;
    if (!f.kind && !prev?.kind) o.kind = 'screen';
  } else if (f.sync === 'false') delete o.sync;
  if (f.style) {
    if (!OVERLAY_STYLES.includes(f.style)) throw new UserError(`--style must be ${OVERLAY_STYLES.join(' or ')}`);
    o.style = f.style === 'full' ? undefined : f.style;
  }
  if (f['pip-pos']) {
    if (!PIP_POSITIONS.includes(f['pip-pos'])) throw new UserError(`--pip-pos must be ${PIP_POSITIONS.join(', ')}`);
    o.pipPos = f['pip-pos'] === 'bottom-right' ? undefined : f['pip-pos'];
  }
  if (f['pip-shape']) {
    if (!PIP_SHAPES.includes(f['pip-shape'])) throw new UserError(`--pip-shape must be ${PIP_SHAPES.join(' or ')}`);
    o.pipShape = f['pip-shape'] === 'circle' ? undefined : f['pip-shape'];
  }
  if (f['pip-size'] != null) o.pipSize = num(f['pip-size'], 'pip-size');
  if (o.sync && !f.label && !prev?.label) o.label = path.basename(o.file).replace(/\.[^.]+$/, '');
  edit.overlays = (edit.overlays || []).filter((x) => x.id !== id).concat(o);
  return { id, used };
}

/** Puts the edges of just-placed full-frame overlays on nearby cuts and edges, within what their files allow. */
async function snapPlaced(P, edit, ids) {
  const maxDur = {};
  const full = edit.overlays.filter((o) => ids.includes(o.id) && o.layer === 'full');
  for (const o of full) {
    if (!o.file || o.scene || o.sync) continue;
    const pf = await probe(P.abs(o.file)).catch(() => null);
    if (pf && !pf.image) maxDur[o.id] = pf.duration;
  }
  return full.length ? fixSlivers(edit, { only: full.map((o) => o.id), maxDur, grow: true }) : [];
}
const describePlaced = (edit, o) => `placed ${o.id} (${o.kind}, ${o.layer}${o.speed && o.speed !== 1 ? `, ${o.speed}×` : ''}) at ${tc(srcToOut(layout(edit), o.at).t)} for ${o.dur}s`;

/** Adds (or moves) a zoom, not snapped or checked yet. Returns its id. */
async function applyZoom(P, edit, wanted, f) {
  const id = wanted || freeId(edit, 'z');
  const at = await resolveAt(P, edit, f);
  guardMove((edit.zooms || []).find((x) => x.id === id), at, 'zoom', f);
  const z = { id, at, dur: num(f.dur ?? 2.5, 'dur'), to: num(f.to ?? 1.15, 'to'), style: f.style || 'push' };
  if (f.focus) z.focus = String(f.focus).split(',').map(Number);
  if (f.note) z.note = String(f.note);
  edit.zooms = (edit.zooms || []).filter((x) => x.id !== id).concat(z);
  if (editStyle(P) === 'standard') {
    const zooms = resolveZooms(edit), added = zooms.find(z => z.id === id);
    const near = added && zooms.find(z => z.id !== id && Math.abs(z.start - added.start) < 45);
    if (near) throw new UserError('Standard leaves 45 seconds between zooms. Skip this one or move it away from ' + near.id);
  }
  return id;
}
const describeZoom = (edit, z) => `zoom ${z.id} at ${tc(srcToOut(layout(edit), z.at).t)} for ${z.dur}s to ${z.to}`;

/** Targeted cuts: action split { at }, remove { id } or { from, to }, trim { id, in, out }. Returns what it did. */
function applyClip(edit, action, id, f) {
  const t = (v, name) => { if (v == null || v === true) throw new UserError(`--${name} is needed`); return parseTime(v); };
  let msg;
  if (action === 'split') { const made = splitClip(edit, t(f.at, 'at')); if (!made) throw new UserError('no clip to split there (too close to a cut?)'); msg = `split: new clip ${made}`; }
  else if (action === 'remove') {
    if (id) { if (!removeClip(edit, id)) throw new UserError(`no clip ${id}`); msg = `removed clip ${id}`; }
    else { if (!removeRange(edit, t(f.from, 'from'), t(f.to, 'to'))) throw new UserError('nothing removed (empty range, or it would remove everything)'); msg = `removed out ${f.from}–${f.to}`; }
  } else if (action === 'trim') {
    if (!id || !edit.clips.find((c) => c.id === id)) throw new UserError('usage: cdedit clip trim <clip id> [--in S] [--out S]  (source seconds)');
    trimClip(edit, id, { in: f.in != null ? num(f.in, 'in') : undefined, out: f.out != null ? num(f.out, 'out') : undefined });
    msg = `trimmed ${id}`;
  } else throw new UserError('usage: cdedit clip split --at OUT | remove <id> | remove --from OUT --to OUT | trim <id> --in S --out S');
  return msg;
}

/** Settings: [[dotted key, value], ...]. Returns the house-style overrides it recorded. */
function applySet(edit, entries, f) {
  const wantOverride = !!f.override;
  const reason = typeof f.reason === 'string' ? f.reason.trim() : '';
  const recorded = [];
  for (const [k, v] of entries) {
    if (/^(clips|overlays|zooms|sounds|sources|version|rev|houseStyle|styleOverrides)$/.test(k)) {
      throw new UserError(`set doesn't replace ${k} wholesale; use the specific commands`);
    }
    if (isStylePath(k)) {
      const house = houseValueForPath(k);
      if (house === undefined) {
        throw new UserError(`${k} is part of the locked house style: set a specific leaf setting (e.g. grade.look, grade.strength, audio.preset, audio.lufs, audio.truePeak, sources.<id>.correct.exposure|temp|tint, overlays.<id>.correct.exposure|temp|tint)`);
      }
      const valErr = validateStyleValue(k, v);
      if (valErr) throw new UserError(valErr);
      const same = typeof v === 'number' && typeof house === 'number' ? Math.abs(v - house) < 1e-6 : v === house;
      if (!same) {
        if (!wantOverride || reason.length < 3) {
          throw new UserError(`${k} is locked to the house style (${JSON.stringify(house)}). Only change it when the user explicitly asks: pass --override --reason "<why>" (this records the deviation in edit.json and surfaces it in the app)`);
        }
      }
      // Apply to overlays by overlay id when path is overlays.<id>.correct.<field>
      const om = k.match(/^overlays\.([^.]+)\.correct\.(exposure|temp|tint)$/);
      if (om) {
        const ov = (edit.overlays || []).find((x) => x.id === om[1]);
        if (!ov) throw new UserError(`no overlay "${om[1]}"`);
        if (!ov.correct) ov.correct = {};
        ov.correct[om[2]] = v;
      } else {
        const sm = k.match(/^sources\.([^.]+)\.correct\.(exposure|temp|tint)$/);
        if (sm && !edit.sources?.[sm[1]]) throw new UserError(`no source "${sm[1]}"`);
        setPath(edit, k, v);
      }
      const rec = recordStyleOverride(edit, k, v, reason);
      if (rec.overridden) recorded.push(`${k}=${JSON.stringify(v)} (${reason})`);
    } else {
      setPath(edit, k, v);
    }
  }
  return recorded;
}

// What each `cdedit batch` operation takes besides op/id/action/values: the same names as the command's flags
// (camelCase works too).
const OP_FLAGS = {
  place: 'at say say-end nth move no-snap file kind dur layer trim speed label fade fade-in fade-out fit motion volume note focus sync sync-start style pip-pos pip-shape pip-size',
  zoom: 'at say say-end nth move no-snap dur to style focus note',
  remove: '',
  clip: 'at from to in out',
  set: 'override reason',
  sound: SOUND_FLAGS,
  captions: `at text start end dur words ${CAPTION_LOOK_FLAGS}`,
};
/** One batch operation, checked: { op, id, f } with f shaped like the command's flags. */
function readOp(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new UserError('every operation must be an object like { "op": "zoom", ... }');
  const { op, id, action, values, ...rest } = item;
  if (!Object.hasOwn(OP_FLAGS, op)) throw new UserError(`op must be one of ${Object.keys(OP_FLAGS).join(', ')}`);
  if (id != null && typeof id !== 'string') throw new UserError('id must be a string');
  if (op === 'set' && (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length)) throw new UserError('set needs "values": { "key": value }');
  const known = OP_FLAGS[op].split(' '), f = {};
  for (const [key, v] of Object.entries(rest)) {
    const k = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    if (!known.includes(k)) throw new UserError(`${op} doesn't take "${key}"${known[0] ? ` (it takes ${known.join(', ')})` : ''}`);
    if (v === false && k === 'sync') f.sync = 'false';
    else if (v === false && op === 'sound' && ['loop', 'duck', 'to-end'].includes(k)) f[k] = 'false';
    else if (v != null && v !== false) f[k] = v;
  }
  if (item.upper === false) f.upper = false;
  if (f.at && typeof f.at === 'object') f.at = `${f.at.src}@${f.at.t}`;
  return { op, id, f };
}

// ---- graphics -------------------------------------------------------------------------------------------

/** A graphic as it stands on the timeline: its overlay, the changes made to it there, and what's around it. */
function graphicOnTimeline(P, edit, id) {
  // Changes made in the editor live on the placed overlay: props over scene.json's, position, animation.
  const placed = (edit?.overlays || []).find((x) => x.id === id && x.scene);
  const changes = (cfg) => ({ props: placed?.props ? { ...(cfg.props || {}), ...placed.props } : cfg.props || {}, element: placed && (placed.transform || placed.anim) ? { transform: placed.transform, anim: placed.anim } : null });
  const spatial = edit ? sceneContext(edit, placed || { layer: 'over', at: { src: Object.keys(edit.sources || {})[0], t: 0 } }) : { face: null, pipRect: null };
  const backdropFor = async (cfg) => {
    const layer = placed?.layer || cfg.layer || 'full';
    if (layer !== 'over' || !edit?.clips?.length) return null;
    const lay = layout(edit);
    const outT = placed ? srcToOut(lay, placed.at).t + Math.min(1, (placed.dur || 2) * 0.4) : Math.min(lay.duration * 0.25, 5);
    const f = path.join(P.work, `backdrop-${id}.png`);
    try {
      const bare = { ...edit, overlays: (edit.overlays || []).filter((o) => o.layer === 'full' && o.id !== id) };
      await renderFrame(P, bare, outT, f, { width: 1280 });
      return f;
    } catch { return null; }
  };
  return { placed, changes, spatial, backdropFor };
}

/** Renders scenes, results in order (settled): together when the renderer can, else one after another. */
async function renderScenes(jobs) {
  if (jobs.length > 1 && typeof sceneRender.renderScenesBatch === 'function') return sceneRender.renderScenesBatch(jobs, { concurrency: 4, settle: true });
  const out = [];
  for (const j of jobs) {
    try { out.push({ ok: true, id: j.id, info: await sceneRender.renderScene(j.dir, j.options) }); }
    catch (error) { out.push({ ok: false, id: j.id, error }); }
  }
  return out;
}

/**
 * Renders graphics (`previewOnly`: just the small preview) and records them on the timeline if they're placed.
 * `force(id)`: keep the render even if QA finds errors. `publish`: offer reusable designs to the Motion Gallery.
 */
async function renderGraphics(P, ids, { previewOnly = false, dur, force = () => false, publish = false } = {}) {
  const edit = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
  const kit = kitForEdit(edit), brandKey = kit.theme?.key || '';
  // Check every graphic before writing or rendering any of them.
  const plans = ids.map((id) => {
    const dir = path.join(P.graphics, id), on = graphicOnTimeline(P, edit, id), { placed } = on;
    if (!['scene.mjs', 'scene.html'].some((f) => fs.existsSync(path.join(dir, f)))) throw new UserError(`no graphic ${id} (cdedit graphic new ${id})`);
    const cfg = readJSON(path.join(dir, 'scene.json'), {}), ch = on.changes(cfg);
    if (placed && !dur) cfg.duration = placed.dur;
    cfg.minDur = minDuration(dir, ch.props) ?? undefined;
    if (dur) {
      if (cfg.minDur && dur < cfg.minDur - 0.02) throw new UserError(`${id} can't be ${dur}s: its last beat needs ${cfg.minDur}s (move the beats earlier in props to make it shorter)`);
      cfg.duration = dur;
    }
    if (cfg.minDur && cfg.duration < cfg.minDur - 0.02) throw new UserError(`${id} is ${cfg.duration}s but its last beat needs ${cfg.minDur}s: lengthen it (--dur) or move the beats earlier`);
    return { id, dir, on, placed, cfg, ch, madeFrom: placed ? renderKey({ ...placed, dur: cfg.duration }) : null };
  });
  const jobs = [];
  for (const { id, dir, on, cfg, ch } of plans) {
    writeJSON(path.join(dir, 'scene.json'), cfg);
    log(`rendering ${id} (${cfg.duration}s, ${cfg.layer}${previewOnly ? ', preview' : ''})`);
    const backdropPng = await on.backdropFor(cfg);
    jobs.push({ id, dir, options: { kit, id, width: edit?.width || 3840, height: edit?.height || 2160, fps: edit?.fps || 30, quick: previewOnly, previewOnly, force: force(id), ...ch, ...on.spatial, backdropPng } });
  }
  const settled = await renderScenes(jobs);
  const infos = [];
  const errors = [];
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i];
    if (!r.ok) { errors.push({ id: ids[i], error: r.error }); continue; }
    const info = { ...r.info, id: ids[i] };
    if (info.qa?.errors?.length && !force(info.id)) {
      errors.push({ id: info.id, error: new UserError(`graphic ${info.id} failed QA (inspect ${path.join(P.graphics, info.id, 'sheet.jpg')}):\n- ${info.qa.errors.join('\n- ')}`) });
    } else {
      infos.push(info);
    }
  }
  const good = infos;
  for (const info of good) {
    const { dir, cfg } = plans[ids.indexOf(info.id)];
    if (!publish || !(cfg.libraryId || (!cfg.template && process.env.CDEDIT_AGENT))) continue;
    try {
      info.libraryId = publishDesign(dir, cfg, info);
      if (info.libraryId) log('Saved to Motion Gallery as ' + info.libraryId);
    } catch (e) { info.qa.warnings.push('Gallery save skipped: ' + e.message); }
  }
  // Keep the timeline in step with what's placed. Re-read it: the app may have changed it while this rendered.
  const fresh = fs.existsSync(P.timeline) ? trackEdit(readJSON(P.timeline)) : null;
  let changed = false;
  for (const info of good) {
    const o = (fresh?.overlays || []).find((x) => x.id === info.id);
    if (!o) continue;
    const { placed, cfg, madeFrom } = plans[ids.indexOf(info.id)];
    o.preview = P.rel(info.preview);
    if (previewOnly) {
      const master = o.file && !/(?:^|\/)preview\./.test(o.file) && fs.existsSync(P.abs(o.file));
      if (!master) o.file = o.preview;
      o.previewOnly = true;
    } else {
      o.file = P.rel(info.file);
      delete o.previewOnly;
    }
    o.rendered = info.duration;
    // A renderer without preview-only mode reports the last full render's time.
    o.renderedAt = (previewOnly && !info.previewOnly ? null : info.renderedAt) || new Date().toISOString();
    o.layer = info.layer;
    if (cfg.minDur) o.minDur = cfg.minDur; else delete o.minDur;
    // Background renders must not undo a newer drag/trim made while encoding.
    if (dur && placed && o.dur === placed.dur) o.dur = info.duration;
    if (madeFrom) { // still stale if the app changed it meanwhile
      o.renderKey = madeFrom;
      if (!previewOnly) o.masterRenderKey = madeFrom;
    }
    if (brandKey) o.brandKey = brandKey; else delete o.brandKey;
    if (!previewOnly) { if (brandKey) o.masterBrandKey = brandKey; else delete o.masterBrandKey; }
    changed = true;
  }
  if (changed) saveEdit(P, fresh);
  if (errors.length) {
    const Kind = errors.every((e) => e.error instanceof UserError) ? UserError : Error;
    throw new Kind(errors.map((e) => `${e.id}: ${e.error.message}`).join('\n'), { cause: errors[0].error });
  }
  return infos;
}

/** What the project's brand draws like, for telling which graphics were made in another one. */
const brandKeyOf = (edit) => kitForEdit(edit).theme?.key || '';

/** Makes the export-size masters the timeline still needs. Returns the timeline to export. */
async function renderMasters(P, edit) {
  const due = (e) => (e.overlays || []).filter((o) => o.scene && (needsMasterRender(o, brandKeyOf(e)) || !fs.existsSync(P.abs(o.file))));
  const todo = due(edit);
  if (!todo.length) return edit;
  const message = `Rendering ${todo.length} graphic${todo.length > 1 ? 's' : ''} at full size: ${todo.map((o) => o.id).join(', ')}`;
  if (flags.progress === 'json') console.log(JSON.stringify({ phase: 'graphics', message })); else log(message);
  // What's previewed already passed QA (or was kept on purpose): don't fail the export over it.
  const seen = new Set(todo.filter((o) => !needsRender(o, brandKeyOf(edit))).map((o) => o.id));
  await renderGraphics(P, todo.map((o) => o.id), { force: (id) => seen.has(id) });
  const fresh = loadEdit(P), left = due(fresh);
  if (left.length) throw new UserError(`changed while rendering: ${left.map((o) => o.id).join(', ')}. Export again.`);
  return fresh;
}

// ---- commands -------------------------------------------------------------------------------------------

/** What lib/sound/commands.mjs needs from here. */
const soundTools = {
  out, log, loadEdit, saveEdit,
  project: () => requireProject(projectDir()),
  projectOrNull: () => { try { return requireProject(projectDir()); } catch { return null; } },
  hasEdit: (P) => fs.existsSync(P.timeline),
  at: (P, edit) => ({ resolveAt: (f) => resolveAt(P, edit, f) }),
  /** Saves unless the change broke something that was fine before. */
  finish(P, edit, ids) {
    const before = new Set(check(readJSON(P.timeline)).errors), bad = check(edit).errors.filter((e) => !before.has(e) || ids.some((id) => e.includes(`sound ${id}:`)));
    if (bad.length) throw new UserError(`that would make edit.json invalid, so nothing was changed:\n- ${bad.join('\n- ')}`);
    saveEdit(P, edit);
  },
  notes: (edit, ids) => check(edit).warnings.filter((w) => /sound|effect|music/.test(w) && (ids.some((id) => new RegExp(`(^|[^\\w-])${id}(?![\\w-])`).test(w)) || /effects in the/.test(w))).map((w) => `  ⚠ ${w}`),
  picture: soundPicture,
  async preview(P, edit) {
    const T = flags.at != null || flags.say ? srcToOut(layout(edit), await resolveAt(P, edit, flags)).t : 0;
    const r = await previewSounds(P, edit, { from: T, dur: flags.dur ? num(flags.dur, 'dur') : 12 });
    out(r.text, r.data);
  },
};

const commands = {
  async help() {
    out(`cdedit: Content Desk's video editing toolkit (workflow: ${path.join(EDITOR_ROOT, '../agents/content-desk-edit/SKILL.md')})

Project (all take --project <folder>; default: current folder)
  init [--source FILE ...] [--title T] [--fresh]   timeline from the project's takes (Recordings/TAKE_*)
  brief                                            the instructions for this edit
  assets [--no-sync]                               what's in the project folder for this video (screen recordings
                                                   synced to the A-roll by sound, images, footage) + contact sheets
  sync FILE [--src A1] [--force]                   where a recording made alongside the A-roll starts in it
  face [--force]                                   find the speaker's face (zooms and the pip circle aim at it)
  transcribe [--force] [--language en|pl]          word-level transcripts (Record step's, else Whisper)
  analyze [--force]                                phrases + bad-take flags -> Edit/cuts.md
  cut apply [--plan FILE]                          cut-plan.json -> clips in edit.json (refused once cuts were
                                                   changed by hand: use clip ... then)
  clip split --at OUT | remove ID | remove --from OUT --to OUT | trim ID [--in S] [--out S]
                                                   targeted cuts that keep the person's own
  script [--words] [--from T] [--to T]             the cut transcript on the OUTPUT clock (for placing things)
  find "words"                                     where words are said (source and output time)
  timeline                                         everything on the timeline, readable
  at OUT_TIME                                      one moment: source time, words said, what's on screen, free room
  check                                            validate edit.json (files, overlaps, house rules)
  style [show|reset]                               show house style & deviations, or reset look/sound to house style
  captions [show|on|off] [--style ${CAPTION_STYLES.join('|')}] [--position bottom|middle|top|0.06..0.94]
           [--size 0.5..2] [--words N] [--upper|--no-upper] [--color #…] [--accent #…]   ("auto" = the style's own)
                                                   burned-in captions, word by word (off by default: only when asked)
  captions list [--from T] [--to T]                every caption with its id, to proofread
  captions set ID|TIME --text "…" [--start T] [--end T] [--style …]    change one
  captions add TIME --text "…" [--dur S] | split ID|TIME [--at T] | merge ID|TIME (with the next)
           | hide ID|TIME | reset ID|TIME|all      changed captions stay on their words through every recut
  captions fix "misheard"="Right" ...              correct a word wherever it's said (empty: undo it)
  captions srt [--out F]                           a subtitle file next to the exports
  shorts [list] | add --from T --to T --title "…"   a vertical short from a part of the finished video (Shorts/<slug>/)
  shorts propose --file F | moments                moments worth a short, for the person to pick from
  shorts frame --x 0..1|auto [--clip ID]           in a short: where its frame sits across the recording
  set key=value ... [--override --reason "..."]    change settings (house-style look/sound keys require --override --reason)
  status --phase ID --message "..." [--skip a,b]   report progress to the app (phases: ${PHASES.map(([id]) => id).join(', ')})

Placing
  place [ID] --at A1@83.2|out@45|--say "words" [--dur S] [--kind K] [--file F] [--layer full|over]
           [--trim S] [--speed 0.5|auto|0.25..4] [--label L] [--fade S] [--fit cover|contain] [--motion push]
           [--volume 0..1] [--note "why"] [--sync [A1]] [--style full|pip]
           [--pip-pos bottom-right|bottom-left|top-right|top-left] [--pip-shape circle|rounded] [--pip-size 0.16..0.42]
                                                --speed 0.5 plays 60 fps B-roll natively at 30 fps (slow-mo);
                                                --speed auto matches high-fps clip to timeline fps (60->30 = 0.5);
                                                synced recording follows the A-roll through cuts;
                                                pip = the speaker's A-roll overlaid on top
  zoom [ID] --at ... --dur S --to 1.15 [--focus 0.5,0.4] [--style push|punch]
           no ID: a new one with a free id. An ID that's already placed elsewhere needs --move (place too)
  remove ID
  batch --ops JSON                                  several changes in one go (all or nothing; JSON on stdin works too):
           [{"op":"place","id":"g1","at":"A1@12"}, {"op":"zoom","at":"out@40","dur":3,"to":1.15},
            {"op":"remove","id":"b2"}, {"op":"sound","action":"add","sound":"pop-soft","on":"g1","offset":0.4}, {"op":"clip","action":"remove|split|trim",...}, {"op":"set","values":{...}},
            {"op":"captions","action":"set","id":"k1","text":"…"}, {"op":"captions","action":"fix","words":{"misheard":"Right"}}]
           (same names as the commands' flags)

Graphics (brand scenes, rendered with the motion kit)
  graphic templates                                 indexed templates and props
  graphic plan --beats JSON                         rank an ordered set of {at, query} beats
  graphic search "intent" [--category C] [--layer L] ranked for this timeline
  graphic new ID [--template NAME|--html] [--save library-name] [--props JSON] [--dur S] [--label L]
  graphic still ID [--t S] [--out F]                one frame (PNG, composited over A-roll for "over" when placed)
  graphic copy FROM TO                              a new graphic with FROM's scene and props
  graphic render ID ... [--all-stale] [--preview|--full] [--dur S] [--force]
                                                    preview + poster.jpg + beat-aware sheet.jpg + pixel QA, and the
                                                    full-size master (--full; agents get previews by default, and
                                                    the final export makes the masters it needs)

Music and effects (cdedit sound help: all of it; gain is dB against the voice)
  sound list ["words"] [--kind music|sfx]           the library
  sound add ID|FILE --at T|--say "words"|--on OVERLAY [--offset S] [--gain dB]    put one on the timeline
  sound auto [ID ...]                               fitting effects on the graphics' own beats
  sound show | move | set | remove | attach | detach    what's there, and changing it
  sound preview [--at T] [--dur S]                  how far under the voice it all is (numbers + picture)
  sound new | make | import | save                  compose one, bring a file in, keep one for other videos

B-roll library
  broll scan [--limit N]        index new clips (contact sheets); lists the ones still to describe
  broll describe ID --text "..." [--tags a,b] [--good 2-9,12-20]
  broll search "query" [--limit N] [--portrait]
  broll list

Screen recordings
  screen windows                                             list shareable macOS windows & displays (ScreenCaptureKit)
  screen inspect --app NAME|--window ID|--url URL            inspect UI off-camera (AX coords / web CSS selectors)
  screen record ID --actions JSON|@file [--fps 30] [--blur-text a,b] [--blur-selector s] [--no-auto-blur]
                                                             scripted browser session + live DOM auto-blur
  screen native ID [--app NAME|--window ID|--display 0] [--actions JSON|@file] [--seconds 8] [--fps 60] [--blur-text a,b] [--no-auto-blur] [--no-trim-pauses] [--show-cursor]
                                                             native ScreenCaptureKit 60fps Retina + 120Hz performer, pause trim & OCR blur
  screen blur ID [--file PATH] [--blur-text a,b]             scan a recording with Apple Vision OCR for sensitive regions
  screen frame ID [--file PATH] [--preview] [--fps N] [--blur-text a,b] [--blur-boxes JSON] [--no-auto-blur] [--trim-pauses] [--no-auto-zoom] [--zoom-scale 1.4] [--no-cursor]
                                                             10-bit 4:4:4 brand block + blur masks, spring cursor & auto-zoom
                                                             (--preview: 1920x1080 at 30fps, for iterating)

Look, check, export
  frame --t OUT_SECONDS [--out F] [--width 1280]   one frame of the final picture (PNG)
  review [--strips] [--verify] [--model <id>]      full acoustic + continuity + visual QA report (+ transition strips)
  eval reference FILE [--force]                     what a finished manual edit of these takes kept (its audio
                                                   matched back onto the sources) -> Edit/eval/reference.json
  eval score [--plan FILE | --edit FILE]            this cut (or a cut plan, or another edit.json) vs the reference,
                                                   word by word -> Edit/eval/score.md
  proxy                                             previews for the app's editor
  flat --clips JSON --fps N                         the cut as one preview file, for the app's player (cached per clip)
  strip [--force]                                   filmstrip + waveform of each source (the editor's A-roll track)
  render [--draft] [--from T --to T] [--codec hevc|h264|prores] [--out F]
  publish get | save --data JSON | draft [--agent A]  titles, thumbnails, description and timestamps (Publish/)
  finish --summary "..." [--no-changes]             check + previews + hand over to the app (--no-changes: only an
                                                   answer, the timeline wasn't touched)
  ${BRAND_HELP.split('\n').join('\n  ')}
  settings [--brand-kit DIR] [--broll DIR]          per-Mac settings
  doctor                                            check the tools are installed`);
  },

  async doctor() {
    const s = loadSettings(), kit = brandKit(s);
    const rows = [
      ['ffmpeg', which('ffmpeg')], ['ffprobe', which('ffprobe')], ['mlx_whisper', which('mlx_whisper')], ['uvx (fonts)', which('uvx')],
      ['brand kit', Object.values(kit.fonts).every(file => fs.existsSync(file)) ? kit.root : null], ['B-roll library', s.brollLibrary.length ? s.brollLibrary.filter((l) => fs.existsSync(l)).join(', ') || null : 'optional, unset'],
    ];
    let chrome = null;
    try {
      const { chromium } = await import('playwright');
      const cached = cachedBrowsers();
      chrome = fs.existsSync(chromium.executablePath()) ? 'playwright chromium' : (cached[0] ? `cached chromium (${path.basename(path.dirname(path.dirname(cached[0])))})` : (fs.existsSync('/Applications/Google Chrome.app') ? 'Google Chrome' : null));
    } catch { chrome = null; }
    rows.push(['browser (screen recordings)', chrome]);
    out(rows.map(([k, v]) => `${v ? '✓' : '✗'} ${k}${v ? `: ${v}` : ''}`).join('\n'), Object.fromEntries(rows));
  },

  async brand() { await brandCommand({ sub, pos, flags, out, log }); },

  async settings() {
    const patch = {};
    if (flags['brand-kit']) patch.brandKit = path.resolve(flags['brand-kit']);
    if (flags.broll) patch.brollLibrary = [].concat(flags.broll).map((p) => path.resolve(p));
    const s = Object.keys(patch).length ? saveSettings(patch) : loadSettings();
    out(JSON.stringify(s, null, 2), s);
  },

  async init() {
    const P = requireProject(projectDir());
    if (isShort(P)) throw new UserError('This is a short: it is cut from its video, not from takes. Change its clips (cdedit clip), or make another with cdedit shorts add in the video.');
    let files = flags.source ? [].concat(flags.source).map((f) => path.resolve(f)) : [];
    if (!files.length && fs.existsSync(P.recordings)) {
      for (const d of fs.readdirSync(P.recordings).sort()) {
        if (!d.startsWith('TAKE_')) continue;
        const f = path.join(P.recordings, d, `${d}.mov`);
        if (fs.existsSync(f)) files.push(f);
      }
    }
    if (!files.length) throw new UserError(`No takes in ${P.recordings} (record some in the Record step, or pass --source <file>)`);
    for (const d of ['transcripts', 'analysis', 'graphics', 'screens', 'proxies', 'luts', 'work']) fs.mkdirSync(path.join(P.edit, d), { recursive: true });
    const original = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
    const existing = flags.fresh ? null : original;
    const edit = trackEdit(existing || emptyEdit(), original);
    const byPath = new Map(Object.entries(edit.sources).map(([k, s]) => [P.abs(s.path), k]));
    let n = Object.keys(edit.sources).length;
    for (const f of files) {
      if (byPath.has(f)) continue;
      const pr = await probe(f);
      if (!pr.video || !pr.audio) throw new UserError(`${f} needs both picture and sound`);
      const id = `A${++n}`;
      edit.sources[id] = { path: P.rel(f), duration: round3(pr.duration), fps: round3(pr.video.fps), width: pr.video.width, height: pr.video.height, transfer: pr.video.transfer };
      log(`finding the face in ${id}`);
      const face = await findFace(f, pr.duration, P.work).catch(() => null);
      if (face) edit.sources[id].face = face;
      byPath.set(f, id);
    }
    const first = Object.values(edit.sources)[0];
    if (!existing) {
      edit.fps = first.fps; edit.width = first.width; edit.height = first.height;
      Object.assign(edit, defaultStyleFields());
      // The brand picked for this video in the brief, else the one set for new videos. Without either (or with this
      // Mac's own kit) nothing is written down, as before.
      const picked = briefBrand(P) || defaultBrand();
      if (picked !== 'kit' && (picked !== 'house' || path.resolve(loadSettings().brandKit) !== path.resolve(brandKit(loadSettings(), 'house').root))) edit.brand = picked;
    }
    claimSourceIds(P, edit.sources);
    if (flags.title) edit.title = String(flags.title);
    if (!edit.title) {
      const vmd = path.join(P.root, 'Video.md');
      const m = fs.existsSync(vmd) && fs.readFileSync(vmd, 'utf8').match(/^#\s+(.+)$/m);
      edit.title = m ? m[1].trim() : P.title;
    }
    saveEdit(P, edit);
    const lines = Object.entries(edit.sources).map(([k, s]) => `  ${k}  ${s.path}  ${tc(s.duration, false)}  ${s.width}x${s.height} @ ${s.fps}${s.transfer && s.transfer !== 'bt709' ? ` (${s.transfer})` : ''}${s.face ? `  face at ${s.face.x},${s.face.y}` : '  (no face found: zooms aim at the middle)'}`);
    out(`edit.json: ${P.timeline}\n"${edit.title}", ${edit.width}x${edit.height} @ ${edit.fps} fps\nsources:\n${lines.join('\n')}`, edit);
  },

  async face() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const rows = [];
    for (const [k, src] of Object.entries(edit.sources)) {
      if (src.face && !flags.force) { rows.push(`${k}: face at ${src.face.x},${src.face.y} (height ${src.face.h})`); continue; }
      const face = await findFace(P.abs(src.path), src.duration, P.work);
      if (face) src.face = face; else delete src.face;
      rows.push(face ? `${k}: face at ${face.x},${face.y} (height ${face.h})` : `${k}: no face found`);
    }
    saveEdit(P, edit);
    out(rows.join('\n') + '\nZooms, punch-ins and the pip circle aim here unless they have their own --focus.');
  },

  async brief() {
    const P = requireProject(projectDir());
    const s = loadSettings();
    const kit = brandKit(s, fs.existsSync(P.timeline) ? readJSON(P.timeline).brand : briefBrand(P) || defaultBrand());
    const text = fs.existsSync(P.brief) ? fs.readFileSync(P.brief, 'utf8') : '(no brief: edit with the defaults)';
    out(`${text}\n\n---\nDefaults on this Mac: ${JSON.stringify(s.defaults)}\nBrand kit: ${kit.root}\nB-roll library: ${s.brollLibrary.join(', ')}`, { brief: text, settings: s });
  },

  async assets() {
    const P = requireProject(projectDir());
    const edit = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
    const list = await inventory(P, edit, { log, doSync: !flags['no-sync'] });
    const lay = edit?.clips?.length ? layout(edit) : null;
    const rows = [];
    for (const a of list) {
      const dims = a.width ? ` ${a.width}x${a.height}` : '';
      let line = `${a.type.padEnd(8)} ${a.rel}${a.duration ? `  ${tc(a.duration, false)}` : ''}${dims}${a.fps ? ` ${a.fps}fps` : ''}`;
      if (a.type === 'screen' || a.type === 'footage') {
        if (a.sync) {
          line += `\n         synced to ${a.sync.src}: starts at ${a.sync.src}@${a.sync.start} (${a.sync.method}, r=${a.sync.confidence})`;
          if (lay) {
            const ps = syncPieces({ start: 0, end: lay.duration, sync: a.sync }, lay);
            const kept = ps.reduce((x, p) => x + p.end - p.start, 0);
            line += ps.length ? `\n         in the cut: out ${tc(ps[0].start, false)}–${tc(ps[ps.length - 1].end, false)} (${tc(kept, false)} of it kept)` : '\n         in the cut: nothing (that part of the A-roll was cut)';
          }
          line += `\n         place: cdedit place <id> --file "${a.rel}" --sync --style pip|full --at out@<t> --dur <s>`;
        } else line += `\n         not synced (recorded separately${a.sound ? '' : ', no sound'}): place it like B-roll, --trim to the part you need`;
        if (!flags['no-sheets']) { a.sheet = await assetSheet(P, edit, a); line += `\n         sheet: ${a.sheet}`; }
      }
      rows.push(line);
    }
    out(rows.length ? `In the project folder (everything here is meant for this video):\n${rows.join('\n')}` : 'Nothing in the project folder besides the takes.', list);
  },

  async sync() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const f = pos[1] ? path.resolve(pos[1]) : null;
    if (!f || !fs.existsSync(f)) throw new UserError('usage: cdedit sync <file> [--src A1]');
    const srcs = flags.src ? [String(flags.src)] : Object.keys(edit.sources);
    const rs = [];
    for (const src of srcs) rs.push(await syncFile(P, edit, f, src, { force: !!flags.force }));
    out(rs.map((r) => r.error ? `${r.src}: ${r.error}` : `${r.src}: starts at ${r.src}@${r.start} (${r.method}, r=${r.confidence}, peak ×${r.peakRatio}${r.clock != null ? `, clocks say ${r.clock}` : ''}) ${isGood(r) ? '✓ good' : '✗ not a match'}`).join('\n'), rs);
  },

  async transcribe() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const t = await transcribeAll(P, edit, { force: !!flags.force, language: flags.language, log });
    out(Object.values(t).map((x) => `${x.src}: ${x.words.length} words, ${x.language}, ${x.engine}`).join('\n'), Object.fromEntries(Object.entries(t).map(([k, v]) => [k, { words: v.words.length, language: v.language, engine: v.engine }])));
  },

  async analyze() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const tr = await transcribeAll(P, edit, { language: flags.language, log });
    const analyses = {};
    for (const [src, s] of Object.entries(edit.sources)) {
      log(`analyzing ${src}`);
      analyses[src] = await analyzeSource(P, src, s, tr[src], {
        force: !!flags.force,
        align: !flags['no-align'],
        recoverHoles: !flags['no-holes'],
        log,
      });
    }
    writeText(P.cuts, cutsMarkdown(edit, analyses));
    const all = numbered(edit, analyses);
    const flagged = all.filter((p) => p.flags.length).length;
    const recovered = Object.values(analyses).reduce((a, x) => a + (x.recoveredWords || 0), 0);
    const aligned = Object.values(analyses).reduce((a, x) => a + (x.alignedWords || 0), 0);
    const extra = [aligned ? `${aligned} CTC-aligned words` : null, recovered ? `${recovered} hole-recovered words` : null].filter(Boolean).join(', ');
    out(`${all.length} phrases (${flagged} flagged${extra ? `; ${extra}` : ''}) -> ${P.cuts}\nRead it, write ${P.cutPlan}, then: cdedit cut apply`, { phrases: all.length, flagged, aligned, recovered, cuts: P.cuts });
  },

  async cut() {
    if (sub !== 'apply') throw new UserError('usage: cdedit cut apply [--plan FILE]');
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const plan = readPlan(flags.plan ? path.resolve(flags.plan) : P.cutPlan);
    const analyses = {}, envs = {};
    const tr = transcripts(P, edit);
    for (const [src, s] of Object.entries(edit.sources)) {
      analyses[src] = await analyzeSource(P, src, s, tr[src]);
      envs[src] = loadEnvelope(P, src);
    }
    // Cuts changed by hand in the editor (snaps, trims) since the plan made them would be lost: refuse.
    if (edit.cutApplied && edit.clips?.length && cutsKey(edit) !== edit.cutApplied && !flags.force) {
      throw new UserError('the cuts were changed by hand in the editor since the cut plan made them, and re-applying the plan would undo that. Make targeted changes with `cdedit clip remove|trim|split` instead (pass --force only if the person asked to redo all the cuts)');
    }
    const style = editStyle(P);
    const clips = planToClips(edit, analyses, envs, plan, style);
    // A sure snap still in the cut is a take the speaker marked as a mistake: never leave one in silently.
    const open = unresolvedSnaps(clips, analyses, plan);
    if (open.length) {
      const all = numbered(edit, analyses);
      throw new UserError(`${open.length} snap${open.length > 1 ? 's' : ''} would still play in the cut. A snap marks the attempt before it as a mistake: drop that attempt (back to where it began), or, if this one really isn't a mistake marker, add it to "keepSnaps" in the plan:\n` +
        open.map((x) => { const p = all.find((k) => k.src === x.src && x.t >= k.start - 0.3 && x.t <= k.end + 0.3); return `- ${x.src}@${x.t}${p ? ` (after #${p.n}: "${p.text.slice(-60)}")` : ''}`; }).join('\n') +
        `\n  e.g. "keepSnaps": [${open.map((x) => `"${x.src}@${x.t}"`).join(', ')}]`);
    }
    edit.clips = clips;
    edit.cutApplied = cutsKey(edit);
    edit.pace = style === 'standard' ? style : plan.pace || 'tight';
    if (edit.overlays?.length) fixSlivers(edit);
    saveEdit(P, edit);
    const s = cutSummary(edit, clips);
    const { errors, warnings } = check(edit);
    // Snaps left in the kept audio: each one is a take the speaker marked as a mistake (or a click during a demo).
    const lay = layout(edit);
    for (const x of snapsInClips(clips, analyses).filter((k) => !k.sure)) {
      const c = lay.clips.find((k) => k.id === x.clip), ph = numbered(edit, analyses).find((p) => p.src === x.src && x.t >= p.start - 0.3 && x.t <= p.end + 0.3);
      warnings.push(`click (maybe a quick snap) still in the cut at ${x.src}@${x.t} (out ${tc(c.start + x.t - c.in)}, clip ${x.clip}${ph ? `, near #${ph.n}` : ''}): if the words before it come again after it, it's a snap: drop the first try`);
    }
    const auditIssues = auditCut(edit, clips, analyses, envs);
    for (const iss of auditIssues) warnings.push(iss.message);
    out(`${s.clips} clips, ${tc(s.keptSeconds, false)} kept of ${tc(s.sourceSeconds, false)} (${s.removedPercent}% removed), pace ${edit.pace}${warnings.length ? `\nwarnings:\n- ${warnings.join('\n- ')}` : ''}${errors.length ? `\nERRORS:\n- ${errors.join('\n- ')}` : ''}`, { ...s, warnings, errors, auditIssues });
  },

  async clip() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const msg = applyClip(edit, sub, pos[2], flags);
    const { errors } = check(edit);
    if (errors.length) throw new UserError('that would make edit.json invalid:\n- ' + errors.join('\n- '));
    saveEdit(P, edit);
    out(`${msg} (${layout(edit).clips.length} clips, ${tc(layout(edit).duration)})`);
  },

  async script() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const lay = layout(edit), tr = transcripts(P, edit);
    const from = flags.from != null ? parseTime(flags.from) : 0, to = flags.to != null ? parseTime(flags.to) : Infinity;
    const lines = [];
    for (const c of lay.clips) {
      if (c.end < from || c.start > to) continue;
      const ws = (tr[c.src]?.words || []).filter((w) => (w.s + w.e) / 2 >= c.in && (w.s + w.e) / 2 <= c.out);
      if (flags.words) for (const w of ws) lines.push(`${tc(c.start + (w.s - c.in))}  ${w.w}   (${c.src}@${w.s})`);
      else lines.push(`[${tc(c.start)}–${tc(c.end)}] ${c.id} ${c.src}@${c.in}  ${ws.map((w) => w.w).join(' ') || c.text || ''}`);
    }
    out(`${edit.title}: ${tc(lay.duration)} after cuts, ${lay.clips.length} clips\n` + lines.join('\n'), { duration: lay.duration, lines });
  },

  async find() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const phrase = pos.slice(1).join(' ');
    if (!phrase) throw new UserError('usage: cdedit find "words"');
    const hits = findPhrase(P, edit, phrase);
    out(hits.length ? hits.map((h) => `${h.src}@${h.start}–${h.end}  out ${tc(h.out)}${h.kept ? '' : ' (cut)'}  …${h.context}…`).join('\n') : 'not found', hits);
  },

  async timeline() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const lay = layout(edit), ovs = resolveOverlays(edit, lay), zs = resolveZooms(edit, lay);
    const st = inspectHouseStyle(edit);
    const devTag = st.deviations.length ? `  [${st.deviations.length} style ${st.unrecorded.length ? 'drift' : 'override'}${st.deviations.length > 1 ? 's' : ''}]` : `  [house v${st.version}]`;
    const lines = [`"${edit.title}"  ${tc(lay.duration)}  ${edit.width}x${edit.height}@${edit.fps}  grade ${edit.grade?.look} ${edit.grade?.strength}  audio ${edit.audio?.preset} ${edit.audio?.lufs} LUFS${devTag}`, `clips: ${lay.clips.length}`];
    lines.push('overlays:');
    for (const o of ovs) lines.push(`  ${o.id.padEnd(6)} ${o.kind.padEnd(11)} ${o.layer.padEnd(4)} ${tc(o.start)}–${tc(o.end)} (${o.dur.toFixed(1)}s${o.speed && o.speed !== 1 ? ` @${o.speed}×` : ''})  ${o.label || ''}${o.anchorCut ? '  ⚠ anchor cut' : ''}`);
    lines.push('zooms:');
    for (const z of zs) lines.push(`  ${z.id.padEnd(6)} ${(z.style || 'push').padEnd(5)} ${tc(z.start)}–${tc(z.end)} to ${z.to}`);
    const snd = resolveSounds(edit, lay, ovs);
    if (snd.length) lines.push('music and effects:', ...snd.map((s) => `  ${describeSound(edit, s.id)}`));
    const punch = lay.clips.filter((c) => c.zoom > 1).length;
    if (punch) lines.push(`punch-ins on ${punch} clips`);
    out(lines.join('\n'), { duration: lay.duration, clips: lay.clips.length, overlays: ovs, zooms: zs, ...(snd.length ? { sounds: snd } : {}) });
  },

  /** Everything about one moment, for a quick change: the clip and words there, what's on screen, room around it. */
  async at() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    if (pos[1] == null) throw new UserError('usage: cdedit at OUT_TIME   (output time on the current cut, e.g. cdedit at 2:16)');
    const lay = layout(edit), ovs = resolveOverlays(edit, lay), zs = resolveZooms(edit, lay), tr = transcripts(P, edit);
    const t = Math.max(0, Math.min(parseTime(pos[1]), lay.duration - 0.01));
    const r2 = (x) => Math.round(x * 100) / 100;
    const clip = lay.clips.find((c) => t >= c.start && t < c.end) || lay.clips[lay.clips.length - 1];
    const source = clip ? { src: clip.src, t: r2(clip.in + (t - clip.start)) } : null;
    const before = [], after = [];
    for (const c of lay.clips) {
      if (c.end < t - 5 || c.start > t + 6) continue;
      for (const w of tr[c.src]?.words || []) {
        const m = (w.s + w.e) / 2;
        if (m < c.in || m > c.out) continue;
        const o = c.start + (w.s - c.in);
        if (o >= t - 5 && o < t) before.push(w.w); else if (o >= t && o <= t + 6) after.push(w.w);
      }
    }
    const span = (o) => `${tc(o.start)}–${tc(o.end)}`;
    const onScreen = ovs.filter((o) => t >= o.start && t < o.end);
    const near = ovs.filter((o) => !onScreen.includes(o) && o.end > t - 10 && o.start < t + 10);
    const zoomsHere = zs.filter((z) => z.end > t - 6 && z.start < t + 6);
    const room = (layer) => {
      const busy = ovs.filter((o) => o.layer === layer);
      if (busy.some((o) => t >= o.start && t < o.end)) return null;
      const prev = Math.max(0, ...busy.filter((o) => o.end <= t).map((o) => o.end));
      const next = Math.min(lay.duration, ...busy.filter((o) => o.start > t).map((o) => o.start));
      return { from: r2(prev), to: r2(next) };
    };
    const free = { full: room('full'), over: room('over') };
    const cuts = lay.clips.map((c) => c.start).filter((x) => x > 0 && Math.abs(x - t) < 8).map(r2);
    const L = [];
    L.push(`${tc(t)} of ${tc(lay.duration)}  =  ${source ? `${source.src}@${source.t}` : '?'}  (use --at ${source ? `${source.src}@${source.t}` : `out@${r2(t)}`}: it stays right if cuts change)`);
    if (clip) L.push(`clip ${clip.id} ${span(clip)}${clip.zoom > 1 ? ` punch-in ${clip.zoom}` : ''}`);
    L.push(`said: …${before.join(' ')} ▸ ${after.join(' ')}…`);
    L.push(`on screen: ${onScreen.length ? onScreen.map((o) => `${o.id} ${o.kind}${o.style ? `/${o.style}` : ''} ${o.layer} ${span(o)} ${o.label || ''}${o.user ? ' (theirs: leave it unless asked)' : ''}`).join('; ') : 'just the A-roll'}`);
    if (near.length) L.push(`nearby: ${near.map((o) => `${o.id} ${o.kind} ${o.layer} ${span(o)}`).join('; ')}`);
    const cover = onScreen.find((o) => o.layer === 'full');
    if (cover) L.push(`the A-roll is covered here by ${cover.id} (${cover.kind}${cover.style === 'pip' ? ', you in a circle' : ', full screen'}) until ${tc(cover.end)}: a zoom on the A-roll won't show; changes to what's seen mean ${cover.id}`);
    L.push(`zooms within 6 s: ${zoomsHere.length ? zoomsHere.map((z) => `${z.id} ${z.style || 'push'} ${span(z)} to ${z.to}`).join('; ') : 'none'}`);
    L.push(`free on the full layer: ${free.full ? `${tc(free.full.from)}–${tc(free.full.to)}` : 'no (something is there)'}; over layer: ${free.over ? `${tc(free.over.from)}–${tc(free.over.to)}` : 'no'}`);
    const heard = resolveSounds(edit, lay, ovs).filter((s) => !s.off && s.end > t - 3 && s.start < t + 3);
    if (heard.length) L.push(`heard: ${heard.map((s) => describeSound(edit, s.id).replace(/ +/g, ' ')).join('; ')}`);
    if (cuts.length) L.push(`cuts nearby: ${cuts.map((x) => tc(x)).join(', ')}`);
    out(L.join('\n'), { t: r2(t), source, clip: clip && { id: clip.id, start: clip.start, end: clip.end, zoom: clip.zoom || 1 }, before: before.join(' '), after: after.join(' '), onScreen, near, zooms: zoomsHere, free, cuts, ...(heard.length ? { sounds: heard } : {}) });
  },

  async check() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const { files, offline } = await overlayFiles(P, edit);
    for (const [k, s] of Object.entries(edit.sources)) if (!fs.existsSync(P.abs(s.path))) throw new UserError(`source ${k} is missing: ${s.path}`);
    const r = check(edit, { files });
    r.warnings.push(...continuityChecks(edit));
    checkMotion(P, edit, r);
    r.warnings.push(...offlineWarning(offline));
    out(r.errors.length ? `✗ ${r.errors.length} error(s):\n- ${r.errors.join('\n- ')}${r.warnings.length ? `\nwarnings:\n- ${r.warnings.join('\n- ')}` : ''}` : `✓ edit.json is valid${r.warnings.length ? `\nwarnings:\n- ${r.warnings.join('\n- ')}` : ''}`, r);
    if (r.errors.length) process.exitCode = 2;
  },

  /** Burned-in captions (off by default), and changing them: lib/caption-cli.mjs. */
  async captions() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const show = (o) => { const r = describeCaptions(P, edit, { ...flags, ...o }); out(r.text, r.data); };
    if (!sub || sub === 'show') return show();
    if (sub === 'list') return show({ full: true });
    if (sub === 'srt') {
      const r = await writeSrt(P, edit, flags.out);
      return out(`${r.file} (${r.count} subtitles)`, r);
    }
    // The window draws captions with the same font files the export makes on its first render.
    if (sub === 'fonts') { captionFonts(edit); return out('fonts ready', { ok: true }); }
    if (!CAPTION_ACTIONS.includes(sub)) throw new UserError(CAPTION_USAGE);
    const before = new Set(check(edit).errors);
    const said = captionOp(P, edit, sub, pos[2], { ...flags, more: pos.slice(3) });
    const bad = check(edit).errors.filter((e) => !before.has(e));
    if (bad.length) throw new UserError(`not changed:\n- ${bad.join('\n- ')}`);
    saveEdit(P, edit);
    if (sub === 'on' && !JSON_OUT) { console.log(said); return show(); }
    out(said, { captions: edit.captions || null });
  },

  /** Vertical shorts from this video: lib/shorts.mjs. */
  async shorts() {
    const P = requireProject(projectDir());
    const span = (s) => `${tc(s.from, false)}–${tc(s.to, false)}`;
    if (!sub || sub === 'list') {
      const list = listShorts(P);
      return out(list.length ? list.map((s) => `${s.slug.padEnd(30)} ${tc(s.duration, false)}  ${s.title}${s.from != null ? `  (from ${span(s)})` : ''}`).join('\n') : 'No shorts yet.', list);
    }
    const edit = loadEdit(P);
    if (sub === 'add') {
      let wanted;
      if (flags.moments) {
        const { moments } = readMoments(P, edit), ids = String(flags.moments).split(',');
        wanted = ids.map((id) => moments.find((m) => m.id === id) || (() => { throw new UserError(`no proposal "${id}" (cdedit shorts moments)`); })());
      } else {
        if (flags.from == null || flags.to == null) throw new UserError(SHORTS_USAGE);
        wanted = [{ from: parseTime(flags.from), to: parseTime(flags.to), title: typeof flags.title === 'string' ? flags.title : '' }];
      }
      const made = wanted.map((w) => createShort(P, edit, w));
      return out(made.map((s) => `${s.folder}\n  "${s.title}", ${s.duration.toFixed(1)} s, 1080x1920, captions on${s.dropped.length ? `\n  left out (made for the wide frame): ${s.dropped.map((o) => o.label).join(', ')}` : ''}`).join('\n'), made);
    }
    if (sub === 'propose') {
      const text = flags.file ? fs.readFileSync(path.resolve(String(flags.file)), 'utf8') : typeof flags.moments === 'string' ? flags.moments : null;
      if (!text) throw new UserError(SHORTS_USAGE);
      const moments = propose(P, edit, text);
      return out(`saved ${moments.length}:\n${moments.map((m) => `  ${m.id} ${span(m)} ${m.title}`).join('\n')}`, moments);
    }
    if (sub === 'moments') {
      const r = readMoments(P, edit);
      return out(r.moments.length ? r.moments.map((m) => `${m.id} ${span(m)} ${m.title}: ${m.reason}`).join('\n') : 'No proposals.', r);
    }
    if (sub === 'frame') {
      if (flags.x == null || flags.x === true) throw new UserError(SHORTS_USAGE);
      reframe(edit, { x: flags.x === 'auto' ? null : num(flags.x, 'x'), clip: flags.clip });
      const { errors } = check(edit);
      if (errors.length) throw new UserError('not changed:\n- ' + errors.join('\n- '));
      saveEdit(P, edit);
      return out(`framing ${flags.clip ? `of ${flags.clip} ` : ''}set to ${flags.x}`);
    }
    throw new UserError(SHORTS_USAGE);
  },

  async style() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    if (sub === 'reset') {
      resetToHouseStyle(edit);
      saveEdit(P, edit);
      const st = inspectHouseStyle(edit);
      return out(`✓ reset to house style v${HOUSE_STYLE.version} (${HOUSE_STYLE.grade.look} ${HOUSE_STYLE.grade.strength}, ${HOUSE_STYLE.audio.preset} ${HOUSE_STYLE.audio.lufs} LUFS / ${HOUSE_STYLE.audio.truePeak} dBTP)\n  run \`cdedit proxy\` to update editor previews`, st);
    }
    if (sub && sub !== 'show') throw new UserError('usage: cdedit style [show|reset]');
    const st = inspectHouseStyle(edit);
    const lines = [
      `House style v${HOUSE_STYLE.version}: look=${HOUSE_STYLE.grade.look} strength=${HOUSE_STYLE.grade.strength} · audio=${HOUSE_STYLE.audio.preset} ${HOUSE_STYLE.audio.lufs} LUFS / ${HOUSE_STYLE.audio.truePeak} dBTP`,
      `Project: grade=${edit.grade?.look ?? '(default)'} ${edit.grade?.strength ?? '(default)'} · audio=${edit.audio?.preset ?? '(default)'} ${edit.audio?.lufs ?? '(default)'} LUFS / ${edit.audio?.truePeak ?? '(default)'} dBTP`,
    ];
    if (!st.deviations.length && !st.invalid.length) {
      lines.push('✓ matches house style (no overrides or drift)');
    } else {
      for (const d of st.deviations) {
        lines.push(d.overridden
          ? `⚠ override: ${d.path} = ${JSON.stringify(d.actual)} (house: ${JSON.stringify(d.house)}) — "${d.reason}"`
          : `✗ drift: ${d.path} = ${JSON.stringify(d.actual)} (house: ${JSON.stringify(d.house)}) — unrecorded`);
      }
      for (const e of st.invalid) lines.push(`✗ invalid: ${e}`);
    }
    out(lines.join('\n'), { houseStyle: HOUSE_STYLE, ...st });
    if (!st.conforms) process.exitCode = 2;
  },

  async set() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const pairs = pos.slice(1);
    if (!pairs.length) throw new UserError('usage: cdedit set key=value ... [--override --reason "..."]');
    const recorded = applySet(edit, pairs.map((p) => {
      const i = p.indexOf('=');
      if (i < 1) throw new UserError(`not key=value: ${p}`);
      const raw = p.slice(i + 1);
      let v; try { v = JSON.parse(raw); } catch { v = raw; }
      return [p.slice(0, i), v];
    }), flags);
    const { errors } = check(edit);
    if (errors.length) throw new UserError('that would make edit.json invalid:\n- ' + errors.join('\n- '));
    saveEdit(P, edit);
    out(`set ${pairs.join(' ')}${recorded.length ? `\nrecorded house-style override: ${recorded.join('; ')}` : ''}`);
  },

  async status() {
    const P = requireProject(projectDir());
    const skip = flags.skip ? String(flags.skip).split(',').map((s) => s.trim()).filter(Boolean) : [];
    const job = jobUpdate(P.job, { phase: flags.phase, message: flags.message, progress: flags.progress, skip });
    out(`${job.phase}: ${job.message}`);
  },

  async place() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const { id, used } = await applyPlace(P, edit, sub, flags);
    // An edge a few frames short of a cut leaves a sliver of face before the jump: put it on the cut.
    const snapped = flags['no-snap'] ? [] : await snapPlaced(P, edit, [id]);
    const placed = edit.overlays.find((x) => x.id === id);
    const { errors, warnings } = check(edit);
    const mine = errors.filter((e) => e.includes(id));
    if (mine.length) throw new UserError(`can't place ${id}:\n- ${mine.join('\n- ')}`);
    saveEdit(P, edit);
    if (used) broll.markUsed(used, P.title);
    const snapNote = snapped.map((x) => (x.kind === 'transition'
      ? `\n  ↦ ${x.edge} overlapped ${x.gap.toFixed(2)} s across ${x.other}'s transition onto ${tc(x.to)} (animates into ${x.other}, not A-roll)`
      : `\n  ↦ ${x.edge === 'end' ? 'end' : 'start'} moved ${x.gap.toFixed(2)} s onto ${x.other ? x.other + "'s edge" : 'the cut'} at ${tc(x.to)} (no A-roll flash; --no-snap to reject instead)`)).join('') + (snapped.length && needsRender(placed) ? `\n  ↦ its length changed: cdedit graphic render ${id}` : '');
    out(`${describePlaced(edit, placed)}${snapNote}${warnings.filter((w) => w.includes(id)).map((w) => `\n  ⚠ ${w}`).join('')}${errors.length ? `\n  (other errors remain: cdedit check)` : ''}`, placed);
  },

  async zoom() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const id = await applyZoom(P, edit, sub, flags);
    const snappedZ = !flags['no-snap'] ? fixPushZooms(edit, { only: [id] }) : [];
    const { errors } = check(edit);
    const mine = errors.filter((e) => e.includes(id));
    if (mine.length) throw new UserError(`can't add zoom ${id}:\n- ${mine.join('\n- ')}`);
    saveEdit(P, edit);
    const warn = check(edit).warnings.filter((w) => new RegExp(`\\b${id}\\b`).test(w));
    const snapNote = snappedZ.map((x) => `\n  ↦ end snapped ${x.gap >= 0 ? '+' : ''}${x.gap.toFixed(2)} s onto the cut at ${tc(x.to)} (no snap-back jump)`).join('');
    out(`${describeZoom(edit, edit.zooms.find((k) => k.id === id))}${snapNote}${warn.length ? `\n⚠ ${warn.join('\n⚠ ')}` : ''}`);
  },

  async remove() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    if (!removeItem(edit, sub)) throw new UserError(`nothing called ${sub} on the timeline`);
    saveEdit(P, edit);
    out(`removed ${sub}`);
  },

  /** Music and sound effects: the library, the timeline and making new ones (lib/sound/commands.mjs). */
  async sound() {
    await soundCommand(sub, pos.slice(2), flags, soundTools);
  },

  /** Several timeline changes in one go: all of them land, or none. */
  async batch() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    let raw = flags.ops;
    if (raw == null || raw === true || raw === '-') {
      if (process.stdin.isTTY) throw new UserError('usage: cdedit batch --ops \'[{ "op": "zoom", "at": "A1@12", "dur": 3 }, ...]\'  (or pipe the JSON in)');
      raw = fs.readFileSync(0, 'utf8');
    }
    const ops = jsonFlag(raw, 'ops');
    if (!Array.isArray(ops) || !ops.length) throw new UserError('--ops must be a JSON array with at least one operation');
    const before = new Set(check(edit).errors);
    const placed = new Set(), zooms = new Set(), sounds = new Set(), fixed = new Set(), used = [], lines = [];
    let cutsChanged = false;
    for (const [i, item] of ops.entries()) {
      try {
        const { op, id, f } = readOp(item);
        if (op === 'place') {
          const r = await applyPlace(P, edit, id, f);
          placed.add(r.id);
          if (f['no-snap']) fixed.add(r.id); else fixed.delete(r.id);
          if (r.used) used.push(r.used);
          lines.push(() => { const o = edit.overlays.find((x) => x.id === r.id); return o ? describePlaced(edit, o) : `placed ${r.id} (removed again)`; });
        } else if (op === 'zoom') {
          const z = await applyZoom(P, edit, id, f);
          zooms.add(z);
          if (f['no-snap']) fixed.add(z); else fixed.delete(z);
          lines.push(() => { const k = edit.zooms.find((x) => x.id === z); return k ? describeZoom(edit, k) : `zoom ${z} (removed again)`; });
        } else if (op === 'remove') {
          if (!removeItem(edit, id)) throw new UserError(`nothing called ${id} on the timeline`);
          lines.push(() => `removed ${id}`);
        } else if (op === 'clip') {
          const msg = applyClip(edit, item.action, id, f);
          cutsChanged = true;
          lines.push(() => msg);
        } else if (op === 'sound') {
          for (const s of await applySound(P, edit, item.action, id, f, soundTools.at(P, edit))) { sounds.add(s); lines.push(() => describeSound(edit, s)); }
          if (item.action === 'remove') lines.push(() => `removed ${id}`);
        } else if (op === 'captions') {
          if (!CAPTION_ACTIONS.includes(item.action)) throw new UserError(`captions takes "action": ${CAPTION_ACTIONS.join(', ')}`);
          const msg = captionOp(P, edit, item.action, id ?? (item.action === 'split' ? undefined : f.at), f);
          lines.push(() => `captions: ${msg}`);
        } else {
          const recorded = applySet(edit, Object.entries(item.values), f);
          lines.push(() => `set ${Object.entries(item.values).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}${recorded.length ? ' (house-style override recorded)' : ''}`);
        }
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        throw new UserError(`operation ${i + 1} (${[item?.op, item?.action, item?.id].filter(Boolean).join(' ') || 'unknown'}): ${e.message}\nNothing was changed.`);
      }
    }
    // Snap once everything is in place: an operation may rely on a later one.
    const free = (xs) => xs.filter((id) => !fixed.has(id));
    const snapped = await snapPlaced(P, edit, free([...placed]));
    if (cutsChanged) {
      const maxDur = fileLengths(edit, (await overlayFiles(P, edit)).files);
      snapped.push(...fixSlivers(edit, { only: free((edit.overlays || []).filter((o) => !o.user).map((o) => o.id)), maxDur }));
    }
    snapped.push(...fixPushZooms(edit, { only: free(cutsChanged ? (edit.zooms || []).map((z) => z.id) : [...zooms]) }));
    const { errors, warnings } = check(edit);
    const touched = [...placed, ...zooms, ...sounds];
    const about = (m) => touched.some((id) => new RegExp(`(^|[^\\w-])${id.replace(/[^\w-]/g, '\\$&')}(?![\\w-])`).test(m));
    const bad = errors.filter((e) => !before.has(e) || about(e));
    if (bad.length) throw new UserError(`that would make edit.json invalid, so nothing was changed:\n- ${bad.join('\n- ')}`);
    saveEdit(P, edit);
    for (const file of used) broll.markUsed(file, P.title);
    const done = lines.map((line) => line());
    const stale = edit.overlays.filter((o) => placed.has(o.id) && needsRender(o, brandKeyOf(edit))).map((o) => o.id);
    const notes = warnings.filter(about), lay = layout(edit);
    out([
      `✓ ${ops.length} operation${ops.length > 1 ? 's' : ''} (${lay.clips.length} clips, ${tc(lay.duration)})`,
      ...done.map((l) => `  ${l}`),
      ...snapped.map((x) => `  ↦ ${x.id}: ${x.edge || 'end'} snapped to ${tc(x.to)}`),
      ...(stale.length ? [`  ↦ length changed: cdedit graphic render ${stale.join(' ')}`] : []),
      ...notes.map((w) => `  ⚠ ${w}`),
      ...(errors.length ? ['  (other errors remain: cdedit check)'] : []),
    ].join('\n'), { applied: done, snapped, stale, warnings: notes });
  },

  async gallery() {
    const data = sub ? await preview(sub) : galleryList();
    out(JSON.stringify(data),data);
  },
  async graphic() {
    const P = requireProject(projectDir());
    const id = pos[2];
    const tdir = path.join(EDITOR_ROOT, 'scenes');
    if (['templates', 'search', 'plan'].includes(sub)) {
      const index = loadMotionIndex();
      const recent = fs.existsSync(P.timeline) ? motionPlacements(loadEdit(P), P.root, index) : [];
      if (sub === 'plan') {
        const beats = jsonFlag(flags.beats, 'beats');
        if (!Array.isArray(beats) || !beats.length || beats.some(b => !b?.query || !Number.isFinite(b.at))) {
          throw new UserError('Supply --beats as a JSON array with query and at (output seconds) per graphic.');
        }
        const plan = planMotionSequence(beats.sort((a, b) => a.at - b.at), { index, recent, seed: P.title });
        return out([...plan.assignments.map(a => `${tc(a.at)}  ${a.templateId}  ${a.query}`), ...plan.warnings].join('\n'), plan);
      }
      const rows = searchMotionLibrary(pos.slice(2).join(' '), {
        index, recent, history: loadMotionUsage(), category: flags.category, layer: flags.layer,
        limit: sub === 'templates' ? index.count : 8,
      });
      return out(rows.map(({ template: t, blocked }) =>
        `## ${t.id} (${t.category}, ${t.layer}, ${t.duration}s)${blocked ? ' — recent repeat, skip' : ''}\n${t.description}\n${JSON.stringify(t.propsSchema || t.defaults)}`
      ).join('\n\n') || 'No matches. Try a broader description.', rows);
    }
    if (sub === 'render') {
      // Masters are only needed at export (cdedit render makes them), so the agent gets previews unless it asks.
      const previewOnly = !flags.full && !!(flags.preview || flags.quick || process.env.CDEDIT_AGENT);
      const ids = [...new Set(pos.slice(2))];
      if (flags['all-stale']) {
        for (const o of loadEdit(P).overlays || []) if ((flags.full ? needsMasterRender : needsRender)(o, brandKeyOf(loadEdit(P))) && !ids.includes(o.id)) ids.push(o.id);
        if (!ids.length) return out('nothing to render: every graphic is up to date', []);
      }
      if (!ids.length || ids.some((x) => !/^[A-Za-z][\w-]{0,31}$/.test(x))) throw new UserError('usage: cdedit graphic render <id> [<id> ...] [--all-stale] [--preview|--full] [--dur S] [--force]');
      const infos = await renderGraphics(P, ids, { previewOnly, dur: flags.dur ? num(flags.dur, 'dur') : undefined, force: () => !!flags.force, publish: !flags.quick && !flags.force });
      return out(infos.map((info) => {
        const qaWarns = info.qa?.warnings?.length ? `\nQA warnings:\n- ${info.qa.warnings.join('\n- ')}` : '';
        return `rendered ${info.id}: ${info.duration}s in ${info.seconds}s\n  ${info.file || `${info.preview} (preview; the export makes the full-size master)`}\n  look at: ${path.join(P.graphics, info.id, 'sheet.jpg')}${qaWarns}`;
      }).join('\n'), infos.length === 1 ? infos[0] : infos);
    }
    if (!id || !/^[A-Za-z][\w-]{0,31}$/.test(id)) throw new UserError(`usage: cdedit graphic ${sub || 'new|render|still'} <id>`);
    const dir = path.join(P.graphics, id);
    const edit = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
    const kit = kitForEdit(edit);
    if (sub === 'new') {
      const props = jsonFlag(flags.props, 'props') || {};
      let tpl = flags.template;
      const products = !flags.html && productLabels(tpl, props);
      if (products) {
        tpl = 'products';
        props.items = products;
      }
      fs.mkdirSync(dir, { recursive: true });
      if (['image','screen'].includes(tpl) && props.image && !path.isAbsolute(props.image)) props.image=path.resolve(P.root,props.image);
      if (!flags.html && ['products', 'product-handoff'].includes(tpl)) {
        if (tpl === 'product-handoff' && props.items?.length !== 2) throw new UserError('A handoff needs two products.');
        props.items = await brandItems(props.items, dir, P.root);
        if (props.items.length === 1) flags.layer ||= 'over';
      }
      let meta = {};
      if (flags.html) {
        fs.copyFileSync(path.join(tdir, 'html-starter.html'), path.join(dir, 'scene.html'));
        meta = { duration: 5, layer: flags.layer || 'full', label: id, html: true };
      } else if (tpl && tpl !== true) {
        const { cfg, entryFile } = materializeMotionGraphic(P, id, tpl, {
          props, duration: flags.dur ? num(flags.dur, 'dur') : undefined, layer: flags.layer, label: flags.label,
          recordUsage: true,
        });
        return out(`graphics/${id}: ${tpl}, ${cfg.layer}, ${cfg.duration}s\nedit ${entryFile}, inspect with cdedit graphic still ${id}`, cfg);
      } else if (!fs.existsSync(path.join(dir, 'scene.mjs'))) {
        fs.writeFileSync(path.join(dir, 'scene.mjs'), `// ${id}: a custom scene. See editor/lib/scene/runtime.mjs for api, and the brand kit docs.\nexport const meta = { duration: 5, layer: 'full', label: '${id}' };\n\nexport default function render(ctx, t, api, p) {\n  api.background(ctx, t);\n  const out = api.out(t);\n  const r = api.rise(t, 0.3);\n  api.text(ctx, p.text || '${id}', api.W / 2, api.H / 2 + r.dy, { size: 72, align: 'center', alpha: r.alpha * out, maxWidth: api.W - 280, safeMargin: 100 });\n}\n`);
        meta = { duration: 5, layer: 'full', label: id };
      }
      const cfg = { template: null, libraryId: flags.save || undefined, html: !!flags.html || undefined, kind: 'graphic', duration: flags.dur ? num(flags.dur, 'dur') : meta.duration || 5, layer: flags.layer || meta.layer || 'full', label: flags.label || meta.label || id, props };
      writeJSON(path.join(dir, 'scene.json'), cfg);
      const entryFile = cfg.html ? 'scene.html' : 'scene.mjs';
      return out(`graphics/${id}: ${cfg.html ? `html${cfg.template ? ` (${cfg.template})` : ''}` : (cfg.template || 'custom')} scene, ${cfg.layer}, ${cfg.duration}s\nedit ${path.join(dir, entryFile)} or its props in scene.json, look with: cdedit graphic still ${id}`, cfg);
    }
    if (sub === 'copy') {
      // cdedit graphic copy FROM TO: a new graphic with FROM's scene and settings (to place again).
      const to = pos[3];
      if (!to || !/^[A-Za-z][\w-]{0,31}$/.test(to)) throw new UserError('usage: cdedit graphic copy <from> <to>');
      const tdir = path.join(P.graphics, to);
      const srcEntry = fs.existsSync(path.join(dir, 'scene.html')) ? 'scene.html' : 'scene.mjs';
      if (!fs.existsSync(path.join(dir, srcEntry))) throw new UserError(`no graphic ${id}`);
      fs.mkdirSync(tdir, { recursive: true });
      fs.copyFileSync(path.join(dir, srcEntry), path.join(tdir, srcEntry));
      const cfg = readJSON(path.join(dir, 'scene.json'), {});
      for (const f of fs.readdirSync(dir).filter(name=>/^logo-[0-9]+\.png$/.test(name))) fs.copyFileSync(path.join(dir,f),path.join(tdir,f));
      delete cfg.rendered; delete cfg.renderedAt; delete cfg.libraryId;
      writeJSON(path.join(tdir, 'scene.json'), cfg);
      return out(`graphics/${to}: a copy of ${id}`, cfg);
    }
    if (sub === 'still') {
      const cfg = readJSON(path.join(dir, 'scene.json'), {});
      const { placed, changes, spatial, backdropFor } = graphicOnTimeline(P, edit, id);
      const duration = placed?.dur ?? cfg.duration ?? 5;
      const t = flags.t != null ? num(flags.t, 't') : Math.max(0, duration * 0.72);
      const file = flags.out ? path.resolve(flags.out) : path.join(dir, `still-${t.toFixed(2)}.png`);
      const backdropPng = await backdropFor(cfg);
      await sceneRender.sceneStill(dir, t, file, { kit, width: Number(flags.width || 1280), fps: edit?.fps || 30, duration, ...changes(cfg), ...spatial, backdropPng });
      return out(file);
    }
    throw new UserError('usage: cdedit graphic templates|search|plan|new|still|render');
  },

  async broll() {
    if (sub === 'scan') {
      const r = await broll.scan({ log, limit: flags.limit ? num(flags.limit, 'limit') : Infinity });
      return out(`${r.total} clips (${r.added} new, ${r.changed} changed, ${r.missing} missing)\n${r.undescribed.length ? `${r.undescribed.length} to describe (open each sheet, then cdedit broll describe <id> --text ... --tags ...):\n` + r.undescribed.map((u) => `  ${u.id}  ${u.name} (${Math.round(u.duration)}s)  ${u.sheet}`).join('\n') : 'all described'}`, r);
    }
    if (sub === 'describe') {
      const id = pos[2];
      const good = flags.good ? String(flags.good).split(',').map((r) => r.split('-').map(Number)) : undefined;
      const c = broll.describe(id, { text: flags.text, tags: flags.tags ? String(flags.tags).split(',') : [], good });
      return out(`described ${c.rel}`);
    }
    if (sub === 'search') {
      const q = pos.slice(2).join(' ');
      const r = broll.search(q, { limit: Number(flags.limit || 8), orientation: flags.portrait ? 'portrait' : 'landscape' });
      return out(r.length ? r.map((c) => `${c.id}  ${c.name}  ${Math.round(c.duration)}s${c.fps && c.fps >= 48 ? ` ${Math.round(c.fps)}fps` : ''}${c.hdr ? ' HDR' : ''}${c.uses ? ` (used ${c.uses}x)` : ''}\n    ${c.description}${c.tags.length ? `  [${c.tags.join(', ')}]` : ''}${c.good ? `  good: ${c.good.map((g) => g.join('-')).join(', ')}` : ''}\n    ${c.path}`).join('\n') : 'no matches', r);
    }
    if (sub === 'list' || !sub) {
      const all = broll.list();
      return out(all.map((c) => `${c.id}  ${c.rel}  ${Math.round(c.duration || 0)}s ${c.orientation || ''}${c.missing ? ' MISSING' : ''}  ${c.description ? '✓' : '(undescribed)'}`).join('\n') || 'empty: run cdedit broll scan', all);
    }
    throw new UserError('usage: cdedit broll scan|describe|search|list');
  },

  async screen() {
    const csvFlag = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);
    if (sub === 'windows') {
      const info = await listNativeWindows();
      const lines = [
        'Displays:',
        ...(info.displays || []).map((d) => `  [${d.index}] ${d.width}x${d.height} (id ${d.id})`),
        'Windows:',
        ...(info.windows || []).map((w) => `  ${String(w.id).padEnd(7)} ${w.app.padEnd(20)} ${w.width}x${w.height}  ${w.title}`),
      ];
      return out(lines.join('\n'), info);
    }
    if (sub === 'inspect') {
      if (flags.url) {
        const info = await inspectWeb(String(flags.url), { dismiss: !flags['no-dismiss'] });
        const lines = [
          `Web: ${info.title} (${info.url})`,
          ...(info.elements || []).slice(0, 60).map((e) => `  ${e.selector.padEnd(38)} (${e.x},${e.y})  ${e.text || ''}`),
        ];
        return out(lines.join('\n'), info);
      }
      const info = await inspectNative({
        app: flags.app,
        windowId: flags.window != null ? num(flags.window, 'window') : undefined,
      });
      const lines = [
        `Window ${info.windowId}: ${info.app} (${info.width}x${info.height}) — ${info.title}`,
        ...(info.accessibility ? [] : ['  WARNING: Accessibility permission not granted (grant in System Settings > Privacy & Security > Accessibility)']),
        ...(info.elements || []).slice(0, 80).map((e) => `  ${e.role.padEnd(18)} (${e.x.toFixed(3)}, ${e.y.toFixed(3)})  ${e.title || e.description || e.value || ''}`),
      ];
      return out(lines.join('\n'), info);
    }
    const P = requireProject(projectDir());
    const id = pos[2];
    if (!id) throw new UserError(`usage: cdedit screen ${sub || 'windows|inspect|record|native|blur|frame'} <id> ...`);
    const dir = path.join(P.screens, id);
    const edit = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
    const readActions = (raw) => {
      if (!raw) return null;
      let txt = raw;
      if (typeof txt === 'string' && txt.startsWith('@')) txt = fs.readFileSync(path.resolve(txt.slice(1)), 'utf8');
      return jsonFlag(txt, 'actions');
    };
    if (sub === 'record') {
      const actions = readActions(flags.actions);
      const meta = await recordWeb(dir, {
        actions,
        fps: Number(flags.fps || 30),
        autoBlur: !flags['no-auto-blur'],
        blurText: csvFlag(flags['blur-text']),
        blurSelectors: csvFlag(flags['blur-selector']),
        log,
      });
      return out(`recorded ${id}: ${meta.duration.toFixed(1)}s, ${meta.width}x${meta.height} @ ${meta.fps}fps${meta.blurredElements ? ` (${meta.blurredElements} blurred)` : ''}\n  ${meta.file}\n  next: cdedit screen frame ${id}  (or place it as is)`, meta);
    }
    if (sub === 'native') {
      const actions = readActions(flags.actions);
      const meta = await recordNative(dir, {
        app: flags.app,
        windowId: flags.window != null ? num(flags.window, 'window') : undefined,
        display: flags.display != null ? num(flags.display, 'display') : undefined,
        seconds: flags.seconds != null ? Number(flags.seconds) : (actions ? 0 : 8),
        fps: Number(flags.fps || 60),
        actions,
        script: flags.script,
        showCursor: !!flags['show-cursor'],
        trimPauses: !flags['no-trim-pauses'],
        autoBlur: !flags['no-auto-blur'],
        blurText: csvFlag(flags['blur-text']),
        log,
      });
      const extras = [
        meta.performedActions ? `${meta.performedActions} actions` : null,
        meta.cursor ? 'cursor telemetry' : null,
        meta.pausesCompressed ? `-${meta.pauseSecondsSaved}s pauses` : null,
        meta.blurRegions ? `${meta.blurRegions} blur region${meta.blurRegions === 1 ? '' : 's'}` : null,
      ].filter(Boolean).join(', ');
      return out(`recorded ${id} (${meta.engine}, ${meta.width}x${meta.height} @ ${meta.fps}fps): ${meta.duration.toFixed(1)}s${extras ? ` (${extras})` : ''}\n  ${meta.file}`, meta);
    }
    if (sub === 'blur') {
      const targetFile = flags.file ? path.resolve(String(flags.file)) : path.join(dir, 'recording.mp4');
      if (!fs.existsSync(targetFile)) throw new UserError(`No recording at ${targetFile}`);
      const res = await scanBlur(targetFile, {
        blurTerms: csvFlag(flags['blur-text']),
        sampleFps: flags['sample-fps'] != null ? num(flags['sample-fps'], 'sample-fps') : 2,
      });
      fs.mkdirSync(dir, { recursive: true });
      writeJSON(path.join(dir, 'blur.json'), res);
      return out(`scanned ${id}: ${res.regions.length} sensitive region${res.regions.length === 1 ? '' : 's'} detected -> ${path.join(dir, 'blur.json')}`, res);
    }
    if (sub === 'frame') {
      const kit = kitForEdit(edit);
      const blurBoxes = flags['blur-boxes'] ? jsonFlag(flags['blur-boxes'], 'blur-boxes') : null;
      const r = await frameRecording(dir, kit, {
        W: edit?.width || 3840,
        H: edit?.height || 2160,
        fps: flags.fps != null ? num(flags.fps, 'fps') : undefined,
        preview: !!flags.preview,
        autoZoom: !flags['no-auto-zoom'],
        zoomScale: flags['zoom-scale'] != null ? num(flags['zoom-scale'], 'zoom-scale') : 1.4,
        cursor: !flags['no-cursor'],
        autoBlur: !flags['no-auto-blur'],
        blurText: csvFlag(flags['blur-text']),
        blurRegions: blurBoxes,
        trimPauses: !!flags['trim-pauses'],
        inputFile: flags.file ? path.resolve(String(flags.file)) : undefined,
        log,
      });
      return out(`framed ${id} (${flags.preview ? `${r.width}x${r.height} preview: frame it again without --preview before the export, ` : ''}${r.fps}fps, 10-bit HEVC${r.cursor ? ', smooth cursor' : ''}${r.zooms ? `, ${r.zooms} auto-zooms` : ''}${r.blurs ? `, ${r.blurs} blur masks` : ''}): ${r.file}`, r);
    }
    throw new UserError('usage: cdedit screen windows|inspect|record|native|blur|frame <id>');
  },

  async frame() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const T = parseTime(flags.t ?? 0);
    const file = flags.out ? path.resolve(flags.out) : path.join(P.work, 'frames', `frame-${T.toFixed(2)}.png`);
    // Only what's on screen at T matters for one frame: a file elsewhere (on a drive that isn't connected, say)
    // doesn't stop it.
    const lay = layout(edit), seen = new Set(resolveOverlays(edit, lay).filter((o) => T >= o.start - 0.5 && T < o.end + 0.5).map((o) => o.id));
    const one = { ...edit, overlays: (edit.overlays || []).filter((o) => seen.has(o.id)) };
    await renderFrame(P, one, T, file, { width: Number(flags.width || 1280) });
    out(file);
  },

  async proxy() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    await makeProxies(P, edit, { log, force: !!flags.force });
    saveEdit(P, edit);
    await makeStrips(P, edit, { log, force: !!flags.force });
    out('previews ready');
  },

  // The app's player: the cut as one file (see lib/flat.mjs). --clips is [[proxy, in, out], ...].
  async flat() {
    const P = requireProject(projectDir());
    const clips = jsonFlag(flags.clips, 'clips');
    if (!Array.isArray(clips) || !clips.length) throw new UserError('--clips: [[proxy, in, out], ...]');
    const t0 = Date.now();
    const r = await makeFlat(P, clips, num(flags.fps || 30, 'fps'), { log });
    out(`${r.file} (${((Date.now() - t0) / 1000).toFixed(1)} s)`, r);
  },

  async strip() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const r = await makeStrips(P, edit, { log, force: !!flags.force });
    out(`filmstrips and waveforms: ${Object.keys(r).join(', ') || 'none (make previews first: cdedit proxy)'}`, r);
  },

  async archive() {
    const result = await archive(requireProject(projectDir()), sub, flags);
    if (result) console.log(JSON.stringify(result));
  },

  /** Titles, thumbnails, description and timestamps for the finished video. */
  async publish() {
    const P = requireProject(projectDir());
    if (sub === 'save') saveKit(P, jsonFlag(flags.data, 'data') || {});
    else if (sub === 'draft') await draftKit(P, { agent: flags.agent || process.env.CDEDIT_AGENT || 'claude', model: flags.model, effort: flags.effort, title: flags.title });
    else if (sub !== 'get') throw new UserError('usage: cdedit publish get | save --data JSON | draft [--agent claude|codex|antigravity] [--model M]');
    console.log(JSON.stringify(await getKit(P, { exports: sub === 'get' })));
  },

  async render() {
    if (process.env.CDEDIT_AGENT) {
      const start = Number(flags.from ?? 0), end = Number(flags.to);
      if (!process.env.CDEDIT_WORK || !flags.draft || flags.out || !Number.isFinite(start) ||
          !Number.isFinite(end) || start < 0 || end <= start || end - start > 30) {
        throw new UserError('Agent review is limited to 30 seconds in job scratch. Use cdedit render --draft --from 0 --to 15. Export the final video from the app.');
      }
      flags.out = path.join(process.env.CDEDIT_WORK, 'review.mp4');
    }
    const P = requireProject(projectDir());
    let edit = loadEdit(P);
    const codec = flags.codec || loadSettings().defaults.exportCodec || 'hevc';
    if (flags.draft) {
      const stale = (edit.overlays || []).filter((o) => needsRender(o, brandKeyOf(edit))).map((o) => o.id);
      if (stale.length) throw new UserError(`not rendered yet, or changed since: ${stale.join(', ')}. Run: cdedit graphic render ${stale.join(' ')}`);
    } else edit = await renderMasters(P, edit);
    let last = 0;
    const r = await render(P, edit, {
      quality: flags.draft ? 'draft' : 'final', codec, out: flags.out ? path.resolve(flags.out) : undefined,
      from: flags.from != null ? parseTime(flags.from) : 0, to: flags.to != null ? parseTime(flags.to) : Infinity,
      onProgress: (p) => {
        if (flags.progress === 'json') { console.log(JSON.stringify(p)); return; }
        if (p.phase === 'video' && Date.now() - last > 2000) { last = Date.now(); log(p.message); } else if (p.phase !== 'video' && p.message) log(p.message);
      },
    });
    out(`${r.file}\n${tc(r.duration)} at ${r.width}x${r.height} (${r.codec}) in ${Math.round(r.seconds)}s${r.loudness.cached ? '' : ` · voice ${r.loudness.after.toFixed(1)} LUFS, peak ${r.loudness.truePeak.toFixed(1)} dBTP`}`, r);
  },

  async review() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const { files } = await overlayFiles(P, edit);
    const rev = await buildReviewPacket(P, edit, { files, strips: !!flags.strips, log });
    let verify = null;
    if (flags.verify) {
      log('running independent read-only QA review');
      verify = await runIndependentReview(P, rev, { model: flags.model });
    }
    const summary = [
      `review: ${rev.reportFile}`,
      `  errors: ${rev.errors.length} · cut audit: ${rev.cutIssues.length} · continuity/timeline warnings: ${rev.warnings.length} · graphic warnings: ${rev.graphicWarnings.length}`,
      ...(rev.transitionStrips.length ? [`  transition strips: ${rev.transitionStrips.map((s) => s.file).join(', ')}`] : []),
      ...(rev.joinImages.length ? [`  flagged join waveforms: ${rev.joinImages.map((s) => s.file).join(', ')}`] : []),
      ...(verify ? [`\nIndependent reviewer verdict:\n${verify.ok ? verify.verdict : `(skipped: ${verify.reason})`}`] : []),
    ].join('\n');
    out(summary, { ...rev, verify });
  },

  /** Benchmarks the A-roll cut against a finished manual edit of the same takes. */
  async eval() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const dir = path.join(P.edit, 'eval'), refFile = path.join(dir, 'reference.json');
    if (sub === 'reference') {
      const f = pos[2] ? path.resolve(pos[2]) : null;
      if (!f || !fs.existsSync(f)) throw new UserError('usage: cdedit eval reference <finished video or its audio>');
      fs.mkdirSync(dir, { recursive: true });
      const wav = path.join(dir, 'reference_16k.wav');
      if (flags.force || !fs.existsSync(wav)) await must(FFMPEG(), ['-v', 'error', '-y', '-i', f, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
      const pcm = {};
      for (const [src, s] of Object.entries(edit.sources)) pcm[src] = readWav16k(await audio16k(P, src, P.abs(s.path)));
      log('matching the reference onto the sources');
      const r = alignReference(readWav16k(wav), pcm, { log });
      const kept = mergeRanges(r.segments);
      writeJSON(refFile, { reference: f, ...r, kept });
      const keptS = kept.reduce((a, k) => a + k.out - k.in, 0);
      out(`reference ${tc(r.refDuration, false)}: ${Math.round((r.matchedSpeechSeconds / Math.max(1, r.refSpeechSeconds)) * 100)}% of its speech found in the sources, ${kept.length} kept ranges (${tc(keptS, false)}) -> ${refFile}\n` +
        kept.map((k) => `  ${k.src}@${k.in.toFixed(2)}–${k.out.toFixed(2)}`).join('\n'), { ...r, kept });
      return;
    }
    if (sub !== 'score') throw new UserError('usage: cdedit eval reference <file> | eval score [--plan FILE | --edit FILE]');
    if (!fs.existsSync(refFile)) throw new UserError('no reference yet: cdedit eval reference <finished video>');
    const ref = readJSON(refFile);
    const tr = transcripts(P, edit), analyses = {};
    for (const [src, s] of Object.entries(edit.sources)) analyses[src] = await analyzeSource(P, src, s, tr[src]);
    let clips = edit.clips, what = 'edit.json';
    if (flags.edit) { clips = readJSON(path.resolve(flags.edit)).clips; what = flags.edit; }
    else if (flags.plan) {
      const envs = {}; for (const src of Object.keys(edit.sources)) envs[src] = loadEnvelope(P, src);
      clips = planToClips(edit, analyses, envs, readPlan(path.resolve(flags.plan)), editStyle(P)); what = flags.plan;
    }
    const words = [];
    for (const p of numbered(edit, analyses)) for (const w of p.words) words.push({ ...w, src: p.src, n: p.n });
    const envs = {}; for (const src of Object.keys(edit.sources)) { try { envs[src] = loadEnvelope(P, src); } catch {} }
    const auditIssues = auditCut(edit, clips, analyses, envs);
    const s = scoreCut(words, ref.kept, clips.map((c) => ({ src: c.src, in: c.in, out: c.out })));
    s.audit = {
      clippedEdges: auditIssues.filter((x) => x.type === 'clippedEdge').length,
      stutterClips: auditIssues.filter((x) => x.type === 'stutterClip').length,
      doubledPhrases: auditIssues.filter((x) => x.type === 'doubledPhrase').length,
      issues: auditIssues,
    };
    const md = scoreMarkdown(`${edit.title} (${what})`, s);
    writeText(path.join(dir, 'score.md'), md);
    const pct = (x) => `${Math.round(x * 1000) / 10}%`;
    out(`${what}: score ${pct(s.compositeScore)} · precision ${pct(s.precision)} (${s.keptExtraWords} words kept that the reference cut, ${s.keptExtraRuns} runs of 3+), recall ${pct(s.recall)} (${s.cutMissingWords} words cut that it kept, ${s.cutMissingRuns} runs of 3+), audit ${s.audit.clippedEdges}/${s.audit.stutterClips}/${s.audit.doubledPhrases} -> ${path.join(dir, 'score.md')}`, s);
  },

  async finish() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    // An answer without edits: the timeline and its previews are as they were, so just hand the job back.
    if (flags['no-changes']) {
      finishJob(P.job, { summary: typeof flags.summary === 'string' ? flags.summary : undefined });
      return out('✓ ready: no changes to the timeline');
    }
    const { files, offline } = await overlayFiles(P, edit);
    // Cut changes after placing can leave an overlay a few frames short of a cut: put those edges on the cut
    // (only on what the agent placed; the person's own elements just get the warning).
    const snapped = fixSlivers(edit, { maxDur: fileLengths(edit, files) });
    for (const x of snapped) log(x.kind === 'transition' ? `${x.id}: ${x.edge} overlapped ${x.gap.toFixed(2)} s across ${x.other}'s transition onto ${tc(x.to)}` : `${x.id}: ${x.edge} moved ${x.gap.toFixed(2)} s onto ${x.other ? x.other + "'s edge" : 'the cut'} at ${tc(x.to)}`);
    for (const x of fixPushZooms(edit)) log(`${x.id}: push zoom end snapped onto the cut at ${tc(x.to)}`);
    const r = check(edit, { files });
    r.warnings.push(...continuityChecks(edit));
    checkMotion(P, edit, r);
    r.warnings.push(...offlineWarning(offline));
    const stale = (edit.overlays || []).filter((o) => needsRender(o, brandKeyOf(edit)));
    if (stale.length) throw new UserError(`not finished, graphics changed since their preview: cdedit graphic render ${stale.map((o) => o.id).join(' ')}`);
    if (r.errors.length) throw new UserError(`not finished, edit.json has errors:\n- ${r.errors.join('\n- ')}`);
    jobUpdate(P.job, { phase: 'finish', message: 'Making previews' });
    await makeProxies(P, edit, { log });
    await makeStrips(P, edit, { log });
    if (flags.summary && flags.summary !== true) edit.notes = String(flags.summary);
    saveEdit(P, edit);
    finishJob(P.job, { summary: edit.notes });
    const lay = layout(edit);
    out(`✓ ready: ${tc(lay.duration)}, ${lay.clips.length} clips, ${(edit.overlays || []).length} overlays, ${(edit.zooms || []).length} zooms${r.warnings.length ? `\nwarnings:\n- ${r.warnings.join('\n- ')}` : ''}`);
  },
};

// ---- run ------------------------------------------------------------------------------------------------

const fn = commands[cmd];
if (!fn) { console.error(`unknown command "${cmd}" (cdedit help)`); process.exit(1); }
try {
  await fn();
} catch (e) {
  if (e instanceof UserError) { console.error(`✗ ${e.message}`); process.exit(1); }
  console.error(e.stack || String(e));
  process.exit(1);
}
