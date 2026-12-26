// Burned-in captions: what's being said, word by word, in the brand. Off unless the project turns them on
// (`edit.captions`, described in caption-rules.mjs; set in the editor or with `cdedit captions`). Shared by the
// export (editor/lib/captions.mjs, Skia) and the editor in the window (a canvas over the viewer), so both draw
// exactly the same thing. Pure functions only: no files, no DOM. Changing captions is in caption-edit.mjs.
//
// Cues are derived: words come from the transcripts, mapped through the cut onto the output clock, so captions
// follow every edit. Only what someone changed is stored (`captions.cues`), anchored to source time: a stored cue
// takes the place of the automatic words in its range. Grouping and timing rules come from HyperFrames' guide:
//   - 1-3 words a group for punchy short-form ("pop", "punch"), up to a line for conversational ("clean");
//   - break at a sentence end, a pause of 150 ms or more, or the limit; one group on screen at a time;
//   - a group opens just before its first word and closes just after its last; never at exactly 0 s;
//   - 80-120 px above the bottom (logical 1920x1080), centered, clear of the speaker's circle (bottom right);
//   - none while a graphic, title or lower third is on screen (one text element at a time).
//
// Every frame is a pure function of T (output seconds), like scenes.

import { layout, resolveOverlays, TEXT_KINDS } from './timeline.mjs';
import { CAPTION_STYLES, CAPTION_LIMITS, CUE_LOOK } from './caption-rules.mjs';
import { DEFAULT_THEME, alpha as withAlpha } from './theme.mjs';
import { faceName } from './restyle.mjs';

export { CAPTION_STYLES };
/** Each style: how many words and characters a caption takes, its type and its widest line (logical px). */
const LOOK = {
  pop: { words: 3, chars: 16, size: 84, weight: 800, maxW: 1100, font: 'display' },
  karaoke: { words: 6, chars: 30, size: 58, weight: 700, maxW: 1240, font: 'body' },
  clean: { words: 9, chars: 42, size: 50, weight: 600, maxW: 1180, font: 'body' },
  boxed: { words: 4, chars: 22, size: 74, weight: 800, maxW: 1240, font: 'display', gap: 0.16 },
  punch: { words: 1, chars: 9, size: 150, weight: 800, maxW: 1500, font: 'display', upper: true },
  build: { words: 6, chars: 28, size: 66, weight: 700, maxW: 1240, font: 'display' },
};
/** The part of the frame captions draw in at their usual place and size (logical px of 1920x1080). */
export const CAPTION_BAND = Object.freeze({ y: 700, h: 380 });
const BASELINE = 952; // logical; with descenders the bottom of the text sits ~110 px above the frame's bottom
export const PAUSE = 0.15, LEAD = 0.08, TAIL = 0.3, MIN_CUE = 0.4;
const IN = 0.14, OUT = 0.1, WORD_POP = 0.12;

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const outBack = (t, s = 1.4) => 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2);
const easeOut = (t) => 1 - Math.pow(1 - t, 3);
const r3 = (x) => Math.round(x * 1000) / 1000;

/** The caption settings with everything filled in, or null when captions are off. */
export function captionSettings(edit) {
  const c = edit?.captions;
  if (!c || c.on === false) return null;
  const style = CAPTION_STYLES.includes(c.style) ? c.style : 'pop';
  return {
    style, position: c.position ?? 'bottom', size: c.size ?? 1, color: c.color ?? null, accent: c.accent ?? null,
    words: c.words ?? null, upper: c.upper ?? null,
  };
}
/** How many words a style puts on screen, and whether it's uppercase, when the project doesn't say. */
export const styleDefaults = (style) => ({ words: LOOK[style]?.words ?? 3, upper: !!LOOK[style]?.upper });

/**
 * The logical frame captions are laid out in: 1920x1080 for landscape, 1080 wide for portrait and square, where
 * they sit higher (short-form apps cover the bottom of the picture).
 */
export function captionFrame({ width = 1920, height = 1080 } = {}) {
  return width > height ? { w: 1920, h: 1080 } : { w: 1080, h: Math.round((1080 * height) / width) };
}

/** What a word looks like on screen: the transcript's word without trailing commas/periods (kept: ? ! ' %). */
export function displayWord(w) {
  return String(w || '').trim().replace(/^[\s"“”„«»(\[]+/, '').replace(/[\s,.;:"“”„«»)\]…]+$/, '');
}
const shows = (text) => !!text && !/^[♪�\W_]+$/u.test(text);

// How each word of a transcript is shown ('' = not at all), once per transcript: the timeline asks while you drag.
const shownText = new WeakMap();
function textsOf(ws) {
  let t = shownText.get(ws);
  if (t?.length !== ws.length) shownText.set(ws, t = ws.map((w) => { const x = displayWord(w.w); return shows(x) ? x : ''; }));
  return t;
}

/**
 * Every kept word on the output clock: [{ w, raw, t, e, src, s, z }] sorted by t (s, z: its source seconds).
 * `words` is { [src]: [{ w, s, e }] }. A word belongs to the clip that holds its middle, as `cdedit script`
 * places them.
 */
export function outputWords(edit, words, lay = layout(edit)) {
  const out = [];
  for (const c of lay.clips) {
    const ws = words?.[c.src] || [], texts = textsOf(ws);
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i], text = texts[i];
      const mid = (w.s + w.e) / 2;
      if (!text || mid < c.in || mid > c.out) continue;
      const t = c.start + Math.max(0, w.s - c.in), e = c.start + Math.min(c.out, Math.max(w.s, w.e)) - c.in;
      out.push({ w: text, raw: String(w.w || ''), t: r3(t), e: r3(Math.max(e, t + 0.05)), src: c.src, s: w.s, z: Math.max(w.e, w.s + 0.02) });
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

// ---- corrections ------------------------------------------------------------------------------------------

export const normWord = (w) => String(w).toLowerCase().replace(/[’`]/g, "'").replace(/[^\p{L}\p{N}'%$€£+#&-]/gu, '');
/** `fix` as a lookup: first word -> [{ from: [words], to: [words] }], the longest first. */
function fixIndex(fix) {
  const by = new Map();
  for (const [k, v] of Object.entries(fix || {})) {
    const from = k.split(/\s+/).map(normWord).filter(Boolean), to = String(v).split(/\s+/).filter(Boolean);
    if (!from.length || !to.length) continue;
    if (!by.has(from[0])) by.set(from[0], []);
    by.get(from[0]).push({ from, to });
  }
  for (const xs of by.values()) xs.sort((a, b) => b.from.length - a.from.length);
  return by.size ? by : null;
}
/** The words with corrections made: a run of misheard words becomes the right ones, over the same time. */
function applyFix(ws, by) {
  const out = [];
  const same = (w, k) => { const n = normWord(w); return n === k || (n.endsWith("'s") && n.slice(0, -2) === k); };
  for (let i = 0; i < ws.length;) {
    const n = normWord(ws[i].w), hits = by.get(n) || by.get(n.replace(/'s$/, ''));
    const hit = !ws[i].own && hits?.find(({ from }) => from.every((k, j) => ws[i + j] && !ws[i + j].own && ws[i + j].src === ws[i].src && (j < from.length - 1 ? normWord(ws[i + j].w) === k : same(ws[i + j].w, k))));
    if (!hit) { out.push(ws[i++]); continue; }
    const run = ws.slice(i, i + hit.from.length), last = run.at(-1);
    const tail = (/['’]s$/i.test(last.w) && !hit.from.at(-1).endsWith("'s") ? "'s" : '') + (last.w.match(/[?!]+$/)?.[0] || '');
    const text = hit.to.map((w, j) => (j === hit.to.length - 1 ? w + tail : w));
    const end = last.raw.match(/[.,;:…"”»)\]]+$/)?.[0] || '';
    const times = text.length === run.length ? run.map(({ t, e, s, z }) => ({ t, e, s, z })) : spread(text, run[0].t, last.e).map(({ t, e }) => {
      const k = (last.z - run[0].s) / Math.max(1e-6, last.e - run[0].t);
      return { t, e, s: r3(run[0].s + (t - run[0].t) * k), z: r3(run[0].s + (e - run[0].t) * k) };
    });
    text.forEach((w, j) => out.push({ ...times[j], w, raw: j === text.length - 1 ? w + end : w, src: last.src }));
    i += run.length;
  }
  return out;
}
/** Words placed over [a, b) in proportion to their length. */
function spread(tokens, a, b) {
  const total = tokens.reduce((n, w) => n + w.length + 2, 0);
  let at = a;
  return tokens.map((w) => {
    const t = at;
    at += ((b - a) * (w.length + 2)) / total;
    return { w, t: r3(t), e: r3(at) };
  });
}
/** Times for edited text from the words really said there: equal words keep theirs, the rest share the gaps. */
function retime(tokens, said) {
  const A = tokens.map(normWord), B = said.map((x) => normWord(x.w)), n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const parts = []; // { tokens, t, e }
  let i = 0, j = 0, held = [], over = [];
  const close = () => {
    if (held.length && over.length) parts.push({ tokens: held, t: over[0].t, e: over.at(-1).e });
    else if (held.length && parts.length) parts.at(-1).tokens.push(...held); // more words than were said: they share the one before
    else if (held.length) return; // nothing before: they go with the next word
    held = []; over = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) {
      close();
      parts.push({ tokens: [...held, tokens[i]], t: said[j].t, e: said[j].e });
      held = []; over = []; i++; j++;
    } else if (j >= m || (i < n && L[i + 1][j] >= L[i][j + 1])) held.push(tokens[i++]);
    else over.push(said[j++]);
  }
  close();
  return parts.flatMap((p) => (p.tokens.length === 1 ? [{ w: p.tokens[0], t: p.t, e: p.e }] : spread(p.tokens, p.t, p.e)));
}

// ---- the captions ------------------------------------------------------------------------------------------

/** The source ranges a stored cue covers. */
export const cueRanges = (q) => [{ src: q.src, in: q.in, out: q.out }, ...(q.parts || [])];

/** (source, seconds) -> the stored cue whose range holds that moment. */
function ownerLookup(cues) {
  const by = new Map();
  for (const q of cues) for (const p of cueRanges(q)) {
    if (!by.has(p.src)) by.set(p.src, []);
    by.get(p.src).push({ a: p.in, b: p.out, q });
  }
  for (const xs of by.values()) xs.sort((x, y) => x.a - y.a);
  return (src, t) => {
    const xs = by.get(src);
    if (!xs) return null;
    let lo = 0, hi = xs.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m].a <= t) lo = m + 1; else hi = m; }
    for (let i = lo - 1; i >= 0 && i > lo - 12; i--) if (t < xs[i].b) return xs[i].q;
    return null;
  };
}

/** The source ranges of a run of output words; a new one wherever the video jumps. */
export function rangesOf(ws) {
  const out = [];
  let prev = null;
  for (const w of ws) {
    const cur = out.at(-1);
    if (cur && prev.src === w.src && Math.abs((w.t - prev.e) - (w.s - prev.z)) < 0.08) cur.out = r3(Math.max(cur.out, w.z));
    else out.push({ src: w.src, in: r3(w.s), out: r3(w.z) });
    prev = w;
  }
  return out;
}

/** Where a stored cue's range plays on the output clock: runs of [start, end], one per time it's in the video. */
function runsOf(q, lay) {
  const segs = [];
  for (const p of cueRanges(q)) for (const c of lay.clips) {
    if (c.src !== p.src) continue;
    const a = Math.max(p.in, c.in), b = Math.min(p.out, c.out);
    if (b - a > 0.01) segs.push([c.start + a - c.in, c.start + b - c.in]);
  }
  segs.sort((x, y) => x[0] - y[0]);
  const runs = [];
  for (const [a, b] of segs) {
    const r = runs.at(-1);
    if (r && a - r[1] < 0.5) r[1] = Math.max(r[1], b);
    else runs.push([a, b]);
  }
  return runs;
}

const lookOf = (q) => {
  const own = {};
  for (const k of CUE_LOOK) if (q[k] != null) own[k] = q[k];
  return Object.keys(own).length ? own : null;
};

/** One stored cue as it plays: a list item per run (none when it was cut out of the video). */
function storedItems(q, { lay, words, mine, inQuiet }) {
  const out = [], tokens = String(q.text || '').split(/\s+/).filter(Boolean), ranges = cueRanges(q);
  const all = []; // every word said in its range, cut or not
  for (const p of ranges) {
    const ws = words?.[p.src] || [], texts = textsOf(ws);
    ws.forEach((w, i) => { const mid = (w.s + w.e) / 2; if (texts[i] && mid >= p.in && mid < p.out) all.push(`${p.src}@${w.s}`); });
  }
  const base = { id: q.id, auto: false, cue: q, src: q.src, in: q.in, out: q.out, ranges, free: !!q.free, pre: q.pre, post: q.post, look: lookOf(q) };
  for (const [a, b] of runsOf(q, lay)) {
    const said = mine.filter((w) => w.t >= a - 0.05 && w.t < b + 0.01);
    if (!q.free && all.length && !said.length) continue; // only a sliver of silence is left of it
    let ws;
    if (q.free || !said.length) ws = spread(tokens, a, b);
    else if (q.hidden) ws = said;
    else if (tokens.length === all.length) ws = said.map((w) => ({ w: tokens[all.indexOf(`${w.src}@${w.s}`)] ?? w.w, t: w.t, e: w.e }));
    else ws = retime(tokens, said);
    if (!q.free && !q.hidden) ws = ws.filter((w) => !inQuiet(w));
    if (!ws.length && !q.hidden) continue;
    const text = q.hidden ? q.text || ws.map((w) => w.w).join(' ') : ws.map((w) => w.w).join(' ');
    out.push({ ...base, text, words: ws, a: q.free || !ws.length ? a : ws[0].t, z: q.free || !ws.length ? b : ws.at(-1).e, ...(q.hidden ? { hidden: true } : {}) });
  }
  return out;
}

/**
 * Every caption, sorted: [{ id, auto, text, start, end, words: [{ w, t, e }], ranges: [{ src, in, out }], hidden?,
 * free?, look?, a, z }] on the output clock (a, z: where its first word starts and its last ends). Automatic ones
 * are named after the moment they start at ("A1@12.34"), stored ones have their own id; hidden ones are listed so
 * they can be brought back. `quiet: false` keeps what's said under graphics (for a subtitle file).
 */
export function captionList(edit, words, { lay = layout(edit), quiet: obeyQuiet = true } = {}) {
  const set = captionSettings(edit);
  if (!set) return [];
  const st = LOOK[set.style], n = set.words ?? st.words;
  const lim = { words: n, chars: set.words ? Math.max(8, Math.round((st.chars / st.words) * n)) : st.chars };
  const stick = set.style === 'punch' && !set.words; // one word at a time, but "a", "is" go with the next
  const quiet = obeyQuiet ? quietSpans(edit, lay) : [];
  const inQuiet = (w) => quiet.some(([a, b]) => w.e > a - 0.05 && w.t < b + 0.05);
  const stored = edit.captions.cues || [], mine = new Map(stored.map((q) => [q, []]));
  let ws = outputWords(edit, words, lay);
  if (stored.length) {
    const owner = ownerLookup(stored);
    for (const w of ws) { const q = owner(w.src, (w.s + w.z) / 2); if (q) { w.own = q; mine.get(q).push(w); } }
  }
  const fix = fixIndex(edit.captions.fix);
  if (fix) ws = applyFix(ws, fix);

  const groups = [];
  let g = null;
  let prev = null;
  for (const w of ws) {
    if (w.own || inQuiet(w)) { g = null; prev = null; continue; }
    const chars = g ? g.words.reduce((k, x) => k + x.w.length + 1, 0) + w.w.length : w.w.length;
    const full = g && g.words.length >= lim.words && !(stick && g.words.length === 1 && g.words[0].w.length <= 2);
    const brk = !g || full || chars > lim.chars
      || (prev && (w.t - prev.e >= PAUSE || /[.!?…;:]["”»)]*$/.test(prev.raw)));
    if (brk) { g = { words: [] }; groups.push(g); }
    g.words.push(w);
    prev = w;
  }
  let items = groups.map((x) => {
    const ranges = rangesOf(x.words), r = ranges[0];
    return { id: `${r.src}@${r.in}`, auto: true, ...r, ranges, text: x.words.map((w) => w.w).join(' '), words: x.words, a: x.words[0].t, z: x.words.at(-1).e };
  });
  if (stored.length) {
    const ctx = { lay, words, inQuiet };
    items = items.concat(...stored.map((q) => storedItems(q, { ...ctx, mine: mine.get(q) }))).sort((x, y) => x.a - y.a);
  }

  // When each one is up: a little before its first word to a little after its last, one at a time.
  const open = (x) => (x.free ? x.a : x.a - (x.pre ?? LEAD));
  const shown = items.filter((x) => !x.hidden);
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i], next = shown[i + 1], soft = !c.free && c.post == null;
    c.start = Math.max(open(c), c.free ? 0 : 0.1, i ? shown[i - 1].end : 0);
    c.end = c.free ? c.z : c.z + (c.post ?? TAIL);
    // It gives way to the next one's lead-in; set by hand, only to its first word.
    if (next) c.end = Math.min(c.end, Math.max(soft || next.pre != null ? open(next) : next.a, c.z));
    // Never run into a graphic/title that follows.
    if (!c.free) for (const [a] of quiet) if (a > c.start && a < c.end) c.end = a;
    if (soft) c.end = Math.max(c.end, Math.min(c.start + MIN_CUE, next ? open(next) : lay.duration));
    c.end = Math.min(lay.duration, c.end);
    c.start = r3(c.start); c.end = r3(c.end);
  }
  for (const x of items) if (x.hidden) { x.start = r3(x.a); x.end = r3(Math.max(x.z, x.a + 0.1)); }
  return items.filter((c) => c.end - c.start > 0.05);
}

/** The captions of a list as they're drawn: [{ start, end, words: [{ w, t, e }], look? }]. */
export function drawnCues(list, set) {
  const out = [];
  for (const c of list) {
    if (c.hidden) continue;
    const upper = c.look?.upper ?? (c.look?.style ? LOOK[c.look.style].upper : null) ?? set.upper ?? LOOK[set.style].upper;
    const cue = { start: c.start, end: c.end, words: c.words.map(({ w, t, e }) => ({ w: upper ? w.toUpperCase() : w, t, e })) };
    if (c.look) cue.look = c.look;
    out.push(cue);
  }
  return out;
}
/**
 * The caption groups on screen: [{ start, end, words: [{ w, t, e }], look? }] on the output clock, sorted, never
 * overlapping. [] when captions are off.
 */
export function captionCues(edit, words, { lay = layout(edit) } = {}) {
  const set = captionSettings(edit);
  return set ? drawnCues(captionList(edit, words, { lay }), set) : [];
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

// ---- drawing -----------------------------------------------------------------------------------------------

/** The one place a caption's font is named: families are registered per weight, as "Rubik 800". */
export const captionFont = (theme, role, size, weight) => `${Math.round(size * 100) / 100}px "${faceName(theme, role, weight) || `${theme.fonts[role]} ${weight}`}"`;

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** The settings with one caption's own look over them, and the style's type. */
function resolveLook(set, own, frame) {
  const o = own ? { ...set, ...own } : set, st = LOOK[o.style] || LOOK.pop;
  const [lo, hi] = CAPTION_LIMITS.size;
  return { ...st, style: LOOK[o.style] ? o.style : 'pop', size: st.size * clamp(o.size ?? 1, lo, hi), maxW: Math.min(st.maxW, frame.w * 0.86), position: o.position ?? 'bottom', color: o.color, accent: o.accent };
}
const settingsOf = ({ settings, style = 'pop' }) => settings || { style };
const LINE = 1.24; // line height, in sizes

/** Where the top position is, as a share of the frame: lower on a phone, clear of its apps' buttons. */
export const topShare = (frame) => (frame.w > frame.h ? 0.13 : 0.17);

/** Baseline of the first of n lines: lines stack up from the bottom of the frame, down from its top. */
function firstBaseline(look, size, n, frame) {
  const p = look.position;
  let y, f;
  if (p === 'bottom') { y = frame.w > frame.h ? BASELINE : frame.h * 0.74; f = 1; }
  else {
    const share = p === 'middle' ? 0.5 : p === 'top' ? topShare(frame) : p;
    y = share * frame.h + size * 0.35;
    f = p === 'top' ? 0 : clamp((share - 0.15) / 0.7);
  }
  y -= (n - 1) * size * LINE * f;
  return clamp(y, size + 20, Math.max(size + 20, frame.h - 20 - size * 0.4 - (n - 1) * size * LINE));
}
/** Where in the frame (0–1) the middle of a line at the usual bottom place is: where a drag starts from. */
export const bottomShare = (set, frame) => {
  const look = resolveLook(set, null, frame);
  return (firstBaseline({ ...look, position: 'bottom' }, look.size, 1, frame) - look.size * 0.35) / frame.h;
};

/** Splits widths into n lines as even as they get: [[from, to), ...]. */
function breakLines(widths, sp, n) {
  let best = null;
  const width = (a, b) => { let w = 0; for (let i = a; i < b; i++) w += widths[i] + (i > a ? sp : 0); return w; };
  const go = (from, left, cuts) => {
    if (left === 1) {
      const lines = [...cuts, [from, widths.length]], max = Math.max(...lines.map(([a, b]) => width(a, b)));
      if (!best || max < best.max) best = { lines, max };
      return;
    }
    for (let i = from + 1; i <= widths.length - left + 1; i++) go(i, left - 1, [...cuts, [from, i]]);
  };
  go(0, Math.min(n, widths.length), []);
  return best;
}

/** One caption laid out: { size, lines: [{ x, y, w }], at: [{ x, y, w }] (each word), sp }. Sets ctx.font. */
function place(ctx, c, look, theme, frame) {
  let size = look.size;
  const setFont = () => { ctx.font = captionFont(theme, look.font, size, look.weight); };
  setFont();
  const space = () => ctx.measureText(' ').width;
  const measure = () => c.words.map((w) => ctx.measureText(w.w).width);
  let widths = measure();
  let total = widths.reduce((a, b) => a + b, 0) + space() * (widths.length - 1);
  let rows = [[0, widths.length]];
  if (total > look.maxW) {
    // A bit too wide: smaller, on one line. Much too wide: two or three lines.
    let fit = look.maxW / total;
    if (fit < 0.8 && widths.length > 1) {
      for (const n of [2, 3]) {
        const b = breakLines(widths, space(), n);
        rows = b.lines; fit = Math.min(1, look.maxW / b.max);
        if (fit >= 0.85) break;
      }
    }
    size = Math.min(size, Math.max(Math.min(40, look.size), size * fit));
    setFont();
    widths = measure();
    total = widths.reduce((a, b) => a + b, 0) + space() * (widths.length - 1);
  }
  const gap = look.gap ?? 0.06, sp = space() + size * gap, one = rows.length === 1;
  const y0 = firstBaseline(look, size, rows.length, frame), at = [], lines = [];
  rows.forEach(([a, b], r) => {
    const y = y0 + r * size * LINE;
    let w = total;
    if (!one || look.gap) { w = 0; for (let i = a; i < b; i++) w += widths[i] + (i > a ? sp : 0); }
    const x0 = frame.w / 2 - w / 2;
    lines.push({ x: x0, y, w });
    let x = x0;
    for (let i = a; i < b; i++) { at.push({ x, y, w: widths[i], row: r }); x += widths[i] + sp; }
  });
  return { size, lines, at };
}

/** Where a caption is on the picture (logical px), for selecting and editing it there. */
export function captionRect(ctx, c, { theme = DEFAULT_THEME, frame = { w: 1920, h: 1080 }, ...o } = {}) {
  const look = resolveLook(settingsOf(o), c.look, frame), p = place(ctx, c, look, theme, frame), pad = p.size * 0.3;
  const x = Math.min(...p.lines.map((l) => l.x)), w = Math.max(...p.lines.map((l) => l.w));
  const top = p.lines[0].y - p.size * 0.82, bottom = p.lines.at(-1).y + p.size * 0.24;
  return { x: x - pad, y: top - pad / 2, w: w + pad * 2, h: bottom - top + pad, size: p.size, weight: look.weight, font: look.font, lines: p.lines.length };
}

/**
 * The part of the frame these captions can draw in, { y, h } in logical px: the export renders only this band.
 * The usual one whenever they fit it; otherwise from the positions and sizes in use.
 */
export function captionBand(cues, { frame = { w: 1920, h: 1080 }, ...o } = {}) {
  const set = settingsOf(o), looks = new Map();
  for (const c of cues) {
    const key = c.look ? JSON.stringify(c.look) : '', text = c.words.map((w) => w.w).join(' ');
    // A generous guess of how wide it is, to know whether it may wrap.
    const wide = [...text].reduce((n, ch) => n + (ch > '\u2e80' ? 1.05 : 0.8), 0);
    const x = looks.get(key) || { own: c.look, wide: 0 };
    x.wide = Math.max(x.wide, c.words.length > 1 ? wide : 0);
    looks.set(key, x);
  }
  if (!looks.size) looks.set('', { own: null, wide: 0 });
  let top = Infinity, bottom = 0;
  for (const { own, wide } of looks.values()) {
    const look = resolveLook(set, own, frame);
    for (const n of wide * look.size > look.maxW ? [1, 2, 3] : [1]) {
      const y = firstBaseline(look, look.size, n, frame);
      // Smaller type on more lines sits inside the same lines at full size, except where it hangs from its middle.
      top = Math.min(top, y - look.size * 1.4);
      bottom = Math.max(bottom, y + (n - 1) * look.size * LINE + look.size * 0.8);
    }
  }
  if (frame.w === 1920 && frame.h === 1080 && top >= CAPTION_BAND.y) return CAPTION_BAND;
  const y = Math.max(0, Math.floor(top / 20) * 20);
  return { y, h: Math.min(frame.h, Math.ceil(bottom / 20) * 20) - y };
}

/** Dark or light text on a color, whichever reads. */
function textOn(hex, theme) {
  const lum = (h) => { const n = parseInt(h.slice(1), 16); return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255); };
  const { ink, cream } = theme.colors, l = lum(hex);
  return Math.abs(l - lum(ink)) > Math.abs(l - lum(cream)) ? ink : cream;
}

/**
 * Draws the captions at T onto ctx: `scale` device px per logical px, `top` the logical y of the canvas's top
 * edge (the band's y when drawing only the band), `settings` from captionSettings (or just a `style`), `theme` the
 * brand, `frame` the logical frame. Returns true when something was drawn.
 */
export function drawCaptions(ctx, T, cues, { scale = 1, top = 0, theme = DEFAULT_THEME, frame = { w: 1920, h: 1080 }, ...o } = {}) {
  const i = cueAt(cues, T);
  if (i < 0) return false;
  const c = cues[i], look = resolveLook(settingsOf(o), c.look, frame), { style } = look;
  const { ink } = theme.colors, text = look.color || theme.colors.cream, accent = look.accent || theme.colors.orange;
  const k = activeWord(c, T);
  const kin = clamp((T - c.start) / IN), kout = clamp((c.end - T) / OUT);
  const alpha = Math.min(clamp(kin * 1.6), kout);
  if (alpha <= 0) return false;
  ctx.save();
  ctx.setTransform(scale, 0, 0, scale, 0, -top * scale);
  const { size, lines, at } = place(ctx, c, look, theme, frame);
  const cx = frame.w / 2, y = lines[0].y, mid = y - size * 0.35 + ((lines.length - 1) * size * LINE) / 2;
  // The group pops in: a small scale-up with a gentle overshoot, around the line's center. A punch lands instead.
  const s = style === 'pop' || style === 'boxed' ? 0.86 + 0.14 * outBack(kin) : style === 'punch' ? 1 + 0.2 * (1 - easeOut(kin)) : 1;
  ctx.translate(cx, mid);
  ctx.scale(s, s);
  ctx.translate(-cx, -mid);
  ctx.globalAlpha = alpha;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.lineJoin = 'round';
  if (style === 'karaoke') {
    const padX = size * 0.42, padY = size * 0.3, x0 = Math.min(...lines.map((l) => l.x)), w = Math.max(...lines.map((l) => l.w));
    ctx.fillStyle = withAlpha(ink, 0.62);
    roundRect(ctx, x0 - padX, y - size * 0.82 - padY, w + padX * 2, size * 1.04 + padY * 2 + (lines.length - 1) * size * LINE, size * 0.36);
    ctx.fill();
  }
  const since = (j) => clamp((T - c.words[j].t) / WORD_POP);
  const lift = (j) => (j === k && (style === 'pop' || style === 'karaoke') ? 1 + 0.08 * Math.sin(Math.PI * since(j)) : 1);
  const each = (fn) => {
    for (let j = 0; j < c.words.length; j++) {
      const { x, y: wy, w } = at[j], m = lift(j);
      let up = 0;
      ctx.save();
      if (m !== 1) { ctx.translate(x + w / 2, wy - size * 0.35); ctx.scale(m, m); ctx.translate(-(x + w / 2), -(wy - size * 0.35)); }
      if (style === 'build' && j > 0) {
        // Each word arrives as it's said.
        const p = j > k ? 0 : easeOut(since(j));
        if (p <= 0) { ctx.restore(); continue; }
        ctx.globalAlpha = alpha * p;
        up = (1 - p) * size * 0.22;
      }
      fn(j, x, wy + up);
      ctx.restore();
    }
  };
  // An ink outline inside a wider, faint halo, so it reads on any footage without a box. (Two strokes, not a
  // shadow blur: a blur at 4K costs ~20 ms a frame.)
  const outline = (line, wide, halo, dark = 0.88, skip = -1) => {
    ctx.strokeStyle = `rgba(0,0,0,${halo})`;
    ctx.lineWidth = size * wide;
    each((j, x, wy) => { if (j !== skip) ctx.strokeText(c.words[j].w, x, wy + size * 0.03); });
    ctx.strokeStyle = withAlpha(ink, dark);
    ctx.lineWidth = size * line;
    each((j, x, wy) => { if (j !== skip) ctx.strokeText(c.words[j].w, x, wy); });
  };
  if (style === 'pop') outline(0.16, 0.34, 0.22);
  if (style === 'build') outline(0.14, 0.3, 0.2);
  if (style === 'clean') outline(0.1, 0.24, 0.24, 0.72);
  if (style === 'boxed') {
    outline(0.15, 0.32, 0.2, 0.88, k);
    if (k >= 0) {
      // The box slides from word to word; onto the first word of a line it opens in place.
      const to = at[k], from = k > 0 && at[k - 1].row === to.row ? at[k - 1] : null, p = easeOut(since(k)), padX = size * 0.17, open = from ? 1 : 0.8 + 0.2 * p;
      const bx = from ? from.x + (to.x - from.x) * p : to.x, bw = from ? from.w + (to.w - from.w) * p : to.w;
      const w = (bw + padX * 2) * open, h = size * 1.14 * open;
      ctx.fillStyle = accent;
      roundRect(ctx, bx + bw / 2 - w / 2, to.y - size * 0.35 - h / 2, w, h, size * 0.2 * open);
      ctx.fill();
    }
  }
  if (style === 'punch') {
    // A hard shadow in the accent, held together by one dark outline.
    const d = size * 0.055;
    outline(0.16, 0.32, 0.2);
    ctx.strokeStyle = withAlpha(ink, 0.88);
    ctx.lineWidth = size * 0.1;
    each((j, x, wy) => ctx.strokeText(c.words[j].w, x + d, wy + d));
    ctx.fillStyle = accent;
    each((j, x, wy) => ctx.fillText(c.words[j].w, x + d, wy + d));
    ctx.lineWidth = size * 0.035;
    ctx.strokeStyle = ink;
    each((j, x, wy) => ctx.strokeText(c.words[j].w, x, wy));
  }
  const said = style === 'pop' || style === 'karaoke' || style === 'build' ? accent : style === 'boxed' ? textOn(accent, theme) : text;
  each((j, x, wy) => {
    ctx.fillStyle = j === k ? said : (style === 'karaoke' && j > k ? withAlpha(text, 0.45) : text);
    ctx.fillText(c.words[j].w, x, wy);
  });
  ctx.restore();
  return true;
}
