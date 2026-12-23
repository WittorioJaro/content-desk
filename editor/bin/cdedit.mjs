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
import { requireProject, loadSettings, saveSettings, requireBrandKit, brandKit, EDITOR_ROOT } from '../lib/config.mjs';
import { trackEdit, saveEdit } from '../lib/timeline-store.mjs';
import { UserError, readJSON, writeJSON, writeText, tc, parseTime, round3, which, FFMPEG, must } from '../lib/util.mjs';
import { probe } from '../lib/media.mjs';
import { transcribeAll, audio16k } from '../lib/transcribe.mjs';
import { analyzeSource, loadEnvelope } from '../lib/analyze.mjs';
import { cutsMarkdown, planToClips, readPlan, summary as cutSummary, numbered, snapsInClips, unresolvedSnaps, auditCut, PACES } from '../lib/cut.mjs';
import { render, renderFrame } from '../lib/render.mjs';
import { cuesFor } from '../lib/captions.mjs';
import { makeProxies } from '../lib/proxy.mjs';
import { makeFlat } from '../lib/flat.mjs';
import { renderScene, sceneStill } from '../lib/scene/render.mjs';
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
import { emptyEdit, layout, resolveOverlays, resolveZooms, outToSrc, srcToOut, check, fixSlivers, fixPushZooms, sceneContext, removeItem, syncPieces, splitClip, removeRange, removeClip, trimClip, cutsKey, needsRender, renderKey, VERSION, KINDS, OVERLAY_STYLES, PIP_POSITIONS, PIP_SHAPES, CAPTION_STYLES } from '../../app/ui/shared/timeline.mjs';
import { HOUSE_STYLE, defaultStyleFields, isStylePath, houseValueForPath, validateStyleValue, inspectHouseStyle, recordStyleOverride, resetToHouseStyle } from '../../app/ui/shared/house-style.mjs';

// ---- args -----------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = (eq > 0 ? a.slice(2, eq) : a.slice(2));
      let v = eq > 0 ? a.slice(eq + 1) : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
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
  for (const o of edit.overlays || []) {
    if (!o.file) continue;
    const f = P.abs(o.file);
    if (!fs.existsSync(f)) { if (onOfflineDrive(f)) offline.push(`${o.id} (${o.file})`); else files[o.file] = null; continue; }
    try { const pr = await probe(f); files[o.file] = { duration: pr.duration, image: pr.image }; } catch { files[o.file] = null; }
  }
  return { files, offline };
}
const offlineWarning = (offline) => (offline.length ? [`on a drive that isn't connected (fine to edit; connect it to export): ${offline.join(', ')}`] : []);
/** An id nothing on the timeline uses yet: prefix + the lowest free number. */
function freeId(edit, prefix) {
  const ids = new Set([...(edit.overlays || []), ...(edit.zooms || []), ...(edit.clips || [])].map((x) => x.id));
  let n = 1;
  while (ids.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}
/** Re-using an id moves what's there: only on purpose (--move), never by picking a taken id for something new. */
function guardMove(prev, at, what) {
  if (!prev || flags.move) return;
  if (prev.at?.src === at.src && Math.abs((prev.at?.t ?? -1) - at.t) < 0.05) return;
  throw new UserError(`${what} ${prev.id} already exists, at ${prev.at?.src}@${prev.at?.t}. To add a new one, leave the id out (a free one is picked) or use an unused id; to move ${prev.id} here, add --move.`);
}

async function resolveAt(P, edit, { at = flags.at, say = flags.say, sayEnd = flags['say-end'] } = {}) {
  if (say || sayEnd) {
    const hits = findPhrase(P, edit, String(say || sayEnd));
    if (!hits.length) throw new UserError(`couldn't find "${say || sayEnd}" in the transcript (cdedit find "<words>" to check)`);
    const kept = hits.filter((h) => h.kept);
    const h = (kept.length ? kept : hits)[Number(flags.nth || 1) - 1] || hits[0];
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

// ---- commands -------------------------------------------------------------------------------------------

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
  captions [show|on|off] [--style pop|karaoke]     burned-in captions, word by word (off by default: only when asked)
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

Graphics (brand scenes, rendered with the motion kit)
  graphic templates                                 indexed templates and props
  graphic plan --beats JSON                         rank an ordered set of {at, query} beats
  graphic search "intent" [--category C] [--layer L] ranked for this timeline
  graphic new ID [--template NAME|--html] [--save library-name] [--props JSON] [--dur S] [--label L]
  graphic still ID [--t S] [--out F]                one frame (PNG, composited over A-roll for "over" when placed)
  graphic copy FROM TO                              a new graphic with FROM's scene and props
  graphic render ID [--dur S] [--force]             final + preview + poster.jpg + beat-aware sheet.jpg + pixel QA

B-roll library
  broll scan [--limit N]        index new clips (contact sheets); lists the ones still to describe
  broll describe ID --text "..." [--tags a,b] [--good 2-9,12-20]
  broll search "query" [--limit N] [--portrait]
  broll list

Screen recordings
  screen windows                                             list shareable macOS windows & displays (ScreenCaptureKit)
  screen inspect --app NAME|--window ID|--url URL            inspect UI off-camera (AX coords / web CSS selectors)
  screen record ID --actions JSON|@file [--fps 60] [--blur-text a,b] [--blur-selector s] [--no-auto-blur]
                                                             scripted 60fps browser session + live DOM auto-blur
  screen native ID [--app NAME|--window ID|--display 0] [--actions JSON|@file] [--seconds 8] [--fps 60] [--blur-text a,b] [--no-auto-blur] [--no-trim-pauses] [--show-cursor]
                                                             native ScreenCaptureKit 60fps Retina + 120Hz performer, pause trim & OCR blur
  screen blur ID [--file PATH] [--blur-text a,b]             scan a recording with Apple Vision OCR for sensitive regions
  screen frame ID [--file PATH] [--fps N] [--blur-text a,b] [--blur-boxes JSON] [--no-auto-blur] [--trim-pauses] [--no-auto-zoom] [--zoom-scale 1.4] [--no-cursor]
                                                             10-bit 4:4:4 brand block + blur masks, spring cursor & auto-zoom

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
  finish --summary "..."                            check + previews + hand over to the app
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
    try { const { chromium } = await import('playwright'); chrome = fs.existsSync(chromium.executablePath()) ? 'playwright chromium' : (fs.existsSync('/Applications/Google Chrome.app') ? 'Google Chrome' : null); } catch { chrome = null; }
    rows.push(['browser (screen recordings)', chrome]);
    out(rows.map(([k, v]) => `${v ? '✓' : '✗'} ${k}${v ? `: ${v}` : ''}`).join('\n'), Object.fromEntries(rows));
  },

  async settings() {
    const patch = {};
    if (flags['brand-kit']) patch.brandKit = path.resolve(flags['brand-kit']);
    if (flags.broll) patch.brollLibrary = [].concat(flags.broll).map((p) => path.resolve(p));
    const s = Object.keys(patch).length ? saveSettings(patch) : loadSettings();
    out(JSON.stringify(s, null, 2), s);
  },

  async init() {
    const P = requireProject(projectDir());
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
    }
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
    const text = fs.existsSync(P.brief) ? fs.readFileSync(P.brief, 'utf8') : '(no brief: edit with the defaults)';
    out(`${text}\n\n---\nDefaults on this Mac: ${JSON.stringify(s.defaults)}\nBrand kit: ${s.brandKit}\nB-roll library: ${s.brollLibrary.join(', ')}`, { brief: text, settings: s });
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
    const t = (v, name) => { if (v == null || v === true) throw new UserError(`--${name} is needed`); return parseTime(v); };
    let msg;
    if (sub === 'split') { const id = splitClip(edit, t(flags.at, 'at')); if (!id) throw new UserError('no clip to split there (too close to a cut?)'); msg = `split: new clip ${id}`; }
    else if (sub === 'remove') {
      if (pos[2]) { if (!removeClip(edit, pos[2])) throw new UserError(`no clip ${pos[2]}`); msg = `removed clip ${pos[2]}`; }
      else { if (!removeRange(edit, t(flags.from, 'from'), t(flags.to, 'to'))) throw new UserError('nothing removed (empty range, or it would remove everything)'); msg = `removed out ${flags.from}–${flags.to}`; }
    } else if (sub === 'trim') {
      const id = pos[2];
      if (!id || !edit.clips.find((c) => c.id === id)) throw new UserError('usage: cdedit clip trim <clip id> [--in S] [--out S]  (source seconds)');
      trimClip(edit, id, { in: flags.in != null ? num(flags.in, 'in') : undefined, out: flags.out != null ? num(flags.out, 'out') : undefined });
      msg = `trimmed ${id}`;
    } else throw new UserError('usage: cdedit clip split --at OUT | remove <id> | remove --from OUT --to OUT | trim <id> --in S --out S');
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
    const punch = lay.clips.filter((c) => c.zoom > 1).length;
    if (punch) lines.push(`punch-ins on ${punch} clips`);
    out(lines.join('\n'), { duration: lay.duration, clips: lay.clips.length, overlays: ovs, zooms: zs });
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
    if (cuts.length) L.push(`cuts nearby: ${cuts.map((x) => tc(x)).join(', ')}`);
    out(L.join('\n'), { t: r2(t), source, clip: clip && { id: clip.id, start: clip.start, end: clip.end, zoom: clip.zoom || 1 }, before: before.join(' '), after: after.join(' '), onScreen, near, zooms: zoomsHere, free, cuts });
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

  /** Burned-in captions (off by default): cdedit captions [show|on|off] [--style pop|karaoke]. */
  async captions() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    if (sub === 'on') {
      const style = flags.style || edit.captions?.style || 'pop';
      if (!CAPTION_STYLES.includes(style)) throw new UserError(`--style is one of: ${CAPTION_STYLES.join(', ')}`);
      edit.captions = { style };
      saveEdit(P, edit);
    } else if (sub === 'off') {
      delete edit.captions;
      saveEdit(P, edit);
      return out('captions off', { captions: null });
    } else if (sub && sub !== 'show') throw new UserError('usage: cdedit captions [show|on|off] [--style pop|karaoke]');
    if (!edit.captions) return out('captions are off (turn them on with: cdedit captions on [--style pop|karaoke])', { captions: null });
    const lay = layout(edit), cues = cuesFor(P, edit, lay);
    if (!cues.length) throw new UserError('captions are on, but there are no words to show: run `cdedit transcribe` first');
    const lines = [`captions on (${edit.captions.style}): ${cues.length} groups over ${tc(lay.duration)}, off while graphics, titles and lower thirds are up`];
    for (const c of cues.slice(0, Number(flags.limit || 12))) lines.push(`  ${tc(c.start)}–${tc(c.end)}  ${c.words.map((w) => w.w).join(' ')}`);
    if (cues.length > Number(flags.limit || 12)) lines.push(`  … (${cues.length - Number(flags.limit || 12)} more; --limit N)`);
    lines.push('look at one with: cdedit frame --t <seconds>');
    out(lines.join('\n'), { captions: edit.captions, cues });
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
    const wantOverride = !!flags.override;
    const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
    const recorded = [];
    for (const p of pairs) {
      const i = p.indexOf('=');
      if (i < 1) throw new UserError(`not key=value: ${p}`);
      const k = p.slice(0, i), raw = p.slice(i + 1);
      let v; try { v = JSON.parse(raw); } catch { v = raw; }
      if (/^(clips|overlays|zooms|sources|version|rev|houseStyle|styleOverrides)$/.test(k)) {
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
    const id = sub || (flags.file ? freeId(edit, flags.kind === 'image' ? 'i' : flags.sync != null && flags.sync !== 'false' ? 'r' : 'b') : null);
    if (!id || !/^[A-Za-z][\w-]{0,31}$/.test(id)) throw new UserError('usage: cdedit place [<id>] --at ... (id: letters, digits, - or _; leave it out with --file for a new one)');
    const at = await resolveAt(P, edit);
    const gdir = path.join(P.graphics, id), sdir = path.join(P.screens, id);
    const prev = (edit.overlays || []).find((o) => o.id === id);
    guardMove(prev, at, 'overlay');
    let o = { ...(prev || {}), id, at };
    if (fs.existsSync(path.join(gdir, 'scene.json'))) {
      const sc = readJSON(path.join(gdir, 'scene.json'));
      const file = ['render.mov', 'render.mp4'].map((f) => path.join(gdir, f)).find((f) => fs.existsSync(f));
      if (!file) throw new UserError(`graphic ${id} isn't rendered yet: cdedit graphic render ${id}`);
      const sceneEntry = fs.existsSync(path.join(gdir, 'scene.html')) ? 'scene.html' : 'scene.mjs';
      Object.assign(o, { kind: sc.kind || 'graphic', layer: sc.layer, file: P.rel(file), scene: P.rel(path.join(gdir, sceneEntry)), rendered: sc.rendered, dur: flags.dur ? num(flags.dur, 'dur') : sc.duration, label: flags.label || sc.label || o.label });
      if (sc.minDur) o.minDur = sc.minDur; else delete o.minDur;
    } else if (fs.existsSync(path.join(sdir, 'screen.json'))) {
      const framed = path.join(sdir, 'framed.mp4'), rec = path.join(sdir, 'recording.mp4');
      const file = fs.existsSync(framed) ? framed : rec;
      const pr = await probe(file);
      Object.assign(o, { kind: 'screen', layer: 'full', file: P.rel(file), dur: flags.dur ? num(flags.dur, 'dur') : round3(pr.duration - (Number(flags.trim) || 0)), label: flags.label || o.label || readJSON(path.join(sdir, 'screen.json')).url || id });
    } else {
      if (!flags.file && !prev) throw new UserError(`nothing called ${id} in graphics/ or screens/: pass --file <path> --kind broll|image`);
      const file = flags.file ? path.resolve(String(flags.file)) : P.abs(prev.file);
      const pr = await probe(file);
      const kind = flags.kind || prev?.kind || (pr.image ? 'image' : flags.sync != null && flags.sync !== 'false' ? 'screen' : 'broll');
      if (!KINDS.includes(kind)) throw new UserError(`--kind must be one of ${KINDS.join(', ')}`);
      Object.assign(o, { kind, layer: flags.layer || prev?.layer || 'full', file: P.rel(file), dur: flags.dur ? num(flags.dur, 'dur') : prev?.dur ?? 3, label: flags.label || prev?.label || path.basename(file) });
      if (kind === 'broll') broll.markUsed(file, P.title);
    }
    if (flags.layer) o.layer = flags.layer;
    if (flags.trim != null) o.trim = num(flags.trim, 'trim');
    if (flags.speed != null) {
      if (String(flags.speed).toLowerCase() === 'auto') {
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
        const sp = num(flags.speed, 'speed');
        if (sp === 1) delete o.speed; else o.speed = sp;
      }
    }
    if (flags.fade != null) { o.fadeIn = num(flags.fade, 'fade'); o.fadeOut = num(flags.fade, 'fade'); }
    if (flags['fade-in'] != null) o.fadeIn = num(flags['fade-in'], 'fade-in');
    if (flags['fade-out'] != null) o.fadeOut = num(flags['fade-out'], 'fade-out');
    if (flags.fit) o.fit = flags.fit;
    if (flags.motion) o.motion = flags.motion === 'none' ? undefined : flags.motion;
    if (flags.volume != null) o.volume = num(flags.volume, 'volume');
    if (flags.note) o.note = String(flags.note);
    if (flags.focus) o.focus = String(flags.focus).split(',').map(Number);
    if (flags.sync != null && flags.sync !== 'false') {
      const file = P.abs(o.file);
      const srcs = flags.sync === true ? Object.keys(edit.sources) : [String(flags.sync)];
      let best = null;
      for (const src of srcs) {
        if (!edit.sources[src]) throw new UserError(`--sync: no source ${src}`);
        const r = await syncFile(P, edit, file, src);
        if (isGood(r) && (!best || r.confidence > best.confidence)) best = r;
      }
      if (flags['sync-start'] != null) best = { src: srcs[0], start: num(flags['sync-start'], 'sync-start') };
      if (!best) throw new UserError(`${path.basename(file)} doesn't line up with the A-roll by sound (cdedit sync "${o.file}" shows why). Place it unsynced, or pass --sync-start <source seconds> if you know where it starts`);
      o.sync = { src: best.src, start: best.start, duration: round3((await probe(file)).duration) };
      delete o.trim;
      if (!flags.kind && !prev?.kind) o.kind = 'screen';
    } else if (flags.sync === 'false') delete o.sync;
    if (flags.style) {
      if (!OVERLAY_STYLES.includes(flags.style)) throw new UserError(`--style must be ${OVERLAY_STYLES.join(' or ')}`);
      o.style = flags.style === 'full' ? undefined : flags.style;
    }
    if (flags['pip-pos']) {
      if (!PIP_POSITIONS.includes(flags['pip-pos'])) throw new UserError(`--pip-pos must be ${PIP_POSITIONS.join(', ')}`);
      o.pipPos = flags['pip-pos'] === 'bottom-right' ? undefined : flags['pip-pos'];
    }
    if (flags['pip-shape']) {
      if (!PIP_SHAPES.includes(flags['pip-shape'])) throw new UserError(`--pip-shape must be ${PIP_SHAPES.join(' or ')}`);
      o.pipShape = flags['pip-shape'] === 'circle' ? undefined : flags['pip-shape'];
    }
    if (flags['pip-size'] != null) o.pipSize = num(flags['pip-size'], 'pip-size');
    if (o.sync && !flags.label && !prev?.label) o.label = path.basename(o.file).replace(/\.[^.]+$/, '');
    edit.overlays = (edit.overlays || []).filter((x) => x.id !== id).concat(o);
    // An edge a few frames short of a cut leaves a sliver of face before the jump: put it on the cut.
    let snapped = [];
    if (o.layer === 'full' && !flags['no-snap']) {
      let cap;
      if (o.file && !o.scene && !o.sync) { const pf = await probe(P.abs(o.file)).catch(() => null); if (pf && !pf.image) cap = pf.duration; }
      snapped = fixSlivers(edit, { only: [id], maxDur: cap ? { [id]: cap } : {}, grow: true });
    }
    const placed = edit.overlays.find((x) => x.id === id) || o;
    const { errors, warnings } = check(edit);
    const mine = errors.filter((e) => e.includes(id));
    if (mine.length) throw new UserError(`can't place ${id}:\n- ${mine.join('\n- ')}`);
    saveEdit(P, edit);
    const s = srcToOut(layout(edit), placed.at);
    const snapNote = snapped.map((x) => (x.kind === 'transition'
      ? `\n  ↦ ${x.edge} overlapped ${x.gap.toFixed(2)} s across ${x.other}'s transition onto ${tc(x.to)} (animates into ${x.other}, not A-roll)`
      : `\n  ↦ ${x.edge === 'end' ? 'end' : 'start'} moved ${x.gap.toFixed(2)} s onto ${x.other ? x.other + "'s edge" : 'the cut'} at ${tc(x.to)} (no A-roll flash; --no-snap to reject instead)`)).join('') + (snapped.length && needsRender(placed) ? `\n  ↦ its length changed: cdedit graphic render ${id}` : '');
    out(`placed ${placed.id} (${placed.kind}, ${placed.layer}${placed.speed && placed.speed !== 1 ? `, ${placed.speed}×` : ''}) at ${tc(s.t)} for ${placed.dur}s${snapNote}${warnings.filter((w) => w.includes(id)).map((w) => `\n  ⚠ ${w}`).join('')}${errors.length ? `\n  (other errors remain: cdedit check)` : ''}`, placed);
  },

  async zoom() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const id = sub || freeId(edit, 'z');
    const at = await resolveAt(P, edit);
    guardMove((edit.zooms || []).find((x) => x.id === id), at, 'zoom');
    const z = { id, at, dur: num(flags.dur ?? 2.5, 'dur'), to: num(flags.to ?? 1.15, 'to'), style: flags.style || 'push' };
    if (flags.focus) z.focus = String(flags.focus).split(',').map(Number);
    if (flags.note) z.note = String(flags.note);
    edit.zooms = (edit.zooms || []).filter((x) => x.id !== id).concat(z);
    if (editStyle(P) === 'standard') {
      const zooms = resolveZooms(edit), added = zooms.find(z => z.id === id);
      const near = added && zooms.find(z => z.id !== id && Math.abs(z.start - added.start) < 45);
      if (near) throw new UserError('Standard leaves 45 seconds between zooms. Skip this one or move it away from ' + near.id);
    }
    const snappedZ = !flags['no-snap'] ? fixPushZooms(edit, { only: [id] }) : [];
    const { errors } = check(edit);
    const mine = errors.filter((e) => e.includes(id));
    if (mine.length) throw new UserError(`can't add zoom ${id}:\n- ${mine.join('\n- ')}`);
    saveEdit(P, edit);
    const warn = check(edit).warnings.filter((w) => new RegExp(`\\b${id}\\b`).test(w));
    const snapNote = snappedZ.map((x) => `\n  ↦ end snapped ${x.gap >= 0 ? '+' : ''}${x.gap.toFixed(2)} s onto the cut at ${tc(x.to)} (no snap-back jump)`).join('');
    out(`zoom ${id} at ${tc(srcToOut(layout(edit), at).t)} for ${edit.zooms.find((k) => k.id === id).dur}s to ${z.to}${snapNote}${warn.length ? `\n⚠ ${warn.join('\n⚠ ')}` : ''}`);
  },

  async remove() {
    const P = requireProject(projectDir()), edit = loadEdit(P);
    if (!removeItem(edit, sub)) throw new UserError(`nothing called ${sub} on the timeline`);
    saveEdit(P, edit);
    out(`removed ${sub}`);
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
    if (!id || !/^[A-Za-z][\w-]{0,31}$/.test(id)) throw new UserError(`usage: cdedit graphic ${sub || 'new|render|still'} <id>`);
    const dir = path.join(P.graphics, id);
    const kit = requireBrandKit(loadSettings());
    const edit = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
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
    // Changes made in the editor live on the placed overlay: props over scene.json's, position, animation.
    const placed = (edit?.overlays || []).find((x) => x.id === id && x.scene);
    const changes = (cfg) => ({ props: placed?.props ? { ...(cfg.props || {}), ...placed.props } : cfg.props || {}, element: placed && (placed.transform || placed.anim) ? { transform: placed.transform, anim: placed.anim } : null });
    const ctxSpatial = edit ? sceneContext(edit, placed || { layer: 'over', at: { src: Object.keys(edit.sources || {})[0], t: 0 } }) : { face: null, pipRect: null };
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
      const duration = placed?.dur ?? cfg.duration ?? 5;
      const t = flags.t != null ? num(flags.t, 't') : Math.max(0, duration * 0.72);
      const file = flags.out ? path.resolve(flags.out) : path.join(dir, `still-${t.toFixed(2)}.png`);
      const backdropPng = await backdropFor(cfg);
      await sceneStill(dir, t, file, { kit, width: Number(flags.width || 1280), fps: edit?.fps || 30, duration, ...changes(cfg), ...ctxSpatial, backdropPng });
      return out(file);
    }
    if (sub === 'render') {
      const cfg = readJSON(path.join(dir, 'scene.json'), {});
      const ch = changes(cfg);
      if (placed && !flags.dur) cfg.duration = placed.dur;
      cfg.minDur = minDuration(dir, ch.props) ?? undefined;
      if (flags.dur) {
        const d = num(flags.dur, 'dur');
        if (cfg.minDur && d < cfg.minDur - 0.02) throw new UserError(`${id} can't be ${d}s: its last beat needs ${cfg.minDur}s (move the beats earlier in props to make it shorter)`);
        cfg.duration = d;
      }
      if (cfg.minDur && cfg.duration < cfg.minDur - 0.02) throw new UserError(`${id} is ${cfg.duration}s but its last beat needs ${cfg.minDur}s: lengthen it (--dur) or move the beats earlier`);
      writeJSON(path.join(dir, 'scene.json'), cfg);
      log(`rendering ${id} (${cfg.duration}s, ${cfg.layer})`);
      const madeFrom = placed ? renderKey({ ...placed, dur: cfg.duration }) : null;
      const backdropPng = await backdropFor(cfg);
      const info = await renderScene(dir, { kit, id, width: edit?.width || 3840, height: edit?.height || 2160, fps: edit?.fps || 30, quick: !!flags.quick, force: !!flags.force, ...ch, ...ctxSpatial, backdropPng });
      if (!flags.quick && !flags.force && (cfg.libraryId || (!cfg.template && process.env.CDEDIT_AGENT))) {
        try {
          info.libraryId = publishDesign(dir, cfg, info);
          if (info.libraryId) log('Saved to Motion Gallery as ' + info.libraryId);
        } catch (e) { info.qa.warnings.push('Gallery save skipped: '+e.message); }
      }
      // Keep the timeline in step if it's placed. Re-read it: the app may have changed it while this rendered.
      const fresh = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
      if (fresh) {
        const edit = trackEdit(fresh);
        const o = (edit.overlays || []).find((x) => x.id === id);
        if (o) {
          o.file = P.rel(info.file || P.abs(o.file)); o.rendered = info.duration; o.renderedAt = info.renderedAt || new Date().toISOString(); o.layer = info.layer; o.preview = P.rel(info.preview);
          if (cfg.minDur) o.minDur = cfg.minDur; else delete o.minDur;
          // Background renders must not undo a newer drag/trim made while encoding.
          if (flags.dur && placed && o.dur === placed.dur) o.dur = info.duration;
          if (madeFrom && !flags.quick) o.renderKey = madeFrom; // still stale if the app changed it meanwhile
          saveEdit(P, edit);
        }
      }
      const qaWarns = info.qa?.warnings?.length ? `\nQA warnings:\n- ${info.qa.warnings.join('\n- ')}` : '';
      return out(`rendered ${id}: ${info.duration}s in ${info.seconds}s\n  ${info.file || '(quick: preview only)'}\n  look at: ${path.join(dir, 'sheet.jpg')}${qaWarns}`, info);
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
        fps: Number(flags.fps || 60),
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
      const kit = requireBrandKit(loadSettings());
      const blurBoxes = flags['blur-boxes'] ? jsonFlag(flags['blur-boxes'], 'blur-boxes') : null;
      const r = await frameRecording(dir, kit, {
        W: edit?.width || 3840,
        H: edit?.height || 2160,
        fps: flags.fps != null ? num(flags.fps, 'fps') : undefined,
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
      return out(`framed ${id} (${r.fps}fps, 10-bit HEVC${r.cursor ? ', smooth cursor' : ''}${r.zooms ? `, ${r.zooms} auto-zooms` : ''}${r.blurs ? `, ${r.blurs} blur masks` : ''}): ${r.file}`, r);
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
    const P = requireProject(projectDir()), edit = loadEdit(P);
    const codec = flags.codec || loadSettings().defaults.exportCodec || 'hevc';
    const stale = (edit.overlays || []).filter(needsRender);
    if (stale.length) throw new UserError(`not rendered yet, or changed since: ${stale.map((o) => o.id).join(', ')}. Run: ${stale.map((o) => `cdedit graphic render ${o.id}`).join(' && ')}`);
    let last = 0;
    const r = await render(P, edit, {
      quality: flags.draft ? 'draft' : 'final', codec, out: flags.out ? path.resolve(flags.out) : undefined,
      from: flags.from != null ? parseTime(flags.from) : 0, to: flags.to != null ? parseTime(flags.to) : Infinity,
      onProgress: (p) => {
        if (flags.progress === 'json') { console.log(JSON.stringify(p)); return; }
        if (p.phase === 'video' && Date.now() - last > 2000) { last = Date.now(); log(p.message); } else if (p.phase !== 'video' && p.message) log(p.message);
      },
    });
    out(`${r.file}\n${tc(r.duration)} at ${r.width}x${r.height} (${r.codec}) in ${Math.round(r.seconds)}s · voice ${r.loudness.after.toFixed(1)} LUFS, peak ${r.loudness.truePeak.toFixed(1)} dBTP`, r);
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
    const { files, offline } = await overlayFiles(P, edit);
    // Cut changes after placing can leave an overlay a few frames short of a cut: put those edges on the cut
    // (only on what the agent placed; the person's own elements just get the warning).
    const maxDur = {};
    for (const o of edit.overlays || []) if (o.file && files[o.file]?.duration && !files[o.file].image) maxDur[o.id] = files[o.file].duration;
    const snapped = fixSlivers(edit, { maxDur });
    for (const x of snapped) log(x.kind === 'transition' ? `${x.id}: ${x.edge} overlapped ${x.gap.toFixed(2)} s across ${x.other}'s transition onto ${tc(x.to)}` : `${x.id}: ${x.edge} moved ${x.gap.toFixed(2)} s onto ${x.other ? x.other + "'s edge" : 'the cut'} at ${tc(x.to)}`);
    for (const x of fixPushZooms(edit)) log(`${x.id}: push zoom end snapped onto the cut at ${tc(x.to)}`);
    const r = check(edit, { files });
    r.warnings.push(...continuityChecks(edit));
    checkMotion(P, edit, r);
    r.warnings.push(...offlineWarning(offline));
    const stale = (edit.overlays || []).filter(needsRender);
    if (stale.length) throw new UserError(`not finished: render ${stale.map((o) => `cdedit graphic render ${o.id}`).join(', ')}`);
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
