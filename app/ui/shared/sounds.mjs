// Music and sound effects on the timeline (`edit.sounds`), shared by the toolkit (export), the agent and the window
// (preview). Pure functions only: no files, no DOM. What is heard when, and how loud, is decided here and nowhere
// else, so the preview and the export can't drift apart.
//
//   sounds: [ { id: "m1", kind: "music", file: "Edit/sounds/calm.flac", sound?: "calm-drift" (library id),
//               at: { src, t }, dur, toEnd?: true (until the video ends, however long it gets),
//               trim?: 0 (s into the file), gain: -15, duck?: true, fadeIn?, fadeOut?, loop?: true, label },
//             { id: "s1", kind: "sfx", file, on: "g3" (an overlay), offset: 0.2 (s after it starts), dur, gain: -14, label } ]
//
// Like overlays, a sound is anchored to a moment of a *source*, so it stays with its words when cuts change. An
// effect with `on` has no place of its own: it starts `offset` seconds after its graphic, moves with it, and goes
// away with it.
//
// `gain` is in dB *against the voice*: 0 is as loud as the speaker, -15 is 15 dB under. For that to hold for any
// file, an entry carries what was measured when it was added: `lufs` (how loud the file is) and `len` (its length).
// `loopAt` is where the next round of a loop starts, with the end of the file ringing out over it (the starter
// beds are written that way). A loop without it is crossfaded.
//
// `duck` lowers a sound while someone is speaking, from the transcript's word times: down just before the first
// word, held through the short gaps between sentences, and back up only in a real pause.

import { layout, srcToOut, outToSrc, resolveOverlays } from './timeline.mjs';

export const SOUND_KINDS = ['music', 'sfx'];
/** Sensible levels (dB against the voice). Music ends up 22 dB under it while someone speaks. */
export const SOUND_DEFAULTS = {
  music: { gain: -15, fadeIn: 1.2, fadeOut: 2.5, duck: true, loop: true },
  sfx: { gain: -14 },
};
export const GAIN_RANGE = { min: -60, max: 6 };
/** Ducking: dB down, seconds to get there (done as the word starts), seconds held after the last word, seconds back up. */
export const DUCK = { depth: 7, attack: 0.35, hold: 0.25, release: 0.9, minPause: 1.7 };
/** Every edge gets at least this much fade, so a sound that starts or stops mid-wave doesn't click. */
export const DECLICK = 0.004;
/** The voice's loudness in the preview and the export. */
const VOICE_LUFS = -14;
const MAX_XFADE = 2;
const LEAD = 1; // an attached effect may start this much before its graphic (a whoosh that lands on it)

const r3 = (x) => Math.round(x * 1000) / 1000;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (p) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(p, 0, 1));
const bump = (edit) => { edit.rev = (edit.rev || 0) + 1; return edit; };
export const findSound = (edit, id) => (edit.sounds || []).find((s) => s.id === id);
/** The most an attached effect's `offset` can be, given its (resolved) graphic. */
const offsetIn = (o, x) => r3(clamp(x, -Math.min(LEAD, o.start), Math.max(0, o.end - o.start - 0.05)));

// ---- where sounds are --------------------------------------------------------------------------------------

/**
 * Sounds with output start/end, sorted by start. `off` says why one isn't heard: its graphic is gone ("orphan"),
 * or was shortened to before the effect ("past").
 */
export function resolveSounds(edit, lay = layout(edit), ovs = null) {
  if (!edit.sounds?.length) return [];
  const over = new Map((ovs || resolveOverlays(edit, lay)).map((o) => [o.id, o]));
  return edit.sounds.map((s) => {
    let start, off = null, anchorCut = false;
    if (s.on) {
      const o = over.get(s.on);
      if (!o) return { ...s, start: 0, end: 0, off: 'orphan' };
      start = Math.max(0, o.start + (s.offset || 0));
      if (start > o.end - 0.02) off = 'past';
    } else {
      const r = srcToOut(lay, s.at);
      start = r.t;
      anchorCut = !r.kept && s.at?.t !== 0; // t: 0 means "from the top", wherever the first cut is
    }
    const end = s.toEnd ? lay.duration : Math.min(start + Math.max(0, s.dur || 0), lay.duration);
    return { ...s, start, end: Math.max(start, off ? start : end), anchorCut, ...(off ? { off } : {}) };
  }).sort((a, b) => a.start - b.start);
}

/** How long one round of a loop is, and its crossfade (0 when the file rings out over the next round). */
export function loopShape(s) {
  if (!(s.len > 0)) return null;
  if (s.loopAt > 0.2 && s.loopAt <= s.len + 1e-3) return { period: s.loopAt, xfade: 0 };
  const x = Math.min(MAX_XFADE, s.len / 4);
  return { period: s.len - x, xfade: x };
}

/**
 * The stretches of the file that play, on the output clock: [{ start, end, media, xin, xout }]. `media` is the file
 * time at `start`; xin/xout are the seconds this round fades in and out over its neighbours. `s` is resolved.
 */
export function soundPieces(s) {
  if (!(s.end > s.start) || s.off) return [];
  const trim = Math.max(0, s.trim || 0);
  const shape = s.loop ? loopShape(s) : null;
  if (!shape) {
    const end = s.len > 0 ? Math.min(s.end, s.start + Math.max(0, s.len - trim)) : s.end;
    return end > s.start ? [{ start: s.start, end, media: trim, xin: 0, xout: 0 }] : [];
  }
  const { period, xfade } = shape, out = [];
  const into = trim % period;
  for (let k = 0; ; k++) {
    const zero = s.start - into + k * period; // where this round's file time 0 falls
    const start = Math.max(s.start, zero);
    if (start >= s.end - 1e-6) break;
    out.push({ start, end: Math.min(s.end, zero + s.len), media: start - zero, xin: k ? xfade : 0, xout: zero + period < s.end - 1e-6 ? xfade : 0, full: zero + s.len });
  }
  return out;
}

// ---- how loud ----------------------------------------------------------------------------------------------

/**
 * When someone is speaking, on the output clock: [[start, end]]. `words` is { [src]: [{ s, e }] } (the transcripts).
 * Pauses shorter than DUCK.minPause are bridged, so the music doesn't pump between sentences.
 */
export function speechSpans(edit, words, lay = layout(edit)) {
  const raw = [];
  for (const c of lay.clips) {
    if ((c.gain || 0) <= -20) continue; // turned down: nobody is heard here
    const ws = words?.[c.src] || [];
    let lo = 0, hi = ws.length; // the first word that ends inside the clip
    while (lo < hi) { const m = (lo + hi) >> 1; if (ws[m].e <= c.in) lo = m + 1; else hi = m; }
    for (let i = lo; i < ws.length && ws[i].s < c.out; i++) {
      const a = Math.max(c.in, ws[i].s), b = Math.min(c.out, ws[i].e, ws[i].s + 2);
      if (b > a) raw.push([c.start + a - c.in, c.start + b - c.in]);
    }
  }
  raw.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of raw) {
    const p = out[out.length - 1];
    if (p && a - p[1] < DUCK.minPause) p[1] = Math.max(p[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** How far down the music is at output time T, 0..1 (1 = someone is speaking). */
export function duckAt(spans, T) {
  let d = 0, lo = 0, hi = spans.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (spans[m][1] + DUCK.hold + DUCK.release < T) lo = m + 1; else hi = m; }
  for (let i = lo; i < spans.length && spans[i][0] - DUCK.attack <= T; i++) {
    const [a, b] = spans[i];
    const v = T < a ? smooth((T - a + DUCK.attack) / DUCK.attack) : T <= b + DUCK.hold ? 1 : 1 - smooth((T - b - DUCK.hold) / DUCK.release);
    d = Math.max(d, v);
  }
  return d;
}

/** The linear gain that puts a file `gain` dB against the voice. */
export function levelOf(s) {
  const db = clamp(s.gain ?? SOUND_DEFAULTS[s.kind]?.gain ?? -14, GAIN_RANGE.min, GAIN_RANGE.max);
  return 10 ** (Math.min(30, db + (Number.isFinite(s.lufs) ? VOICE_LUFS - s.lufs : 0)) / 20);
}
const fades = (s) => {
  const d = s.end - s.start, most = d / 2;
  return { fi: Math.min(most, Math.max(DECLICK, s.fadeIn || 0)), fo: Math.min(most, Math.max(DECLICK, s.fadeOut || 0)) };
};

/** The gain of a resolved sound's piece at output time T (linear). This one function is the whole mix. */
export function gainAt(s, piece, spans, T) {
  if (T < piece.start || T > piece.end) return 0;
  const { fi, fo } = fades(s);
  let g = levelOf(s);
  if (T < s.start + fi) g *= smooth((T - s.start) / fi);
  if (T > s.end - fo) g *= smooth((s.end - T) / fo);
  // Rounds of a crossfaded loop: equal power, as they are different music.
  if (piece.xin && T < piece.start + piece.xin) g *= Math.sin((Math.PI / 2) * ((T - piece.start) / piece.xin));
  if (piece.xout && T > piece.full - piece.xout) g *= Math.cos((Math.PI / 2) * clamp((T - piece.full + piece.xout) / piece.xout, 0, 1));
  // A file cut off before its end (trimmed effect, last round of a loop) is covered by the fade above; a file that
  // simply ends gets the short one.
  if (!piece.xout && piece.end < s.end && T > piece.end - DECLICK) g *= Math.max(0, (piece.end - T) / DECLICK);
  if (s.duck && spans?.length) g *= 10 ** ((-DUCK.depth * duckAt(spans, T)) / 20);
  return g;
}

/**
 * The gain over [a, b) of a piece as points to draw straight lines between: [{ t, g }]. The export and the window's
 * audio engine both play these lines.
 */
export function gainPoints(s, piece, spans, a = piece.start, b = piece.end) {
  a = Math.max(a, piece.start); b = Math.min(b, piece.end);
  if (!(b > a)) return [];
  const { fi, fo } = fades(s);
  // Where the gain moves. Between these it is flat.
  const moving = [[s.start, s.start + fi], [s.end - fo, s.end]];
  if (piece.xin) moving.push([piece.start, piece.start + piece.xin]);
  if (piece.xout) moving.push([piece.full - piece.xout, piece.full]);
  if (piece.end < s.end) moving.push([piece.end - DECLICK, piece.end]);
  if (s.duck) for (const [x, y] of spans || []) moving.push([x - DUCK.attack, x], [y + DUCK.hold, y + DUCK.hold + DUCK.release]);
  const ts = new Set([a, b]);
  for (const [x, y] of moving) {
    if (y <= a || x >= b) continue;
    const n = Math.max(8, Math.ceil((y - x) / 0.02));
    for (let i = 0; i <= n; i++) { const t = x + ((y - x) * i) / n; if (t > a && t < b) ts.add(t); }
  }
  return [...ts].sort((x, y) => x - y).map((t) => ({ t, g: gainAt(s, piece, spans, t) }));
}

// ---- edits -------------------------------------------------------------------------------------------------

/** The anchor for output time T. The very start is stored as "from the top" so it stays there when the cuts change. */
export function anchorAt(edit, T, lay = layout(edit)) {
  const first = lay.clips[0];
  if (T <= 0.02 && first && !lay.clips.some((c) => c.src === first.src && c.in < first.in)) return { src: first.src, t: 0 };
  const s = outToSrc(lay, Math.max(0, T));
  return s && { src: s.src, t: s.t };
}

export function soundId(edit, prefix) {
  const used = new Set([...(edit.clips || []), ...(edit.overlays || []), ...(edit.zooms || []), ...(edit.sounds || [])].map((x) => x.id));
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/** Adds a sound at output time T, or on an overlay (`on`, `offset`). `s` needs kind and file. Returns the entry. */
export function addSound(edit, s, { T = 0 } = {}) {
  const { id, on, offset, kind = 'sfx', ...rest } = s;
  const music = kind === 'music', d = SOUND_DEFAULTS[kind] || {};
  const e = { id: id || soundId(edit, music ? 'm' : 's'), kind, ...rest };
  if (on) {
    const o = resolveOverlays(edit).find((x) => x.id === on);
    if (!o) return false;
    Object.assign(e, { on, offset: offsetIn(o, offset || 0) });
  } else e.at = anchorAt(edit, T);
  if (e.gain == null) e.gain = d.gain;
  if (music) for (const k of ['fadeIn', 'fadeOut', 'duck', 'loop']) if (e[k] == null) e[k] = d[k];
  if (e.dur == null) {
    if (music && e.loop) { e.toEnd = true; e.dur = r3(Math.max(1, layout(edit).duration - T)); } else e.dur = r3(Math.max(0.05, (e.len || 1) - (e.trim || 0)));
  }
  (edit.sounds ||= []).push(e);
  bump(edit);
  return e;
}

/** Moves a sound so it starts at output time T. An attached effect stays within reach of its graphic. */
export function moveSound(edit, id, T) {
  const s = findSound(edit, id);
  if (!s) return false;
  if (s.on) {
    const o = resolveOverlays(edit).find((x) => x.id === s.on);
    if (!o) return false;
    s.offset = offsetIn(o, T - o.start);
  } else {
    const at = anchorAt(edit, T);
    if (!at) return false;
    s.at = at;
  }
  bump(edit);
  return true;
}

/** Sets how long a sound plays. Without a loop it can't outlast its file. Reaching the end of the video sticks to it. */
export function setSoundDuration(edit, id, dur) {
  const s = findSound(edit, id), lay = layout(edit);
  if (!s) return false;
  const most = s.loop || !(s.len > 0) ? Infinity : s.len - (s.trim || 0);
  s.dur = r3(clamp(dur, 0.05, Math.max(0.05, most)));
  const r = resolveSounds(edit, lay).find((x) => x.id === id);
  if (s.kind === 'music' && !s.on && r.start + s.dur >= lay.duration - 0.05) s.toEnd = true;
  else delete s.toEnd;
  bump(edit);
  return true;
}

/** Moves a sound's start edge to output time T while the rest keeps playing at the same moment. */
export function trimSoundStart(edit, id, T) {
  const s = findSound(edit, id), r = resolveSounds(edit).find((x) => x.id === id);
  if (!s || !r) return false;
  const shape = s.loop ? loopShape(s) : null;
  // Going back is limited by the start of the file, except in a loop, which has a round before it.
  const least = shape ? 0 : Math.max(0, r.start - (s.trim || 0));
  const to = clamp(T, least, r.end - 0.05), d = to - r.start;
  let trim = (s.trim || 0) + d;
  if (shape) trim = ((trim % shape.period) + shape.period) % shape.period;
  if (trim > 5e-4) s.trim = r3(trim); else delete s.trim;
  s.dur = r3(r.end - to);
  bump(edit);
  return moveSound(edit, id, to);
}

/** A copy right after the original (or at T). An attached copy stays on the same graphic. Returns the new id. */
export function duplicateSound(edit, id, T = null) {
  const s = findSound(edit, id), lay = layout(edit), r = resolveSounds(edit, lay).find((x) => x.id === id);
  if (!s || !r) return false;
  const c = { ...JSON.parse(JSON.stringify(s)), id: soundId(edit, s.kind === 'music' ? 'm' : 's') };
  delete c.toEnd;
  c.dur = r3(Math.max(0.05, r.end - r.start || s.dur));
  edit.sounds.push(c);
  moveSound(edit, c.id, Math.min(T ?? r.end, Math.max(0, lay.duration - 0.1)));
  return c.id;
}

/** Attaches an effect to an overlay where it is now, or frees it (`on` null) without moving it. */
export function attachSound(edit, id, on, offset = null) {
  const s = findSound(edit, id), lay = layout(edit), ovs = resolveOverlays(edit, lay);
  const r = resolveSounds(edit, lay, ovs).find((x) => x.id === id);
  if (!s || !r) return false;
  if (on) {
    const o = ovs.find((x) => x.id === on);
    if (!o) return false;
    s.on = on;
    s.offset = offsetIn(o, offset ?? r.start - o.start);
    delete s.at;
    delete s.toEnd;
  } else {
    delete s.on;
    delete s.offset;
    s.at = anchorAt(edit, r.start, lay);
  }
  bump(edit);
  return true;
}

/** Removes the sounds in `ids` and the effects attached to anything in it. Returns how many went. */
export function dropSounds(edit, ids) {
  if (!edit.sounds?.length) return 0;
  const gone = new Set([].concat(ids)), n = edit.sounds.length;
  edit.sounds = edit.sounds.filter((s) => !gone.has(s.id) && !gone.has(s.on));
  const k = n - edit.sounds.length;
  if (!edit.sounds.length) delete edit.sounds;
  return k;
}

/** Gives a copied graphic its own copy of the effects on the original. */
export function copyAttached(edit, from, to) {
  for (const s of (edit.sounds || []).filter((x) => x.on === from)) edit.sounds.push({ ...s, id: soundId(edit, 's'), on: to });
}

// ---- checks ------------------------------------------------------------------------------------------------

/** Part of timeline.mjs check(): the same E/W reporters, id registry and probed `files`. */
export function checkSounds(edit, { E, W, uniq, atOk, files, lay, ovs }) {
  if (edit.sounds == null) return;
  if (!Array.isArray(edit.sounds)) { E('sounds must be a list'); return; }
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  let ok = true;
  for (const s of edit.sounds) {
    const bad = (m) => { E(`sound ${s.id}: ${m}`); ok = false; };
    uniq(s.id, 'sound');
    if (!SOUND_KINDS.includes(s.kind)) bad(`kind must be ${SOUND_KINDS.join(' or ')}`);
    if (!s.file) bad('no file');
    else if (files && files[s.file] === null) bad(`file not found: ${s.file}`);
    if (!num(s.dur) || s.dur <= 0) bad('dur must be > 0');
    for (const k of ['trim', 'fadeIn', 'fadeOut']) if (s[k] != null && !(num(s[k]) && s[k] >= 0)) bad(`${k} must be seconds, 0 or more`);
    if (s.gain != null && !(num(s.gain) && s.gain >= GAIN_RANGE.min && s.gain <= GAIN_RANGE.max)) bad(`gain is in dB against the voice, between ${GAIN_RANGE.min} and ${GAIN_RANGE.max} (got ${s.gain})`);
    if (s.on) {
      if (s.kind === 'music') bad('music can\'t be attached to a graphic: give it a place of its own');
      if (!(edit.overlays || []).some((o) => o.id === s.on)) bad(`attached to ${s.on}, which isn't on the timeline: \`cdedit sound attach ${s.id} --to <overlay>\` or remove it`);
      if (s.offset != null && !num(s.offset)) bad('offset must be seconds after its graphic starts');
    } else if (!atOk(s, 'sound')) ok = false;
    const len = s.len || (files && files[s.file]?.duration);
    if (!s.loop && len > 0 && (s.trim || 0) >= len) bad(`trim ${s.trim} is past the end of its file (${len.toFixed(2)} s)`);
    if (!s.label) W(`sound ${s.id}: add a short label (it's what the editor shows)`);
  }
  if (!ok) return;
  const all = resolveSounds(edit, lay, ovs), on = all.filter((s) => !s.off);
  for (const s of all) {
    if (s.off === 'past') W(`sound ${s.id} isn't heard: it starts ${(s.offset || 0).toFixed(2)} s into ${s.on}, after that graphic is gone`);
    if (s.anchorCut) W(`sound ${s.id}: its anchor (${s.at.src} @ ${s.at.t}s) was cut, so it moved to ${s.start.toFixed(2)}s`);
    if (!s.loop && s.len > 0 && s.kind === 'music' && s.end - s.start > s.len - (s.trim || 0) + 0.1) W(`sound ${s.id}: its file ends ${(s.end - s.start - s.len + (s.trim || 0)).toFixed(1)} s early: shorten it or loop it`);
  }
  const db = (x) => `${Math.abs(x)} dB ${x < 0 ? 'under' : 'over'} the voice`;
  for (const s of on) {
    const g = s.gain ?? SOUND_DEFAULTS[s.kind].gain;
    if (s.kind === 'music') {
      const speaking = g - (s.duck ? DUCK.depth : 0);
      if (speaking > -16) W(`sound ${s.id}: music is ${speaking === 0 ? 'as loud as the voice' : db(speaking)} while someone speaks: aim for 18–24 dB under (${s.duck ? `gain ${-18 + DUCK.depth} or lower` : 'turn on ducking, or lower the gain'})`);
    } else if (g > -7) W(`sound ${s.id}: an effect at ${g === 0 ? 'the level of the voice' : db(g)} pulls attention off the words: -10 or lower`);
  }
  const music = on.filter((s) => s.kind === 'music');
  for (let i = 1; i < music.length; i++) {
    const over = Math.min(music[i - 1].end, music[i].end) - music[i].start;
    if (over > 4) W(`${music[i - 1].id} and ${music[i].id}: two pieces of music play at once for ${over.toFixed(1)} s: overlap them by 1–3 s at most`);
  }
  const fx = on.filter((s) => s.kind === 'sfx');
  for (let i = 0, told = -Infinity; i + 2 < fx.length; i++) {
    if (fx[i + 2].start - fx[i].start < 0.25 && fx[i].start > told) { W(`${fx.slice(i, i + 3).map((s) => s.id).join(', ')}: three effects within a quarter second at ${fx[i].start.toFixed(2)}s: keep the one that matters`); told = fx[i].start + 1; }
  }
  for (let i = 0; i + 8 < fx.length; i++) {
    if (fx[i + 8].start - fx[i].start < 10) { W(`${fx.filter((s) => s.start >= fx[i].start && s.start < fx[i].start + 10).length} effects in the 10 s from ${fx[i].start.toFixed(1)}s: that's busy, keep the ones that land on something important`); break; }
  }
}
