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
//     captions?: { style: "pop" | "karaoke" },   (burned-in captions from the transcript; absent = off)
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
// other elements on the "over" layer). `renderKey` is what the render on disk was made from (needsRender).

import { defaultStyleFields, inspectHouseStyle } from './house-style.mjs';

export const VERSION = 1;
export const KINDS = ['graphic', 'title', 'lower-third', 'broll', 'screen', 'image'];
export const LAYERS = ['full', 'over'];
/** Kinds that are text on screen: at most one at a time (brand rule: one text element per beat). */
export const TEXT_KINDS = ['title', 'lower-third'];
export const ZOOM_STYLES = ['push', 'punch'];
export const OVERLAY_STYLES = ['full', 'pip'];
/** Entrance/exit styles for an element (`anim.in` / `anim.out`); "default" is the scene's own. */
export const ANIMS = ['default', 'none', 'fade', 'rise', 'pop', 'slide', 'wipe'];
/** Burned-in caption styles (`edit.captions.style`); see captions.mjs. */
export const CAPTION_STYLES = ['pop', 'karaoke'];

/** What a scene overlay's render is made from: re-render when it changes. */
export function renderKey(o) {
  return JSON.stringify([r3(o.dur), o.props || null, o.transform || null, o.anim || null]);
}
/** A scene overlay whose render on disk is missing or out of date (length, props, position or animation). */
export function needsRender(o) {
  if (!o.scene) return false;
  if (!o.file || o.rendered == null) return true;
  if (o.renderKey != null) return o.renderKey !== renderKey(o);
  return Math.abs(o.rendered - o.dur) > 0.02 || !!(o.props || o.transform || o.anim);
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
  return { scale, focus };
}

/** Default zoom focus for a source: its speaker's face, else a bit above the middle. */
export function faceFocus(edit, src) {
  const f = edit?.sources?.[src]?.face;
  return f ? [f.x, f.y] : [0.5, 0.42];
}

/** The picture-in-picture circle: diameter and margin as fractions of the frame height. */
export const PIP = { d: 0.27, margin: 0.05 };

/**
 * What goes in the circle: a square of side `q` (fraction of frame height) centered on (x, y) (fractions of the
 * frame), from the overlay's pipFocus, the edit's, or the face of the source playing.
 */
export function pipCrop(edit, o, src) {
  const f = edit?.sources?.[src || o?.sync?.src || Object.keys(edit?.sources || {})[0]]?.face;
  const at = o?.pipFocus || edit?.pipFocus || (f ? [f.x, f.y + f.h * 0.18] : [0.5, 0.45]);
  const q = Math.min(1, Math.max(0.35, f ? f.h * 2.1 : 0.62));
  return { x: at[0], y: at[1], q };
}

/** Logical 1920x1080 PiP circle bounding rect (matches export pipGeometry). */
export function pipLogicalRect() {
  const d = Math.round((1080 * PIP.d) / 2) * 2;
  const m = Math.round((1080 * PIP.margin) / 2) * 2;
  return { x: 1920 - d - m, y: 1080 - d - m, w: d, h: d };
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
    if (me && ovs.some((x) => x.style === 'pip' && x.start < me.end && x.end > me.start)) pipRect = pipLogicalRect();
  }
  return { face, pipRect };
}

// ---- edits the window makes --------------------------------------------------------------------------------

const bump = (edit) => { edit.rev = (edit.rev || 0) + 1; return edit; };

/** Moves an overlay (or zoom) so it starts at output time T. */
export function moveItem(edit, id, T) {
  const lay = layout(edit);
  const it = (edit.overlays || []).find((o) => o.id === id) || (edit.zooms || []).find((z) => z.id === id);
  if (!it) return false;
  const s = outToSrc(lay, Math.max(0, T));
  if (!s) return false;
  it.at = { src: s.src, t: s.t };
  bump(edit);
  return true;
}

/** Sets an overlay's (or zoom's) length in output seconds, within what its file allows. */
export function setDuration(edit, id, dur, { maxDur } = {}) {
  const it = (edit.overlays || []).find((o) => o.id === id) || (edit.zooms || []).find((z) => z.id === id);
  if (!it) return false;
  let d = Math.max(0.3, it.minDur || 0, dur);
  if (maxDur != null) d = Math.min(d, maxDur - (it.trim || 0));
  it.dur = r3(d);
  bump(edit);
  return true;
}

export function removeItem(edit, id) {
  const n = (edit.overlays || []).length + (edit.zooms || []).length;
  edit.overlays = (edit.overlays || []).filter((o) => o.id !== id);
  edit.zooms = (edit.zooms || []).filter((z) => z.id !== id);
  if ((edit.overlays.length + edit.zooms.length) === n) return false;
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
  const used = new Set([...(edit.clips || []), ...(edit.overlays || []), ...(edit.zooms || [])].map((x) => x.id));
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

// ---- face slivers ----------------------------------------------------------------------------------------------

/**
 * A full-frame overlay whose edge lands just short of a cut leaves a sliver of the A-roll: the face shows for a few
 * frames and then jumps (worse when the next clip is punched in). Edges closer to a cut than this go onto it.
 */
export const SLIVER = 0.6;

/** Cuts on the output clock (clip boundaries, not the start or end of the video). */
export function cutTimes(lay) {
  lay = L(lay);
  return lay.clips.slice(1).map((c) => c.start);
}

/**
 * Every sliver of A-roll between a full-frame overlay and a cut (or the next full-frame overlay):
 * [{ id, edge: 'end' | 'start', gap (s), to (output time the edge belongs on), other? (overlay id) }].
 */
export function slivers(edit, lay = layout(edit)) {
  lay = L(lay);
  const half = 0.5 / (edit.fps || 30), cuts = cutTimes(lay), out = [];
  const full = resolveOverlays(edit, lay).filter((o) => o.layer === 'full' && o.end - o.start > 0.3);
  full.forEach((o, i) => {
    const next = full[i + 1];
    const gapNext = next ? next.start - o.end : Infinity;
    if (gapNext > half && gapNext < SLIVER) { out.push({ id: o.id, edge: 'end', gap: r3(gapNext), to: r3(next.start), other: next.id }); return; }
    const c = cuts.find((t) => t - o.end > half && t - o.end < SLIVER && t > o.start + 0.5);
    if (c != null && !(next && next.start < c)) out.push({ id: o.id, edge: 'end', gap: r3(c - o.end), to: r3(c) });
  });
  for (const o of full) {
    const prev = full.filter((x) => x !== o && x.end <= o.start + 1e-6).pop();
    if (prev && o.start - prev.end < SLIVER) continue; // reported as the previous one's end
    const c = [...cuts].reverse().find((t) => o.start - t > half && o.start - t < SLIVER && t < o.end - 0.5);
    if (c != null) out.push({ id: o.id, edge: 'start', gap: r3(o.start - c), to: r3(c) });
  }
  return out;
}

/**
 * Puts sliver edges on the cut: an end is extended to it (or, for a rendered graphic, which keeps its length, the
 * graphic slides later); a start moves back to it and the overlay grows so its end stays. `only` limits it to some
 * overlays (default: all but the ones made by hand). `maxDur` maps an overlay id to the longest it can be (its file).
 * `grow`: a graphic may change length too (it then needs a new render).
 * Returns what changed: [{ id, edge, gap, to }].
 */
export function fixSlivers(edit, { only, maxDur = {}, grow = false } = {}) {
  const done = [], tried = new Set();
  const mineOf = (e, id) => slivers(e).filter((x) => x.id === id || x.other === id).length;
  for (let pass = 0; pass < 20; pass++) {
    const lay = layout(edit);
    const list = slivers(edit, lay).filter((x) => !tried.has(`${x.id}:${x.edge}:${x.to}`) && (only ? only.includes(x.id) : !(edit.overlays.find((o) => o.id === x.id)?.user)));
    if (!list.length) break;
    const x = list[0];
    tried.add(`${x.id}:${x.edge}:${x.to}`);
    // Try it on a copy: keep it only if this overlay ends up with fewer slivers (a graphic keeps its length, so
    // moving one edge moves the other too).
    const trial = JSON.parse(JSON.stringify(edit));
    const o = trial.overlays.find((k) => k.id === x.id), r = resolveOverlays(trial, lay).find((k) => k.id === x.id);
    if (!o || !r) continue;
    const cap = maxDur[o.id] != null && !o.sync ? maxDur[o.id] - (o.trim || 0) : Infinity;
    const fixed = !o.scene || grow; // its length can change
    if (x.edge === 'end') {
      if (!fixed) { const s = outToSrc(lay, r.start + x.gap); if (!s) continue; o.at = { src: s.src, t: s.t }; }
      else if (r.end - r.start + x.gap <= cap + 1e-6) o.dur = r3(o.dur + x.gap);
      else continue;
    } else {
      if (fixed && r.end - r.start + x.gap > cap + 1e-6) continue;
      const s = outToSrc(lay, x.to + 1e-4);
      if (!s) continue;
      o.at = { src: s.src, t: r3(s.t) };
      if (fixed) o.dur = r3(o.dur + x.gap);
    }
    if (mineOf(trial, x.id) >= mineOf(edit, x.id) || check(trial).errors.length > check(edit).errors.length) continue;
    const ov = edit.overlays.find((k) => k.id === x.id);
    ov.at = o.at; ov.dur = o.dur;
    done.push(x);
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
    else if (ids.has(id)) E(`duplicate id "${id}": ids must be unique across clips, overlays and zooms`);
    ids.add(id);
  };
  const sources = edit.sources || {};
  if (!Object.keys(sources).length) E('no sources: run `cdedit init` first');
  for (const [k, s] of Object.entries(sources)) {
    if (!s.path) E(`source ${k} has no path`);
    if (!(s.duration > 0)) E(`source ${k} has no duration`);
  }
  if (!(edit.clips || []).length) E('no clips: the A-roll is empty (run `cdedit cut apply`)');
  if (edit.captions != null && !CAPTION_STYLES.includes(edit.captions?.style)) E(`captions.style must be one of ${CAPTION_STYLES.join(', ')} (cdedit captions on --style …)`);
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
    if (!o.file && o.scene) W(`overlay ${o.id}: not rendered yet (cdedit graphic render ${o.id})`);
    if (o.transform && !(o.transform.scale > 0.05 && o.transform.scale < 20)) E(`overlay ${o.id}: transform.scale must be between 0.05 and 20`);
    if (o.anim) for (const k of ['in', 'out']) if (o.anim[k] && !ANIMS.includes(o.anim[k])) E(`overlay ${o.id}: anim.${k} must be one of ${ANIMS.join(', ')}`);
    if (!(o.dur > 0)) E(`overlay ${o.id}: dur must be > 0`);
    if ((o.trim || 0) < 0) E(`overlay ${o.id}: trim can't be negative`);
    if (!o.label) W(`overlay ${o.id}: add a short label (it's what the editor shows)`);
    atOk(o, 'overlay');
    if (o.minDur && o.dur < o.minDur - EPS) E(`overlay ${o.id}: ${o.dur}s is shorter than its animation needs (${o.minDur}s, or its last beat gets cut off): make it longer or move its beats earlier`);
    if (o.style && !OVERLAY_STYLES.includes(o.style)) E(`overlay ${o.id}: style must be ${OVERLAY_STYLES.join(' or ')}`);
    if (o.style === 'pip' && o.layer !== 'full') E(`overlay ${o.id}: style "pip" (the speaker in a circle) needs layer "full"`);
    if (o.sync) {
      if (!sources[o.sync.src]) E(`overlay ${o.id}: sync.src "${o.sync.src}" is not a source`);
      if (typeof o.sync.start !== 'number') E(`overlay ${o.id}: sync.start must be the source time the recording starts at (run \`cdedit sync\`)`);
      if (o.trim) E(`overlay ${o.id}: a synced recording has no trim (its picture follows the A-roll)`);
    }
    if (files && o.file) {
      const f = files[o.file];
      if (f === null) E(`overlay ${o.id}: file not found: ${o.file}`);
      else if (f && f.duration > 0 && !f.image && !o.sync && (o.trim || 0) + o.dur > f.duration + EPS) {
        if (o.scene) E(`overlay ${o.id}: ${o.dur}s is longer than its render (${f.duration.toFixed(2)}s): re-render it with \`cdedit graphic render ${o.id}\``);
        else E(`overlay ${o.id}: trim ${o.trim || 0} + dur ${o.dur} runs past the end of ${o.file} (${f.duration.toFixed(2)}s)`);
      }
    }
  }
  const ovs = resolveOverlays(edit, lay);
  for (const layer of LAYERS) {
    // Elements made in the editor stack freely on the "over" layer (the person placed them on purpose).
    const xs = ovs.filter((o) => o.layer === layer && !(layer === 'over' && o.user));
    for (let i = 1; i < xs.length; i++) {
      const a = xs[i - 1], b = xs[i];
      if (b.start < a.end - EPS) E(`overlays ${a.id} and ${b.id} overlap on the "${layer}" layer (${a.start.toFixed(2)}–${a.end.toFixed(2)} and ${b.start.toFixed(2)}–${b.end.toFixed(2)}): move or shorten one`);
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
    const what = x.other ? `the face shows for ${x.gap.toFixed(2)} s between ${x.id} and ${x.other}` : x.edge === 'end' ? `${x.id} ends ${x.gap.toFixed(2)} s before a cut, so the face shows for ${Math.round(x.gap * (edit.fps || 30))} frames and then jumps` : `${x.id} starts ${x.gap.toFixed(2)} s after a cut, so the face flashes for ${Math.round(x.gap * (edit.fps || 30))} frames first`;
    W(`${what}: put the edge on ${x.other ? x.other + "'s start" : 'the cut'} (out ${x.to.toFixed(2)}) or at least ${SLIVER} s away`);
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
