// `cdedit sound auto`: fitting effects on the cue points of graphics (cues.mjs). It aims for few, quiet and varied:
// one idea per graphic, the moment that matters before the entrance, never the same whoosh twice in a row.
import { addSound, resolveSounds, dropSounds } from '../../../app/ui/shared/sounds.mjs';
import { layout, resolveOverlays } from '../../../app/ui/shared/timeline.mjs';
import { round3 } from '../util.mjs';
import { cuesOf } from './cues.mjs';

/** How much each kind of moment matters (higher first), and what it settles for when nothing is made for it. */
const KINDS = {
  success: [9, 'shine'], error: [9, 'hit'], glitch: [9, 'error'], hit: [8, 'land'], land: [8, 'hit'], type: [8], shine: [7, 'land'], click: [7, 'tick'],
  move: [5, 'in'], pop: [4, 'beat'], beat: [4, 'tick'], tick: [4, 'beat'], data: [4, 'tick'], build: [3], count: [3, 'data'], in: [2, 'move'], out: [1, 'in'],
};
const ROWS = new Set(['pop', 'beat', 'tick', 'data', 'click']); // these come in runs, and a run is one idea
const APART = 0.16; // seconds between two effects
const HUMAN = [0, -1.2, -0.4, -1.6, -0.8, -2];

/** Which cues of a graphic get a sound: a list of runs [{ kind, cues }]. */
export function pick(cues, { over = false, most = over ? 1 : 2 } = {}) {
  const runs = [];
  for (const c of cues) {
    const r = ROWS.has(c.kind) && runs.find((x) => x.kind === c.kind);
    if (r) r.cues.push(c); else runs.push({ kind: c.kind, cues: [c] });
  }
  // A long run would rattle: only its first one is marked.
  for (const r of runs) if (r.cues.length > 5) r.cues = r.cues.slice(0, 1);
  const best = [...runs].sort((a, b) => KINDS[b.kind][0] - KINDS[a.kind][0]).slice(0, most);
  return runs.filter((r) => best.includes(r));
}

/** The library sound for a moment: made for it, not too big for a small element, and the one heard least so far. */
function choose(items, kind, { over, len, used, last }) {
  const fits = (k) => items.filter((x) => x.kind === 'sfx' && (x.cues || []).includes(k) && !(x.tags || []).includes('loop') && !((x.tags || []).includes('big') && (over || k === 'in' || k === 'move')));
  let list = fits(kind);
  if (!list.length && KINDS[kind][1]) list = fits(KINDS[kind][1]);
  if (kind === 'type' || kind === 'count' || kind === 'build') list = list.filter((x) => x.len >= Math.min(len || 1, 2.6)).sort((a, b) => a.len - b.len).slice(0, 1).concat(list.sort((a, b) => b.len - a.len).slice(0, 1)).slice(0, 1);
  const cost = (x) => (used.get(x.id) || 0) * 2 + (last === x.id ? 5 : 0) + (over && !(x.tags || []).some((t) => ['short', 'soft', 'light'].includes(t)) ? 1 : 0) - (x.favorite ? 1.5 : 0);
  return list.map((x, i) => [cost(x) + i * 0.01, x]).sort((a, b) => a[0] - b[0])[0]?.[1] || null;
}

/**
 * Puts effects on the graphics in `ids` (all of them when empty), replacing what an earlier run put there and
 * leaving sounds placed by hand alone. `use(item)` copies a library sound into the project and returns its entry
 * fields. Returns { added: [entry], skipped: [{ id, why }] }.
 */
export async function autoSounds(P, edit, items, { ids = [], use }) {
  const lay = layout(edit), wanted = resolveOverlays(edit, lay).filter((o) => o.scene && (!ids.length || ids.includes(o.id)) && o.end > o.start);
  dropSounds(edit, (edit.sounds || []).filter((s) => s.auto && wanted.some((o) => o.id === s.on)).map((s) => s.id));
  const added = [], skipped = [], used = new Map(), files = new Map();
  for (const s of edit.sounds || []) if (s.sound) used.set(s.sound, (used.get(s.sound) || 0) + 1);
  let last = null, lastIn = -Infinity;
  for (const o of wanted) {
    const over = o.layer === 'over', before = added.length;
    const lands = (s) => s.start + (items.find((x) => x.id === s.sound)?.hit || 0) - (s.trim || 0);
    for (const run of pick(cuesOf(P, o), { over })) {
      // Back-to-back graphics don't each need their whoosh.
      if (run.kind === 'in' && o.start - lastIn < 8) continue;
      const x = choose(items, run.kind, { over, len: run.cues[0].len, used, last });
      if (!x) continue;
      for (const [i, c] of run.cues.entries()) {
        const typing = run.kind === 'type' && c.len, builds = c.len && ['count', 'build'].includes(run.kind), T = o.start + c.t + (builds ? c.len : 0);
        if (resolveSounds(edit, lay).some((s) => s.kind === 'sfx' && !s.off && Math.abs(lands(s) - T) < APART)) continue;
        if (!files.has(x.id)) files.set(x.id, await use(x));
        // It lands on the cue: something that builds up (a count, a riser) at the end of it. Where there's no room for
        // the run-up (before the cue began, or before the video), that part is cut off.
        const from = c.t + (builds ? c.len : 0) - (typing ? 0 : x.hit || 0), cut = Math.max(0, -(o.start + from), builds ? c.t - from : 0);
        const e = addSound(edit, {
          ...files.get(x.id), kind: 'sfx', on: o.id, offset: round3(from + cut), auto: true,
          ...(cut > 0.001 ? { trim: round3(cut) } : {}), ...(typing ? { dur: round3(Math.min(x.len, c.len)), fadeOut: 0.06 } : {}),
          gain: round3((x.gain ?? -15) + (run.cues.length > 1 ? HUMAN[i % HUMAN.length] - 1 : 0) - (over ? 2 : 0)),
        });
        if (e) added.push(e);
      }
      used.set(x.id, (used.get(x.id) || 0) + 1);
      last = x.id;
      if (run.kind === 'in') lastIn = o.start;
    }
    if (added.length === before) skipped.push({ id: o.id, why: 'nothing worth a sound, or one is close by' });
  }
  return { added, skipped };
}
