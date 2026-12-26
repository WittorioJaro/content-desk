// The starter pack's sound effects, made by the code below (dsp.mjs), so there is nothing to license. They are drawn
// short, soft and without harsh highs: they sit under a voice, and a viewer should feel them more than hear them.
//
// `hit`: seconds into the file where the sound lands (the peak of a whoosh, the end of a riser), which goes on the
// moment it belongs to. `gain`: its usual level against the voice, in dB. `cues`: which moments of a graphic it
// suits (auto.mjs).
import * as d from './dsp.mjs';

const { mix, add, both, gain, filter, noise, osc, fm, make, layers, hit, swell, glide, saturate, reverb, echo, reverse, crush, hz, inst } = d;

/** Adds a little room, so a dry sound doesn't stick out of the video. */
const room = (m, wet = 0.18, opts = {}) => { add(m, reverb(m, { time: 0.7, damp: 4200, pre: 0.008, ...opts }), { gain: wet }); return m; };

/**
 * Air moving past: noise through a filter that opens up to the peak and closes behind it, passing from one side to
 * the other, over a soft low rush that gives it a body. `peak` 0..1 is where it is closest.
 */
function whoosh(r, { dur, peak = 0.45, from = 250, top = 2400, to = 300, q = 0.8, body = 0.4, pan = 0.5, curve = 2.2, low = 85 }) {
  const m = mix(dur + 0.25), tp = dur * peak;
  const rise = (t) => (t < tp ? (t / tp) ** curve : Math.max(0, 1 - (t - tp) / (dur - tp)) ** (curve * 0.9));
  const f = (t) => (t < tp ? glide(from, top, (t / tp) ** 1.4) : glide(top, to, ((t - tp) / (dur - tp)) ** 0.7));
  const side = (t) => pan * Math.tanh(((t - tp) / dur) * 5);
  for (const [k, w] of [[1, -0.35], [1.13, 0.35]]) { // two different airs, so it has width and no phasey middle
    const air = filter(filter(noise(dur, r, 'pink'), 'band', (t) => f(t) * k, q), 'low', (t) => f(t) * 2.4, 0.6);
    add(m, gain(air, rise), { gain: 1.1, pan: (t) => d.clamp(side(t) + w, -1, 1) });
  }
  const flutter = r.range(7, 11);
  add(m, gain(filter(noise(dur, r, 'brown'), 'low', (t) => 90 + f(t) * 0.12, 0.7), (t) => rise(t) * (1 + 0.18 * Math.sin(t * flutter * 6.28))), { gain: body });
  return room(both(m, (x) => filter(filter(x, 'high', low), 'high', low)), 0.16, { time: 0.9 }); // no rumble
}

/** A bubble: a sine that jumps up in pitch and is gone. */
function pop(r, { f = 420, up = 2.1, dur = 0.09, click = 0.12, wet = 0.14 }) {
  const m = mix(dur + 0.3), tone = osc('sine', dur, (t) => f * (1 + (up - 1) * (1 - Math.exp(-t * 45))));
  add(m, gain(saturate(tone, 1.3), hit(0.002, dur)));
  add(m, gain(filter(noise(0.012, r), 'band', f * 5, 0.8), hit(0.0006, 0.01)), { gain: click });
  return room(m, wet, { time: 0.35 });
}

/** A small switch: two tiny resonant knocks, the way a real button goes down. */
function click(r, { f = 2100, gap = 0.014, low = 320, second = 0.45 }) {
  const m = mix(0.22);
  const knock = (k, g) => layers([gain(filter(noise(0.02, r), 'band', f * k, 2.4), hit(0.0005, 0.014)), g], [gain(osc('sine', 0.03, low * k), hit(0.0008, 0.022)), g * 0.5]);
  add(m, knock(1, 1), { at: 0.004, pan: -0.05 });
  add(m, knock(1.22, second), { at: 0.004 + gap, pan: 0.08 });
  return room(m, 0.12, { time: 0.25 });
}

function key(r) {
  const f = r.range(1500, 2300), v = r.range(0.6, 1), m = mix(0.12);
  add(m, gain(filter(noise(0.03, r), 'band', f, 1.5), hit(0.0006, 0.018)), { gain: 0.9 * v });
  add(m, gain(filter(noise(0.05, r), 'low', 520, 1.1), hit(0.001, 0.04)), { gain: 0.8 * v });
  add(m, gain(filter(noise(0.02, r), 'band', f * 1.5, 1.8), hit(0.0006, 0.012)), { at: r.range(0.05, 0.075), gain: 0.22 * v }); // coming back up
  return m;
}
/** Typing with a person's rhythm: runs of quick keys, a breath between words. */
function typing(r, secs) {
  const m = mix(secs + 0.15);
  let t = 0.01, inWord = 0;
  while (t < secs - 0.05) {
    add(m, key(r), { at: t, gain: r.range(0.55, 1), pan: r.range(-0.35, 0.35) });
    const space = ++inWord > r.range(3, 8);
    if (space) inWord = 0;
    t += space ? r.range(0.13, 0.21) : r.range(0.062, 0.115);
  }
  return room(both(m, (x) => filter(x, 'high', 110)), 0.14, { time: 0.3 });
}

/** Tension that builds to `dur` and stops: noise and a chord opening up. */
function riser(r, { dur, root, top = 5200, tail = 0.5 }) {
  const m = mix(dur + tail), up = (t) => Math.min(1, t / dur) ** 2.3, end = (t) => up(t) * (t < dur - 0.03 ? 1 : Math.max(0, (dur - t) / 0.03));
  for (const p of [-0.6, 0.6]) add(m, gain(filter(noise(dur, r, 'pink'), 'band', (t) => glide(300, top, (t / dur) ** 1.5), 1.1), end), { gain: 0.9, pan: p });
  [1, 1.5, 2.004].forEach((k, i) => add(m, gain(filter(osc('saw', dur, (t) => root * k * 2 ** ((t / dur) ** 2 * (5 / 12)), { phase: r() }), 'low', (t) => glide(220, 2600, t / dur), 0.8), (t) => end(t) * (0.8 + 0.2 * Math.sin(6.28 * glide(3, 11, t / dur) * t))), { gain: 0.13, pan: (i - 1) * 0.5 }));
  add(m, reverb(m, { time: 1.4, damp: 4500 }), { gain: 0.35 });
  return m;
}

/** Bell-like: partials of a small chime, each dying at its own pace. */
function chime(freq, sec, { vel = 1, soft = 1 } = {}) {
  const parts = [[1, 1, 1], [2.003, 0.32, 0.62], [3.01, 0.16, 0.42], [4.2, 0.1 * soft, 0.25], [5.43, 0.06 * soft, 0.16]];
  return make(sec, (t) => { let v = 0; for (const [k, g, len] of parts) if (freq * k < 12000) v += g * Math.sin(6.28318 * freq * k * t) * Math.exp((-t * 6.5) / (sec * len)); return v * vel * Math.min(1, t / 0.003) * Math.min(1, (sec - t) / 0.02); });
}
const notes = (r, list, { step = 0.09, sec = 0.9, wet = 0.3, soft = 0.7, dur = null } = {}) => {
  const m = mix(dur ?? list.length * step + sec + 0.5);
  list.forEach((n, i) => add(m, chime(hz(n), sec, { soft, vel: 0.85 + 0.15 * r() }), { at: i * step, pan: list.length > 1 ? -0.3 + (0.6 * i) / (list.length - 1) : 0 }));
  add(m, reverb(m, { time: 1.3, damp: 5200 }), { gain: wet });
  return m;
};

/** Something heavy, far away: the fall of a drum with a sub under it. */
function impact(r, { low = 42, from = 110, sec = 1.1, air = 0.25, wet = 0.3 }) {
  const m = mix(sec + 0.6);
  let p = 0;
  add(m, saturate(make(sec, (t) => { p += (low + (from - low) * Math.exp(-t * 26)) / d.SR; return Math.sin(6.28318 * p) * hit(0.003, sec)(t) * Math.min(1, (sec - t) / 0.05); }), 1.9));
  // Harmonics of the sub, so it's still there on a phone's speaker.
  add(m, gain(filter(osc('tri', 0.4, (t) => low * 2 * (1 + 0.8 * Math.exp(-t * 30))), 'low', 420), hit(0.002, 0.34)), { gain: 0.4 });
  add(m, gain(filter(noise(0.3, r, 'pink'), 'low', (t) => glide(2600, 200, t / 0.18), 0.7), hit(0.001, 0.22)), { gain: air * 3, width: 6 });
  add(m, reverb(m, { time: 1.1, damp: 1800, low: 90 }), { gain: wet });
  return m;
}

/** Paper: many small crackles under a moving band of noise. */
function paper(r, { dur, from, to, dens = 260, peak = 0.35 }) {
  const m = mix(dur + 0.12), e = (t) => (t < dur * peak ? (t / (dur * peak)) ** 1.3 : Math.max(0, 1 - (t - dur * peak) / (dur * (1 - peak))) ** 1.6);
  const grain = make(dur, () => (r() < dens / d.SR ? r.range(-1, 1) * 9 : 0));
  add(m, gain(filter(layers([noise(dur, r, 'pink'), 0.8], [grain, 1]), 'band', (t) => glide(from, to, t / dur), 0.7), e), { pan: (t) => -0.35 + (0.7 * t) / dur, width: 0.3 });
  add(m, gain(filter(noise(dur, r, 'brown'), 'band', 260, 0.7), e), { gain: 0.35 });
  return room(both(m, (x) => filter(x, 'high', 160)), 0.1, { time: 0.4 });
}

const blip = (f, sec = 0.05, idx = 0.7) => gain(fm(sec, f, 2, (t) => idx * Math.exp(-t * 60)), (t) => hit(0.0015, sec)(t) * Math.min(1, (sec - t) / 0.004));

/** [id, name, { tags, cues, hit, gain }, make(r)] */
export const SFX = [
  ['whoosh-soft', 'Soft whoosh', { tags: ['whoosh', 'transition', 'soft'], cues: ['in', 'move'], hit: 0.3, gain: -16 }, (r) => whoosh(r, { dur: 0.68, peak: 0.44, top: 1500, body: 0.5 })],
  ['whoosh-quick', 'Quick whoosh', { tags: ['whoosh', 'transition', 'short'], cues: ['in', 'move'], hit: 0.15, gain: -16 }, (r) => whoosh(r, { dur: 0.36, peak: 0.42, from: 400, top: 2700, body: 0.25, pan: 0.6 })],
  ['whoosh-deep', 'Deep whoosh', { tags: ['whoosh', 'transition', 'big', 'low'], cues: ['in'], hit: 0.5, gain: -16 }, (r) => whoosh(r, { dur: 1.1, peak: 0.455, from: 110, top: 800, to: 120, body: 1.1, pan: 0.35, low: 48 })],
  ['whoosh-long', 'Long whoosh', { tags: ['whoosh', 'transition', 'big'], cues: ['in', 'move'], hit: 0.82, gain: -17 }, (r) => whoosh(r, { dur: 1.5, peak: 0.547, from: 180, top: 2100, to: 220, body: 0.6, pan: 0.75 })],
  ['whoosh-airy', 'Airy sweep', { tags: ['whoosh', 'air', 'soft', 'light'], cues: ['in', 'move'], hit: 0.36, gain: -18 }, (r) => whoosh(r, { dur: 0.8, peak: 0.45, from: 900, top: 4300, to: 1200, q: 0.6, body: 0.1, pan: 0.7 })],
  ['swipe', 'Swipe', { tags: ['swipe', 'transition', 'short', 'ui'], cues: ['in', 'move'], hit: 0.1, gain: -16 }, (r) => whoosh(r, { dur: 0.24, peak: 0.42, from: 700, top: 3300, to: 900, q: 1.1, body: 0.08, pan: 0.85, curve: 1.6 })],
  ['pull-back', 'Pull back', { tags: ['whoosh', 'reverse', 'transition'], cues: ['out'], hit: 0.55, gain: -17 }, (r) => { const w = whoosh(r, { dur: 0.6, peak: 0.12, top: 1900, body: 0.4, pan: 0.3 }); const x = both(w, (s) => gain(reverse(s.subarray(0, d.len(0.6))), (t) => (t > 0.555 ? Math.max(0, 1 - (t - 0.555) / 0.045) : 1))); return room(add(mix(0.85), x), 0.2); }],
  ['pop-soft', 'Soft pop', { tags: ['pop', 'short', 'soft', 'ui'], cues: ['beat', 'pop'], hit: 0.005, gain: -16 }, (r) => pop(r, { f: 400 })],
  ['pop-high', 'Small pop', { tags: ['pop', 'short', 'light', 'ui'], cues: ['beat', 'pop'], hit: 0.005, gain: -17 }, (r) => pop(r, { f: 640, up: 1.8, dur: 0.07 })],
  ['pop-low', 'Round pop', { tags: ['pop', 'short', 'low'], cues: ['beat', 'pop'], hit: 0.006, gain: -15 }, (r) => pop(r, { f: 230, up: 2.0, dur: 0.13, click: 0.07 })],
  ['bubble', 'Bubble', { tags: ['pop', 'playful', 'message'], cues: ['pop'], hit: 0.01, gain: -16 }, (r) => { const m = mix(0.42); add(m, pop(r, { f: 330, up: 1.9, dur: 0.08, click: 0.04, wet: 0.05 })); add(m, pop(r, { f: 520, up: 1.7, dur: 0.07, click: 0.03, wet: 0.05 }), { at: 0.055, gain: 0.7, pan: 0.2 }); return m; }],
  ['click-soft', 'Soft click', { tags: ['click', 'short', 'ui'], cues: ['beat', 'click'], hit: 0.005, gain: -17 }, (r) => click(r, { f: 1700 })],
  ['click-switch', 'Switch', { tags: ['click', 'short', 'switch', 'ui'], cues: ['click'], hit: 0.005, gain: -15 }, (r) => click(r, { f: 1250, gap: 0.032, low: 210, second: 0.8 })],
  ['tick', 'Tick', { tags: ['tick', 'short', 'light', 'data'], cues: ['beat', 'tick'], hit: 0.003, gain: -18 }, (r) => { const m = mix(0.16); add(m, layers([gain(osc('sine', 0.03, 2300), hit(0.0007, 0.02)), 0.7], [gain(filter(noise(0.01, r), 'band', 3600, 1.4), hit(0.0005, 0.008)), 0.5])); return room(m, 0.14, { time: 0.3 }); }],
  ['tick-wood', 'Wood tick', { tags: ['tick', 'short', 'wood', 'soft'], cues: ['beat', 'tick'], hit: 0.003, gain: -17 }, (r) => { const m = mix(0.24); add(m, inst.mallet(880, r, { vel: 0.8, ring: 0.09 })); return room(m, 0.16, { time: 0.4 }); }],
  ['typing-short', 'Typing, short', { tags: ['typing', 'keyboard'], cues: ['type'], hit: 0.01, gain: -20 }, (r) => typing(r, 1.1)],
  ['typing-long', 'Typing, long', { tags: ['typing', 'keyboard'], cues: ['type'], hit: 0.01, gain: -20 }, (r) => typing(r, 3.2)],
  ['key', 'Key press', { tags: ['typing', 'keyboard', 'short', 'click'], cues: ['click'], hit: 0.004, gain: -17 }, (r) => room(add(mix(0.25), key(r), { at: 0.002 }), 0.14, { time: 0.3 })],
  ['riser-short', 'Short riser', { tags: ['riser', 'build'], cues: ['build'], hit: 1.18, gain: -18 }, (r) => riser(r, { dur: 1.2, root: 110 })],
  ['riser-long', 'Long riser', { tags: ['riser', 'build', 'big'], cues: ['build'], hit: 2.58, gain: -18 }, (r) => riser(r, { dur: 2.6, root: 82.4, top: 6000, tail: 0.8 })],
  ['sub-hit', 'Sub hit', { tags: ['hit', 'low', 'big'], cues: ['hit'], hit: 0.012, gain: -13 }, (r) => impact(r, { low: 41, from: 120, sec: 1.3, air: 0.08, wet: 0.2 })],
  ['impact-soft', 'Soft impact', { tags: ['hit', 'low', 'soft'], cues: ['hit', 'land'], hit: 0.01, gain: -14 }, (r) => impact(r, { low: 58, from: 150, sec: 0.6, air: 0.35 })],
  ['thud', 'Thud', { tags: ['hit', 'low', 'short'], cues: ['land', 'hit'], hit: 0.008, gain: -14 }, (r) => impact(r, { low: 74, from: 170, sec: 0.24, air: 0.3, wet: 0.14 })],
  ['shimmer', 'Shimmer', { tags: ['shimmer', 'bright', 'magic'], cues: ['shine'], hit: 0.12, gain: -20 }, (r) => { const m = mix(2.1), scale = ['D6', 'E6', 'F#6', 'A6', 'B6', 'D7', 'E7', 'F#7']; for (let i = 0; i < 26; i++) { const t = 0.75 * (i / 26) ** 1.2 + r() * 0.03; add(m, chime(hz(scale[Math.min(7, Math.floor((i / 26) * 6 + r() * 2.4))]), 0.55, { soft: 0.3 }), { at: t, gain: 0.32 * (1 - (i / 26) * 0.55) * r.range(0.6, 1), pan: r.range(-0.8, 0.8) }); } add(m, reverb(m, { time: 1.8, damp: 6500 }), { gain: 0.5 }); return both(m, (x) => filter(x, 'low', 8200)); }],
  ['chime', 'Chime', { tags: ['chime', 'bright', 'positive'], cues: ['shine', 'land'], hit: 0.006, gain: -19 }, (r) => notes(r, ['A5', 'E6'], { step: 0.075, sec: 1.1 })],
  ['page-turn', 'Page turn', { tags: ['page', 'paper', 'transition'], cues: ['in', 'move'], hit: 0.17, gain: -17 }, (r) => paper(r, { dur: 0.46, from: 900, to: 2800 })],
  ['paper-slide', 'Paper slide', { tags: ['paper', 'swipe', 'soft', 'short'], cues: ['in', 'move'], hit: 0.08, gain: -18 }, (r) => paper(r, { dur: 0.27, from: 2300, to: 1300, dens: 140, peak: 0.3 })],
  ['glitch', 'Glitch', { tags: ['glitch', 'digital', 'short', 'error'], cues: ['glitch'], hit: 0.02, gain: -19 }, (r) => {
    const m = mix(0.6); let t = 0.005;
    while (t < 0.34) { // slices of broken signal, some repeated
      const sec = r.pick([0.018, 0.026, 0.04, 0.055]), kind = r(), f = r.pick([110, 220, 440, 880, 1320]);
      let x = kind < 0.4 ? crush(noise(sec, r), 3, 14) : kind < 0.75 ? crush(osc('square', sec, f), 4, 9) : osc('saw', sec, (s) => f * (1 + 6 * s));
      x = gain(filter(x, 'low', 3600), (s) => Math.min(1, s / 0.001, (sec - s) / 0.002));
      for (let k = 0, n = r() < 0.4 ? 2 : 1; k < n && t < 0.36; k++) { add(m, x, { at: t, gain: r.range(0.3, 0.8), pan: r.range(-0.8, 0.8) }); t += sec + (r() < 0.3 ? 0.012 : 0.001); }
    }
    return room(m, 0.12, { time: 0.4 }); }],
  ['success', 'Success', { tags: ['success', 'positive', 'ui'], cues: ['success'], hit: 0.09, gain: -18 }, (r) => notes(r, ['E5', 'B5'], { step: 0.09, sec: 0.8, soft: 0.4 })],
  ['error', 'Error', { tags: ['error', 'negative', 'ui'], cues: ['error'], hit: 0.005, gain: -17 }, (r) => { const m = mix(0.75); [[196, 0], [155.6, 0.13]].forEach(([f, t]) => add(m, gain(filter(layers([osc('square', 0.17, f), 0.35], [osc('tri', 0.17, f), 0.8]), 'low', 1300), swell(0.006, 0.09, 0.075)), { at: t })); return room(m, 0.16, { time: 0.5 }); }],
  ['shutter', 'Camera shutter', { tags: ['camera', 'click', 'short'], cues: ['click'], hit: 0.012, gain: -16 }, (r) => { const m = mix(0.42); const part = (sec, f, q) => gain(filter(noise(sec, r), 'band', f, q), hit(0.0008, sec)); add(m, part(0.03, 2600, 1.2), { at: 0.004 }); add(m, part(0.05, 700, 1.4), { at: 0.006, gain: 1.1 }); add(m, gain(filter(noise(0.06, r), 'band', 1700, 0.8), swell(0.02, 0.03, 0.03)), { at: 0.03, gain: 0.25 }); add(m, part(0.035, 2100, 1.3), { at: 0.088, gain: 0.8, pan: 0.15 }); add(m, part(0.06, 520, 1.4), { at: 0.09, gain: 0.9, pan: 0.15 }); return room(m, 0.14, { time: 0.4 }); }],
  ['data-blip', 'Data blip', { tags: ['blip', 'data', 'digital', 'short'], cues: ['beat', 'data'], hit: 0.004, gain: -18 }, (r) => { const m = mix(0.25); add(m, blip(1175)); add(m, blip(1568, 0.045), { at: 0.045, gain: 0.7, pan: 0.2 }); return room(m, 0.15, { time: 0.35 }); }],
  ['data-stream', 'Data stream', { tags: ['blip', 'data', 'digital', 'loop'], cues: ['count', 'data'], hit: 0.01, gain: -22 }, (r) => { const m = mix(1.5), s = ['D5', 'A5', 'D6', 'E6', 'A6']; for (let t = 0.005; t < 1.25; t += r.pick([0.045, 0.045, 0.09, 0.0675])) add(m, blip(hz(r.pick(s)), 0.035, 0.5), { at: t, gain: r.range(0.25, 0.9) * (1 - t * 0.35), pan: r.range(-0.7, 0.7) }); add(m, echo(m, { time: 0.135, feedback: 0.3, damp: 2600 }), { gain: 0.22 }); return room(m, 0.12, { time: 0.6 }); }],
  ['count-up', 'Counting up', { tags: ['tick', 'data', 'count', 'build'], cues: ['count'], hit: 1.35, gain: -20 }, (r) => { const m = mix(1.8); for (let i = 0, t = 0.005; t < 1.33; i++) { const p = t / 1.35; add(m, layers([gain(osc('sine', 0.022, 1250 + 700 * p), hit(0.0008, 0.018)), 0.7], [gain(filter(noise(0.008, r), 'band', 3000, 1.4), hit(0.0005, 0.007)), 0.35]), { at: t, gain: 0.45 + 0.35 * p, pan: 0.25 * Math.sin(i * 1.7) }); t += 0.05 + 0.055 * p ** 4 * 2; } add(m, chime(hz('A5'), 0.4, { soft: 0.3 }), { at: 1.35, gain: 0.55 }); return room(m, 0.14, { time: 0.6 }); }],
];
