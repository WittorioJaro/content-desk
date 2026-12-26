// Plays the music and effects of the timeline in the preview. What plays when, and how loud, comes from
// ../shared/sounds.mjs (the same pieces and gain lines the export mixes); this only puts them on an AudioContext.
//
// Two clocks: with the WebCodecs player the sounds go out through its output, on its clock, and start and stop with
// the voice (start/stop below). With the <video> fallback they run on a context of their own that follows the
// playhead (follow/rest).
import { soundPieces, gainPoints } from '../shared/sounds.mjs';

const AHEAD = 2.5;      // seconds scheduled ahead
const GAIN_AHEAD = 12;  // seconds of volume line written ahead
const JOIN = 0.012;     // fade when a sound is cut into or out of (a change while playing)
const DRIFT = 0.08;     // fallback: how far the playhead may be off before the sounds are lined up again
const LONG = 240;       // files longer than this are kept at half the sample rate
const PEAKS = 50;       // waveform points per second

const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;

/** `urlOf(file)` gives where to load a project file from; `onLoad` runs when a waveform has become available. */
export function createSoundPlay({ urlOf, onLoad = () => {}, onDiag = () => {} }) {
  let mix = [];                 // [{ s (resolved), pieces, key }]
  let spans = [];
  const files = new Map();      // file -> { buffer, peaks, failed, loading }
  let clock = null;             // { ctx, out, T, ctxT, rate, bus: { music, sfx } }
  const live = new Map();       // "id/piece" -> { key, src, line, edge, s, piece, wroteTo }
  const mute = { music: false, sfx: false };
  let timer = 0, own = null, ownIdle = 0;

  function peaksOf(buffer) {
    const step = buffer.sampleRate / PEAKS, n = Math.ceil(buffer.length / step), out = new Uint8Array(n);
    const chans = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    for (let i = 0; i < n; i++) {
      let m = 0;
      for (const d of chans) for (let k = Math.floor(i * step), e = Math.min(d.length, Math.floor((i + 1) * step)); k < e; k += 3) { const v = Math.abs(d[k]); if (v > m) m = v; }
      out[i] = Math.min(255, Math.round(m * 255));
    }
    return out;
  }
  function load(s) {
    if (files.has(s.file) || !Offline) return;
    const f = { buffer: null, peaks: null, failed: false };
    files.set(s.file, f);
    (async () => {
      const r = await fetch(urlOf(s.file));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const bytes = await r.arrayBuffer();
      const buffer = await new Offline(2, 1, s.len > LONG ? 24000 : 48000).decodeAudioData(bytes);
      if (files.get(s.file) !== f) return; // another project by now
      f.buffer = buffer;
      f.peaks = peaksOf(buffer);
      schedule();
      onLoad();
    })().catch((e) => { f.failed = true; onDiag(`sound ${s.file}: ${e?.message || e}`); });
  }

  const now = () => clock.T + (clock.ctx.currentTime - clock.ctxT) * clock.rate;
  const at = (T) => clock.ctxT + (T - clock.T) / clock.rate;

  function drop(k, fade = JOIN) {
    const p = live.get(k);
    if (!p) return;
    live.delete(k);
    try {
      const t = p.ctx.currentTime;
      if (fade > 0) { p.edge.gain.cancelScheduledValues(t); p.edge.gain.setValueAtTime(p.edge.gain.value, t); p.edge.gain.linearRampToValueAtTime(0, t + fade); p.src.stop(t + fade + 0.002); } else { p.src.stop(); p.src.disconnect(); p.edge.disconnect(); }
    } catch {}
  }
  /** Writes the volume line of a playing piece up to GAIN_AHEAD from here. */
  function writeGain(p, T) {
    const to = Math.min(p.piece.end, T + GAIN_AHEAD * clock.rate);
    if (p.wroteTo >= to - 1e-6 || (p.wroteTo > T + (GAIN_AHEAD / 2) * clock.rate && to < p.piece.end)) return;
    const g = p.line.gain;
    gainPoints(p.s, p.piece, spans, p.wroteTo, to).forEach((x, i) => {
      if (i === 0 && !p.started) g.setValueAtTime(x.g, Math.max(0, at(x.t))); else g.linearRampToValueAtTime(x.g, Math.max(0, at(x.t)));
    });
    p.started = true;
    p.wroteTo = to;
  }
  function schedule() {
    if (!clock || clock.ctx.state !== 'running') return;
    const T = now(), { ctx, bus, rate } = clock;
    for (const m of mix) {
      const f = files.get(m.s.file);
      if (!f?.buffer) continue;
      m.pieces.forEach((piece, i) => {
        const k = `${m.s.id}/${i}`, has = live.get(k);
        if (has) { writeGain(has, T); return; }
        // A few ms of grace, so a sound isn't started late by the time it takes to get here.
        const from = Math.max(piece.start, T + 0.005);
        if (from >= piece.end - 0.005 || piece.start > T + AHEAD * rate) return;
        const src = ctx.createBufferSource(), line = ctx.createGain(), edge = ctx.createGain();
        src.buffer = f.buffer;
        src.playbackRate.value = rate;
        src.connect(line); line.connect(edge); edge.connect(bus[m.s.kind] || bus.sfx);
        const p = { ctx, src, line, edge, s: m.s, piece, key: m.key, wroteTo: from, started: false };
        if (from > piece.start) { edge.gain.setValueAtTime(0, at(from)); edge.gain.linearRampToValueAtTime(1, at(from) + JOIN); }
        writeGain(p, T);
        src.onended = () => { if (live.get(k) === p) p.done = true; try { src.disconnect(); line.disconnect(); edge.disconnect(); } catch {} };
        src.start(at(from), piece.media + from - piece.start, piece.end - from);
        live.set(k, p);
      });
    }
  }

  function start({ ctx, out, T, ctxT, rate }) {
    stop(0);
    const bus = {};
    for (const kind of ['music', 'sfx']) { bus[kind] = ctx.createGain(); bus[kind].gain.value = mute[kind] ? 0 : 1; bus[kind].connect(out); }
    clock = { ctx, out, T, ctxT, rate, bus };
    schedule();
    timer = setInterval(schedule, 250);
  }
  function stop(fade = JOIN) {
    clearInterval(timer);
    if (!clock) return;
    for (const k of [...live.keys()]) drop(k, fade);
    const { bus } = clock;
    clock = null;
    setTimeout(() => { for (const b of Object.values(bus)) try { b.disconnect(); } catch {} }, fade * 1000 + 60);
  }

  /** The timeline's sounds (resolved) and when someone is speaking. While playing, only what changed is restarted. */
  function setMix(sounds, speech) {
    const talk = JSON.stringify(speech);
    spans = speech;
    mix = sounds.filter((s) => !s.off && s.end > s.start).map((s) => {
      const { label, user, auto, sound, at: anchor, ...heard } = s;
      return { s, pieces: soundPieces(s), key: JSON.stringify(heard) + (s.duck ? talk : '') };
    });
    const keys = new Map(mix.map((m) => [m.s.id, m.key]));
    for (const [k, p] of [...live]) if (keys.get(p.s.id) !== p.key) drop(k);
    const used = new Set(sounds.map((s) => s.file));
    for (const f of [...files.keys()]) if (!used.has(f)) files.delete(f);
    for (const s of sounds) load(s);
    schedule();
  }

  /** Fallback player: called every frame while playing, with where the playhead is. */
  function follow(T, rate) {
    if (!mix.length || !Ctx || rate <= 0 || rate > 4) { if (clock) stop(); return; }
    clearTimeout(ownIdle);
    if (!own) own = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
    if (own.state !== 'running') { own.resume().catch(() => {}); return; }
    if (clock && clock.ctx === own && clock.rate === rate && Math.abs(now() - T) < DRIFT) return;
    start({ ctx: own, out: own.destination, T, ctxT: own.currentTime, rate });
  }
  /** Fallback player: paused. The context closes after a while, or right away (`now`: another output, leaving). */
  function rest(right = false) {
    if (clock?.ctx === own) stop(right ? 0 : JOIN);
    clearTimeout(ownIdle);
    const close = () => { const c = own; own = null; c?.close().catch(() => {}); };
    if (own) { if (right) close(); else ownIdle = setTimeout(close, 2000); }
  }

  return {
    start, stop, setMix, follow, rest,
    get muted() { return { ...mute }; },
    setMute(kind, on) {
      mute[kind] = on;
      if (clock) clock.bus[kind].gain.setTargetAtTime(on ? 0 : 1, clock.ctx.currentTime, 0.01);
    },
    peaks: (file) => files.get(file)?.peaks || null,
    failed: (file) => !!files.get(file)?.failed,
    PEAKS,
    release() { stop(0); rest(true); mix = []; spans = []; files.clear(); },
    /** For tests: what is sounding now. */
    get state() {
      const T = clock ? now() : null;
      return { running: !!clock, T, loaded: [...files.values()].filter((f) => f.buffer).length, live: [...live.values()].filter((p) => !p.done).map((p) => ({ id: p.s.id, start: p.piece.start, end: p.piece.end, gain: p.line.gain.value })) };
    },
  };
}
