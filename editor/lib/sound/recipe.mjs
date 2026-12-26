// Sound recipes: a small .mjs that computes a sound with dsp.mjs, the way a scene computes a picture (TEMPLATE below
// shows both kinds). A recipe is pure: the same one always makes the same file, so Math.random and the clock are off
// while it runs.
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as dsp from './dsp.mjs';
import { UserError, round3 } from '../util.mjs';

const LONGEST = 180;

export const TEMPLATE = {
  sfx: `// A sound effect. d = the dsp api (\`cdedit sound api\` lists it), r = seeded random.
export const meta = { name: 'Soft sweep', kind: 'sfx', tags: ['whoosh', 'soft'], hit: 0.25 }; // hit: when it lands (s)
export default (d, r) => {
  const m = d.mix(0.9), dur = 0.6;
  const air = d.filter(d.noise(dur, r, 'pink'), 'band', (t) => d.glide(300, 2200, t / 0.25), 0.8);
  d.add(m, d.gain(air, d.swell(0.25, 0.25, 0.35)), { pan: (t) => t / dur - 0.5 });
  d.add(m, d.reverb(m, { time: 0.8 }), { gain: 0.2 });
  return m;
};
`,
  music: `// A loop. d = the dsp api (\`cdedit sound api\` lists it), r = seeded random.
export const meta = { name: 'Two chords', kind: 'music', mood: 'calm', tags: ['ambient'], bpm: 72, key: 'D' };
export default (d, r) => {
  const beat = 60 / meta.bpm, loop = 8 * 4 * beat, dry = d.mix(loop + 4); // 8 bars, and 4 s to ring out
  [['D3', 'A3', 'C#4', 'F#4'], ['G2', 'B3', 'D4', 'F#4']].forEach((chord, i) => {
    for (const n of chord) d.add(dry, d.inst.pad(d.hz(n), 16 * beat - 1, r, { attack: 2, release: 3, cutoff: 900 }), { at: i * 16 * beat, gain: 0.2 });
    d.add(dry, d.inst.felt(d.hz(chord[2]), 4, r, { vel: 0.4 }), { at: (i * 16 + 4) * beat, gain: 0.3 });
  });
  d.add(dry, d.reverb(dry, { time: 3 }), { gain: 0.4 });
  return { ...dry, loopAt: loop }; // the next round starts here, over the end of this one
};
`,
};

/** Runs a render function with randomness and the clock switched off, and gets the result ready to save. */
export function renderRecipe(fn, { seed, kind = 'sfx' }) {
  const random = Math.random, now = Date.now;
  Math.random = () => { throw new UserError('a recipe must make the same sound every time: use the `r` it is given, not Math.random'); };
  Date.now = () => { throw new UserError('a recipe must make the same sound every time: it can\'t use the clock'); };
  let m;
  try { m = fn(dsp, dsp.rng(seed)); } finally { Math.random = random; Date.now = now; }
  if (m instanceof Float32Array) m = { L: m, R: m.slice() };
  if (!(m?.L instanceof Float32Array) || !(m.R instanceof Float32Array) || m.L.length !== m.R.length) throw new UserError('a recipe must return a mix: { L, R } from d.mix(seconds)');
  const sec = m.L.length / dsp.SR;
  if (sec < 0.02 || sec > LONGEST) throw new UserError(`a recipe makes 0.02 to ${LONGEST} seconds of sound (this one: ${sec.toFixed(2)} s)`);
  for (const x of [m.L, m.R]) for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) throw new UserError(`the recipe's sound breaks at ${(i / dsp.SR).toFixed(3)} s (not a number): check for a division by zero or a filter pushed too far`);
  if (dsp.peak(m) < 1e-5) throw new UserError('the recipe made silence');
  const loopAt = m.loopAt > 0.2 && m.loopAt <= sec ? m.loopAt : null;
  return { mix: dsp.finish(m, { kind, fadeOut: kind === 'music' ? 0.4 : 0.012 }), loopAt };
}

/** Loads a recipe file and renders it: { mix, loopAt, meta, len }. */
export async function runRecipe(file) {
  if (!fs.existsSync(file)) throw new UserError(`no such recipe: ${file}`);
  let mod;
  try { mod = await import(`${pathToFileURL(file).href}?v=${fs.statSync(file).mtimeMs}`); } catch (e) { throw new UserError(`${path.basename(file)} doesn't load: ${e.message}`); }
  if (typeof mod.default !== 'function') throw new UserError(`${path.basename(file)} needs \`export default (d, r) => mix\``);
  const meta = { ...(mod.meta || {}) };
  meta.kind = meta.kind === 'music' ? 'music' : 'sfx';
  let r;
  try { r = renderRecipe(mod.default, { seed: meta.seed ?? path.basename(file), kind: meta.kind }); } catch (e) { throw e instanceof UserError ? e : new UserError(`${path.basename(file)} failed: ${e.message}`); }
  return { ...r, meta, len: round3(r.mix.L.length / dsp.SR) };
}
