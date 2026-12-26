// Changing captions: text, timing, splitting, merging, hiding, corrections, and the subtitle file. Shared by the
// editor in the window and `cdedit captions`. Everything takes the edit to change and `words` (the transcripts);
// nothing is stored for a caption until someone changes it (see caption-rules.mjs for what is stored).
//
// The functions name a caption by the id captionList gives it. An automatic caption's id is the moment it starts
// at; once changed it has an id of its own, which every function returns.
import { layout, outToSrc } from './timeline.mjs';
import { captionList, captionSettings, cueRanges, displayWord, normWord, rangesOf, LEAD, TAIL } from './captions.mjs';
import { CUE_LOOK, CAPTION_POSITIONS } from './caption-rules.mjs';

const r3 = (x) => Math.round(x * 1000) / 1000;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const bump = (edit) => { edit.rev = (edit.rev || 0) + 1; };
const tokensOf = (text) => String(text || '').split(/\s+/).filter(Boolean);
const MIN = 0.2; // the shortest a caption can be made by hand

/** Turns captions on (keeping what was changed before) or off, and sets how they look. */
export function setCaptions(edit, { on, ...look } = {}) {
  if (on === false && !edit.captions) return false;
  const c = { style: 'pop', ...(edit.captions || {}) };
  for (const [k, v] of Object.entries(look)) if (v == null) delete c[k]; else c[k] = v;
  if (c.position === CAPTION_POSITIONS[0]) delete c.position;
  if (c.size === 1) delete c.size;
  if (on === true) delete c.on;
  // Nothing worth keeping: off is off, as it always was.
  if (on === false && Object.keys(c).every((k) => k === 'style' || k === 'on')) delete edit.captions;
  else edit.captions = on === false ? { ...c, on: false } : c;
  bump(edit);
  return true;
}

const find = (edit, words, id, lay) => captionList(edit, words, { lay }).find((x) => x.id === id);

function freeId(edit) {
  const used = new Set((edit.captions.cues || []).map((q) => q.id));
  let n = 1;
  while (used.has(`k${n}`)) n++;
  return `k${n}`;
}
const setRanges = (q, ranges) => {
  Object.assign(q, { src: ranges[0].src, in: ranges[0].in, out: ranges[0].out });
  if (ranges.length > 1) q.parts = ranges.slice(1); else delete q.parts;
};
/** The stored cue behind a list item, made now if it was automatic. */
function stored(edit, item) {
  const list = edit.captions.cues ||= [];
  if (!item.auto) return list.find((q) => q.id === item.id);
  const q = { id: freeId(edit) };
  setRanges(q, item.ranges);
  q.text = item.text;
  list.push(q);
  return q;
}
const drop = (edit, ids) => {
  edit.captions.cues = (edit.captions.cues || []).filter((q) => !ids.includes(q.id));
  if (!edit.captions.cues.length) delete edit.captions.cues;
};

/** Changes what a caption says. Empty text hides it. Returns its id, or false when nothing changed. */
export function setCueText(edit, words, id, text, { lay = layout(edit) } = {}) {
  const item = find(edit, words, id, lay), t = tokensOf(text).join(' ');
  if (!item) return false;
  if (!t) return hideCue(edit, words, id, { lay });
  if (t === item.text && !item.hidden) return false;
  const q = stored(edit, item);
  q.text = t;
  delete q.hidden;
  bump(edit);
  return q.id;
}

/** Gives one caption its own style, size, color… (null: like the others). */
export function setCueLook(edit, words, id, look, { lay = layout(edit) } = {}) {
  const item = find(edit, words, id, lay);
  if (!item) return false;
  const q = stored(edit, item);
  for (const k of CUE_LOOK) if (k in look) { if (look[k] == null) delete q[k]; else q[k] = look[k]; }
  bump(edit);
  return q.id;
}

/** How far a caption's edges can go without covering a word of the ones beside it: [earliest start, latest end]. */
export function cueRoom(list, item, duration) {
  const shown = list.filter((x) => !x.hidden || x === item), i = shown.indexOf(item), prev = shown[i - 1], next = shown[i + 1];
  return [prev ? r3(Math.min(prev.z, item.start)) : 0, next ? r3(Math.max(next.a, item.end)) : duration];
}

/** The source ranges playing over [a, b) of the output. */
function rangesAt(lay, a, b) {
  const out = [];
  for (const c of lay.clips) {
    const s = Math.max(a, c.start), e = Math.min(b, c.end);
    if (e - s < 0.02) continue;
    const r = { src: c.src, in: r3(c.in + s - c.start), out: r3(c.in + e - c.start) }, p = out.at(-1);
    if (p && p.src === r.src && Math.abs(p.out - r.in) < 0.002) p.out = r.out; else out.push(r);
  }
  return out;
}

/** Sets when a caption is on screen (output seconds; leave one out to keep it), within the room it has. */
export function setCueTime(edit, words, id, { start, end }, { lay = layout(edit) } = {}) {
  const list = captionList(edit, words, { lay }), item = list.find((x) => x.id === id);
  if (!item || item.hidden) return false;
  const [lo, hi] = cueRoom(list, item, lay.duration);
  let a = start ?? item.start, b = end ?? item.end;
  if (start != null && end != null) {
    // Moved whole: it keeps its length and stops at its neighbours.
    const len = Math.min(b - a, hi - lo);
    a = clamp(a, lo, hi - len); b = a + len;
  } else {
    a = clamp(a, lo, b - MIN); b = clamp(b, a + MIN, hi);
  }
  if (Math.abs(a - item.start) < 0.0015 && Math.abs(b - item.end) < 0.0015) return false;
  const q = stored(edit, item);
  if (item.free) {
    const ranges = rangesAt(lay, a, b);
    if (!ranges.length) return false;
    setRanges(q, ranges);
  } else {
    // The words stay where they were said; only the caption opens and closes elsewhere.
    if (start != null || q.pre != null) q.pre = r3(item.a - a);
    if (end != null || q.post != null) q.post = r3(b - item.z);
  }
  bump(edit);
  return q.id;
}

/** A new caption at output time T, up to the next one. Returns its id, or false when there's no room. */
export function addCue(edit, words, T, text = 'New caption', { dur = 2, lay = layout(edit) } = {}) {
  if (!edit.captions || edit.captions.on === false) setCaptions(edit, { on: true });
  const shown = captionList(edit, words, { lay }).filter((x) => !x.hidden);
  if (shown.some((x) => T >= x.start && T < x.end && T >= x.a - LEAD && T < x.z)) return false;
  const prev = shown.filter((x) => x.a <= T).at(-1), next = shown.find((x) => x.a > T);
  const a = Math.max(T, prev ? Math.min(prev.z, T) : 0), b = Math.min(a + dur, next ? next.a - (next.free ? 0 : LEAD) : lay.duration);
  if (b - a < MIN) return false;
  const ranges = rangesAt(lay, a, b), t = tokensOf(text).join(' ');
  if (!ranges.length || !t) return false;
  const q = { id: freeId(edit), ...ranges[0], ...(ranges.length > 1 ? { parts: ranges.slice(1) } : {}), text: t, free: true };
  (edit.captions.cues ||= []).push(q);
  bump(edit);
  return q.id;
}

/** Splits a caption at output time T, between words. Returns both ids, or false when there's nothing to split. */
export function splitCue(edit, words, id, T, { lay = layout(edit) } = {}) {
  const item = find(edit, words, id, lay);
  if (!item || item.hidden || item.words.length < 2) return false;
  // The words that start before T stay (at least one on each side).
  const n = clamp(item.words.filter((w) => (w.t + w.e) / 2 < T).length, 1, item.words.length - 1);
  const left = item.words.slice(0, n), right = item.words.slice(n);
  // The moment between them cuts the range it falls in; the other ranges go to the side they play on.
  const mid = (left.at(-1).e + right[0].t) / 2, at = outToSrc(lay, mid), A = [], B = [];
  const plays = (r) => {
    const c = lay.clips.filter((k) => k.src === r.src && k.in < r.out && k.out > r.in).map((k) => k.start + Math.max(r.in, k.in) - k.in);
    return c.find((t) => t >= item.a - 0.1 && t <= item.z + 0.1) ?? c[0] ?? 0;
  };
  for (const r of item.ranges) {
    if (r.src === at.src && at.t > r.in + 0.02 && at.t < r.out - 0.02) {
      A.push({ ...r, out: r3(at.t) });
      B.push({ ...r, in: r3(at.t) });
    } else (plays(r) < mid ? A : B).push({ ...r });
  }
  if (!A.length || !B.length) return false;
  const q = stored(edit, item), { pre, post, ...rest } = q;
  const text = (ws) => ws.map((w) => w.w).join(' ');
  const second = { ...rest, id: freeId(edit), text: text(right) };
  delete second.parts;
  setRanges(second, B);
  if (post != null) second.post = post;
  setRanges(q, A);
  q.text = text(left);
  delete q.post;
  edit.captions.cues.splice(edit.captions.cues.indexOf(q) + 1, 0, second);
  bump(edit);
  return [q.id, second.id];
}

/** Joins a caption with the one after it. Returns the id they share, or false when there's none after it. */
export function mergeCue(edit, words, id, { lay = layout(edit) } = {}) {
  const shown = captionList(edit, words, { lay }).filter((x) => !x.hidden), i = shown.findIndex((x) => x.id === id);
  const a = shown[i], b = shown[i + 1];
  if (!a || !b || a.id === b.id) return false;
  const ranges = [];
  for (const r of [...a.ranges, ...b.ranges]) {
    const p = ranges.at(-1);
    // One range when the video plays straight through between them; the pause belongs to it too.
    const gap = p && p.src === r.src ? r.in - p.out : -1;
    if (gap >= -0.05 && lay.clips.some((c) => c.src === r.src && c.in <= p.out + 0.001 && c.out >= r.in - 0.001)) p.out = Math.max(p.out, r.out);
    else ranges.push({ ...r });
  }
  const qa = stored(edit, a), post = b.post;
  setRanges(qa, ranges);
  qa.text = `${a.text} ${b.text}`;
  if (post != null) qa.post = post; else delete qa.post;
  if (!(a.free && b.free)) {
    // One over silence joined to one over speech: it's timed by the words now, and stays up as long as both did.
    delete qa.free;
    if (a.free) qa.pre = r3(b.a - a.start);
    if (b.free) qa.post = r3(b.end - a.z);
  }
  if (!b.auto) drop(edit, [b.id]);
  bump(edit);
  return qa.id;
}

/** Takes a caption off the screen. One of its own goes; one over speech is kept hidden, to bring back. */
export function hideCue(edit, words, id, { lay = layout(edit) } = {}) {
  const item = find(edit, words, id, lay);
  if (!item || item.hidden) return false;
  if (item.free) { drop(edit, [id]); bump(edit); return id; }
  const q = stored(edit, item);
  q.hidden = true;
  bump(edit);
  return q.id;
}
/** Shows a hidden caption again, as it was. */
export function showCue(edit, words, id) {
  const q = edit.captions?.cues?.find((x) => x.id === id);
  if (!q?.hidden) return false;
  delete q.hidden;
  // Only hidden, never changed: back to automatic.
  const was = captionList(edit, words).find((x) => x.id === id);
  const plain = Object.keys(q).every((k) => ['id', 'src', 'in', 'out', 'parts', 'text'].includes(k));
  bump(edit);
  if (plain && was) {
    const auto = JSON.parse(JSON.stringify(edit));
    drop(auto, [id]);
    const back = captionList(auto, words).find((x) => x.auto && x.src === q.src && x.in === q.in && x.text === q.text);
    if (back) { drop(edit, [id]); return back.id; }
  }
  return id;
}
/** Forgets what was changed about a caption (or about all of them): the automatic words come back. */
export function resetCue(edit, id) {
  const cues = edit.captions?.cues || [], ids = id == null ? cues.map((q) => q.id) : [id];
  if (!cues.some((q) => ids.includes(q.id))) return false;
  drop(edit, ids);
  bump(edit);
  return true;
}

/**
 * Corrects a word (or words) wherever it's said, now and after a recut: `from` -> `to`. No `to` removes the
 * correction. Captions changed by hand are corrected too. Returns in how many places it was said, or false.
 */
export function fixWord(edit, words, from, to) {
  const key = tokensOf(displayWord(from)).join(' '), right = tokensOf(to).join(' ');
  if (!edit.captions || !normWord(key)) return false;
  const norm = (s) => tokensOf(s).map(normWord).filter(Boolean).join(' ');
  const before = captionList(edit, words, { quiet: false }).map((x) => x.text);
  const fix = { ...(edit.captions.fix || {}) }, had = JSON.stringify(fix);
  for (const k of Object.keys(fix)) {
    if (norm(k) === norm(key)) delete fix[k];
    // Correcting a correction: what was misheard now becomes the new word.
    else if (right && norm(fix[k]) === norm(key)) fix[k] = right;
  }
  if (right) {
    if (right !== key) fix[key] = right;
    const want = tokensOf(key).map(normWord), all = tokensOf(right);
    for (const q of edit.captions.cues || []) {
      const ts = tokensOf(q.text);
      for (let i = 0; i + want.length <= ts.length; i++) {
        if (!want.every((w, j) => normWord(ts[i + j]) === w)) continue;
        const last = ts[i + want.length - 1].match(/[.,!?;:…]+$/)?.[0] || '';
        ts.splice(i, want.length, ...all.slice(0, -1), all.at(-1) + last);
        i += all.length - 1;
      }
      if (q.text != null) q.text = ts.join(' ');
    }
  }
  if (Object.keys(fix).length) edit.captions.fix = fix; else delete edit.captions.fix;
  const after = captionList(edit, words, { quiet: false }).map((x) => x.text);
  if (had === JSON.stringify(fix) && before.join('\n') === after.join('\n')) return false;
  bump(edit);
  // Not the captions that changed: a longer or shorter word regroups the ones after it.
  const said = before.join(' ').split(/\s+/).map(normWord).filter(Boolean), want = norm(key).split(' ');
  return said.filter((_, i) => want.every((w, j) => said[i + j] === w)).length;
}

// ---- subtitle file -----------------------------------------------------------------------------------------

const stamp = (t) => {
  const ms = Math.max(0, Math.round(t * 1000)), p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
/** Two lines when it's long, broken near the middle. */
function twoLines(text) {
  if (text.length <= 42) return text;
  const mid = text.length / 2;
  let at = -1;
  for (let i = text.indexOf(' '); i >= 0; i = text.indexOf(' ', i + 1)) if (at < 0 || Math.abs(i - mid) < Math.abs(at - mid)) at = i;
  return at < 0 ? text : `${text.slice(0, at)}\n${text.slice(at + 1)}`;
}
/**
 * The captions as an SRT file: the same words and corrections, in reading-length lines with their punctuation, also
 * where the burned-in ones step aside for a graphic. Works with captions off too. '' when there's nothing said.
 */
export function captionsSrt(edit, words, { lay = layout(edit) } = {}) {
  const on = { ...edit, captions: { ...(edit.captions || {}), style: edit.captions?.style || 'clean', on: true } };
  const subs = [];
  for (const c of captionList(on, words, { lay, quiet: false })) {
    if (c.hidden) continue;
    const text = c.words.map((w) => (c.auto ? String(w.raw).trim() : w.w)).join(' ');
    const p = subs.at(-1), joined = p && `${p.text} ${text}`;
    if (p && c.start - p.end < 0.1 && c.a - p.z < 0.6 && joined.length <= 80 && c.end - p.start <= 6 && !/[.!?…]["”»)]*$/.test(p.text)) Object.assign(p, { text: joined, end: c.end, z: c.z });
    else subs.push({ start: c.start, end: c.end, z: c.z, text });
  }
  return subs.map((s, i) => `${i + 1}\n${stamp(s.start)} --> ${stamp(s.end)}\n${twoLines(s.text)}\n`).join('\n');
}

export { captionList, captionSettings, cueRanges, rangesOf, TAIL };
