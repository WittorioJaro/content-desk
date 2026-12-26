// Where things live: the per-Mac editor settings (brand kit, B-roll library, defaults) and a project's Edit folder.
//
//   ~/Library/Application Support/ContentDesk/        (CONTENT_DESK_HOME overrides)
//     editor.json                                       settings below
//     editor/kit-cache/<hash>/                          copy of a brand kit kept elsewhere (see mirrorBrandKit)
//     editor/brands/<id>/                               brands made on the Brand page (see brand/store.mjs)
//     editor/sounds/                                    the sound library (see sound/library.mjs)
//     broll/index.json, broll/sheets/, broll/proxies/   the B-roll library index (see broll.mjs)
//
//   <Project>/                                          the project folder (Content Desk makes it)
//     Recordings/TAKE_…/TAKE_….mov (+ _transcript.json) takes from the Record step
//     Edit/                                             everything the Edit step makes
//       brief.md          what you asked for this edit (instructions + style settings)
//       edit.json         THE timeline (see timeline.mjs); the app's editor and the agent both edit it
//       job.json          the running/last agent job: phase, progress, messages
//       transcripts/      word-level transcripts per source (<src>.json)
//       analysis/         loudness envelope + pauses per source
//       cuts.md           the numbered segments with flags, for deciding bad takes
//       graphics/<id>/    scene.mjs + render.mov (final) + preview.mov + poster.jpg
//       screens/<id>/     screen recordings
//       sounds/           the music and effects this video uses (copies, see sound/library.mjs)
//       proxies/          small previews of every source, for the app's player
//       luts/             generated color LUTs
//       work/             scratch (render chunks); safe to delete
//     Exports/<title>.mp4                               the finished video
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJSON, writeJSON, UserError } from './util.mjs';
import { withLock } from './shared-state.mjs';
import { HOUSE_STYLE } from '../../app/ui/shared/house-style.mjs';
import { kitTheme } from './brand/theme.mjs';

export const EDITOR_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function dataRoot() {
  const env = process.env.CONTENT_DESK_HOME;
  return env ? path.resolve(env) : path.join(os.homedir(), 'Library', 'Application Support', 'ContentDesk');
}

export const DEFAULTS = {
  brandKit: path.join(EDITOR_ROOT, 'kit'),
  brollLibrary: [],
  defaults: {
    pace: 'tight',                        // tight | natural | raw: how much of the pauses survive
    look: HOUSE_STYLE.grade.look,         // locked to HOUSE_STYLE
    lookStrength: HOUSE_STYLE.grade.strength,
    audioPreset: HOUSE_STYLE.audio.preset,
    lufs: HOUSE_STYLE.audio.lufs,
    truePeak: HOUSE_STYLE.audio.truePeak,
    exportCodec: HOUSE_STYLE.render.codec,
    houseStyleVersion: HOUSE_STYLE.version,
  },
};

export function settingsFile() { return path.join(dataRoot(), 'editor.json'); }

export function loadSettings() {
  const s = readJSON(settingsFile(), {});
  // Machine settings may set pace/exportCodec/paths, but look & sound always stay locked to HOUSE_STYLE.
  return {
    ...DEFAULTS,
    ...s,
    brollLibrary: [].concat(s.brollLibrary ?? DEFAULTS.brollLibrary),
    defaults: {
      ...DEFAULTS.defaults,
      ...(s.defaults || {}),
      look: HOUSE_STYLE.grade.look,
      lookStrength: HOUSE_STYLE.grade.strength,
      audioPreset: HOUSE_STYLE.audio.preset,
      lufs: HOUSE_STYLE.audio.lufs,
      truePeak: HOUSE_STYLE.audio.truePeak,
      houseStyleVersion: HOUSE_STYLE.version,
    },
  };
}

export function saveSettings(patch) {
  withLock(settingsFile(), () => writeJSON(settingsFile(), { ...readJSON(settingsFile(), {}), ...patch }));
  return loadSettings();
}

export const brandsDir = () => path.join(dataRoot(), 'editor', 'brands');
/** A brand's id as it may appear in a path: what `brand new` makes, and nothing that could leave the folder. */
export const isBrandId = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(id);

/**
 * The folder of a brand: 'house' is the built-in kit, 'kit' (or nothing, as in projects from before brands) the one
 * set for this Mac, anything else one of the brands made here. A brand that's gone falls back to this Mac's.
 */
export function brandRoot(settings, id) {
  if (id === 'house') return DEFAULTS.brandKit;
  if (isBrandId(id) && id !== 'kit') {
    const dir = path.join(brandsDir(), id);
    if (fs.existsSync(path.join(dir, 'tokens.json'))) return dir;
  }
  return settings.brandKit;
}
/** The kit a video is drawn with: its own brand (`edit.brand`), else this Mac's. */
export const kitForEdit = (edit, settings = loadSettings()) => requireBrandKit(settings, edit?.brand);

/** The brand kit's files, checked. `id` picks a brand; without one it's this Mac's kit. */
export function brandKit(settings = loadSettings(), id) {
  return kitAt(brandRoot(settings, id));
}

/** The kit in a folder. `kit.theme` is null when it has the house look (see brand/theme.mjs). */
export function kitAt(root) {
  const f = (p) => path.join(root, p);
  const kit = {
    root,
    tokens: f('tokens.json'),
    fonts: { rubik: f('fonts/Rubik-Variable.ttf'), rubikItalic: f('fonts/Rubik-Italic-Variable.ttf'), mono: f('fonts/FiraMono-Medium.ttf'), monoRegular: f('fonts/FiraMono-Regular.ttf') },
    backgroundLoop: f('background/network-bg-3840x2160-loop20s-30fps.mp4'),
    backgroundStill: f('background/network-bg-3840x2160.png'),
    portrait: f('brand/portrait-cutout.webp'),
    mark: f('brand/favicon-mark.svg'),
    docs: ['README.md', '01-principles.md', '02-design-tokens.md', '03-motion.md', '04-visual-vocabulary.md', '05-qa-checklist.md'].map(f),
  };
  let theme;
  Object.defineProperty(kit, 'theme', { enumerable: true, configurable: true, get: () => (theme === undefined ? (theme = kitTheme(root, { fontCache: path.join(dataRoot(), 'editor', 'fonts'), bundled: DEFAULTS.brandKit })) : theme) });
  // A brand made here keeps its loop and still as plain names; the hand-made kit's names stay as they were.
  if (!fs.existsSync(kit.backgroundLoop)) { kit.backgroundLoop = f('background/loop.mp4'); kit.backgroundStill = f('background/still.png'); }
  return kit;
}

/** Copies `src` to `dest` unless it's there already with the same size and mtime. Returns the path to read. */
function mirrorFile(src, dest) {
  try {
    const from = fs.statSync(src);
    const have = fs.statSync(dest, { throwIfNoEntry: false });
    if (have && have.size === from.size && Math.abs(have.mtimeMs - from.mtimeMs) < 2) return dest;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    try {
      fs.copyFileSync(src, tmp, fs.constants.COPYFILE_FICLONE);
      fs.utimesSync(tmp, from.atimeMs / 1000, from.mtimeMs / 1000);
      fs.renameSync(tmp, dest);
    } finally { fs.rmSync(tmp, { force: true }); }
    return dest;
  } catch (e) {
    // macOS may refuse the folder now and have allowed it before: an earlier copy still works.
    return ['EPERM', 'EACCES'].includes(e.code) && fs.existsSync(dest) ? dest : src;
  }
}

/**
 * A kit in a folder macOS guards (~/Documents, ~/Desktop…) hangs the ffmpeg that reads it on a permission prompt, so
 * its fonts and backgrounds are read from a copy in <dataRoot>/editor/kit-cache. Kits already in the data folder or
 * the editor are returned as they are, and a file that can't be copied keeps its own path.
 */
export function mirrorBrandKit(kit) {
  const root = path.resolve(kit.root);
  const within = (dir) => root === dir || root.startsWith(dir + path.sep);
  if (within(dataRoot()) || within(EDITOR_ROOT)) return kit;
  const cache = path.join(dataRoot(), 'editor', 'kit-cache', createHash('sha256').update(root).digest('hex').slice(0, 16));
  const mirror = (file) => mirrorFile(file, path.join(cache, path.relative(kit.root, file)));
  const theme = kit.theme && { ...kit.theme, faces: kit.theme.faces.map((f) => (f.file.startsWith(root + path.sep) ? { ...f, file: mirror(f.file) } : f)) };
  return {
    ...kit,
    theme,
    fonts: Object.fromEntries(Object.entries(kit.fonts).map(([k, f]) => [k, mirror(f)])),
    backgroundLoop: mirror(kit.backgroundLoop),
    backgroundStill: mirror(kit.backgroundStill),
  };
}

export function requireBrandKit(settings, id) {
  const kit = mirrorBrandKit(brandKit(settings, id));
  if (!kit.theme && !Object.values(kit.fonts).every(file => fs.existsSync(file))) {
    throw new UserError(`The brand kit isn't at ${kit.root} (needs Rubik and Fira Mono in fonts/). Set it with: cdedit settings --brand-kit <folder>`);
  }
  return kit;
}

/** A project's paths. `dir` is the project folder (or anything inside it). */
export function project(dir) {
  let root = path.resolve(dir);
  // Accept the Edit folder or a file inside the project too.
  for (let p = root; p !== path.dirname(p); p = path.dirname(p)) {
    // A short is a project of its own inside its video's folder, also before it has an edit: never the video itself.
    if (path.basename(path.dirname(p)) === 'Shorts' && fs.existsSync(path.join(p, '..', '..', 'Edit'))) { root = p; break; }
    if (path.basename(p) === 'Edit' && fs.existsSync(path.join(p, '..', 'Recordings'))) { root = path.dirname(p); break; }
    if (fs.existsSync(path.join(p, 'Edit', 'edit.json')) || fs.existsSync(path.join(p, 'Recordings'))) { root = p; break; }
  }
  const edit = path.join(root, 'Edit');
  const P = {
    root,
    title: path.basename(root),
    recordings: path.join(root, 'Recordings'),
    edit,
    brief: path.join(edit, 'brief.md'),
    timeline: path.join(edit, 'edit.json'),
    job: path.join(edit, 'job.json'),
    transcripts: path.join(edit, 'transcripts'),
    analysis: path.join(edit, 'analysis'),
    cuts: path.join(edit, 'cuts.md'),
    cutPlan: path.join(edit, 'cut-plan.json'),
    graphics: path.join(edit, 'graphics'),
    screens: path.join(edit, 'screens'),
    sounds: path.join(edit, 'sounds'),
    proxies: path.join(edit, 'proxies'),
    luts: path.join(edit, 'luts'),
    work: process.env.CDEDIT_WORK || path.join(edit, 'work'),
    exports: path.join(root, 'Exports'),
    rel: (abs) => (abs.startsWith(root + path.sep) ? path.relative(root, abs) : abs),
    abs: (p) => (path.isAbsolute(p) ? p : path.join(root, p)),
  };
  return P;
}

export function requireProject(dir) {
  if (!dir) throw new UserError('Which project? Pass --project <folder> (or run inside the project folder).');
  const P = project(dir);
  if (!fs.existsSync(P.root)) throw new UserError(`No such folder: ${P.root}`);
  return P;
}
