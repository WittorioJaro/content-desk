// The Edit step's timeline (`<Project>/Edit/edit.json`), shared by the editing toolkit (editor/, run by the agent)
// and the editor in the window. Pure functions only: no files, no DOM.
//
// The A-roll is a list of kept ranges of the sources (`clips`), played back to back. Everything placed on top
// (`overlays`: B-roll, graphics, titles, screen recordings; `zooms`) is anchored to a moment in a *source*
// (`at: { src, t }`), not to the output clock, so it stays on the words it belongs to when cuts change. Durations
// are output seconds.
//
//   {
//     version: 1, rev: 12, title, fps: 29.97, width: 3840, height: 2160,
//     sources:  { A1: { path, duration, fps, width, height, face?: { x, y, h } } },   (face: where the speaker is)
//     clips:    [ { id: "c1", src: "A1", in: 3.2, out: 10.5, zoom?: 1.12, focus?: [0.5, 0.4], gain?: -3 (dB), text?: "…" } ],
//     overlays: [ { id: "g1", kind: "graphic", layer: "full" | "over", file, preview?, scene?, rendered?,
//                   at: { src: "A1", t: 45.2 }, dur: 5, trim?: 0, label, note?, fadeIn?, fadeOut?, volume?, fit?, motion?,
//                   minDur?, sync?: { src: "A1", start: 19.27, duration: 286.6 }, style?: "full" | "pip" } ],
//     zooms:    [ { id: "z1", at: { src, t }, dur: 2.5, to: 1.15, focus: [0.5, 0.42], style: "push" | "punch" } ],
//     grade:    { look: "warm-cinema", strength: 0.5 },
//     audio:    { preset: "dji-mic-2", lufs: -14, truePeak: -1 },
//     reframe?: { x }, short?: { from, to },         (a vertical short: frame.mjs, shorts.mjs; clips may have reframe too)
//     sounds?:  [ … ],   (background music and sound effects: see sounds.mjs; absent = none)
//     captions?: { style, on?, position?, size?, …, cues?, fix? },   (burned-in captions; absent = off: caption-rules.mjs)
//     notes?:   "what the agent did and why"
//   }
//
// A *synced* overlay (`sync`) is a recording made at the same time as the A-roll, e.g. a screen recording of what
// the speaker was showing: its picture follows the A-roll through every cut (file time = source time - start), so
// it never drifts from the words. `style: "pip"` keeps the speaker in a circle over it.
// `minDur` (graphics): the shortest it can be without cutting off its last beat.
//
// Elements changed or made by hand in the editor (scene overlays): `props` (the scene's props, over its
// scene.json), `transform` { x, y, scale } (moved and resized on the picture, logical 1920x1080 px), `anim`
// { in, out, inDur, outDur } (entrance/exit picked from ANIMS), `user: true` (made in the editor: may overlap
// other elements on the "over" layer). `renderKey` is what the preview on disk was made from (needsRender).
// Export-size masters are made at export: `previewOnly: true` means only the preview is current, and
// `masterRenderKey` is what the master in `file` was made from (needsMasterRender). `brandKey` / `masterBrandKey`: the
// brand each was drawn in (absent: the house look). `edit.brand` is the video's brand, an id from the Brand page.

import { defaultStyleFields, inspectHouseStyle } from './house-style.mjs';
import { moveSound, setSoundDuration, dropSounds, checkSounds } from './sounds.mjs';
import { captionErrors } from './caption-rules.mjs';
import { frameErrors, windowFocus } from './frame.mjs';

export const VERSION = 1;
export const KINDS = ['graphic', 'title', 'lower-third', 'broll', 'screen', 'image'];
export const LAYERS = ['full', 'over'];
/** Kinds that are text on screen: at most one at a time (brand rule: one text element per beat). */
export const TEXT_KINDS = ['title', 'lower-third'];
export const ZOOM_STYLES = ['push', 'punch'];
export const OVERLAY_STYLES = ['full', 'pip'];
export const PIP_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
export const PIP_SHAPES = ['circle', 'rounded'];
/** Allowed native playback speeds for non-synced video overlays (e.g. 0.5 = 60 fps B-roll in 30 fps slow-mo). */
export const SPEED_RANGE = { min: 0.25, max: 4 };
export function overlaySpeed(o) {
  return o && typeof o.speed === 'number' && Number.isFinite(o.speed) ? o.speed : 1;
}
/** Entrance/exit styles for an element (`anim.in` / `anim.out`); "default" is the scene's own. */
export const ANIMS = ['default', 'none', 'fade', 'rise', 'pop', 'slide', 'wipe'];
/** Burned-in caption styles (`edit.captions.style`); see captions.mjs. */
export { CAPTION_STYLES } from './caption-rules.mjs';

/** What a scene overlay's render is made from: re-render when it changes. */
export function renderKey(o) {
  return JSON.stringify([r3(o.dur), o.props || null, o.transform || null, o.anim || null]);
}
/**
 * A scene overlay whose preview on disk is missing or out of date (length, props, position or animation, or drawn in
 * another brand). `brandKey` is the key of the project's brand ('' is the house look, which old renders were made in);
 * left out, the brand isn't looked at.
 */
export function needsRender(o, brandKey) {
  if (!o.scene) return false;
  if (!(o.preview || o.file) || o.rendered == null) return true;
  if (typeof brandKey === 'string' && (o.brandKey || '') !== brandKey) return true;
  if (o.renderKey != null) return o.renderKey !== renderKey(o);
  return Math.abs(o.rendered - o.dur) > 0.02 || !!(o.props || o.transform || o.anim);
}
/** A scene overlay without a current export-size master. Only the final export needs one: `cdedit render` makes it. */
export function needsMasterRender(o, brandKey) {
  if (!o?.scene) return false;
  if (o.previewOnly === true || !o.file || /(?:^|\/)preview\.(?:mp4|mov)$/.test(o.file)) return true;
  if (typeof brandKey === 'string' && (o.masterBrandKey || '') !== brandKey) return true;
  return o.masterRenderKey != null ? o.masterRenderKey !== renderKey(o) : needsRender(o);
}
const EPS = 0.04; // ~one frame

const r3 = (x) => Math.round(x * 1000) / 1000;

export function emptyEdit({ title = '', fps = 30, width = 1920, height = 1080 } = {}) {
  return {
    version: VERSION, rev: 0, title, fps, width, height,
    sources: {}, clips: [], overlays: [], zooms: [],
    ...defaultStyleFields(),
  };
}

/** Clips with their place on the output clock: [{ ...clip, start, end }] and the total duration. */
export function layout(edit) {
  let t = 0;
  const clips = (edit.clips || []).map((c) => {
    const d = Math.max(0, c.out - c.in);
    const o = { ...c, start: t, end: t + d };
    t += d;
    return o;
  });
  return { clips, duration: t };
}

const L = (x) => (x && x.clips && x.duration != null && x.clips[0]?.start != null ? x : layout(x));

/**
 * Source moment -> output time. If that moment was cut, the next kept moment of the same source (or the end of
 * the last clip before it). Returns { t, kept } (kept = false when it had to move).
 */
export function srcToOut(lay, at) {
  lay = L(lay);
  if (!at) return { t: 0, kept: false };
  for (const c of lay.clips) if (c.src === at.src && at.t >= c.in - 1e-6 && at.t < c.out) return { t: c.start + (at.t - c.in), kept: true };
  let next = null, prev = null;
  for (const c of lay.clips) {
    if (c.src !== at.src) continue;
    if (c.in > at.t && (!next || c.in < next.in)) next = c;
    if (c.out <= at.t && (!prev || c.out > prev.out)) prev = c;
  }
  if (next) return { t: next.start, kept: false };
  if (prev) return { t: prev.end, kept: false };
  return { t: 0, kept: false };
}

/** Output time -> the source moment playing then: { src, t, clip }. */
export function outToSrc(lay, T) {
  lay = L(lay);
  const cs = lay.clips;
  if (!cs.length) return null;
  const tt = Math.max(0, Math.min(T, lay.duration));
  let c = cs.find((k) => tt >= k.start && tt < k.end) || cs[cs.length - 1];
  return { src: c.src, t: r3(c.in + Math.min(tt, c.end) - c.start), clip: c.id };
}

/** Overlays with output start/end (sorted by start). */
export function resolveOverlays(edit, lay = layout(edit)) {
  return (edit.overlays || []).map((o) => {
    const { t, kept } = srcToOut(lay, o.at);
    const end = Math.min(t + Math.max(0, o.dur || 0), lay.duration);
    return { ...o, start: t, end, anchorCut: !kept };
  }).sort((a, b) => a.start - b.start);
}

export function resolveZooms(edit, lay = layout(edit)) {
  return (edit.zooms || []).map((z) => {
    const { t, kept } = srcToOut(lay, z.at);
    return { ...z, start: t, end: Math.min(t + Math.max(0, z.dur || 0), lay.duration), anchorCut: !kept };
  }).sort((a, b) => a.start - b.start);
}

/**
 * Where a synced overlay shows its recording, on the output clock: the parts of its span where the A-roll plays
 * its sync source and the recording has picture. [{ start, end, media }] (media = file time at start), contiguous
 * runs merged. `o` is a resolved overlay (with start/end).
 */
export function syncPieces(o, lay) {
  lay = L(lay);
  if (!o.sync) return [];
  const dur = o.sync.duration ?? Infinity, out = [];
  for (const c of lay.clips) {
    if (c.src !== o.sync.src) continue;
    let a = Math.max(o.start, c.start), b = Math.min(o.end, c.end);
    if (b - a < 1e-3) continue;
    let m = c.in + (a - c.start) - o.sync.start;
    if (m < 0) { a -= m; m = 0; }
    if (m + (b - a) > dur) b = a + (dur - m);
    if (b - a < 1e-3) continue;
    const p = out[out.length - 1];
    if (p && Math.abs(p.end - a) < 1e-3 && Math.abs(p.media + (p.end - p.start) - m) < 1e-3) p.end = b;
    else out.push({ start: a, end: b, media: m });
  }
  return out.map((p) => ({ start: r3(p.start), end: r3(p.end), media: r3(p.media) }));
}

/** File time of a synced overlay at output time T (null when the recording has no picture there). */
export function syncTime(o, lay, T) {
  const p = syncPieces(o, lay).find((x) => T >= x.start && T < x.end);
  return p ? p.media + (T - p.start) : null;
}

const easeInOut = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);

/** Animated zoom factor of one zoom at output time T (1 = none). Same curve as the export renders. */
export function zoomAt(z, T) {
  if (T < z.start || T >= z.end) return 1;
  const to = z.to || 1.12, d = z.end - z.start, p = (T - z.start) / d;
  if ((z.style || 'push') === 'push') return 1 + (to - 1) * easeInOut(Math.min(1, p));
  const ramp = Math.min(0.3, d / 3), local = T - z.start;
  const k = local < ramp ? easeInOut(local / ramp) : local > d - ramp ? easeInOut((d - local) / ramp) : 1;
  return 1 + (to - 1) * k;
}

/** Frame at output time T: which clip, the static punch-in and the animated zoom combined. */
export function framingAt(edit, lay, zooms, T) {
  const src = outToSrc(lay, T);
  const clip = src && lay.clips.find((c) => c.id === src.clip);
  const z = zooms.find((k) => T >= k.start && T < k.end);
  const scale = (clip?.zoom || 1) * (z ? zoomAt(z, T) : 1);
  const focus = z?.focus || clip?.focus || faceFocus(edit, clip?.src);
  return { scale, focus: windowFocus(edit, focus) };
}

/** Default zoom focus for a source: its speaker's face, else a bit above the middle. */
export function faceFocus(edit, src) {
  const f = edit?.sources?.[src]?.face;
  return f ? [f.x, f.y] : [0.5, 0.42];
}

/** The picture-in-picture speaker overlay defaults: height fraction, margin, and size bounds. */
export const PIP = { d: 0.27, margin: 0.05, minSize: 0.16, maxSize: 0.42 };

/**
 * What goes in the PiP window: a crop around the face of size `q` (fraction of frame height) centered on (x, y)
 * (fractions of the frame), from the overlay's pipFocus, the edit's, or the face of the source playing.
 */
export function pipCrop(edit, o, src) {
  const f = edit?.sources?.[src || o?.sync?.src || Object.keys(edit?.sources || {})[0]]?.face;
  const at = o?.pipFocus || edit?.pipFocus || (f ? [f.x, f.y + f.h * 0.18] : [0.5, 0.45]);
  const q = Math.min(1, Math.max(0.35, f ? f.h * 2.1 : 0.62));
  return { x: at[0], y: at[1], q };
}

/** Exact PiP placement & shape for a `W x H` frame, shared 1:1 by export (`render.mjs`) and preview (`edit.js`). */
export function pipLayout(W, H, o = {}) {
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  const side = Math.min(W, H);
  const shape = PIP_SHAPES.includes(o?.pipShape) ? o.pipShape : 'circle';
  const pos = PIP_POSITIONS.includes(o?.pipPos) ? o.pipPos : 'bottom-right';
  const size = Math.max(PIP.minSize, Math.min(PIP.maxSize, Number(o?.pipSize) || PIP.d));
  const margin = even(side * PIP.margin);
  const h = Math.min(side, even(side * size));
  const w = shape === 'rounded' ? Math.min(Math.max(2, W - 2 * margin), even(h * (4 / 3))) : h;
  const radius = shape === 'rounded' ? even(h * 0.12) : h / 2;
  const x = pos.endsWith('left') ? margin : W - w - margin;
  const y = pos.startsWith('top') ? margin : H - h - margin;
  return { x, y, w, h, radius, shape, pos, size, margin };
}

/** Logical 1920x1080 PiP bounding rect (matches export pipGeometry). */
export function pipLogicalRect(o = {}) {
  const g = pipLayout(1920, 1080, o);
  return { x: g.x, y: g.y, w: g.w, h: g.h };
}

/**
 * Spatial context for rendering an overlay scene (shared by live preview and export):
 * `{ face, pipRect }` where `face` is the active speaker's normalized face and `pipRect` is non-null if a PiP
 * overlay is visible during this overlay's span.
 */
export function sceneContext(edit, o, lay = null) {
  if (!edit) return { face: null, pipRect: null };
  const src = o?.at?.src || Object.keys(edit.sources || {})[0];
  const face = edit.sources?.[src]?.face || null;
  let pipRect = null;
  if (o && o.layer === 'over' && edit.clips?.length) {
    const L0 = lay || layout(edit);
    const ovs = resolveOverlays(edit, L0);
    const me = ovs.find((x) => x.id === o.id);
    const pipOv = me && ovs.find((x) => x.style === 'pip' && x.start < me.end && x.end > me.start);
    if (pipOv) pipRect = pipLogicalRect(pipOv);
  }
  return { face, pipRect };
}

// ---- edits the window makes --------------------------------------------------------------------------------

const bump = (edit) => { edit.rev = (edit.rev || 0) + 1; return edit; };

/** Moves an overlay (or zoom) so it starts at output time T. */
export function moveItem(edit, id, T) {
  const lay = layout(edit);
  const it = (edit.overlays || []).find((o) => o.id === id) || (edit.zooms || []).find((z) => z.id === id);
  if (!it) return moveSound(edit, id, T);
  const s = outToSrc(lay, Math.max(0, T));
  if (!s) return false;
  it.at = { src: s.src, t: s.t };
  bump(edit);
  return true;
}

/** Sets an overlay's (or zoom's) length in output seconds, within what its file allows (accounting for speed). */
export function setDuration(edit, id, dur, { maxDur } = {}) {
  const it = (edit.overlays || []).find((o) => o.id === id) || (edit.zooms || []).find((z) => z.id === id);
  if (!it) return setSoundDuration(edit, id, dur);
  let d = Math.max(0.3, it.minDur || 0, dur);
  const sp = overlaySpeed(it);
  if (maxDur != null) d = Math.min(d, Math.max(0.3, (maxDur - (it.trim || 0)) / sp));
  it.dur = r3(d);
  bump(edit);
  return true;
}

/** Removes an overlay, zoom or sound. The effects attached to a graphic go with it. */
export function removeItem(edit, id) {
  const n = (edit.overlays || []).length + (edit.zooms || []).length;
  edit.overlays = (edit.overlays || []).filter((o) => o.id !== id);
  edit.zooms = (edit.zooms || []).filter((z) => z.id !== id);
  const sounds = dropSounds(edit, id);
  if ((edit.overlays.length + edit.zooms.length) === n && !sounds) return false;
  bump(edit);
  return true;
}

/** Trims a clip's edges (in/out in source seconds), keeping it inside its source and at least 0.2 s long. */
export function trimClip(edit, id, { in: a, out: b } = {}) {
  const c = (edit.clips || []).find((k) => k.id === id);
  if (!c) return false;
  const src = edit.sources?.[c.src];
  const max = src?.duration ?? Infinity;
  if (a != null) c.in = r3(Math.max(0, Math.min(a, c.out - 0.2)));
  if (b != null) c.out = r3(Math.min(max, Math.max(b, c.in + 0.2)));
  bump(edit);
  return true;
}

/** A new clip id not used by anything else. */
function freshClipId(edit) {
  const used = new Set([...(edit.clips || []), ...(edit.overlays || []), ...(edit.zooms || []), ...(edit.sounds || [])].map((x) => x.id));
  let n = (edit.clips || []).length + 1;
  while (used.has(`c${n}`)) n++;
  return `c${n}`;
}

/** Splits the clip playing at output time T into two (the blade). Returns the new clip's id, or false. */
export function splitClip(edit, T) {
  const lay = layout(edit);
  const c = lay.clips.find((k) => T > k.start + 0.04 && T < k.end - 0.04);
  if (!c) return false;
  const at = r3(c.in + (T - c.start));
  const i = edit.clips.findIndex((k) => k.id === c.id);
  const orig = edit.clips[i];
  const b = { ...orig, id: freshClipId(edit), in: at };
  orig.out = at;
  edit.clips.splice(i + 1, 0, b);
  bump(edit);
  return b.id;
}

/** Removes output range [a, b) from the A-roll (splitting clips at its edges), closing the gap. */
export function removeRange(edit, a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const lay = layout(edit);
  a = Math.max(0, a);
  b = Math.min(lay.duration, b);
  if (b - a < 0.001) return false;
  // Intersect once in output time. The blade's 40 ms edge guard would
  // otherwise skip one-frame cuts and could leave a split after a failed edit.
  const kept = [];
  for (const [i, c] of lay.clips.entries()) {
    const orig = edit.clips[i];
    if (c.end <= a + 1e-7 || c.start >= b - 1e-7) {
      kept.push(orig);
      continue;
    }
    const left = r3(c.in + a - c.start);
    const right = r3(c.in + b - c.start);
    if (left > c.in) kept.push({ ...orig, out: left });
    if (right < c.out) kept.push({ ...orig, id: left > c.in ? freshClipId(edit) : c.id, in: right });
  }
  if (!kept.length) return false;
  edit.clips = kept;
  bump(edit);
  return true;
}

/** Ripple-trims the clip under output time T: drops its part before T (side "start") or after T ("end"). */
export function trimToPlayhead(edit, T, side) {
  const lay = layout(edit);
  const c = lay.clips.find((k) => T > k.start + 0.02 && T < k.end - 0.02);
  if (!c) return false;
  const at = r3(c.in + (T - c.start));
  return side === 'start' ? trimClip(edit, c.id, { in: at }) : trimClip(edit, c.id, { out: at });
}

/** A fingerprint of the cuts, to tell whether they were changed by hand since the cut plan made them. */
export function cutsKey(edit) {
  return (edit.clips || []).map((c) => `${c.src}:${c.in}-${c.out}`).join('|');
}

export function removeClip(edit, id) {
  const n = (edit.clips || []).length;
  edit.clips = (edit.clips || []).filter((c) => c.id !== id);
  if (edit.clips.length === n) return false;
  bump(edit);
  return true;
}

// ---- face slivers & full-frame transitions ---------------------------------------------------------------------

/**
 * A full-frame overlay whose edge lands just short of a cut or another full-frame overlay leaves a brief flash
 * (1-2+ frames) of A-roll. Gaps below this threshold are prohibited: close them (or overlap across exit/enter
 * animations so one full-frame visual transitions directly into the next, not into A-roll).
 */
export const SLIVER = 0.6;
const GAP_TOL = 0.0015; // tolerates r3 (1 ms) quantization noise when integer frames already meet

/** Output frame span [startF, endF) of a resolved overlay, matching render.mjs's Math.round(t * fps) 1:1. */
export function overlayFrameRange(o, fps = 30) {
  const r = fps > 0 ? fps : 30;
  const startF = Math.round(o.start * r);
  const endF = Math.round(o.end * r);
  return { startF, endF, startT: startF / r, endT: endF / r };
}

/** Seconds at the end of a full-frame overlay where its exit fade/animation exposes what sits behind it. */
export function exitAnimDur(o) {
  if (!o) return 0;
  const d = Math.max(0, o.dur ?? (o.end != null && o.start != null ? o.end - o.start : 0));
  const fade = o.fadeOut > 0 ? Math.min(o.fadeOut, d) : 0;
  const anim = o.anim?.out && o.anim.out !== 'default' && o.anim.out !== 'none'
    ? Math.min(o.anim.outDur ?? 0.4, d) : 0;
  return Math.max(fade, anim);
}

/** Seconds at the start of a full-frame overlay where its entrance fade/animation exposes what sits behind it. */
export function enterAnimDur(o) {
  if (!o) return 0;
  const d = Math.max(0, o.dur ?? (o.end != null && o.start != null ? o.end - o.start : 0));
  const fade = o.fadeIn > 0 ? Math.min(o.fadeIn, d) : 0;
  const anim = o.anim?.in && o.anim.in !== 'default' && o.anim.in !== 'none'
    ? Math.min(o.anim.inDur ?? 0.5, d) : 0;
  return Math.max(fade, anim);
}

/**
 * Maximum allowed overlap (s) between two consecutive `full`-layer overlays: allows overlapping by the exit/enter
 * animation duration (or a 1-2 frame safety buffer) so animations transition into the next visual, not A-roll,
 * while still rejecting arbitrary overlaps or either overlay swallowing the other.
 */
export function allowedFullOverlap(a, b, fps = 30) {
  const r = fps > 0 ? fps : 30;
  const trans = Math.max(exitAnimDur(a), enterAnimDur(b));
  const safety = Math.max(EPS, 2.5 / r);
  const max = trans > 0 ? trans + Math.max(EPS, 2 / r) : safety;
  const aDur = Math.max(0, a.end - a.start), bDur = Math.max(0, b.end - b.start);
  const cap = Math.max(0, Math.min(aDur, bDur) - Math.max(EPS, 1 / r));
  return Math.min(max, cap);
}

/**
 * Compositing plan for `full`-layer overlays, shared 1:1 by export (`render.mjs`) and preview (`edit.js`).
 * Returns `{ order, rank, suppressFadeOut }`:
 * - `order`: `full` overlays bottom-to-top so an outgoing exit animation draws ABOVE the incoming opaque overlay
 *   (animating out into the next clip, never A-roll), and an incoming entrance animation draws ABOVE the outgoing
 *   opaque overlay.
 * - `rank`: Map<id, number> (higher draws on top).
 * - `suppressFadeOut`: Set<id> of outgoing overlays whose `fadeOut` is covered by an overlapping incoming overlay's
 *   `fadeIn` on top (keeping the lower clip opaque so crossfades never bleed A-roll through).
 */
export function fullTransitionPlan(ovs, fps = 30) {
  const r = fps > 0 ? fps : 30;
  const full = (ovs || []).filter((o) => o.layer === 'full').sort((a, b) => a.start - b.start);
  const n = full.length;
  const adj = Array.from({ length: n }, () => []);
  const indeg = new Array(n).fill(0);
  const suppressFadeOut = new Set();
  for (let i = 0; i < n; i++) {
    const a = full[i], aR = overlayFrameRange(a, r);
    for (let j = i + 1; j < n; j++) {
      const b = full[j], bR = overlayFrameRange(b, r);
      if (bR.startF >= aR.endF) break;
      const aExit = exitAnimDur(a), bEnter = enterAnimDur(b);
      if (aExit > 0 && bEnter === 0) {
        adj[j].push(i);
        indeg[i]++;
      } else {
        adj[i].push(j);
        indeg[j]++;
        if (aExit > 0 && bEnter > 0 && bR.startF <= Math.round((a.end - aExit) * r) + 1) {
          suppressFadeOut.add(a.id);
        }
      }
    }
  }
  const order = [];
  const ready = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
  while (ready.length) {
    ready.sort((x, y) => x - y);
    const u = ready.shift();
    order.push(full[u]);
    for (const v of adj[u]) if (--indeg[v] === 0) ready.push(v);
  }
  if (order.length < n) for (const o of full) if (!order.includes(o)) order.push(o);
  const rank = new Map(order.map((o, i) => [o.id, i]));
  return { order, rank, suppressFadeOut };
}

/** Cuts on the output clock (clip boundaries, not the start or end of the video). */
export function cutTimes(lay) {
  lay = L(lay);
  return lay.clips.slice(1).map((c) => c.start);
}

/**
 * Every unintended brief flash/sliver of A-roll:
 * - a gap (< SLIVER, even 1-2 frames or > 1.5 ms) between two consecutive `full` overlays;
 * - an exit/entrance fade or animation between adjacent `full` overlays that exposes A-roll instead of overlapping;
 * - a `full` overlay starting or ending < SLIVER from a cut.
 * Returns [{ id, edge: 'end' | 'start', kind: 'gap' | 'transition' | 'cut', gap (s), frames, to, other?, fade? }].
 */
export function slivers(edit, lay = layout(edit)) {
  lay = L(lay);
  const fps = edit.fps || 30, cuts = cutTimes(lay), out = [];
  const full = resolveOverlays(edit, lay).filter((o) => o.layer === 'full' && o.end - o.start > 0.3);
  full.forEach((o, i) => {
    const aR = overlayFrameRange(o, fps);
    const next = full[i + 1];
    if (next) {
      const bR = overlayFrameRange(next, fps);
      const gapNext = next.start - o.end;
      const frameGap = bR.startF - aR.endF;
      const aExit = exitAnimDur(o), bEnter = enterAnimDur(next);
      const reqOverlap = Math.max(aExit, bEnter);
      if (gapNext < SLIVER && reqOverlap > 0) {
        if (aExit > 0 && bEnter === 0) {
          const aOpaqueEnd = o.end - aExit;
          const exposed = next.start - aOpaqueEnd;
          const exposedF = bR.startF - Math.round(aOpaqueEnd * fps);
          if (exposedF >= 1 || exposed > GAP_TOL) {
            out.push({ id: o.id, edge: 'end', kind: 'transition', fade: 'out', gap: r3(exposed), frames: Math.max(1, exposedF), to: r3(aOpaqueEnd), other: next.id });
            return;
          }
        } else if (bEnter > 0 && aExit === 0) {
          const bOpaqueStart = next.start + bEnter;
          const exposed = bOpaqueStart - o.end;
          const exposedF = Math.round(bOpaqueStart * fps) - aR.endF;
          if (exposedF >= 1 || exposed > GAP_TOL) {
            out.push({ id: o.id, edge: 'end', kind: 'transition', fade: 'in', gap: r3(exposed), frames: Math.max(1, exposedF), to: r3(bOpaqueStart), other: next.id });
            return;
          }
        } else {
          const targetStart = o.end - reqOverlap;
          const exposed = next.start - targetStart;
          const exposedF = bR.startF - Math.round(targetStart * fps);
          if (exposedF >= 1 || exposed > GAP_TOL) {
            out.push({ id: o.id, edge: 'end', kind: 'transition', fade: 'both', gap: r3(exposed), frames: Math.max(1, exposedF), to: r3(targetStart), other: next.id });
            return;
          }
        }
      }
      if ((frameGap >= 1 || gapNext > GAP_TOL) && gapNext < SLIVER) {
        out.push({ id: o.id, edge: 'end', kind: 'gap', gap: r3(gapNext), frames: Math.max(0, frameGap), to: r3(next.start), other: next.id });
        return;
      }
    }
    const c = cuts.find((t) => t > o.end && t - o.end < SLIVER && ((Math.round(t * fps) - aR.endF >= 1) || t - o.end > GAP_TOL) && t > o.start + 0.5);
    if (c != null && !(next && next.start <= c + GAP_TOL)) {
      out.push({ id: o.id, edge: 'end', kind: 'cut', gap: r3(c - o.end), frames: Math.max(0, Math.round(c * fps) - aR.endF), to: r3(c) });
    }
  });
  for (const o of full) {
    const oR = overlayFrameRange(o, fps);
    const prev = full.filter((x) => x !== o && x.end <= o.start + SLIVER).pop();
    if (prev && o.start - prev.end < SLIVER) continue; // reported on the previous overlay's end
    const c = [...cuts].reverse().find((t) => o.start > t && o.start - t < SLIVER && ((oR.startF - Math.round(t * fps) >= 1) || o.start - t > GAP_TOL) && t < o.end - 0.5);
    if (c != null) {
      out.push({ id: o.id, edge: 'start', kind: 'cut', gap: r3(o.start - c), frames: Math.max(0, oR.startF - Math.round(c * fps)), to: r3(c) });
    }
  }
  return out;
}

/**
 * Closes sliver gaps and overlaps adjacent transitions so A-roll never flashes between full-frame overlays or at cuts:
 * - a gap before a cut or next overlay extends the outgoing overlay (or slides a fixed-length graphic, or pulls back
 *   the incoming overlay's start when adjusting `other`);
 * - an exposed exit/enter animation between two consecutive full-frame overlays overlaps them across the transition
 *   so the exit animates directly into the next visual, not A-roll.
 * `only` limits which overlay ids may be modified (default: all non-`user` overlays).
 * `maxDur` maps an overlay id to its media file duration. `grow`: rendered graphics may change length too.
 * Returns what changed: [{ id, edge, kind, gap, to, other? }].
 */
export function fixSlivers(edit, { only, maxDur = {}, grow = false } = {}) {
  const done = [], tried = new Set();
  const canTouch = (id) => (only ? only.includes(id) : !(edit.overlays.find((o) => o.id === id)?.user));
  const mineOf = (e, id, other) => slivers(e).filter((x) => x.id === id || x.other === id || (other && (x.id === other || x.other === other))).length;

  const tryApply = (mutate, x) => {
    const trial = JSON.parse(JSON.stringify(edit));
    const lay = layout(trial);
    if (!mutate(trial, lay)) return false;
    if (mineOf(trial, x.id, x.other) >= mineOf(edit, x.id, x.other)) return false;
    // Allow fixing one sliver without introducing any brand-new non-sliver error (or increasing total errors).
    if (check(trial).errors.length >= check(edit).errors.length) return false;
    edit.overlays = trial.overlays;
    done.push(x);
    return true;
  };

  const capOf = (o) => (maxDur[o.id] != null && !o.sync ? (maxDur[o.id] - (o.trim || 0)) / overlaySpeed(o) : Infinity);
  const canGrowLen = (o) => !o.scene || grow;

  const pullStart = (trial, lay, targetId, newStart) => {
    const o = trial.overlays.find((k) => k.id === targetId);
    const r = resolveOverlays(trial, lay).find((k) => k.id === targetId);
    if (!o || !r) return false;
    const shift = r.start - newStart;
    if (shift <= 0 || newStart < 0) return false;
    const s = outToSrc(lay, newStart + 1e-4);
    if (!s) return false;
    const isMedia = !o.scene && !o.sync && o.kind !== 'image';
    const sp = overlaySpeed(o);
    if (canGrowLen(o)) {
      const nextTrim = isMedia ? Math.max(0, (o.trim || 0) - shift * sp) : (o.trim || 0);
      const cap = maxDur[o.id] != null && !o.sync ? (maxDur[o.id] - nextTrim) / sp : Infinity;
      if (r.end - newStart <= cap + 1e-6) {
        o.at = { src: s.src, t: r3(s.t) };
        o.dur = r3(r.end - newStart);
        if (isMedia && o.trim != null) o.trim = r3(nextTrim);
        return true;
      }
      // If file can't stretch longer, slide the overlay earlier keeping its length.
      o.at = { src: s.src, t: r3(s.t) };
      return true;
    }
    // Fixed-length graphic: slide earlier.
    o.at = { src: s.src, t: r3(s.t) };
    return true;
  };

  const extendEnd = (trial, lay, targetId, newEnd) => {
    const o = trial.overlays.find((k) => k.id === targetId);
    const r = resolveOverlays(trial, lay).find((k) => k.id === targetId);
    if (!o || !r) return false;
    const delta = newEnd - r.end;
    if (delta <= 0) return false;
    if (!canGrowLen(o)) {
      const s = outToSrc(lay, r.start + delta);
      if (!s) return false;
      o.at = { src: s.src, t: s.t };
      return true;
    }
    if (r.end - r.start + delta <= capOf(o) + 1e-6) {
      o.dur = r3(o.dur + delta);
      return true;
    }
    return false;
  };

  for (let pass = 0; pass < 20; pass++) {
    const lay = layout(edit);
    const list = slivers(edit, lay).filter((x) => !tried.has(`${x.id}:${x.edge}:${x.to}:${x.other || ''}`) && (canTouch(x.id) || (x.other && canTouch(x.other))));
    if (!list.length) break;
    const x = list[0];
    tried.add(`${x.id}:${x.edge}:${x.to}:${x.other || ''}`);

    if (x.kind === 'transition' && x.other) {
      let fixed = false;
      if (x.fade === 'in') {
        if (canTouch(x.id)) fixed = tryApply((tr, l) => extendEnd(tr, l, x.id, x.to), x);
        if (!fixed && canTouch(x.other)) {
          const rA = resolveOverlays(edit, lay).find((k) => k.id === x.id);
          const rB = resolveOverlays(edit, lay).find((k) => k.id === x.other);
          const targetStart = rA && rB ? rA.end - enterAnimDur(rB) : x.to;
          fixed = tryApply((tr, l) => pullStart(tr, l, x.other, targetStart), { ...x, id: x.other, edge: 'start', to: r3(targetStart) });
        }
      } else {
        // Outgoing overlay fades/animates out: pull incoming overlay earlier under the exit animation, else extend outgoing.
        if (canTouch(x.other)) fixed = tryApply((tr, l) => pullStart(tr, l, x.other, x.to), { ...x, id: x.other, edge: 'start' });
        if (!fixed && canTouch(x.id)) {
          const rA = resolveOverlays(edit, lay).find((k) => k.id === x.id);
          const rB = resolveOverlays(edit, lay).find((k) => k.id === x.other);
          const req = Math.max(exitAnimDur(rA), enterAnimDur(rB));
          const targetEnd = rB ? rB.start + req : x.to;
          fixed = tryApply((tr, l) => extendEnd(tr, l, x.id, targetEnd), { ...x, to: r3(targetEnd) });
        }
      }
      continue;
    }

    if (x.edge === 'end') {
      let fixed = false;
      if (canTouch(x.id)) fixed = tryApply((tr, l) => extendEnd(tr, l, x.id, x.to), x);
      if (!fixed && x.other && canTouch(x.other)) {
        const rA = resolveOverlays(edit, lay).find((k) => k.id === x.id);
        if (rA) fixed = tryApply((tr, l) => pullStart(tr, l, x.other, rA.end), { ...x, id: x.other, edge: 'start', to: r3(rA.end) });
      }
    } else if (canTouch(x.id)) {
      tryApply((tr, l) => pullStart(tr, l, x.id, x.to), x);
    }
  }
  if (done.length) bump(edit);
  return done;
}

/**
 * Push zooms stay zoomed in until their end, so ending mid-clip snaps instantaneously back to 1.0x.
 * Snaps any `push` zoom whose end sits within `SLIVER` (0.6 s) of a cut (or video end) onto that cut.
 */
export function fixPushZooms(edit, { only } = {}) {
  const lay = layout(edit), cuts = [...cutTimes(lay), lay.duration];
  const half = 0.5 / (edit.fps || 30);
  const done = [];
  for (const z of resolveZooms(edit, lay)) {
    if ((z.style || 'push') !== 'push') continue;
    if (only && !only.includes(z.id)) continue;
    const near = cuts.find((t) => Math.abs(t - z.end) > half && Math.abs(t - z.end) < SLIVER && t - z.start >= 0.5);
    if (near == null) continue;
    const raw = (edit.zooms || []).find((k) => k.id === z.id);
    if (!raw) continue;
    const prev = raw.dur;
    raw.dur = r3(near - z.start);
    if (check(edit).errors.some((e) => e.includes(z.id))) { raw.dur = prev; continue; }
    done.push({ id: z.id, gap: r3(near - z.end), to: r3(near) });
  }
  if (done.length) bump(edit);
  return done;
}

// ---- checks -------------------------------------------------------------------------------------------------

/**
 * Structural and house-style checks. `files` (optional) maps a file path to { duration } or null (missing), so
 * the toolkit can pass what it probed; the window passes nothing.
 * Returns { errors: [msg], warnings: [msg] }, each message naming the item and how to fix it.
 */
export function check(edit, { files } = {}) {
  const errors = [], warnings = [];
  const E = (m) => errors.push(m), W = (m) => warnings.push(m);
  if (edit.version !== VERSION) E(`version must be ${VERSION}`);
  for (const k of ['fps', 'width', 'height']) if (!(edit[k] > 0)) E(`${k} must be a positive number`);
  const ids = new Set();
  const uniq = (id, what) => {
    if (typeof id !== 'string' || !id) E(`every ${what} needs a string id`);
    else if (ids.has(id)) E(`duplicate id "${id}": ids must be unique across clips, overlays, zooms and sounds`);
    ids.add(id);
  };
  const sources = edit.sources || {};
  if (!Object.keys(sources).length) E('no sources: run `cdedit init` first');
  for (const [k, s] of Object.entries(sources)) {
    if (!s.path) E(`source ${k} has no path`);
    if (!(s.duration > 0)) E(`source ${k} has no duration`);
  }
  if (!(edit.clips || []).length) E('no clips: the A-roll is empty (run `cdedit cut apply`)');
  if (edit.brand != null && !(typeof edit.brand === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(edit.brand))) E('brand must be the id of a brand (cdedit brand list)');
  for (const m of captionErrors(edit)) E(m);
  for (const m of frameErrors(edit)) E(m);
  for (const c of edit.clips || []) {
    uniq(c.id, 'clip');
    const s = sources[c.src];
    if (!s) { E(`clip ${c.id}: unknown source "${c.src}"`); continue; }
    if (!(c.out > c.in)) E(`clip ${c.id}: out (${c.out}) must be after in (${c.in})`);
    if (c.in < -EPS || c.out > s.duration + EPS) E(`clip ${c.id}: ${c.in}–${c.out} is outside source ${c.src} (0–${s.duration})`);
    if (c.out - c.in < 0.25) W(`clip ${c.id} is only ${(c.out - c.in).toFixed(2)} s long: merge it or drop it`);
    if (c.zoom != null && !(c.zoom >= 1 && c.zoom <= 1.5)) E(`clip ${c.id}: zoom must be between 1 and 1.5 (got ${c.zoom})`);
    if (c.gain != null && !(c.gain >= -40 && c.gain <= 12)) E(`clip ${c.id}: gain is in dB, between -40 and 12 (got ${c.gain})`);
  }
  const lay = layout(edit);
  const atOk = (it, what) => {
    if (!it.at || !sources[it.at.src] || typeof it.at.t !== 'number') { E(`${what} ${it.id}: "at" must be { src: <source id>, t: <seconds in that source> }`); return false; }
    return true;
  };
  for (const o of edit.overlays || []) {
    uniq(o.id, 'overlay');
    if (!KINDS.includes(o.kind)) E(`overlay ${o.id}: kind must be one of ${KINDS.join(', ')}`);
    if (!LAYERS.includes(o.layer)) E(`overlay ${o.id}: layer must be "full" (replaces the picture) or "over" (on top, with transparency)`);
    if (!o.file && !o.scene) E(`overlay ${o.id}: no file`);
    if (!o.file && !o.preview && o.scene) W(`overlay ${o.id}: not rendered yet (cdedit graphic render ${o.id})`);
    if (o.transform && !(o.transform.scale > 0.05 && o.transform.scale < 20)) E(`overlay ${o.id}: transform.scale must be between 0.05 and 20`);
    if (o.anim) for (const k of ['in', 'out']) if (o.anim[k] && !ANIMS.includes(o.anim[k])) E(`overlay ${o.id}: anim.${k} must be one of ${ANIMS.join(', ')}`);
    if (!(o.dur > 0)) E(`overlay ${o.id}: dur must be > 0`);
    if ((o.trim || 0) < 0) E(`overlay ${o.id}: trim can't be negative`);
    if (o.speed != null) {
      if (typeof o.speed !== 'number' || !Number.isFinite(o.speed) || o.speed < SPEED_RANGE.min || o.speed > SPEED_RANGE.max) {
        E(`overlay ${o.id}: speed must be between ${SPEED_RANGE.min} and ${SPEED_RANGE.max} (got ${o.speed})`);
      }
      if (o.speed !== 1 && o.sync) E(`overlay ${o.id}: a synced recording cannot change speed (its picture follows the A-roll)`);
      if (o.speed !== 1 && (o.scene || o.kind === 'image')) E(`overlay ${o.id}: speed applies only to video overlays`);
    }
    if (!o.label) W(`overlay ${o.id}: add a short label (it's what the editor shows)`);
    atOk(o, 'overlay');
    if (o.minDur && o.dur < o.minDur - EPS) E(`overlay ${o.id}: ${o.dur}s is shorter than its animation needs (${o.minDur}s, or its last beat gets cut off): make it longer or move its beats earlier`);
    if (o.style && !OVERLAY_STYLES.includes(o.style)) E(`overlay ${o.id}: style must be ${OVERLAY_STYLES.join(' or ')}`);
    if (o.style === 'pip' && o.layer !== 'full') E(`overlay ${o.id}: style "pip" (the speaker overlay) needs layer "full"`);
    if (o.pipPos && !PIP_POSITIONS.includes(o.pipPos)) E(`overlay ${o.id}: pipPos must be one of ${PIP_POSITIONS.join(', ')}`);
    if (o.pipShape && !PIP_SHAPES.includes(o.pipShape)) E(`overlay ${o.id}: pipShape must be ${PIP_SHAPES.join(' or ')}`);
    if (o.pipSize != null && !(o.pipSize >= PIP.minSize && o.pipSize <= PIP.maxSize)) E(`overlay ${o.id}: pipSize must be between ${PIP.minSize} and ${PIP.maxSize}`);
    if (o.sync) {
      if (!sources[o.sync.src]) E(`overlay ${o.id}: sync.src "${o.sync.src}" is not a source`);
      if (typeof o.sync.start !== 'number') E(`overlay ${o.id}: sync.start must be the source time the recording starts at (run \`cdedit sync\`)`);
      if (o.trim) E(`overlay ${o.id}: a synced recording has no trim (its picture follows the A-roll)`);
    }
    if (files && o.file) {
      const f = files[o.file];
      const sp = overlaySpeed(o);
      if (f === null) E(`overlay ${o.id}: file not found: ${o.file}`);
      else if (f && f.duration > 0 && !f.image && !o.sync && (o.trim || 0) + o.dur * sp > f.duration + EPS) {
        if (o.scene) E(`overlay ${o.id}: ${o.dur}s is longer than its render (${f.duration.toFixed(2)}s): re-render it with \`cdedit graphic render ${o.id}\``);
        else if (sp !== 1) E(`overlay ${o.id}: trim ${o.trim || 0} + dur ${o.dur} × speed ${sp} (${((o.trim || 0) + o.dur * sp).toFixed(2)}s) runs past the end of ${o.file} (${f.duration.toFixed(2)}s)`);
        else E(`overlay ${o.id}: trim ${o.trim || 0} + dur ${o.dur} runs past the end of ${o.file} (${f.duration.toFixed(2)}s)`);
      }
    }
  }
  const ovs = resolveOverlays(edit, lay);
  const fps = edit.fps || 30;
  for (const layer of LAYERS) {
    // Elements made in the editor stack freely on the "over" layer (the person placed them on purpose).
    const xs = ovs.filter((o) => o.layer === layer && !(layer === 'over' && o.user));
    for (let i = 1; i < xs.length; i++) {
      const a = xs[i - 1], b = xs[i];
      const allow = layer === 'full' ? allowedFullOverlap(a, b, fps) : EPS;
      if (b.start < a.end - allow) E(`overlays ${a.id} and ${b.id} overlap on the "${layer}" layer (${a.start.toFixed(2)}–${a.end.toFixed(2)} and ${b.start.toFixed(2)}–${b.end.toFixed(2)}): move or shorten one`);
      if (layer === 'full' && i >= 2 && b.start < xs[i - 2].end - EPS) {
        E(`overlays ${xs[i - 2].id}, ${a.id} and ${b.id} stack three-deep on the "full" layer: only two may overlap for a transition`);
      }
    }
  }
  const texts = ovs.filter((o) => TEXT_KINDS.includes(o.kind));
  for (let i = 1; i < texts.length; i++) if (texts[i].start < texts[i - 1].end - EPS && !texts[i].user && !texts[i - 1].user) E(`${texts[i - 1].id} and ${texts[i].id}: two text elements on screen at once`);
  for (const o of ovs) {
    if (o.sync && sources[o.sync.src]) {
      const cover = syncPieces(o, lay).reduce((a, p) => a + p.end - p.start, 0);
      if (cover < 0.05) W(`overlay ${o.id}: the recording doesn't cover ${o.start.toFixed(2)}–${o.end.toFixed(2)} (it runs ${o.sync.src}@${o.sync.start}–${(o.sync.start + (o.sync.duration || 0)).toFixed(1)}): move it`);
      else if (cover < (o.end - o.start) * 0.9) W(`overlay ${o.id}: the recording covers only ${Math.round((cover / (o.end - o.start)) * 100)}% of it (the A-roll shows through the rest): shorten or move it`);
    }
    if (o.anchorCut) W(`overlay ${o.id}: its anchor (${o.at?.src} @ ${o.at?.t}s) was cut, so it moved to ${o.start.toFixed(2)}s`);
    if (o.start + o.dur > lay.duration + EPS) W(`overlay ${o.id} runs past the end of the video`);
  }
  for (const x of slivers(edit, lay)) {
    const frames = x.frames ?? Math.round(x.gap * fps);
    const frameTxt = frames === 1 ? '1 frame' : frames > 1 ? `${frames} frames` : `${Math.round(x.gap * 1000)} ms`;
    if (x.kind === 'transition') {
      const who = x.fade === 'in'
        ? `${x.other} animates in over A-roll right after ${x.id} (${frameTxt}, ${x.gap.toFixed(2)} s exposed)`
        : `${x.id} animates out into A-roll right before ${x.other} (${frameTxt}, ${x.gap.toFixed(2)} s exposed)`;
      E(`${who}: overlap ${x.id} and ${x.other} across the transition (put ${x.other}'s start on out ${x.to.toFixed(2)} or extend ${x.id}) so it animates into ${x.other}, not A-roll`);
    } else if (x.other) {
      E(`A-roll flashes for ${frameTxt} (${x.gap.toFixed(2)} s) between ${x.id} and ${x.other}: close the gap onto ${x.other}'s start (out ${x.to.toFixed(2)}) or leave at least ${SLIVER} s of A-roll`);
    } else if (x.edge === 'end') {
      E(`${x.id} ends ${x.gap.toFixed(2)} s (${frameTxt}) before a cut, so the face flashes and then jumps: put the edge on the cut (out ${x.to.toFixed(2)}) or at least ${SLIVER} s away`);
    } else {
      E(`${x.id} starts ${x.gap.toFixed(2)} s (${frameTxt}) after a cut, so the face flashes first: put the edge on the cut (out ${x.to.toFixed(2)}) or at least ${SLIVER} s away`);
    }
  }
  const zs = resolveZooms(edit, lay);
  for (const z of edit.zooms || []) {
    uniq(z.id, 'zoom');
    atOk(z, 'zoom');
    if (!(z.to >= 1.02 && z.to <= 1.5)) E(`zoom ${z.id}: "to" must be between 1.02 and 1.5`);
    if (!(z.dur >= 0.5)) E(`zoom ${z.id}: dur must be at least 0.5 s`);
    if (z.style && !ZOOM_STYLES.includes(z.style)) E(`zoom ${z.id}: style must be ${ZOOM_STYLES.join(' or ')}`);
    if (z.focus && !(Array.isArray(z.focus) && z.focus.length === 2 && z.focus.every((v) => v >= 0 && v <= 1))) E(`zoom ${z.id}: focus must be [x, y] between 0 and 1`);
  }
  for (let i = 1; i < zs.length; i++) if (zs[i].start < zs[i - 1].end - EPS) E(`zooms ${zs[i - 1].id} and ${zs[i].id} overlap`);
  const cutsAll = [...cutTimes(lay), lay.duration];
  for (const z of zs) {
    const full = ovs.find((o) => o.layer === 'full' && o.start < z.end && o.end > z.start);
    if (full && full.start <= z.start && full.end >= z.end) W(`zoom ${z.id} is completely hidden under ${full.id}`);
    // A `push` zoom stays zoomed in at its end; unless it ends on a cut, video end, or under a full-frame overlay,
    // the picture snaps instantly from `to` back to 1.0x.
    if ((z.style || 'push') === 'push') {
      const endsOnCut = cutsAll.some((t) => Math.abs(t - z.end) <= 0.15);
      const coveredAtEnd = ovs.some((o) => o.layer === 'full' && z.end >= o.start - 0.1 && z.end <= o.end + 0.1);
      if (!endsOnCut && !coveredAtEnd) {
        W(`zoom ${z.id} (push to ${z.to}) ends mid-clip at ${z.end.toFixed(2)}s, so the frame will snap back to 1.0x: extend it onto a cut or use --style punch`);
      }
    }
  }
  checkSounds(edit, { E, W, uniq, atOk, files, lay, ovs });
  const style = inspectHouseStyle(edit);
  for (const err of style.invalid) E(`style: ${err}`);
  for (const d of style.unrecorded) {
    E(`house style drift: ${d.path} is ${JSON.stringify(d.actual)} (house: ${JSON.stringify(d.house)}) without an explicit override; reset with \`cdedit style reset\` or record it with \`cdedit set ${d.path}=${JSON.stringify(d.actual)} --override --reason "..."\``);
  }
  for (const d of style.deviations) {
    if (d.overridden) W(`house style override: ${d.path} = ${JSON.stringify(d.actual)} (house: ${JSON.stringify(d.house)}) — "${d.reason}"`);
  }
  for (const s of style.staleOverrides) {
    W(`stale style override for ${s.path}: run \`cdedit style reset\` or clean up styleOverrides`);
  }
  return { errors, warnings };
}
