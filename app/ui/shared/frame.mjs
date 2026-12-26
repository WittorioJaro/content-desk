// The part of a wide recording a vertical video (a short) shows. The window and the export both frame with this,
// so what you see is what exports. Wide videos aren't touched by any of it.
//
//   edit.reframe?:  { x }   where the frame's middle sits across the recording (0 left … 1 right), for the whole short
//   clip.reframe?:  { x }   the same, for one clip
//
// Without either it follows the speaker's face, else the middle. A zoom in a vertical video only goes in: it keeps
// this middle and takes the height from its focus, because panning sideways in so narrow a crop loses the speaker.

/** A vertical short. A portrait video that isn't one (recorded upright) is shown and exported whole, as always. */
export const isVertical = (edit) => !!edit?.short && edit.height > edit.width;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r4 = (v) => Math.round(v * 1e4) / 1e4;

/** Where the middle of the frame is asked to be for a clip, before it's kept inside the picture. */
export function reframeX(edit, clip) {
  const x = clip?.reframe?.x ?? edit?.reframe?.x ?? edit?.sources?.[clip?.src]?.face?.x;
  return Number.isFinite(x) ? clamp(x, 0, 1) : 0.5;
}

/**
 * The biggest window of the frame's shape inside a `srcW` x `srcH` picture, its middle at `x` as far as the edges
 * allow: { x, y, w, h } as fractions of the picture.
 */
export function cropWindow(srcW, srcH, outW, outH, x = 0.5) {
  const want = outW / outH, has = srcW / srcH;
  const w = Math.min(1, want / has), h = Math.min(1, has / want);
  return { x: clamp(x - w / 2, 0, 1 - w), y: (1 - h) / 2, w, h };
}

/** What a clip shows of its recording in a vertical video (null in a wide one: all of it). */
export function clipWindow(edit, clip) {
  if (!isVertical(edit)) return null;
  const s = edit.sources?.[clip?.src] || {};
  return cropWindow(s.width || 16, s.height || 9, edit.width, edit.height, reframeX(edit, clip));
}

/** The window as a CSS object-position for a picture with `object-fit: cover`. */
export function windowPosition(w) {
  const part = (at, size) => (size > 0.9999 ? 50 : r4((at / (1 - size)) * 100));
  return w ? `${part(w.x, w.w)}% ${part(w.y, w.h)}%` : '';
}

/** Moves the middle by `dx` (a fraction of the frame's width), from where the picture is now. */
export function dragReframe(edit, clip, dx) {
  const w = clipWindow(edit, clip);
  return w ? r4(clamp(w.x + w.w / 2 + dx * w.w, w.w / 2, 1 - w.w / 2)) : 0.5;
}

/** The export's crop, before any zoom, as an ffmpeg filter (null: the recording is used whole). */
export function cropFilter(edit, clip) {
  if (!isVertical(edit)) return null;
  const r = (edit.width / edit.height).toFixed(6), x = r4(reframeX(edit, clip));
  return `crop=w='min(iw,trunc(ih*${r}/2)*2)':h='min(ih,trunc(iw/${r}/2)*2)':x='clip(${x}*iw-ow/2,0,iw-ow)':y='(ih-oh)/2'`;
}

/** A zoom's or clip's focus inside the vertical window; unchanged in a wide video. */
export const windowFocus = (edit, focus) => (isVertical(edit) ? [0.5, focus[1]] : focus);

/** What's wrong with the framing, or with things on top that can't be in a vertical video: [message]. */
export function frameErrors(edit) {
  const bad = [];
  const ok = (r) => r == null || (typeof r === 'object' && Number.isFinite(r.x) && r.x >= 0 && r.x <= 1);
  if (!ok(edit.reframe)) bad.push('reframe must be { x } with x between 0 and 1');
  for (const c of edit.clips || []) if (!ok(c.reframe)) bad.push(`clip ${c.id}: reframe must be { x } with x between 0 and 1`);
  if (isVertical(edit)) {
    for (const o of edit.overlays || []) if (o.scene || o.style === 'pip') bad.push(`overlay ${o.id}: ${o.scene ? 'graphics are' : 'the speaker’s circle is'} made for wide video and would be cut off in a vertical one: remove it`);
  }
  return bad;
}
