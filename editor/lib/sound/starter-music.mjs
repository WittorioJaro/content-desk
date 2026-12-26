// The starter pack's music: loopable beds made by the code below (dsp.mjs), so there is nothing to license. They
// are written to be talked over: few notes in the range of a voice (and a dip there in the master), no melody that
// asks for attention, no fills, and a second half that only thickens what the first one does.
//
// A bed is `bars` long and then rings out for `tail` seconds. A loop starts the next round exactly after the last
// bar, over that ring-out (`loopAt` in sounds.mjs), so there is no seam to hear.
import * as d from './dsp.mjs';

const { mix, add, both, gain, filter, noise, osc, layers, hit, saturate, reverb, echo, chorus, hz, bell, pluck, make, inst } = d;
const TAU = Math.PI * 2;

/** What a bed is written with: `at(bar, beat)` in seconds, played a little loosely, into a dry mix and a reverb. */
function studio(r, { bpm, bars, tail = 4, swing = 0 }) {
  const beat = 60 / bpm, length = Math.round(bars * 4 * beat * d.SR) / d.SR;
  const dry = mix(length + tail), wet = mix(length + tail), cache = new Map();
  const s = {
    beat, length, dry, wet,
    at: (bar, b = 0) => { const half = (b * 2) % 2 === 1; return (bar * 4 + b + (half ? swing : 0)) * beat; },
    /** Plays a signal: `loose` ms of human timing, `send` to the reverb. */
    play(x, t, { g = 1, pan = 0, send = 0, loose = 6, width = 0 } = {}) {
      const when = Math.max(0, t + (r.range(-loose, loose) / 1000)), v = g * r.range(0.88, 1.08);
      add(dry, x, { at: when, gain: v, pan, width });
      if (send) add(wet, x, { at: when, gain: v * send, pan });
    },
    /** The same note again is the same signal: made once. */
    once(key, f) { if (!cache.has(key)) cache.set(key, f()); return cache.get(key); },
    done({ time = 2.2, damp = 4000, level = 0.5, duck = null, dip = -3.5, top = 11000, drive = 1.1, low = -4.5, air = 1.1 } = {}) {
      const rv = reverb(wet, { time, damp, pre: 0.02 });
      const m = mix(length + tail);
      add(m, dry); add(m, rv, { gain: level });
      if (duck) for (const x of [m.L, m.R]) gain(x, duck);
      // Leaner lows and more air than the voices have by themselves: this plays quietly, often on small speakers,
      // where only the middle and the top are left of it.
      const master = (x) => { const y = bell(filter(x, 'high', 38), 75, low, 0.5); return bell(filter(layers([y, 1], [filter(y, 'high', 900), air]), 'low', top), 2400, dip, 0.6); };
      return { ...both(m, (x) => saturate(master(x), drive)), loopAt: length };
    },
  };
  s.felt = (n, t, dur, { vel = 0.6, ...o } = {}) => s.play(s.once(`felt ${n} ${dur.toFixed(2)} ${vel}`, () => inst.felt(hz(n), dur, r, { vel })), t, { send: 0.45, ...o });
  s.keys = (n, t, dur, { vel = 0.6, ...o } = {}) => s.play(s.once(`keys ${n} ${dur.toFixed(2)} ${vel}`, () => chorus(inst.keys(hz(n), dur, { vel }), { depth: 0.0012, rate: 0.8, mix: 0.35 })), t, { send: 0.25, ...o });
  s.mallet = (n, t, { vel = 0.6, ring = 0.9, ...o } = {}) => s.play(s.once(`mallet ${n} ${vel} ${ring}`, () => inst.mallet(hz(n), r, { vel, ring })), t, { send: 0.35, ...o });
  s.pad = (notes, t, dur, { g = 0.2, send = 0.4, ...o } = {}) => { for (const n of notes) s.play(inst.pad(hz(n), dur, r, o), t, { g, send, loose: 0 }); };
  s.bass = (n, t, dur, { vel = 0.7, tone = 0.3, ...o } = {}) => s.play(s.once(`bass ${n} ${dur.toFixed(2)} ${vel}`, () => inst.bass(hz(n), dur, { vel, tone })), t, { loose: 3, ...o });
  return s;
}
/** Steady noise that is still steady where the loop meets itself. */
const bedNoise = (r, length, tail, color, shape) => gain(shape(noise(length + 0.5, r, color)), (t) => (t < 0.5 ? Math.sin((Math.PI / 2) * (t / 0.5)) : t > length ? Math.cos((Math.PI / 2) * Math.min(1, (t - length) / 0.5)) : 1));
/** Everything dips a little on each kick and comes back. */
const pump = (beats, beat, depth, length) => (t) => { const b = (t % length) / beat, last = beats.filter((x) => x <= b % 4).pop() ?? beats[beats.length - 1] - 4; return 1 - depth * Math.exp(-((b % 4) - last) * beat * 9); };

function calmDrift(r) {
  const s = studio(r, { bpm: 66, bars: 16, tail: 6 });
  const chords = [['D2', 'A3', 'C#4', 'E4', 'F#4'], ['B1', 'A3', 'B3', 'D4', 'F#4'], ['G1', 'G3', 'B3', 'D4', 'A4'], ['A1', 'G3', 'B3', 'D4', 'E4'], ['D2', 'F#3', 'A3', 'C#4', 'E4'], ['F#2', 'A3', 'C#4', 'E4', 'G#4'], ['G1', 'F#3', 'B3', 'D4', 'A4'], ['A1', 'G3', 'A3', 'D4', 'E4']];
  const bells = [[1, 1, 'A5'], [1, 2.5, 'F#5'], [3, 2, 'D5'], [5, 1.5, 'B5'], [7, 0.5, 'E5'], [7, 2, 'A5'], [9, 1, 'C#6'], [9, 2.5, 'A5'], [11, 2, 'E5'], [13, 1, 'D5'], [13, 2.5, 'F#5'], [15, 1, 'E5']];
  chords.forEach((c, i) => {
    const t = s.at(i * 2), dur = 8 * s.beat;
    s.pad(c.slice(1), t, dur - 0.4, { attack: 1.9, release: 2.8, g: 0.17, send: 0.7, cutoff: (x) => 620 + 420 * Math.sin((Math.PI * x) / (dur + 2)) });
    s.play(gain(osc('sine', dur + 1.6, hz(c[0]) * 2), d.swell(1.2, dur - 0.6, 2)), t, { g: 0.17, loose: 0 });
    s.play(gain(osc('sine', dur + 1.6, hz(c[0])), d.swell(1.2, dur - 0.6, 2)), t, { g: 0.12, loose: 0 });
    if (i % 2 === 0) s.felt(c[2], t + s.beat * 0.02, 4, { vel: 0.35, g: 0.32, pan: -0.2, send: 0.8 });
  });
  bells.forEach(([b, k, n], i) => s.felt(n, s.at(b, k), 3.5, { vel: 0.32, g: 0.23, pan: i % 2 ? 0.45 : -0.4, send: 1.1, loose: 22 }));
  s.play(bedNoise(r, s.length, 6, 'pink', (x) => filter(filter(x, 'band', 700, 0.5), 'low', 1600)), 0, { g: 0.02, width: 11, loose: 0 });
  return s.done({ time: 4.2, damp: 3000, level: 0.62, top: 8000, dip: -2.5 });
}

function softFocus(r) {
  const s = studio(r, { bpm: 78, bars: 16, tail: 4, swing: 0.12 });
  const chords = [[['F2'], ['A3', 'C4', 'E4', 'G4']], [['E2'], ['G3', 'B3', 'D4', 'F#4']], [['D2'], ['F3', 'A3', 'C4', 'E4']], [['G2', 'C2'], ['F3', 'A3', 'B3', 'E4']]];
  for (let b = 0; b < 16; b++) {
    const [low, c] = chords[b % 4], t = s.at(b), full = b >= 8;
    c.forEach((n, i) => { s.keys(n, t + i * 0.012, 2.6 * s.beat, { vel: 0.52, g: 0.24, pan: -0.25 + i * 0.16, loose: 10 }); if (b % 2) s.keys(n, s.at(b, 2.5) + i * 0.008, 1.1 * s.beat, { vel: 0.4, g: 0.17, pan: -0.25 + i * 0.16, loose: 10 }); });
    if (full && b % 4 === 2) [['E5', 1.5], ['C5', 2.5], ['A4', 3]].forEach(([n, k]) => s.keys(n, s.at(b, k), 1.2 * s.beat, { vel: 0.35, g: 0.11, pan: 0.35, send: 0.7, loose: 16 }));
    s.bass(low[0], t, 1.4 * s.beat, { g: 0.42, tone: 0.15 });
    s.bass(low[1] || low[0], s.at(b, 2.5), 1.1 * s.beat, { g: 0.34, tone: 0.15 });
    const drums = b >= 2;
    if (drums) {
      for (const k of [0, 2.5]) s.play(s.once('k', () => filter(inst.kick({ low: 50, punch: 0.7 }), 'low', 1500)), s.at(b, k), { g: 0.55, loose: 5 });
      for (const k of [1, 3]) s.play(s.once(`s${k}`, () => filter(inst.snare(r, { bright: 3200, ring: 0.16 }), 'low', 3400)), s.at(b, k) + 0.012, { g: 0.2, pan: 0.05, send: 0.2 });
      for (let k = 0; k < 4; k += 0.5) s.play(s.once(`h${k % 1}`, () => filter(inst.hat(r, { ring: k % 1 ? 0.035 : 0.05, freq: 5200 }), 'low', 8200)), s.at(b, k), { g: k % 1 ? 0.07 : 0.11, pan: -0.25, loose: 9 });
    }
  }
  // An old record: a little hiss, and dust that never falls in the same place.
  s.play(bedNoise(r, s.length, 4, 'pink', (x) => filter(filter(x, 'high', 1200), 'low', 5200)), 0, { g: 0.011, width: 9, loose: 0 });
  for (let i = 0; i < 90; i++) s.play(gain(filter(noise(0.004, r), 'band', r.range(1500, 4000), 1), hit(0.0004, 0.003)), r() * s.length, { g: r.range(0.02, 0.09), pan: r.range(-0.7, 0.7), loose: 0 });
  const m = s.done({ time: 1.3, damp: 3200, level: 0.4, top: 6200, dip: -3, drive: 1.5 });
  // Tape: the pitch wanders by a few cents, in a pattern that closes at the end of the loop.
  const wow = (x) => { const y = new Float32Array(x.length), c = Math.round(s.length / 2.4), c2 = Math.round(s.length / 0.31); for (let i = 0; i < x.length; i++) { const ph = (TAU * i) / (s.length * d.SR), p = i - 60 - 38 * Math.sin(ph * c) - 2.2 * Math.sin(ph * c2), j = Math.floor(p); y[i] = j < 0 ? 0 : x[j] * (1 - p + j) + (x[j + 1] || 0) * (p - j); } return y; };
  return { ...both(m, wow), loopAt: m.loopAt };
}

function lightPulse(r) {
  const s = studio(r, { bpm: 102, bars: 16, tail: 4 });
  const chords = [['A1', 'E3', 'A3', 'B3', 'C#4'], ['F#1', 'E3', 'A3', 'B3', 'C#4'], ['D2', 'D3', 'F#3', 'A3', 'C#4'], ['E1', 'D3', 'G#3', 'A3', 'B3']];
  const arp = [1, 3, 4, 2, 3, 4, 1, 3];
  for (let b = 0; b < 16; b++) {
    const c = chords[Math.floor(b / 2) % 4], full = b >= 8;
    if (b % 2 === 0) s.pad(c.slice(1), s.at(b), 7.6 * s.beat, { g: 0.085, attack: 0.9, release: 1.6, cutoff: 800, send: 0.5 });
    arp.forEach((k, i) => {
      const n = hz(c[k]) * (full && i % 4 === 2 ? 2 : 1), open = 700 + 900 * (0.5 - 0.5 * Math.cos((TAU * (b + i / 8)) / 16));
      s.play(gain(filter(layers([osc('saw', 0.42, n), 0.5], [osc('square', 0.42, n * 1.003), 0.3]), 'low', (t) => open * (0.35 + Math.exp(-t * 16)), 1.1), (t) => hit(0.003, 0.36)(t) * Math.min(1, (0.42 - t) / 0.02)), s.at(b, i / 2), { g: i % 4 === 0 ? 0.25 : 0.18, pan: i % 2 ? 0.35 : -0.35, send: 0.4, loose: 4 });
    });
    for (let k = 0; k < 4; k += 0.5) if (k % 2 || !full || k === 0) s.bass(c[0], s.at(b, k), 0.36 * s.beat, { g: k % 1 ? 0.2 : 0.3, tone: 0.4 });
    if (b >= 4) for (const k of [0, 1, 2, 3]) s.play(s.once('k', () => filter(inst.kick({ low: 46, punch: 0.55, ring: 0.26 }), 'low', 900)), s.at(b, k), { g: 0.4, loose: 1 });
    if (full) for (let k = 0; k < 4; k += 0.25) s.play(s.once(`sh${k % 1}`, () => filter(inst.shaker(r, { ring: 0.07 }), 'low', 9000)), s.at(b, k), { g: k % 1 === 0.5 ? 0.1 : 0.045, pan: 0.3, loose: 5 });
  }
  return s.done({ time: 1.8, damp: 4200, level: 0.45, duck: pump([0, 1, 2, 3], s.beat, 0.22, s.length) });
}

function undercurrent(r) {
  const s = studio(r, { bpm: 88, bars: 16, tail: 5 });
  const roots = ['D1', 'D1', 'Bb0', 'A0'], tops = [['D3', 'F3', 'A3', 'E4'], ['D3', 'F3', 'Ab3', 'E4'], ['D3', 'F3', 'Bb3', 'E4'], ['C#3', 'E3', 'Bb3', 'D4']];
  for (let q = 0; q < 4; q++) {
    const t = s.at(q * 4), dur = 16 * s.beat;
    s.pad(tops[q], t, dur - 0.8, { g: 0.12, attack: 2.4, release: 2.6, cutoff: (x) => 360 + 420 * Math.sin((Math.PI * x) / (dur + 1.8)) ** 2, detune: 0.007, send: 0.6 });
    const drone = hz(roots[q]) * 2;
    s.play(gain(filter(layers([osc('saw', dur + 2, drone), 0.4], [osc('saw', dur + 2, drone * 1.006), 0.4], [osc('sine', dur + 2, drone), 0.7]), 'low', (x) => 170 + 60 * Math.sin((TAU * x) / (4 * s.beat))), d.swell(1.4, dur - 0.5, 2.3)), t, { g: 0.24, loose: 0 });
  }
  for (let b = 0; b < 16; b++) {
    const root = hz(roots[Math.floor(b / 4)]) * 2;
    for (let k = 0; k < 8; k++) if (![3, 6].includes(k)) s.play(s.once(`p${root}${k === 0}`, () => gain(filter(layers([osc('saw', 0.3, root), 0.6], [osc('square', 0.3, root), 0.4]), 'low', (t) => 140 + 420 * Math.exp(-t * 20), 1.4), (t) => hit(0.004, 0.3)(t) * Math.min(1, (0.3 - t) / 0.03))), s.at(b, k / 2), { g: k === 0 ? 0.42 : 0.26, loose: 2 });
    if (b % 2 === 0) s.play(s.once('boom', () => layers([inst.kick({ low: 39, punch: 0.8, ring: 0.9 }), 1], [gain(filter(noise(0.4, r, 'pink'), 'low', 380), hit(0.002, 0.35)), 0.6])), s.at(b), { g: 0.46, send: 0.5, loose: 1 });
    // A clock, never quite in the middle.
    for (let k = 0; k < 4; k++) s.play(s.once(`t${k % 2}`, () => layers([inst.mallet(k % 2 ? 1240 : 1480, r, { vel: 0.5, ring: 0.06 }), 0.7], [inst.hat(r, { ring: 0.02, freq: 6000 }), 0.3])), s.at(b, k), { g: 0.1, pan: k % 2 ? 0.5 : -0.5, send: 0.7, loose: 2 });
    if (b >= 8 && b % 4 === 3) s.felt('E5', s.at(b, 2), 3, { vel: 0.35, g: 0.15, pan: 0.3, send: 1.2 });
    if (b >= 8 && b % 4 === 1) s.felt('F5', s.at(b, 2), 3, { vel: 0.35, g: 0.13, pan: -0.3, send: 1.2 });
  }
  return s.done({ time: 3.4, damp: 2600, level: 0.55, top: 7500, drive: 1.3 });
}

function warmMorning(r) {
  const s = studio(r, { bpm: 76, bars: 16, tail: 5 });
  const chords = [['F2', 'C3', 'A3', 'C4', 'G4'], ['C2', 'G2', 'G3', 'C4', 'E4'], ['D2', 'A2', 'F3', 'A3', 'E4'], ['Bb1', 'F2', 'F3', 'A3', 'D4'], ['F2', 'C3', 'A3', 'C4', 'E4'], ['A1', 'E2', 'G3', 'C4', 'E4'], ['Bb1', 'F2', 'F3', 'D4', 'A4'], ['C2', 'G2', 'F3', 'G3', 'D4']];
  for (let b = 0; b < 16; b++) {
    const c = chords[b % 8], full = b >= 8;
    [[0, 0], [1, 1], [2, 1.5], [3, 2], [4, 2.5], [2, 3], [3, 3.5]].forEach(([i, k]) => { if (!(b % 2) || k < 3) s.felt(c[i], s.at(b, k), (i < 2 ? 3.6 : 2) * s.beat, { vel: i < 2 ? 0.5 : 0.42, g: i < 2 ? 0.34 : 0.26, pan: -0.35 + i * 0.17, send: 0.4, loose: 12 }); });
    if (b % 4 === 0 || full) s.pad([c[2], c[3], c[4]], s.at(b), 3.7 * s.beat, { g: full ? 0.075 : 0.05, attack: 1.1, release: 1.5, cutoff: 1000, detune: 0.0055, send: 0.6 });
    if (full) { s.bass(c[0], s.at(b), 2.6 * s.beat, { g: 0.24, tone: 0.1 }); s.bass(c[0], s.at(b, 3), 0.8 * s.beat, { g: 0.15, tone: 0.1 }); }
    if (full) for (const k of [1, 3]) s.play(s.once('sh', () => filter(inst.shaker(r, { ring: 0.13 }), 'low', 6500)), s.at(b, k), { g: 0.06, pan: 0.2, send: 0.3, loose: 10 });
  }
  return s.done({ time: 2.4, damp: 3600, level: 0.5, top: 8500, dip: -3 });
}

function quickSteps(r) {
  const s = studio(r, { bpm: 112, bars: 16, tail: 3 });
  const chords = [['C2', 'E4', 'G4', 'B4', 'D5'], ['A1', 'E4', 'G4', 'C5', 'D5'], ['F2', 'E4', 'A4', 'C5', 'D5'], ['G1', 'D4', 'G4', 'B4', 'D5']];
  const riff = [[0, 1], [0.75, 3], [1.5, 2], [2, 4], [2.75, 3], [3.5, 2]];
  for (let b = 0; b < 16; b++) {
    const c = chords[b % 4], full = b >= 8;
    for (const [k, i] of riff) s.mallet(c[i], s.at(b, k), { vel: 0.6, g: k === 0 ? 0.3 : 0.22, pan: -0.4 + i * 0.2, ring: 0.6, loose: 4 });
    if (full) for (const k of [0.5, 2.5]) for (const n of [c[1], c[2], c[3]]) s.play(s.once(`st${n}`, () => gain(filter(pluck(0.5, hz(n) / 2, r, { bright: 0.35, ring: 0.7 }), 'low', 2200), (t) => Math.min(1, (0.5 - t) / 0.1))), s.at(b, k), { g: 0.2, pan: 0.45, send: 0.25, loose: 7 });
    for (const [k, len] of [[0, 0.7], [1.5, 0.4], [2.5, 0.6]]) s.bass(c[0], s.at(b, k), len * s.beat, { g: 0.4, tone: 0.35 });
    for (const k of b % 4 === 3 ? [0, 1.5, 2] : [0, 2]) s.play(s.once('k', () => filter(inst.kick({ low: 52, punch: 0.8, ring: 0.24 }), 'low', 1800)), s.at(b, k), { g: 0.46, loose: 2 });
    if (b >= 2) for (const k of [1, 3]) s.play(s.once(`sn${k}${b % 2}`, () => filter(inst.snap(r), 'low', 5200)), s.at(b, k), { g: 0.24, pan: 0.1, send: 0.35, loose: 4 });
    if (b >= 4) for (let k = 0.5; k < 4; k += 1) s.play(s.once('h', () => filter(inst.hat(r, { ring: 0.045, freq: 6000 }), 'low', 9500)), s.at(b, k), { g: 0.11, pan: -0.3, loose: 5 });
  }
  return s.done({ time: 1.1, damp: 4200, level: 0.36, top: 9500, dip: -4, low: -6 });
}

function openRoad(r) {
  const s = studio(r, { bpm: 92, bars: 16, tail: 4.5 });
  const chords = [['G2', 'D3', 'G3', 'B3', 'D4', 'A4'], ['E2', 'B2', 'G3', 'B3', 'D4', 'F#4'], ['C2', 'G2', 'E3', 'B3', 'D4', 'G4'], ['D2', 'A2', 'F#3', 'A3', 'D4', 'E4']];
  const pick = [0, 3, 2, 4, 1, 3, 5, 4];
  const string = (n) => s.once(`g${n}`, () => { const f = hz(n), x = pluck(2.4, f, r, { bright: 0.42, ring: 2.2 }); return gain(bell(filter(x, 'low', 3400), 210, 2, 1), (t) => Math.min(1, t / 0.002) * Math.min(1, (2.4 - t) / 0.4)); });
  for (let b = 0; b < 16; b++) {
    const c = chords[Math.floor(b / 2) % 4], full = b >= 8;
    pick.forEach((i, k) => s.play(string(c[i]), s.at(b, k / 2), { g: k === 0 ? 0.42 : 0.28, pan: -0.3 + i * 0.1, send: 0.3, loose: 8 }));
    if (b % 2 === 0) s.pad(full ? [c[2], c[4], c[5]] : [c[2], c[4]], s.at(b), 7.7 * s.beat, { g: full ? 0.105 : 0.07, attack: 1.8, release: 2, cutoff: (x) => 600 + 500 * Math.min(1, x / 4), send: 0.7 });
    if (b >= 2) s.bass(c[0], s.at(b), 3.4 * s.beat, { g: b < 8 ? 0.17 : 0.22, tone: 0.12 });
    if (full) {
      s.play(s.once('k', () => filter(inst.kick({ low: 48, punch: 0.6, ring: 0.36 }), 'low', 800)), s.at(b), { g: 0.42, send: 0.12, loose: 3 });
      s.play(s.once('k', () => null), s.at(b, 2.5), { g: 0.28, loose: 3 });
      for (const k of [1, 3]) s.play(s.once('cl', () => filter(layers([inst.snap(r), 0.6], [inst.shaker(r, { ring: 0.12 }), 0.4]), 'low', 5000)), s.at(b, k), { g: 0.14, send: 0.5, loose: 7 });
    }
  }
  return s.done({ time: 2.6, damp: 3800, level: 0.46, top: 9000, air: 0.15, low: -3 });
}

function nightShift(r) {
  const s = studio(r, { bpm: 96, bars: 16, tail: 5 });
  const chords = [['E1', 'G3', 'B3', 'D4', 'F#4'], ['C2', 'G3', 'B3', 'D4', 'E4'], ['A1', 'G3', 'A3', 'C4', 'E4'], ['B1', 'F#3', 'A3', 'D4', 'E4']];
  const delayed = mix(s.length + 5);
  for (let q = 0; q < 8; q++) {
    const c = chords[q % 4], t = s.at(q * 2), dur = 8 * s.beat;
    s.pad(c.slice(1), t, dur - 0.3, { g: 0.1, attack: 1.3, release: 2, cutoff: (x) => 480 + 380 * Math.sin((Math.PI * x) / (dur + 1.7)), send: 0.5 });
    for (let k = 0; k < 8; k++) s.bass(c[0], t + k * s.beat, 0.55 * s.beat, { g: k % 4 ? 0.24 : 0.36, tone: 0.3 });
  }
  const seq = [['B4', 0], ['E5', 0.75], ['F#4', 1.5], ['B4', 3], ['D5', 4], ['G4', 5.5], ['A4', 6.25]];
  for (let q = 0; q < 8; q++) for (const [n, k] of seq) {
    if (q < 2 && k > 3) continue;
    const x = s.once(`sq${n}`, () => gain(filter(osc('tri', 0.3, hz(n)), 'low', 1700), (t) => hit(0.004, 0.26)(t) * Math.min(1, (0.3 - t) / 0.03)));
    add(delayed, x, { at: s.at(q * 2, k), gain: 0.15 * r.range(0.8, 1.1), pan: (k % 2) - 0.5 });
  }
  add(s.dry, delayed); add(s.dry, echo(delayed, { time: s.beat * 0.75, feedback: 0.42, damp: 1900 }), { gain: 0.55 }); add(s.wet, delayed, { gain: 0.5 });
  for (let b = 4; b < 16; b++) {
    s.play(s.once('k', () => filter(inst.kick({ low: 45, punch: 0.6, ring: 0.3 }), 'low', 850)), s.at(b), { g: 0.44, loose: 1 });
    s.play(s.once('k', () => null), s.at(b, 2), { g: 0.38, loose: 1 });
    if (b >= 8) { s.play(s.once('r', () => filter(inst.snare(r, { tone: 240, bright: 2800, ring: 0.1 }), 'low', 2800)), s.at(b, 3), { g: 0.13, pan: 0.2, send: 0.7, loose: 3 }); for (let k = 0.5; k < 4; k++) s.play(s.once('h', () => filter(inst.hat(r, { ring: 0.03, freq: 6500 }), 'low', 9000)), s.at(b, k), { g: 0.07, pan: -0.35, loose: 4 }); }
  }
  return s.done({ time: 2.8, damp: 3000, level: 0.48, top: 8000, duck: pump([0, 2], s.beat, 0.18, s.length) });
}

/** [id, name, { mood, tags, bpm, key, note }, make(r)] : make returns a mix with `loopAt`. */
export const MUSIC = [
  ['calm-drift', 'Calm drift', { mood: 'calm', tags: ['ambient', 'slow', 'no drums', 'thoughtful'], bpm: 66, key: 'D' }, calmDrift],
  ['soft-focus', 'Soft focus', { mood: 'relaxed', tags: ['lo-fi', 'chill', 'drums', 'study'], bpm: 78, key: 'F' }, softFocus],
  ['light-pulse', 'Light pulse', { mood: 'focused', tags: ['tech', 'pulse', 'synth', 'steady'], bpm: 102, key: 'A' }, lightPulse],
  ['undercurrent', 'Undercurrent', { mood: 'tense', tags: ['dark', 'suspense', 'problem', 'low'], bpm: 88, key: 'Dm' }, undercurrent],
  ['warm-morning', 'Warm morning', { mood: 'warm', tags: ['piano', 'personal', 'story', 'gentle'], bpm: 76, key: 'F' }, warmMorning],
  ['quick-steps', 'Quick steps', { mood: 'upbeat', tags: ['minimal', 'playful', 'mallets', 'light'], bpm: 112, key: 'C' }, quickSteps],
  ['open-road', 'Open road', { mood: 'hopeful', tags: ['guitar', 'uplifting', 'acoustic', 'outro'], bpm: 92, key: 'G' }, openRoad],
  ['night-shift', 'Night shift', { mood: 'curious', tags: ['synth', 'tech', 'deep', 'explainer'], bpm: 96, key: 'Em' }, nightShift],
];
