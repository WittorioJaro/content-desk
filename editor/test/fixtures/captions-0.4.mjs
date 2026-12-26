// Frozen copy of captions.mjs as released in 0.4: what `{ style }` alone must keep looking like (captions.test.mjs).
// Burned-in captions: what's being said, word by word, in the brand. Off unless the project turns them on
// (`edit.captions = { style }`, set with `cdedit captions on`). Shared by the export (editor/lib/captions.mjs,
// Skia) and the editor in the window (a canvas over the viewer), so both draw exactly the same thing.
// Pure functions only: no files, no DOM.
//
// Cues are derived, never stored: words come from the transcripts, mapped through the cut onto the output clock,
// so captions follow every edit. Grouping and timing rules come from HyperFrames' caption guide:
//   - 2-3 words a group for punchy short-form ("pop"), up to 6 for conversational ("karaoke");
//   - break at a sentence end, a pause of 150 ms or more, or the limit; one group on screen at a time;
//   - a group opens just before its first word and closes just after its last; never at exactly 0 s;
//   - 80-120 px above the bottom (logical 1920x1080), centered, clear of the speaker's circle (bottom right);
//   - none while a graphic, title or lower third is on screen (one text element at a time).
//
// Every frame is a pure function of T (output seconds), like scenes.

import { layout, resolveOverlays, TEXT_KINDS, CAPTION_STYLES } from '../../../app/ui/shared/timeline.mjs';

export { CAPTION_STYLES };
const LIMITS = { pop: { words: 3, chars: 16 }, karaoke: { words: 6, chars: 30 } };
const LOOK = {
  pop: { size: 84, weight: 800, maxW: 1100 },
  karaoke: { size: 58, weight: 700, maxW: 1240 },
};
/** The part of the frame captions draw in (logical px): the export renders only this band. */
export const CAPTION_BAND = Object.freeze({ y: 700, h: 380 });
const BASELINE = 952; // logical; with descenders the bottom of the text sits ~110 px above the frame's bottom
const PAUSE = 0.15, LEAD = 0.08, TAIL = 0.3, MIN_CUE = 0.4;
const IN = 0.14, OUT = 0.1, WORD_POP = 0.12;

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const outBack = (t, s = 1.4) => 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2);
const r3 = (x) => Math.round(x * 1000) / 1000;

/** Valid caption settings, or null when captions are off. */
export function captionSettings(edit) {
  const c = edit?.captions;
  if (!c) return null;
  return { style: CAPTION_STYLES.includes(c.style) ? c.style : 'pop' };
}

/** What a word looks like on screen: the transcript's word without trailing commas/periods (kept: ? ! ' %). */
export function displayWord(w) {
  return String(w || '').trim().replace(/^[\s"“”„«»(\[]+/, '').replace(/[\s,.;:"“”„«»)\]…]+$/, '');
}

/**
 * Every kept word on the output clock: [{ w, t, e }] sorted by t. `words` is { [src]: [{ w, s, e }] } (source
 * seconds). A word belongs to the clip that holds its middle, as `cdedit script` places them.
 */
export function outputWords(edit, words, lay = layout(edit)) {
  const out = [];
  for (const c of lay.clips) {
    for (const w of words?.[c.src] || []) {
      const mid = (w.s + w.e) / 2;
      if (mid < c.in || mid > c.out) continue;
      const text = displayWord(w.w);
      if (!text || /^[♪�\W_]+$/u.test(text)) continue;
      const t = c.start + Math.max(0, w.s - c.in), e = c.start + Math.min(c.out, Math.max(w.s, w.e)) - c.in;
      out.push({ w: text, raw: String(w.w || ''), t: r3(t), e: r3(Math.max(e, t + 0.05)) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Output-time spans where captions stay off: scene graphics, titles and lower thirds already put text up. */
export function quietSpans(edit, lay = layout(edit)) {
  return resolveOverlays(edit, lay)
    .filter((o) => o.scene || TEXT_KINDS.includes(o.kind))
    .map((o) => [o.start, o.end])
    .sort((a, b) => a[0] - b[0]);
}

/**
 * The caption groups: [{ start, end, words: [{ w, t, e }] }] on the output clock, sorted, never overlapping.
 * [] when captions are off.
 */
export function captionCues(edit, words, { lay = layout(edit) } = {}) {
  const set = captionSettings(edit);
  if (!set) return [];
  const lim = LIMITS[set.style];
  const quiet = quietSpans(edit, lay);
  const inQuiet = (w) => quiet.some(([a, b]) => w.e > a - 0.05 && w.t < b + 0.05);
  const groups = [];
  let g = null;
  let prev = null;
  for (const w of outputWords(edit, words, lay)) {
    if (inQuiet(w)) { g = null; prev = null; continue; }
    const chars = g ? g.words.reduce((n, x) => n + x.w.length + 1, 0) + w.w.length : w.w.length;
    const brk = !g || g.words.length >= lim.words || chars > lim.chars
      || (prev && (w.t - prev.e >= PAUSE || /[.!?…;:]["”»)]*$/.test(prev.raw)));
    if (brk) { g = { words: [] }; groups.push(g); }
    g.words.push(w);
    prev = w;
  }
  const cues = groups.map((x) => ({ start: x.words[0].t - LEAD, end: x.words.at(-1).e + TAIL, words: x.words.map(({ w, t, e }) => ({ w, t, e })) }));
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i], next = cues[i + 1];
    c.start = Math.max(c.start, 0.1, i ? cues[i - 1].end : 0);
    if (next) c.end = Math.min(c.end, Math.max(next.words[0].t - LEAD, c.words.at(-1).e));
    // Never run into a graphic/title that follows.
    for (const [a] of quiet) if (a > c.start && a < c.end) c.end = a;
    c.end = Math.min(lay.duration, Math.max(c.end, Math.min(c.start + MIN_CUE, next ? next.words[0].t - LEAD : lay.duration)));
    c.start = r3(c.start); c.end = r3(c.end);
  }
  return cues.filter((c) => c.end - c.start > 0.05);
}

/** Index of the cue on screen at T, or -1. */
export function cueAt(cues, T) {
  let lo = 0, hi = cues.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (T < cues[m].start) hi = m - 1;
    else if (T >= cues[m].end) lo = m + 1;
    else return m;
  }
  return -1;
}

/** Index of the word being said (the last one started) in cue c at T; -1 before the first. */
function activeWord(c, T) {
  let k = -1;
  for (let i = 0; i < c.words.length; i++) if (c.words[i].t <= T) k = i;
  return k;
}

/**
 * What the captions show at T, when it's held still: a key that changes only when the picture changes, or null
 * while something animates (so the export can reuse the previous frame). '' = nothing on screen.
 */
export function captionKey(cues, T) {
  const i = cueAt(cues, T);
  if (i < 0) return '';
  const c = cues[i], k = activeWord(c, T);
  if (T - c.start < IN || c.end - T < OUT) return null;
  if (k >= 0 && T - c.words[k].t < WORD_POP) return null;
  return `${i}:${k}`;
}

const fontOf = (size, weight) => `${Math.round(size * 100) / 100}px "Rubik ${weight}"`;

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Draws the captions at T onto ctx: `scale` device px per logical px, `top` the logical y of the canvas's top
 * edge (CAPTION_BAND.y when drawing only the band). Returns true when something was drawn.
 */
export function drawCaptions(ctx, T, cues, { style = 'pop', scale = 1, top = 0 } = {}) {
  const i = cueAt(cues, T);
  if (i < 0) return false;
  const c = cues[i], look = LOOK[style] || LOOK.pop;
  const k = activeWord(c, T);
  const kin = clamp((T - c.start) / IN), kout = clamp((c.end - T) / OUT);
  const alpha = Math.min(clamp(kin * 1.6), kout);
  if (alpha <= 0) return false;
  ctx.save();
  ctx.setTransform(scale, 0, 0, scale, 0, -top * scale);
  // Fit: shrink the group's font until it fits the width (one line).
  let size = look.size;
  ctx.font = fontOf(size, look.weight);
  const space = () => ctx.measureText(' ').width;
  const measure = () => c.words.map((w) => ctx.measureText(w.w).width);
  let widths = measure();
  let total = widths.reduce((a, b) => a + b, 0) + space() * (widths.length - 1);
  if (total > look.maxW) {
    size = Math.max(40, size * look.maxW / total);
    ctx.font = fontOf(size, look.weight);
    widths = measure();
    total = widths.reduce((a, b) => a + b, 0) + space() * (widths.length - 1);
  }
  const sp = space() + size * 0.06;
  const cx = 960, y = BASELINE;
  // The group pops in: a small scale-up with a gentle overshoot, around the line's center.
  const s = style === 'pop' ? 0.86 + 0.14 * outBack(kin) : 1;
  ctx.translate(cx, y - size * 0.35);
  ctx.scale(s, s);
  ctx.translate(-cx, -(y - size * 0.35));
  ctx.globalAlpha = alpha;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  const x0 = cx - total / 2;
  if (style === 'karaoke') {
    const padX = size * 0.42, padY = size * 0.3;
    ctx.fillStyle = 'rgba(11,10,9,0.62)';
    roundRect(ctx, x0 - padX, y - size * 0.82 - padY, total + padX * 2, size * 1.04 + padY * 2, size * 0.36);
    ctx.fill();
  }
  const lift = (j) => (j === k ? 1 + 0.08 * Math.sin(Math.PI * clamp((T - c.words[j].t) / WORD_POP)) : 1);
  const each = (fn) => {
    let x = x0;
    for (let j = 0; j < c.words.length; j++) {
      const w = widths[j], m = lift(j);
      ctx.save();
      if (m !== 1) { ctx.translate(x + w / 2, y - size * 0.35); ctx.scale(m, m); ctx.translate(-(x + w / 2), -(y - size * 0.35)); }
      fn(j, x);
      ctx.restore();
      x += w + sp;
    }
  };
  // Pop: an ink outline inside a wider, faint halo, so it reads on any footage without a box. (Two strokes, not a
  // shadow blur: a blur at 4K costs ~20 ms a frame.)
  if (style === 'pop') {
    ctx.strokeStyle = 'rgba(0,0,0,0.22)';
    ctx.lineWidth = size * 0.34;
    each((j, x) => ctx.strokeText(c.words[j].w, x, y + size * 0.03));
    ctx.strokeStyle = 'rgba(11,10,9,0.88)';
    ctx.lineWidth = size * 0.16;
    each((j, x) => ctx.strokeText(c.words[j].w, x, y));
  }
  each((j, x) => {
    ctx.fillStyle = j === k ? '#ff7a3c' : (style === 'karaoke' && j > k ? 'rgba(239,233,225,0.45)' : '#efe9e1');
    ctx.fillText(c.words[j].w, x, y);
  });
  ctx.restore();
  return true;
}
