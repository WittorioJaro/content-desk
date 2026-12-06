// Where things live: the per-Mac editor settings (brand kit, B-roll library, defaults) and a project's Edit folder.
//
//   ~/Library/Application Support/ContentDesk/        (CONTENT_DESK_HOME overrides)
//     editor.json                                       settings below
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
//       proxies/          small previews of every source, for the app's player
//       luts/             generated color LUTs
//       work/             scratch (render chunks); safe to delete
//     Exports/<title>.mp4                               the finished video
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJSON, writeJSON, UserError } from './util.mjs';

export const EDITOR_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function dataRoot() {
  const env = process.env.CONTENT_DESK_HOME;
  return env ? path.resolve(env) : path.join(os.homedir(), 'Library', 'Application Support', 'ContentDesk');
}

export const DEFAULTS = {
  brandKit: path.join(os.homedir(), 'Documents/Projects/victorjaro-site/assets'),
  brollLibrary: ['/Volumes/Media/Youtube/LongForm/B-roll'],
  defaults: {
    pace: 'tight',            // tight | natural | raw: how much of the pauses survive
    look: 'warm-cinema',      // warm-cinema | clean | none
    lookStrength: 0.8,
    audioPreset: 'dji-mic-2', // dji-mic-2 | neutral | none
    lufs: -14,
    truePeak: -1,
    exportCodec: 'hevc',      // hevc (10-bit, default) | h264 | prores
  },
};

export function settingsFile() { return path.join(dataRoot(), 'editor.json'); }

export function loadSettings() {
  const s = readJSON(settingsFile(), {});
  return {
    ...DEFAULTS,
    ...s,
    brollLibrary: [].concat(s.brollLibrary ?? DEFAULTS.brollLibrary),
    defaults: { ...DEFAULTS.defaults, ...(s.defaults || {}) },
  };
}

export function saveSettings(patch) {
  const cur = readJSON(settingsFile(), {});
  const next = { ...cur, ...patch };
  writeJSON(settingsFile(), next);
  return loadSettings();
}

/** The brand kit's files, checked. */
export function brandKit(settings = loadSettings()) {
  const root = settings.brandKit;
  const f = (p) => path.join(root, p);
  const kit = {
    root,
    tokens: f('tokens.json'),
    fonts: { rubik: f('fonts/Rubik-Variable.ttf'), rubikItalic: f('fonts/Rubik-Italic-Variable.ttf'), mono: f('fonts/FiraMono-Medium.ttf'), monoRegular: f('fonts/FiraMono-Regular.ttf') },
    network: f('background/network-field.js'),
    backgroundLoop: f('background/network-bg-3840x2160-loop20s-30fps.mp4'),
    backgroundStill: f('background/network-bg-3840x2160.png'),
    portrait: f('brand/portrait-cutout.webp'),
    mark: f('brand/favicon-mark.svg'),
    docs: ['README.md', '01-principles.md', '02-design-tokens.md', '03-motion.md', '04-visual-vocabulary.md', '05-qa-checklist.md'].map(f),
  };
  return kit;
}

export function requireBrandKit(settings) {
  const kit = brandKit(settings);
  if (!fs.existsSync(kit.network) || !fs.existsSync(kit.fonts.rubik)) {
    throw new UserError(`The brand kit isn't at ${kit.root} (needs background/network-field.js and fonts/). Set it with: cdedit settings --brand-kit <folder>`);
  }
  return kit;
}

/** A project's paths. `dir` is the project folder (or anything inside it). */
export function project(dir) {
  let root = path.resolve(dir);
  // Accept the Edit folder or a file inside the project too.
  for (let p = root; p !== path.dirname(p); p = path.dirname(p)) {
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
    proxies: path.join(edit, 'proxies'),
    luts: path.join(edit, 'luts'),
    work: path.join(edit, 'work'),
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
