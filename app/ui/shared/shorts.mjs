// Shorts: a range of a finished video as a vertical edit of its own. Pure functions, for the toolkit and the window.
//
// A short is a whole project in `<Project>/Shorts/<slug>/` (projects.rs). Its edit.json is a copy of the clips in the
// range, cutting the same recordings; the video it came from is only read. `short: { from, to }` remembers which part
// of the video's timeline it was.
//
// What the captions follow comes along (settings, corrections, zooms). Things laid over the picture don't: graphics,
// B-roll and screen recordings are composed for a wide frame and would cover the speaker or lose their sides.
import { VERSION, layout, resolveOverlays, resolveZooms, outToSrc, srcToOut } from './timeline.mjs';

export const SHORT_SIZE = { width: 1080, height: 1920 };
/** What an agent is asked for, what's accepted from it, and the shortest one made by hand (seconds). */
export const MOMENT = { ask: [20, 60], min: 10, max: 90, count: 12 };
export const MIN_SHORT = 1;

const r3 = (x) => Math.round(x * 1000) / 1000;
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

/** A folder name for a title: lowercase letters, digits and single dashes (projects.rs accepts nothing else). */
export function slugFor(title, taken = []) {
  const base = String(title || '').toLowerCase().replace(/ł/g, 'l').replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f'’]/g, '')
    .replace(/[^a-z0-9]+/g, '-').slice(0, 56).replace(/^-+|-+$/g, '') || 'short';
  for (let n = 1; ; n++) {
    const s = n === 1 ? base : `${base}-${n}`;
    if (!taken.includes(s)) return s;
  }
}

/**
 * The part of a video's timeline from `from` to `to` (output seconds) as the timeline of a short. `place(path)` says
 * where a recording is, seen from the short's folder. Returns { edit, dropped } (dropped: what was over the picture).
 */
export function sliceEdit(video, { from, to, title = '', place = (p) => p } = {}) {
  const lay = layout(video), fps = video.fps || 30, frame = (t) => Math.round(t * fps) / fps;
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new RangeError('from and to must be seconds on the timeline');
  const a = Math.max(0, frame(from)), b = Math.min(lay.duration, frame(to));
  if (b - a < MIN_SHORT - 1e-6) throw new RangeError(`a short needs at least ${MIN_SHORT} second of the timeline`);

  const clips = [];
  for (const [i, c] of lay.clips.entries()) {
    const s = Math.max(c.start, a), e = Math.min(c.end, b);
    // Less than two frames of the neighbouring clip is a flash, not a clip.
    if (e - s < 2 / fps - 1e-6) continue;
    const one = { ...clone(video.clips[i]), in: r3(c.in + (s - c.start)), out: r3(c.in + (e - c.start)) };
    if (one.in !== c.in || one.out !== c.out) delete one.text; // the words were those of the whole clip
    clips.push(one);
  }
  if (!clips.length) throw new RangeError('nothing is on the timeline there');

  const used = new Set(clips.map((c) => c.src)), sources = {};
  for (const id of Object.keys(video.sources)) if (used.has(id)) sources[id] = { ...clone(video.sources[id]), path: place(video.sources[id].path) };
  const edit = {
    version: VERSION, rev: 0, title: title.trim() || video.title || 'Short', fps, ...SHORT_SIZE,
    sources, clips, overlays: [], zooms: [], short: { from: r3(a), to: r3(b) },
  };
  for (const k of ['grade', 'audio', 'brand', 'styleOverrides', 'houseStyle']) if (video[k] !== undefined) edit[k] = clone(video[k]);

  const mine = layout(edit);
  for (const z of resolveZooms(video, lay)) {
    if (z.anchorCut || z.start < a - 0.02 || z.end > b + 0.02) continue;
    if (srcToOut(mine, z.at).kept) edit.zooms.push(clone(video.zooms.find((q) => q.id === z.id)));
  }
  const heard = (p) => clips.some((c) => c.src === p.src && p.in < c.out && p.out > c.in);
  const { on: _off, cues, position, ...look } = clone(video.captions) || {};
  edit.captions = { style: 'pop', ...look };
  // A place given as a number was measured on the wide picture; a word ("top") means the same here.
  if (typeof position === 'string') edit.captions.position = position;
  const kept = (cues || []).filter((q) => heard(q));
  for (const q of kept) {
    if (typeof q.position === 'number') delete q.position;
    if (q.parts) { q.parts = q.parts.filter(heard); if (!q.parts.length) delete q.parts; }
  }
  if (kept.length) edit.captions.cues = kept;
  const dropped = resolveOverlays(video, lay).filter((o) => o.start < b && o.end > a).map((o) => ({ id: o.id, kind: o.kind, label: o.label || o.id }));
  return { edit, dropped };
}

/** Edges that land inside a word move out of it, so a short never starts or ends mid-word. `words`: { t, e } on the output clock. */
export function snapToWords(from, to, words, duration = Infinity) {
  const first = words.find((w) => w.t < from - 0.02 && w.e > from + 0.02), last = words.find((w) => w.t < to - 0.02 && w.e > to + 0.02);
  return { from: Math.max(0, r3(first ? first.t - 0.05 : from)), to: Math.min(duration, r3(last ? last.e + 0.12 : to)) };
}

const line = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const seconds = (v) => {
  if (typeof v === 'number') return v;
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(String(v ?? '').trim());
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : NaN;
};

/**
 * Checks what an agent proposes: [{ from, to, title, reason }] on the video's output clock. Everything is rebuilt from
 * the few fields that count. Returns { moments: [{ id, from, to, title, reason, start, end }], errors } where `start`
 * and `end` hold the source moments, so a later recut of the video doesn't shift the proposals.
 */
export function checkMoments(input, video, words = []) {
  const list = Array.isArray(input) ? input : input?.moments, errors = [], moments = [], lay = layout(video);
  if (!Array.isArray(list) || !list.length) return { moments, errors: ['give a list: [{ "from": 12.5, "to": 48, "title": "…", "reason": "…" }]'] };
  if (list.length > MOMENT.count) errors.push(`at most ${MOMENT.count} moments (got ${list.length}): keep the strongest`);
  list.slice(0, MOMENT.count).forEach((m, i) => {
    const at = `moment ${i + 1}`, title = line(m?.title, 90), reason = line(m?.reason, 300);
    const bad = (why) => errors.push(`${at}${title ? ` ("${title}")` : ''}: ${why}`);
    const f = seconds(m?.from), t = seconds(m?.to);
    if (!Number.isFinite(f) || !Number.isFinite(t)) return bad('from and to must be seconds (or m:ss) on the output clock');
    if (f < 0 || t > lay.duration + 0.5) return bad(`${f}–${t} is outside the video (0–${r3(lay.duration)})`);
    if (!title) return bad('needs a title');
    if (!reason) return bad('needs a reason');
    const s = snapToWords(f, Math.min(t, lay.duration), words, lay.duration), len = s.to - s.from;
    if (len < MOMENT.min || len > MOMENT.max) return bad(`is ${len.toFixed(1)} s long: aim for ${MOMENT.ask.join('–')} s`);
    const twin = moments.find((k) => Math.min(k.to, s.to) - Math.max(k.from, s.from) > Math.min(k.to - k.from, len) / 2);
    if (twin) return bad(`is mostly the same as "${twin.title}"`);
    const a = outToSrc(lay, s.from), b = outToSrc(lay, Math.max(s.from, s.to - 0.01));
    moments.push({ id: `m${i + 1}`, from: s.from, to: s.to, title, reason, start: { src: a.src, t: a.t }, end: { src: b.src, t: b.t } });
  });
  return { moments, errors };
}

/** Saved proposals on the video's timeline as it is now. One whose part was cut away since is left out. */
export function momentsNow(saved, video) {
  const lay = layout(video), out = [];
  if (!lay.clips.length) return out;
  for (const m of Array.isArray(saved?.moments) ? saved.moments : []) {
    if (!m || typeof m.id !== 'string' || !line(m.title, 90) || !video.sources?.[m.start?.src] || !video.sources?.[m.end?.src]) continue;
    const from = srcToOut(lay, m.start).t, end = srcToOut(lay, m.end), to = Math.min(lay.duration, end.t + (end.kept ? 0.01 : 0));
    if (!(to - from >= MOMENT.min / 2 && to - from <= MOMENT.max * 1.5)) continue;
    out.push({ id: m.id, from: r3(from), to: r3(to), title: line(m.title, 90), reason: line(m.reason, 300) });
  }
  return out;
}

/** What the agent is asked when you press "Find moments". The app makes the shorts; the agent only proposes. */
export function momentsBrief(note = '') {
  const extra = line(note, 1000);
  return `Find moments in this video that work as vertical shorts. Propose only: don't change the timeline and don't make the shorts.

1. Read what is said with \`cdedit script --words\` (times are on the output clock).
2. Pick 3 to 8 self-contained moments of ${MOMENT.ask.join('–')} seconds each. Each opens on a line that grabs without context, makes one complete point and ends on its payoff, at the end of a sentence. Skip parts that need the screen to make sense. Don't overlap them.
3. Write them to \`$CDEDIT_WORK/moments.json\` as \`[{"from": 12.5, "to": 48, "title": "…", "reason": "…"}]\` and run \`cdedit shorts propose --file "$CDEDIT_WORK/moments.json"\`. Titles are short and in the language of the video. The reason is one sentence on why it works alone. If the command refuses, fix what it names and run it again.
4. End with \`cdedit finish --no-changes --summary "…"\` saying how many you found.${extra ? `\n\nThe person adds: ${extra}` : ''}
`;
}
