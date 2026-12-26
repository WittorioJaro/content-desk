// Cue points: the moments of a graphic an effect can land on. A template says where they are, from the same props
// that time its picture, so they stay right when beats move:
//
//   "cues": [ { "kind": "in", "at": ".16" }, { "kind": "land", "at": "clamp(landAt,.9,D-1.5)" },
//             { "kind": "pop", "each": "items", "at": ".1+i*.19" }, { "kind": "type", "at": ".42", "len": "finishAt-.42" } ]
//
// (in cd-meta of an HTML scene, or `export const cues = […]` of an .mjs one). An expression knows the scene's props
// that are numbers, D (its length), i and n (with `each`: a prop that is a list), and: min, max, sqrt,
// clamp(x,lo,hi), or(a,b) (b when a isn't there), count(list), beats(i) (the i-th of the `beats` prop) and
// beats(i,first,gap,end) (the same with the usual defaults: each `gap` after the last, squeezed in before `end`).
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, round3 } from '../util.mjs';

/** What a cue is, which is what decides the sound: see KINDS in auto.mjs. */
export const CUE_KINDS = ['in', 'out', 'move', 'beat', 'tick', 'pop', 'click', 'type', 'count', 'build', 'hit', 'land', 'shine', 'success', 'error', 'glitch', 'data'];

const asNumber = (v) => (typeof v === 'number' ? v : v && typeof v === 'object' ? Number(v.t ?? v.at) : Number(v));

/** Works out one expression. Only the names above are allowed in it; anything else gives NaN. */
export function evaluate(expr, props, { D, i = 0, n = 0 } = {}) {
  const src = String(expr);
  if (!/^[\w\s.,+\-*/()]*$/.test(src)) return NaN;
  const given = (Array.isArray(props.beats) ? props.beats : []).map(asNumber);
  const beats = (k, first, gap, end) => {
    if (first === undefined) return given[k] ?? NaN;
    const out = [], count = Math.max(k + 1, n);
    for (let j = 0; j < count; j++) { const prev = j ? out[j - 1] : 0; out.push(Number.isFinite(given[j]) ? Math.max(prev, given[j]) : j ? prev + gap : first); }
    const last = out[count - 1];
    return out[k] * (end > 0 && last > end ? end / last : 1);
  };
  const env = {
    D, i, n, min: Math.min, max: Math.max, sqrt: Math.sqrt, beats,
    clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi), or: (a, b) => (Number.isFinite(a) ? a : b), count: (l) => (Array.isArray(l) ? l.length : NaN),
  };
  const names = [...new Set(src.match(/(?<![\w.])[A-Za-z_]\w*/g) || [])], values = [];
  for (const k of names) {
    if (Object.hasOwn(env, k)) values.push(env[k]);
    else { const v = Object.hasOwn(props, k) ? props[k] : undefined; values.push(Array.isArray(v) ? v : typeof v === 'number' ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : NaN); }
  }
  try { return Number(Function(...names, `"use strict"; return (${src});`)(...values)); } catch { return NaN; }
}

/** The `cues` and `defaults` a scene file declares, without running it. */
export function declared(file) {
  if (!fs.existsSync(file)) return { cues: null, defaults: {} };
  const src = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.html')) {
    const m = src.match(/<script\s+type="application\/json"\s+id="cd-meta">([\s\S]*?)<\/script>/);
    let meta = {}; try { meta = m ? JSON.parse(m[1]) : {}; } catch {}
    return { cues: Array.isArray(meta.cues) ? meta.cues : null, defaults: meta.defaults || {} };
  }
  const literal = (name, end) => { const m = src.match(new RegExp(`^export const ${name} = ([\\s\\S]*?\\${end});`, 'm')); try { return m ? Function(`"use strict"; return (${m[1]});`)() : null; } catch { return null; } };
  const cues = literal('cues', ']');
  return { cues: Array.isArray(cues) ? cues : null, defaults: literal('defaults', '}') || {} };
}

/** Works the declared cues out for these props and this length: [{ kind, t, len?, i?, n? }], in order. */
export function resolveCues(cues, props, D) {
  const out = [];
  for (const c of cues || []) {
    if (!CUE_KINDS.includes(c?.kind)) continue;
    const list = c.each ? props[c.each] : null;
    if (c.each && !Array.isArray(list)) continue;
    const n = list ? Math.min(8, list.length) : 1;
    for (let i = 0; i < n; i++) {
      const t = evaluate(c.at, props, { D, i, n }), len = c.len != null ? evaluate(c.len, props, { D, i, n }) : null;
      if (!Number.isFinite(t) || t < 0 || t > D - 0.15) continue;
      out.push({ kind: c.kind, t: round3(t), ...(len > 0.05 ? { len: round3(Math.min(len, D - t)) } : {}), ...(list ? { i, n } : {}) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The cues of a graphic on the timeline. A scene that declares none still has its entrance, and its beats. */
export function cuesOf(P, o) {
  const dir = path.join(P.graphics, o.id), scene = o.scene ? P.abs(o.scene) : ['scene.html', 'scene.mjs'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  const { cues, defaults } = scene ? declared(scene) : { cues: null, defaults: {} };
  const props = { ...defaults, ...(readJSON(path.join(dir, 'scene.json'), {}).props || {}), ...(o.props || {}) };
  if (cues) return resolveCues(cues, props, o.dur);
  const beats = (Array.isArray(props.beats) ? props.beats : []).map(asNumber).filter((t) => t >= 0 && t < o.dur - 0.15);
  return [{ kind: 'in', t: 0.12 }, ...beats.filter((t) => t > 0.4).map((t, i, xs) => ({ kind: 'beat', t: round3(t), i, n: xs.length }))];
}
