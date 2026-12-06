// The A-roll cut: phrases (analyze.mjs) -> a readable cuts.md for deciding bad takes -> a cut plan -> clips.
//
// cut-plan.json (the agent writes it after reading cuts.md):
//   {
//     "pace": "tight",                 // tight | natural | raw (how much pause survives between phrases)
//     "drop": [3, 4, "9-12"],          // phrase numbers to cut (bad takes, false starts, off-topic, "okay", …)
//     "keep": { "50": "I had to rewrite the whole thing" },   // keep only these words of a phrase
//     "remove": { "59": ["to so the goal but anyway"] },    // cut these words out of a phrase (splits it)
//     "punchIns": true,                // alternate a 1.1x punch-in on jump cuts (hides the jump)
//     "keepSnaps": ["A1@395.27"]       // a sure snap left in the cut on purpose (not a mistake marker)
//   }
import fs from 'node:fs';
import { readJSON, writeJSON, writeText, tc, round3, UserError } from './util.mjs';
import { quietest } from './analyze.mjs';

export const PACES = {
  tight: { maxPause: 0.3, head: 0.07, tail: 0.13 },
  natural: { maxPause: 0.6, head: 0.12, tail: 0.22 },
  raw: { maxPause: 1.2, head: 0.25, tail: 0.4 },
};

/** Numbers phrases across all sources (in source order) so the plan can say "drop 12". */
export function numbered(edit, analyses) {
  const out = [];
  let n = 0;
  for (const src of Object.keys(edit.sources)) {
    for (const p of analyses[src]?.phrases || []) out.push({ ...p, n: ++n, src });
  }
  return out;
}

const FLAG_TEXT = { snap: '✂ snap after it', click: '✂? click after it (a quick snap, or a mouse click)', unsure: '? low confidence', short: '· short, then a pause' };
function flagText(f, byLocal) {
  if (f.startsWith('restart:')) { const j = byLocal(Number(f.split(':')[1])); return `↺ restarted in #${j}`; }
  return FLAG_TEXT[f] || f;
}

export function cutsMarkdown(edit, analyses) {
  const all = numbered(edit, analyses);
  let md = `# Cuts: ${edit.title || ''}\n\n`;
  md += 'Every phrase of the A-roll, numbered, split at pauses. Decide which to drop in `Edit/cut-plan.json` (see the skill), then run `cdedit cut apply`.\n\n';
  md += '- ↺ **restarted in #n**: the opening repeats in phrase n. Usually this one is the bad take; keep the later, complete one.\n';
  md += '- ✂ **snap**: the speaker snapped after it to mark a mistake. Drop it (and check the phrase before). A snap always\n  ends a phrase, even when they start talking again right away, so the phrase after it is usually the retake.\n';
  md += '- ✂? **click**: a click that may be a quick snap. It is one when the words before it come again after it; a click\n  in the middle of a flowing sentence (a demo) is not.\n';
  md += '- **?** low confidence: mumbled, a filler, or noise. Check the words.\n';
  md += '- Times are in the source; `pause` is the silence before the phrase.\n';
  for (const src of Object.keys(edit.sources)) {
    const ph = all.filter((p) => p.src === src);
    const local = new Map(ph.map((p) => [p.id, p.n]));
    md += `\n## ${src}: ${edit.sources[src].path} (${tc(edit.sources[src].duration, false)})\n`;
    for (const p of ph) {
      const flags = p.flags.map((f) => flagText(f, (id) => local.get(id) ?? '?'));
      if (p.flags.includes('snap') || p.flags.includes('click')) flags[flags.findIndex((f) => f.startsWith('✂'))] += ` at ${tc(p.snapAt)}`;
      md += `\n**#${p.n}** \`${tc(p.start)}–${tc(p.end)}\`${p.pauseBefore >= 1 ? ` · pause ${p.pauseBefore.toFixed(1)}s` : ''}${flags.length ? ' · ' + flags.join(' · ') : ''}\n${p.text}\n`;
    }
  }
  return md;
}

function expandList(list, max) {
  const s = new Set();
  for (const item of list || []) {
    if (typeof item === 'number') { s.add(item); continue; }
    const m = String(item).match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) { for (let i = +m[1]; i <= +m[2]; i++) s.add(i); continue; }
    if (/^\d+$/.test(String(item))) { s.add(Number(item)); continue; }
    throw new UserError(`cut plan: can't read "${item}" in drop (use numbers or "9-12")`);
  }
  for (const n of s) if (n < 1 || n > max) throw new UserError(`cut plan: there is no phrase #${n} (1–${max})`);
  return s;
}

const normW = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** Word index range [a, b] of `text` inside `words` (normalized match), or an error naming the phrase. */
function spanOf(words, text, n) {
  const q = String(text).split(/\s+/).map(normW).filter(Boolean);
  const ws = words.map((w) => normW(w.w));
  const hits = [];
  for (let i = 0; i + q.length <= ws.length; i++) if (q.every((x, k) => ws[i + k] === x)) hits.push(i);
  if (!hits.length) throw new UserError(`cut plan: "${text}" isn't in phrase #${n} (copy the words exactly from cuts.md)`);
  if (hits.length > 1) throw new UserError(`cut plan: "${text}" appears ${hits.length} times in phrase #${n}; use more words`);
  return [hits[0], hits[0] + q.length - 1];
}

/**
 * The words of a phrase that survive the plan, as runs of consecutive words (a removed span splits a phrase).
 *   keep:   { "50": "text to keep" }            only that span survives
 *   remove: { "53": ["span", "another span"] }  those spans go
 *   trim:   { "15": { from: 2, to: 9 } }        word indices (0-based, inclusive)
 */
function survivingRuns(p, plan) {
  const n = p.n, words = p.words.map((w, i) => ({ ...w, i }));
  let alive = words.map(() => true);
  const tr = plan.trim?.[String(n)];
  if (tr) {
    const from = tr.from ?? 0, to = tr.to ?? words.length - 1;
    if (from < 0 || to >= words.length || from > to) throw new UserError(`cut plan: trim for #${n} is out of range (it has ${words.length} words, 0–${words.length - 1})`);
    alive = alive.map((v, i) => v && i >= from && i <= to);
  }
  const keep = plan.keep?.[String(n)];
  if (keep) { const [a, b] = spanOf(words, keep, n); alive = alive.map((v, i) => v && i >= a && i <= b); }
  for (const r of [].concat(plan.remove?.[String(n)] || [])) { const [a, b] = spanOf(words, r, n); alive = alive.map((v, i) => v && (i < a || i > b)); }
  const runs = [];
  let cur = null;
  words.forEach((w, i) => {
    if (!alive[i]) { cur = null; return; }
    if (!cur) { cur = []; runs.push(cur); }
    cur.push(w);
  });
  return runs;
}

/** Clips from the plan. `envelopes[src]` is the dB envelope (for putting cuts in the quietest spot). */
export function planToClips(edit, analyses, envelopes, plan) {
  const pace = PACES[plan.pace || 'tight'];
  if (!pace) throw new UserError(`cut plan: pace must be ${Object.keys(PACES).join(', ')}`);
  const all = numbered(edit, analyses);
  const drop = expandList(plan.drop, all.length);
  for (const k of ['keep', 'remove', 'trim']) for (const n of Object.keys(plan[k] || {})) {
    if (!all.find((p) => p.n === Number(n))) throw new UserError(`cut plan: ${k} names phrase #${n}, which doesn't exist`);
    if (drop.has(Number(n))) throw new UserError(`cut plan: #${n} is in drop and in ${k}; pick one`);
  }
  // Pieces: runs of surviving words, in order. `seq` numbers every word so we know when two pieces touch.
  const pieces = [];
  let seq = 0;
  for (const p of all) {
    const base = seq; seq += p.words.length + 1;
    if (drop.has(p.n)) continue;
    for (const run of survivingRuns(p, plan)) {
      pieces.push({ n: p.n, src: p.src, start: run[0].s, end: Math.max(...run.map((w) => w.e)), text: run.map((w) => w.w).join(' '), first: base + run[0].i, last: base + run[run.length - 1].i, whole: run.length === p.words.length });
    }
  }
  if (!pieces.length) throw new UserError('cut plan drops everything');
  // Merge pieces that follow each other in the source with only a short pause between (no words skipped).
  const groups = [];
  for (let i = 0; i < pieces.length; i++) {
    const k = pieces[i], g = groups[groups.length - 1], prev = pieces[i - 1];
    const touching = g && prev && prev.src === k.src && (k.first === prev.last + 1 || (k.n === prev.n + 1 && prev.whole && k.whole && k.first === prev.last + 2));
    if (touching && k.start - g.end <= pace.maxPause) { g.end = Math.max(g.end, k.end); if (!g.phrases.includes(k.n)) g.phrases.push(k.n); g.text += ' ' + k.text; continue; }
    groups.push({ src: k.src, start: k.start, end: k.end, phrases: [k.n], text: k.text });
  }
  const clips = groups.map((g, i) => {
    const db = envelopes[g.src];
    const dur = edit.sources[g.src].duration;
    let a = Math.max(0, g.start - pace.head), b = Math.min(dur, g.end + pace.tail);
    if (db) {
      a = quietest(db, Math.max(0, g.start - pace.head - 0.05), Math.max(0, g.start - 0.015));
      b = quietest(db, Math.min(dur, g.end + 0.03), Math.min(dur, g.end + pace.tail + 0.05));
    }
    // A snap is never part of the cut: start after one just before (or on) the first word, end before one after the last.
    for (const x of analyses[g.src]?.snaps || []) {
      if (x.t >= a - 0.03 && x.t < g.start + 0.15) a = Math.max(a, x.t + SNAP_TAIL);
      if (x.t > g.end - 0.1 && x.t <= b + 0.03) b = Math.min(b, x.t - 0.015);
    }
    if (b - a < 0.1) b = a + 0.1;
    return { id: `c${i + 1}`, src: g.src, in: round3(a), out: round3(b), phrases: g.phrases, text: g.text };
  });
  // Neighbours in the same source never overlap.
  for (let i = 1; i < clips.length; i++) {
    const p = clips[i - 1], c = clips[i];
    if (p.src === c.src && c.in < p.out && c.in > p.in) { const mid = round3((p.out + c.in) / 2); p.out = mid; c.in = mid; }
  }
  if (plan.punchIns) {
    let alt = false;
    for (let i = 1; i < clips.length; i++) {
      const p = clips[i - 1], c = clips[i];
      const jump = p.src === c.src && c.in - p.out > 0.25;
      alt = jump ? !alt : false;
      if (alt) clips[i].zoom = plan.punchScale || 1.1; else delete clips[i].zoom;
    }
  }
  return clips;
}

const SNAP_TAIL = 0.045; // a snap's click is over ~45 ms after its peak

/** Snaps that still play in the cut: [{ clip, src, t, sure }]. Each one is a mistake marker (or a click) left in. */
export function snapsInClips(clips, analyses) {
  const out = [];
  for (const c of clips) for (const x of analyses[c.src]?.snaps || []) if (x.t > c.in && x.t < c.out - 0.005) out.push({ clip: c.id, src: c.src, t: x.t, sure: x.sure });
  return out;
}

/** Sure snaps still in the cut that the plan doesn't keep on purpose (`keepSnaps: ["A1@395.27"]`, within 0.15 s). */
export function unresolvedSnaps(clips, analyses, plan) {
  const kept = (plan.keepSnaps || []).map((k) => { const m = String(k).match(/^(\w+)@([\d.]+)$/); if (!m) throw new UserError(`cut plan: keepSnaps entries look like "A1@395.27" (got ${k})`); return { src: m[1], t: Number(m[2]) }; });
  return snapsInClips(clips, analyses).filter((x) => x.sure && !kept.some((k) => k.src === x.src && Math.abs(k.t - x.t) <= 0.15));
}

export function readPlan(file) {
  if (!fs.existsSync(file)) throw new UserError(`No cut plan at ${file}. Write it after reading cuts.md (see the skill).`);
  return readJSON(file);
}

export function summary(edit, clips) {
  const total = Object.values(edit.sources).reduce((a, s) => a + s.duration, 0);
  const kept = clips.reduce((a, c) => a + (c.out - c.in), 0);
  return { clips: clips.length, sourceSeconds: round3(total), keptSeconds: round3(kept), removedPercent: Math.round((1 - kept / total) * 100) };
}

export { writeJSON, writeText };
