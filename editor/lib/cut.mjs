// The A-roll cut: phrases (analyze.mjs) -> a readable cuts.md for deciding bad takes -> a cut plan -> clips.
//
// cut-plan.json (the agent writes it after reading cuts.md):
//   {
//     "pace": "standard",              // standard | tight | natural | raw (how much pause survives between phrases)
//     "drop": [3, 4, "9-12"],          // phrase numbers to cut (bad takes, false starts, off-topic, "okay", …)
//     "keep": { "50": "I had to rewrite the whole thing" },   // keep only these words of a phrase
//     "remove": { "59": ["to so the goal but anyway"] },    // cut these words out of a phrase (splits it)
//     "punchIns": false,               // optional alternating punch-ins for full edits
//     "keepSnaps": ["A1@395.27"]       // a sure snap left in the cut on purpose (not a mistake marker)
//   }
import fs from 'node:fs';
import { readJSON, writeJSON, writeText, tc, round3, UserError } from './util.mjs';
import { quietest } from './analyze.mjs';

export const PACES = {
  standard: { maxPause: 2.5, head: 0.25, tail: 0.4 },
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

const FLAG_TEXT = {
  snap: '✂ snap after it',
  'click:retake': '✂? click after it (words repeat after: likely quick snap)',
  click: '✂? click after it (a quick snap, or a mouse click)',
  gapSound: '⚠ speech-level sound in pause before this (possible untranscribed false start)',
  unsure: '? low confidence',
  short: '· short, then a pause',
};
function flagText(f, byLocal) {
  if (f.startsWith('restart:')) { const j = byLocal(Number(f.split(':')[1])); return `↺ restarted in #${j}`; }
  if (f.startsWith('rephrase:')) { const j = byLocal(Number(f.split(':')[1])); return `↺? rephrased in #${j}`; }
  return FLAG_TEXT[f] || f;
}

function reviewablePause(p) {
  return p.pauseBefore >= 1 && p.pauseBefore <= PACES.standard.maxPause;
}

export function cutsMarkdown(edit, analyses) {
  const all = numbered(edit, analyses);
  let md = `# Cuts: ${edit.title || ''}\n\n`;
  md += 'Every phrase of the A-roll, numbered, split at pauses. Decide which to drop in `Edit/cut-plan.json` (see the skill), then run `cdedit cut apply`.\n\n';
  md += '- ↺ **restarted in #n**: the opening repeats in phrase n. Usually this one is the bad take; keep the later, complete one.\n';
  md += '- ↺? **rephrased in #n**: shares most key words with phrase n after a pause/snap (likely a rephrased retake).\n';
  md += '- ✂ **snap**: the speaker snapped after it to mark a mistake. Drop it (and check back to the candidate attempt start). A snap always\n  ends a phrase, even when they start talking again right away, so the phrase after it is usually the retake.\n';
  md += '- ✂? **click**: a click that may be a quick snap. When words repeat right after it, it is flagged as likely quick snap.\n';
  md += '- ⚠ **speech-level sound in pause**: untranscribed sound sits in the gap before this phrase (check if a false start or mumble was dropped).\n';
  md += '- **?** low confidence: mumbled, a filler, or noise. Check the words.\n';
  md += '- Times are in the source; `pause` is the silence before the phrase.\n';
  for (const src of Object.keys(edit.sources)) {
    const ph = all.filter((p) => p.src === src);
    const local = new Map(ph.map((p) => [p.id, p.n]));
    md += `\n## ${src}: ${edit.sources[src].path} (${tc(edit.sources[src].duration, false)})\n`;
    const words = ph.flatMap(p => p.words);
    for (const [i, p] of ph.entries()) {
      const flags = p.flags.map((f) => flagText(f, (id) => local.get(id) ?? '?'));
      const si = flags.findIndex((f) => f.startsWith('✂'));
      if (si >= 0 && p.snapAt != null) {
        const extra = p.snaps?.length > 1 ? ` (+${p.snaps.length - 1} more)` : '';
        const span = p.attemptFrom != null ? `, attempt likely from #${local.get(p.attemptFrom) ?? p.attemptFrom}` : '';
        flags[si] += ` at ${tc(p.snapAt)}${extra}${span}`;
      }
      if (p.gapSound) {
        const gi = flags.findIndex((f) => f.startsWith('⚠'));
        if (gi >= 0) flags[gi] = `⚠ ${p.gapSound.activeSeconds.toFixed(2)}s speech-level sound in pause (${tc(p.gapSound.from)}–${tc(p.gapSound.to)})`;
      }
      md += `\n**#${p.n}** \`${tc(p.start)}–${tc(p.end)}\`${p.pauseBefore >= 1 ? ` · pause ${p.pauseBefore.toFixed(1)}s` : ''}${flags.length ? ' · ' + flags.join(' · ') : ''}\n${p.text}\n`;
      if (i && reviewablePause(p)) {
        const end = ph[i - 1].end;
        const window = (a, b) => words.filter(w => w.s < b && w.e > a).map(w => w.w).join(' ');
        md += `> Review before #${p.n} (keep by default): ${window(end - 3, end)} ⟨${p.pauseBefore.toFixed(2)}s⟩ ${window(p.start, p.start + 3)}\n`;
      }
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

/**
 * Snaps a time onto the nearest exact project frame inside `[lo, hi]` with the lowest smoothed dB energy.
 * Guarantees audio (`atrim`) and video (`Math.round(t * fps)`) cut on the exact same frame boundary so no
 * 1-frame flash of a dropped word or snap leaks into the export.
 */
export function quietestFrame(db, lo, hi, fps) {
  if (!(fps > 0)) return db ? quietest(db, lo, hi) : (lo + hi) / 2;
  const fLo = Math.ceil(lo * fps - 1e-6), fHi = Math.floor(hi * fps + 1e-6);
  if (fHi < fLo) return round3(Math.round(((lo + hi) / 2) * fps) / fps);
  let bestF = fLo, bestV = Infinity;
  for (let fi = fLo; fi <= fHi; fi++) {
    const t = fi / fps;
    if (!db || !db.length) {
      const midDist = Math.abs(t - (lo + hi) / 2);
      if (midDist < bestV) { bestV = midDist; bestF = fi; }
      continue;
    }
    const ef = Math.max(0, Math.min(db.length - 1, Math.round(t / 0.01)));
    const v = (db[ef - 1] ?? db[ef]) + db[ef] * 2 + (db[ef + 1] ?? db[ef]);
    if (v < bestV) { bestV = v; bestF = fi; }
  }
  return round3(bestF / fps);
}

/**
 * Same-word acoustic onset correlation (adapted from Scarlet's `dialogue-same-word.ts`):
 * When a false start ends with zero pause right before the restarted word (e.g. "time where would | where you would"),
 * correlates the 10 ms dB envelope of the dropped word onset against the kept word onset to find the clean splice
 * point in `droppedWord` instead of slicing into the preceding word. Returns adjusted `{ prevOut, nextIn, r }` or null.
 */
export function sameWordSplice(db, droppedWord, keptWord) {
  if (!db || !droppedWord || !keptWord) return null;
  if (normW(droppedWord.w) !== normW(keptWord.w) || !normW(keptWord.w)) return null;
  const win = Math.max(6, Math.min(24, Math.round((keptWord.e - keptWord.s) / 0.01)));
  const k0 = Math.round(keptWord.s / 0.01), d0 = Math.round(droppedWord.s / 0.01);
  if (k0 < 0 || k0 + win >= db.length || d0 < 0 || d0 + win >= db.length) return null;
  let bestR = -1, bestOff = 0;
  for (let off = -8; off <= 8; off++) {
    const j0 = d0 + off;
    if (j0 < 0 || j0 + win >= db.length) continue;
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let i = 0; i < win; i++) {
      const a = db[k0 + i], b = db[j0 + i];
      sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
    }
    const cov = sab - (sa * sb) / win, va = saa - (sa * sa) / win, vb = sbb - (sb * sb) / win;
    const r = va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0;
    if (r > bestR) { bestR = r; bestOff = off; }
  }
  if (bestR < 0.6) return null;
  const matchedStart = round3((d0 + bestOff) * 0.01);
  return { spliceOut: matchedStart, nextIn: round3(keptWord.s), r: round3(bestR) };
}

/** Clips from the plan. `envelopes[src]` is the dB envelope (for putting cuts in the quietest frame-aligned spot). */
export function planToClips(edit, analyses, envelopes, plan, style) {
  if (style === 'standard') plan = { ...plan, pace: 'standard', punchIns: false };
  const pace = PACES[plan.pace || 'tight'];
  if (!pace) throw new UserError(`cut plan: pace must be ${Object.keys(PACES).join(', ')}`);
  const fps = edit.fps || 0;
  const all = numbered(edit, analyses);
  const drop = expandList(plan.drop, all.length);
  const tighten = new Set(plan.tightenBefore || []);
  for (const n of tighten) {
    const p = all[n - 1];
    if (!Number.isInteger(n) || !p || !reviewablePause(p) || all[n - 2]?.src !== p.src)
      throw new UserError(`cut plan: tightenBefore needs a reviewed 1–2.5s pause before phrase #${n}`);
  }
  for (const k of ['keep', 'remove', 'trim']) for (const n of Object.keys(plan[k] || {})) {
    if (!all.find((p) => p.n === Number(n))) throw new UserError(`cut plan: ${k} names phrase #${n}, which doesn't exist`);
    if (drop.has(Number(n))) throw new UserError(`cut plan: #${n} is in drop and in ${k}; pick one`);
  }
  // Track every word (kept + dropped) per source so we can spot zero-pause same-word restarts around a cut.
  const allWordsBySrc = {};
  for (const p of all) (allWordsBySrc[p.src] ||= []).push(...p.words.map((w) => ({ ...w, n: p.n })));

  // Pieces: runs of surviving words, in order. `seq` numbers every word so we know when two pieces touch.
  const pieces = [];
  let seq = 0;
  for (const p of all) {
    const base = seq; seq += p.words.length;
    if (drop.has(p.n)) continue;
    for (const run of survivingRuns(p, plan)) {
      pieces.push({
        n: p.n, src: p.src, start: run[0].s, end: Math.max(...run.map((w) => w.e)),
        firstWord: run[0], lastWord: run[run.length - 1],
        text: run.map((w) => w.w).join(' '), first: base + run[0].i, last: base + run[run.length - 1].i,
      });
    }
  }
  if (!pieces.length) throw new UserError('cut plan drops everything');
  // Merge pieces that follow each other in the source with only a short pause between (no words skipped).
  const groups = [];
  for (let i = 0; i < pieces.length; i++) {
    const k = pieces[i], g = groups[groups.length - 1], prev = pieces[i - 1];
    const touching = g && prev && prev.src === k.src && k.first === prev.last + 1;
    if (touching && k.start - g.end <= pace.maxPause && !(prev.n !== k.n && tighten.has(k.n))) {
      g.end = Math.max(g.end, k.end); g.lastWord = k.lastWord;
      if (!g.phrases.includes(k.n)) g.phrases.push(k.n);
      g.text += ' ' + k.text; continue;
    }
    groups.push({ src: k.src, start: k.start, end: k.end, firstWord: k.firstWord, lastWord: k.lastWord, phrases: [k.n], text: k.text });
  }
  const clips = groups.map((g, i) => {
    const db = envelopes[g.src];
    const dur = edit.sources[g.src].duration;
    let loA = Math.max(0, g.start - pace.head - 0.05), hiA = Math.max(0, g.start - 0.015);
    let loB = Math.min(dur, g.end + 0.03), hiB = Math.min(dur, g.end + pace.tail + 0.05);
    // Keep cuts from grabbing neighboring dropped words on tight splices.
    const srcWords = allWordsBySrc[g.src] || [];
    const prevDropped = srcWords.findLast((w) => w.e <= g.start + 0.02 && w.s < g.start - 0.01);
    if (prevDropped && prevDropped.e > loA && g.start - prevDropped.e < pace.head + 0.05) {
      loA = Math.max(loA, prevDropped.e);
    }
    const nextDropped = srcWords.find((w) => w.s >= g.end - 0.02 && w.e > g.end + 0.01);
    if (nextDropped && nextDropped.s < hiB && nextDropped.s - g.end < pace.tail + 0.05) {
      hiB = Math.min(hiB, nextDropped.s);
    }
    // Snap boundaries: a snap is never part of the cut.
    for (const x of analyses[g.src]?.snaps || []) {
      if (x.t >= loA - 0.03 && x.t < g.start + 0.15) loA = Math.max(loA, x.t + SNAP_TAIL);
      if (x.t > g.end - 0.1 && x.t <= hiB + 0.03) hiB = Math.min(hiB, x.t - 0.015);
    }
    if (hiA < loA) hiA = loA;
    if (hiB < loB) loB = hiB;
    let a = db ? quietestFrame(db, loA, hiA, fps) : (fps ? round3(Math.round(Math.max(0, g.start - pace.head) * fps) / fps) : Math.max(0, g.start - pace.head));
    let b = db ? quietestFrame(db, loB, hiB, fps) : (fps ? round3(Math.round(Math.min(dur, g.end + pace.tail) * fps) / fps) : Math.min(dur, g.end + pace.tail));
    // Re-enforce snap guard after frame rounding (round outward away from any snap).
    for (const x of analyses[g.src]?.snaps || []) {
      if (x.t >= a - 0.03 && x.t < g.start + 0.15) a = fps ? round3(Math.ceil((x.t + SNAP_TAIL) * fps) / fps) : Math.max(a, x.t + SNAP_TAIL);
      if (x.t > g.end - 0.1 && x.t <= b + 0.03) b = fps ? round3(Math.floor((x.t - 0.015) * fps) / fps) : Math.min(b, x.t - 0.015);
    }
    a = Math.max(0, a); b = Math.min(dur, b);
    if (b - a < 0.1) b = Math.min(dur, fps ? round3(Math.ceil((a + 0.1) * fps) / fps) : a + 0.1);
    return { id: `c${i + 1}`, src: g.src, in: round3(a), out: round3(b), phrases: g.phrases, text: g.text };
  });
  // Acoustic same-word restart refinement: if dropped words between clip[i-1] and clip[i] start with the same
  // word as clip[i] and follow clip[i-1] with zero pause, align clip[i-1].out cleanly via envelope correlation.
  for (let i = 1; i < clips.length; i++) {
    const p = clips[i - 1], c = clips[i];
    if (p.src !== c.src || c.in - p.out < 0.15) continue;
    const db = envelopes[p.src];
    const gPrev = groups[i - 1], gCur = groups[i];
    const srcWords = allWordsBySrc[p.src] || [];
    const firstDropped = srcWords.find((w) => w.s >= gPrev.end - 0.03 && w.s < gCur.start - 0.05);
    if (firstDropped && firstDropped.s - gPrev.end < 0.08) {
      const sp = sameWordSplice(db, firstDropped, gCur.firstWord);
      if (sp && sp.spliceOut > p.in + 0.15 && sp.spliceOut <= firstDropped.e) {
        p.out = fps ? round3(Math.round(sp.spliceOut * fps) / fps) : sp.spliceOut;
        c.in = fps ? round3(Math.round(sp.nextIn * fps) / fps) : sp.nextIn;
      }
    }
  }
  // Neighbours in the same source never overlap.
  for (let i = 1; i < clips.length; i++) {
    const p = clips[i - 1], c = clips[i];
    if (p.src === c.src && c.in < p.out && c.in > p.in) {
      const mid = fps ? round3(Math.round(((p.out + c.in) / 2) * fps) / fps) : round3((p.out + c.in) / 2);
      p.out = mid; c.in = mid;
    }
  }
  if (plan.punchIns && plan.pace !== 'standard') {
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

/**
 * Post-cut acoustic & verbatim join audit (adapted from Scarlet's `clipEdgeSound` / `hearJoin` / `dialogueRepeatAudit`):
 * Inspects every resulting cut join on the output clock for:
 *  - `clippedEdge`: clip `in` or `out` lands inside speaking-level energy (mid-phoneme / mid-word slice)
 *  - `stutterClip`: an isolated clip < 0.75 s surrounded by cuts on both sides
 *  - `doubledPhrase`: a 3+ word run repeated within 12 words on the output clock (both takes accidentally survived)
 */
export function auditCut(edit, clips, analyses, envelopes = {}) {
  const issues = [];
  let outT = 0;
  const outWords = [];
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i], prev = clips[i - 1], next = clips[i + 1];
    const dur = c.out - c.in;
    const a = analyses[c.src], db = envelopes[c.src];
    const thr = a?.thresholdDb ?? -38;
    const edgeLoud = (t) => {
      if (!db || !db.length) return -100;
      const f = Math.max(0, Math.min(db.length - 1, Math.round(t / 0.01)));
      return Math.max(db[Math.max(0, f - 1)] ?? -100, db[f] ?? -100);
    };
    const contiguousPrev = prev && prev.src === c.src && Math.abs(c.in - prev.out) < 0.04;
    const contiguousNext = next && next.src === c.src && Math.abs(next.in - c.out) < 0.04;
    if (db && !contiguousPrev && i > 0) {
      const lvl = edgeLoud(c.in);
      if (lvl > thr + 5) {
        issues.push({ type: 'clippedEdge', side: 'in', clip: c.id, out: round3(outT), src: c.src, t: c.in, db: round3(lvl), message: `${c.id} starts mid-sound at out ${tc(outT)} (${c.src}@${c.in.toFixed(2)}, ${lvl.toFixed(0)} dB vs thr ${thr.toFixed(0)} dB) — first word may be clipped` });
      }
    }
    if (db && !contiguousNext && i < clips.length - 1) {
      const lvl = edgeLoud(c.out);
      if (lvl > thr + 5) {
        issues.push({ type: 'clippedEdge', side: 'out', clip: c.id, out: round3(outT + dur), src: c.src, t: c.out, db: round3(lvl), message: `${c.id} ends mid-sound at out ${tc(outT + dur)} (${c.src}@${c.out.toFixed(2)}, ${lvl.toFixed(0)} dB vs thr ${thr.toFixed(0)} dB) — last word may be clipped` });
      }
    }
    if (dur < 0.75 && !contiguousPrev && !contiguousNext && clips.length > 1) {
      issues.push({ type: 'stutterClip', clip: c.id, out: round3(outT), dur: round3(dur), text: c.text || '', message: `${c.id} at out ${tc(outT)} is only ${dur.toFixed(2)}s ("${(c.text || '').slice(0, 40)}") between two cuts — check if it's a stutter/fragment` });
    }
    for (const p of a?.phrases || []) {
      for (const w of p.words || []) {
        const m = (w.s + w.e) / 2;
        if (m >= c.in && m <= c.out) outWords.push({ w: w.w, n: normW(w.w), out: round3(outT + (w.s - c.in)), clip: c.id });
      }
    }
    outT += dur;
  }
  // Scan output words for surviving 3-word repeats within 12 words (retakes left in).
  const reported = new Set();
  for (let i = 0; i + 2 < outWords.length; i++) {
    if (!outWords[i].n || !outWords[i + 1].n || !outWords[i + 2].n) continue;
    const g = `${outWords[i].n} ${outWords[i + 1].n} ${outWords[i + 2].n}`;
    for (let j = i + 3; j + 2 < outWords.length && j <= i + 14; j++) {
      if (`${outWords[j].n} ${outWords[j + 1].n} ${outWords[j + 2].n}` === g) {
        const key = `${outWords[i].clip}:${g}`;
        if (!reported.has(key)) {
          reported.add(key);
          issues.push({ type: 'doubledPhrase', clip: outWords[i].clip, out: outWords[i].out, text: `${outWords[i].w} ${outWords[i + 1].w} ${outWords[i + 2].w}`, message: `repeated phrase "${outWords[i].w} ${outWords[i + 1].w} ${outWords[i + 2].w}" at out ${tc(outWords[i].out)} and ${tc(outWords[j].out)} — possible retake left in` });
        }
        break;
      }
    }
  }
  return issues;
}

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
