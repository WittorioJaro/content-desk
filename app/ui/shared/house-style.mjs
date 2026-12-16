// The single, versioned house style for Content Desk videos (look + sound).
//
// Imported by both the editing toolkit (editor/) and the app's Edit pane (app/ui/renderer/), so every project
// starts from the exact same defaults, cache keys invalidate whenever the house style changes, and any
// per-project deviation must be explicitly recorded in `edit.styleOverrides` with a reason.

export const LOOKS = Object.freeze(['warm-cinema', 'clean', 'none']);
export const AUDIO_PRESETS = Object.freeze(['dji-mic-2', 'neutral', 'none']);
export const EXPORT_CODECS = Object.freeze(['hevc', 'h264', 'prores']);

export const HOUSE_STYLE = Object.freeze({
  version: 3,
  colorVersion: 2,
  audioVersion: 2,
  grade: Object.freeze({
    look: 'warm-cinema',
    strength: 0.5,
    correction: Object.freeze({ exposure: 0, temp: 0, tint: 0 }),
  }),
  audio: Object.freeze({
    preset: 'dji-mic-2',
    lufs: -14,
    truePeak: -1,
  }),
  render: Object.freeze({
    codec: 'hevc',
    audioBitrate: '320k',
    sampleRate: 48000,
  }),
});

/** Stable fingerprint embedded in proxy, flat, and LUT cache keys. */
export function houseStyleFingerprint() {
  return `hs-v${HOUSE_STYLE.version}:c${HOUSE_STYLE.colorVersion}:a${HOUSE_STYLE.audioVersion}`;
}

/** Fresh copy of the default house style fields for a new edit.json. */
export function defaultStyleFields() {
  return {
    houseStyle: { version: HOUSE_STYLE.version },
    grade: { look: HOUSE_STYLE.grade.look, strength: HOUSE_STYLE.grade.strength },
    audio: { preset: HOUSE_STYLE.audio.preset, lufs: HOUSE_STYLE.audio.lufs, truePeak: HOUSE_STYLE.audio.truePeak },
  };
}

/** Effective grade + audio settings for rendering and proxies (missing fields fall back to HOUSE_STYLE). */
export function resolveStyle(edit) {
  const g = edit?.grade || {};
  const a = edit?.audio || {};
  return {
    grade: {
      look: g.look ?? HOUSE_STYLE.grade.look,
      strength: g.strength ?? HOUSE_STYLE.grade.strength,
    },
    audio: {
      preset: a.preset ?? HOUSE_STYLE.audio.preset,
      lufs: a.lufs ?? HOUSE_STYLE.audio.lufs,
      truePeak: a.truePeak ?? HOUSE_STYLE.audio.truePeak,
    },
  };
}

const STYLE_PATTERNS = [
  /^houseStyle(\.|$)/,
  /^styleOverrides(\.|$)/,
  /^grade(\.|$)/,
  /^audio(\.|$)/,
  /^sources\.[^.]+\.correct(\.|$)/,
  /^overlays\.[^.]+\.correct(\.|$)/,
];

/** True when a dotted edit.json key touches look, sound, or color correction (locked to house style). */
export function isStylePath(dotted) {
  return STYLE_PATTERNS.some((re) => re.test(String(dotted || '')));
}

/** The house-style default value for a canonical style path, or undefined if not a leaf style path. */
export function houseValueForPath(dotted) {
  switch (dotted) {
    case 'grade.look': return HOUSE_STYLE.grade.look;
    case 'grade.strength': return HOUSE_STYLE.grade.strength;
    case 'audio.preset': return HOUSE_STYLE.audio.preset;
    case 'audio.lufs': return HOUSE_STYLE.audio.lufs;
    case 'audio.truePeak': return HOUSE_STYLE.audio.truePeak;
    default: break;
  }
  const m = String(dotted).match(/^(?:sources|overlays)\.[^.]+\.correct\.(exposure|temp|tint)$/);
  if (m) return HOUSE_STYLE.grade.correction[m[1]];
  return undefined;
}

const numIn = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** Validates a single canonical style leaf key/value; returns an error message or null. */
export function validateStyleValue(dotted, value) {
  if (dotted === 'grade.look') return LOOKS.includes(value) ? null : `grade.look must be one of ${LOOKS.join(', ')} (got ${JSON.stringify(value)})`;
  if (dotted === 'grade.strength') return numIn(value, 0, 1) ? null : `grade.strength must be a number between 0 and 1 (got ${JSON.stringify(value)})`;
  if (dotted === 'audio.preset') return AUDIO_PRESETS.includes(value) ? null : `audio.preset must be one of ${AUDIO_PRESETS.join(', ')} (got ${JSON.stringify(value)})`;
  if (dotted === 'audio.lufs') return numIn(value, -24, -6) ? null : `audio.lufs must be a number between -24 and -6 (got ${JSON.stringify(value)})`;
  if (dotted === 'audio.truePeak') return numIn(value, -6, 0) ? null : `audio.truePeak must be a number between -6 and 0 (got ${JSON.stringify(value)})`;
  const m = String(dotted).match(/^(?:sources|overlays)\.[^.]+\.correct\.(exposure|temp|tint)$/);
  if (m) {
    const k = m[1];
    if (k === 'exposure') return numIn(value, -3, 3) ? null : `${dotted} must be a number between -3 and 3 (got ${JSON.stringify(value)})`;
    return numIn(value, -1, 1) ? null : `${dotted} must be a number between -1 and 1 (got ${JSON.stringify(value)})`;
  }
  return `unknown style setting "${dotted}"`;
}

function sameValue(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-6;
  return a === b;
}

/**
 * Compares `edit` against `HOUSE_STYLE`.
 *
 * Returns:
 * - `version`: current `HOUSE_STYLE.version`
 * - `editVersion`: version recorded on `edit.houseStyle?.version` (or null for legacy edits)
 * - `deviations`: every field whose value differs from `HOUSE_STYLE`
 *   `{ path, actual, house, overridden, reason, at }`
 * - `unrecorded`: deviations lacking a matching explicit entry + reason in `edit.styleOverrides`
 * - `staleOverrides`: entries in `edit.styleOverrides` whose value doesn't match the current edit
 * - `invalid`: structural validation errors on `grade`, `audio`, or `correct` fields
 * - `conforms`: true when there are no unrecorded drifts and no invalid style values
 * - `matchesHouse`: true when every style field equals `HOUSE_STYLE`
 */
export function inspectHouseStyle(edit) {
  const deviations = [];
  const invalid = [];
  const overrides = (edit && typeof edit.styleOverrides === 'object' && edit.styleOverrides) || {};
  const matchedOverrideKeys = new Set();

  const checkLeaf = (dotted, actual) => {
    const house = houseValueForPath(dotted);
    if (actual === undefined) return;
    const err = validateStyleValue(dotted, actual);
    if (err) invalid.push(err);
    if (sameValue(actual, house)) return;
    const rec = overrides[dotted];
    const validOverride = !!(rec && typeof rec === 'object' && sameValue(rec.value, actual) && typeof rec.reason === 'string' && rec.reason.trim().length >= 3);
    if (validOverride) matchedOverrideKeys.add(dotted);
    deviations.push({
      path: dotted,
      actual,
      house,
      overridden: validOverride,
      reason: validOverride ? rec.reason.trim() : null,
      at: validOverride && typeof rec.at === 'string' ? rec.at : null,
    });
  };

  if (edit?.grade) {
    checkLeaf('grade.look', edit.grade.look);
    checkLeaf('grade.strength', edit.grade.strength);
  }
  if (edit?.audio) {
    checkLeaf('audio.preset', edit.audio.preset);
    checkLeaf('audio.lufs', edit.audio.lufs);
    checkLeaf('audio.truePeak', edit.audio.truePeak);
  }
  for (const [id, s] of Object.entries(edit?.sources || {})) {
    if (!s?.correct || typeof s.correct !== 'object') continue;
    for (const k of ['exposure', 'temp', 'tint']) {
      if (s.correct[k] != null) checkLeaf(`sources.${id}.correct.${k}`, s.correct[k]);
    }
  }
  for (const o of edit?.overlays || []) {
    if (!o?.correct || typeof o.correct !== 'object') continue;
    for (const k of ['exposure', 'temp', 'tint']) {
      if (o.correct[k] != null) checkLeaf(`overlays.${o.id}.correct.${k}`, o.correct[k]);
    }
  }

  const staleOverrides = [];
  for (const [k, rec] of Object.entries(overrides)) {
    if (!matchedOverrideKeys.has(k)) staleOverrides.push({ path: k, record: rec });
  }

  const unrecorded = deviations.filter((d) => !d.overridden);
  return {
    version: HOUSE_STYLE.version,
    editVersion: edit?.houseStyle?.version ?? null,
    deviations,
    unrecorded,
    staleOverrides,
    invalid,
    conforms: unrecorded.length === 0 && invalid.length === 0,
    matchesHouse: deviations.length === 0 && invalid.length === 0,
  };
}

/** Records (or clears, if matching house) an explicit override on `edit` for a canonical style path. */
export function recordStyleOverride(edit, dotted, value, reason, now = new Date().toISOString()) {
  const house = houseValueForPath(dotted);
  if (house === undefined) throw new Error(`not a house-style leaf setting: ${dotted}`);
  const err = validateStyleValue(dotted, value);
  if (err) throw new Error(err);
  if (sameValue(value, house)) {
    if (edit.styleOverrides) {
      delete edit.styleOverrides[dotted];
      if (!Object.keys(edit.styleOverrides).length) delete edit.styleOverrides;
    }
    return { overridden: false, house };
  }
  if (typeof reason !== 'string' || reason.trim().length < 3) {
    throw new Error(`overriding ${dotted} requires a non-empty reason (at least 3 characters)`);
  }
  if (!edit.styleOverrides || typeof edit.styleOverrides !== 'object') edit.styleOverrides = {};
  edit.styleOverrides[dotted] = {
    value,
    house,
    reason: reason.trim(),
    at: now,
  };
  return { overridden: true, house };
}

/** Resets an edit's grade, audio, and per-source/overlay corrections back to HOUSE_STYLE and clears overrides. */
export function resetToHouseStyle(edit) {
  edit.houseStyle = { version: HOUSE_STYLE.version };
  edit.grade = { look: HOUSE_STYLE.grade.look, strength: HOUSE_STYLE.grade.strength };
  edit.audio = { preset: HOUSE_STYLE.audio.preset, lufs: HOUSE_STYLE.audio.lufs, truePeak: HOUSE_STYLE.audio.truePeak };
  for (const s of Object.values(edit.sources || {})) {
    if (s && 'correct' in s) delete s.correct;
  }
  for (const o of edit.overlays || []) {
    if (o && 'correct' in o) delete o.correct;
  }
  delete edit.styleOverrides;
  return edit;
}
