// Scoring an A-roll cut against a reference (what a finished manual edit kept, from refalign.mjs), word by word
// on the source transcript. Two kinds of mistakes, and they're not equal:
//   - kept, but the reference cut it   (a bad take, false start or snap left in: the worst kind)
//   - cut, but the reference kept it   (a good take left out)
import { round3 } from './util.mjs';

/** Joins reference segments that continue each other in the same source (a cut shorter than `tol` is no cut). */
export function mergeRanges(segs, tol = 0.12) {
  const xs = segs.map((s) => ({ src: s.src, in: s.in, out: s.out })).sort((a, b) => (a.src < b.src ? -1 : a.src > b.src ? 1 : a.in - b.in));
  const out = [];
  for (const s of xs) {
    const p = out[out.length - 1];
    if (p && p.src === s.src && s.in <= p.out + tol) { p.out = Math.max(p.out, s.out); continue; }
    out.push({ ...s });
  }
  return out;
}

/** Share of [s, e] that lies inside the ranges of `src`. */
function inside(ranges, src, s, e) {
  const d = Math.max(1e-3, e - s);
  let cov = 0;
  for (const r of ranges) if (r.src === src) cov += Math.max(0, Math.min(e, r.out) - Math.max(s, r.in));
  return cov / d;
}

/**
 * Word-level comparison. `words` is [{ src, w, s, e, n? (phrase number) }] in source order; `ref` and `ours` are
 * kept ranges [{ src, in, out }]. A word counts as kept when at least half of it plays.
 */
export function scoreCut(words, ref, ours, { scope } = {}) {
  const rows = words.map((w) => ({ ...w, ref: inside(ref, w.src, w.s, w.e) >= 0.5, ours: inside(ours, w.src, w.s, w.e) >= 0.5 }));
  // Only judge the part of the sources the reference could speak for (from its first to last kept word, per source).
  const span = {};
  for (const r of rows) if (r.ref) { const x = span[r.src] || (span[r.src] = { a: r.s, b: r.e }); x.a = Math.min(x.a, r.s); x.b = Math.max(x.b, r.e); }
  const judged = rows.filter((r) => scope === 'all' || (span[r.src] && r.e >= span[r.src].a - 30 && r.s <= span[r.src].b + 30));
  let both = 0, refN = 0, oursN = 0;
  for (const r of judged) { if (r.ref) refN++; if (r.ours) oursN++; if (r.ref && r.ours) both++; }
  const runs = [];
  let cur = null;
  for (const r of judged) {
    const type = r.ours && !r.ref ? 'kept-extra' : r.ref && !r.ours ? 'cut-missing' : null;
    if (!type) { cur = null; continue; }
    if (cur && cur.type === type && cur.src === r.src) { cur.words.push(r); continue; }
    cur = { type, src: r.src, words: [r] };
    runs.push(cur);
  }
  const R = runs.map((x) => ({
    type: x.type, src: x.src, from: round3(x.words[0].s), to: round3(x.words[x.words.length - 1].e), count: x.words.length,
    phrases: [...new Set(x.words.map((w) => w.n).filter((n) => n != null))], text: x.words.map((w) => w.w).join(' '),
  }));
  const big = (t) => R.filter((x) => x.type === t && x.count >= 3);
  const precision = round3(both / Math.max(1, oursN));
  const recall = round3(both / Math.max(1, refN));
  // Edited-scale watchability/editorial score (Scarlet's evals/DIALOGUE.md):
  // Geometric mean of editorial match (F1 on kept words) and watchability (penalizes 3+ word kept-extra runs
  // and acoustic defects on the scale of the finished cut, not raw footage length).
  const keptExtraRuns = big('kept-extra').length;
  const cutMissingRuns = big('cut-missing').length;
  const editorialMatch = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const watchability = Math.max(0, 1 - (oursN - both) / Math.max(20, refN) - keptExtraRuns * 0.015);
  const compositeScore = round3(Math.sqrt(Math.max(0, editorialMatch * watchability)));
  return {
    words: judged.length, refKept: refN, oursKept: oursN, both,
    precision, recall, editorialMatch: round3(editorialMatch), watchability: round3(watchability), compositeScore,
    keptExtraWords: oursN - both, cutMissingWords: refN - both,
    keptExtraRuns, cutMissingRuns,
    runs: R,
  };
}

export function scoreMarkdown(title, s) {
  const pct = (x) => `${Math.round(x * 1000) / 10}%`;
  let md = `# Cut vs reference: ${title}\n\n`;
  md += `Words judged: ${s.words}. Reference kept ${s.refKept}, this cut kept ${s.oursKept}, both ${s.both}.\n\n`;
  if (s.compositeScore != null) {
    md += `- **Composite Score** (edited-scale Geometric Mean of Watchability × Match): **${pct(s.compositeScore)}** (watchability ${pct(s.watchability)}, match ${pct(s.editorialMatch)})\n`;
  }
  md += `- **Precision** (of what this cut keeps, the reference kept too): ${pct(s.precision)}, ${s.keptExtraWords} words kept that the reference cut (${s.keptExtraRuns} runs of 3+ words)\n`;
  md += `- **Recall** (of what the reference kept, this cut keeps too): ${pct(s.recall)}, ${s.cutMissingWords} words cut that the reference kept (${s.cutMissingRuns} runs of 3+ words)\n\n`;
  if (s.audit) {
    md += `- **Acoustic audit**: ${s.audit.clippedEdges} clipped edges, ${s.audit.stutterClips} stutter clips, ${s.audit.doubledPhrases} surviving doubled phrases\n\n`;
  }
  for (const [t, h] of [['kept-extra', 'Kept here, cut in the reference (bad takes left in?)'], ['cut-missing', 'Cut here, kept in the reference (good takes left out?)']]) {
    const xs = s.runs.filter((r) => r.type === t);
    md += `## ${h}\n\n`;
    if (!xs.length) { md += 'None.\n\n'; continue; }
    for (const r of xs) md += `- \`${r.src}@${r.from.toFixed(2)}–${r.to.toFixed(2)}\`${r.phrases.length ? ` #${r.phrases.join(',#')}` : ''} (${r.count}w): ${r.text}\n`;
    md += '\n';
  }
  return md;
}
