#!/usr/bin/env node
// The A-roll cut benchmark: runs the editing agent's cut phase on projects that have a reference (a finished manual
// edit of the same takes, matched with `cdedit eval reference <file>`), and scores each cut plan against it.
//
//   node editor/bench/cutbench.mjs <project> [<project> ...] [--runs 1] [--model opus] [--score-only] [--label name]
//
// Each project needs Edit/eval/reference.json and Edit/cuts.md (`cdedit analyze`). Plans are kept per run in
// Edit/eval/runs/<label>-<n>.json, scores in Edit/eval/runs/<label>-<n>.md; a summary table is printed.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CDEDIT = path.join(ROOT, 'bin/cdedit.mjs');
const SKILL = path.join(ROOT, '../agents/content-desk-edit/SKILL.md');

const args = process.argv.slice(2);
const flag = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : d; };
const VALUED = new Set(['--runs', '--model', '--label']);
const projects = args.filter((a, i) => !a.startsWith('--') && !VALUED.has(args[i - 1])).map((p) => path.resolve(p));
const runs = Number(flag('runs', 1)), model = flag('model', 'opus'), label = flag('label', 'run'), scoreOnly = !!flag('score-only', false);

const PROMPT = `This is a benchmark of the A-roll cut only. Edit/brief.md is what the person asked for. Follow your
content-desk-edit instructions for steps 1 to 3 only (prepare: \`cdedit brief\`, read Video.md if there is one;
transcribe: \`cdedit analyze\`; cut: read all of Edit/cuts.md, write Edit/cut-plan.json, \`cdedit cut apply --force\`,
\`cdedit script\` to read it back and fix the plan). Skip \`cdedit init\`, \`cdedit assets\` and \`cdedit status\`.
Then stop: no plan, graphics, B-roll, screens, look, review or finish.`;

const BRIEF = `# Edit brief

Style: **standard** (Tight cuts, a zoom now and then, graphics and B-roll where they help.)

- Zooms: yes
- Graphics, titles and lower thirds: yes
- B-roll: yes
- Screen recordings: yes
`;

function sh(cmd, argv, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, argv, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

// The agent calls `cdedit`: a shim on its PATH, like the app's.
const SHIM = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'cdbench-'));
process.on('exit', () => fs.rmSync(SHIM, { recursive: true, force: true }));
fs.writeFileSync(path.join(SHIM, 'cdedit'), `#!/bin/sh\nexec node "${CDEDIT}" "$@"\n`, { mode: 0o755 });

async function runAgent(proj, n) {
  const E = path.join(proj, 'Edit');
  if (!fs.existsSync(path.join(E, 'brief.md'))) fs.writeFileSync(path.join(E, 'brief.md'), BRIEF);
  fs.rmSync(path.join(E, 'cut-plan.json'), { force: true });
  const t0 = Date.now();
  const scratch = fs.mkdtempSync(path.join(SHIM, 'job-'));
  const r = await sh('claude', ['-p', PROMPT, '--output-format', 'json', '--permission-mode', 'bypassPermissions', '--append-system-prompt-file', SKILL, '--add-dir', ROOT, '--model', model], {
    cwd: proj, env: { ...process.env, CDEDIT_AGENT: 'claude', CDEDIT_WORK: scratch, TMPDIR: scratch, PATH: `${SHIM}:${process.env.PATH}` },
  }).finally(() => fs.rmSync(scratch, { recursive: true, force: true }));
  let cost = null, turns = null;
  try { const j = JSON.parse(r.out); cost = j.total_cost_usd; turns = j.num_turns; } catch {}
  const plan = path.join(E, 'cut-plan.json');
  if (!fs.existsSync(plan)) throw new Error(`${proj}: the agent wrote no cut plan (exit ${r.code}): ${r.err.slice(-400)} ${r.out.slice(-400)}`);
  const keep = path.join(E, 'eval', 'runs', `${label}-${n}.json`);
  fs.mkdirSync(path.dirname(keep), { recursive: true });
  fs.copyFileSync(plan, keep);
  return { plan: keep, seconds: Math.round((Date.now() - t0) / 1000), cost, turns };
}

async function score(proj, plan) {
  const r = await sh('node', [CDEDIT, 'eval', 'score', '--plan', plan, '--project', proj, '--json']);
  if (r.code) throw new Error(`${proj}: score failed: ${r.err}`);
  const s = JSON.parse(r.out);
  fs.copyFileSync(path.join(proj, 'Edit/eval/score.md'), plan.replace(/\.json$/, '.md'));
  return s;
}

// Projects run in parallel; the runs of one project one after another (they share its Edit folder).
const name = (proj) => path.basename(path.dirname(proj)) === 'bench' ? path.basename(proj) : `${path.basename(path.dirname(proj))}/${path.basename(proj)}`;
const jobs = projects.map(async (proj) => {
  const rs = [];
  for (let n = 1; n <= runs; n++) {
    try {
      let info = { plan: path.join(proj, 'Edit/eval/runs', `${label}-${n}.json`) };
      if (!scoreOnly) info = await runAgent(proj, n);
      rs.push({ name: name(proj), n, ...info, ...(await score(proj, info.plan)) });
    } catch (e) { rs.push({ name: name(proj), n, error: e.message }); }
  }
  return rs;
});
const results = (await Promise.all(jobs)).flat();
const pct = (x) => `${(x * 100).toFixed(1)}%`.padStart(6);
console.log(`\n${'project'.padEnd(18)} run  score   precision  recall   extra(3+)  missing(3+)  edges  time   cost`);
for (const r of results) {
  if (r.error) { console.log(`${r.name.padEnd(18)} ${r.n}    ERROR ${r.error}`); continue; }
  const edges = r.audit ? `${r.audit.clippedEdges}/${r.audit.stutterClips}/${r.audit.doubledPhrases}` : '-';
  console.log(`${r.name.padEnd(18)} ${String(r.n).padEnd(4)} ${r.compositeScore != null ? pct(r.compositeScore) : '   -  '}  ${pct(r.precision)}    ${pct(r.recall)}  ${String(r.keptExtraWords).padStart(4)} (${r.keptExtraRuns})  ${String(r.cutMissingWords).padStart(5)} (${r.cutMissingRuns})  ${edges.padStart(5)}  ${r.seconds ?? '-'}s  ${r.cost != null ? '$' + r.cost.toFixed(2) : '-'}`);
}
const ok = results.filter((r) => !r.error);
if (ok.length > 1) {
  const sum = (k) => ok.reduce((a, r) => a + r[k], 0);
  const P = sum('both') / sum('oursKept'), R = sum('both') / sum('refKept');
  const f1 = P + R > 0 ? (2 * P * R) / (P + R) : 0;
  const watch = Math.max(0, 1 - sum('keptExtraWords') / Math.max(20, sum('refKept')) - sum('keptExtraRuns') * 0.015);
  const comp = Math.sqrt(Math.max(0, f1 * watch));
  console.log(`${'ALL (word-pooled)'.padEnd(18)}      ${pct(comp)}  ${pct(P)}    ${pct(R)}  ${String(sum('keptExtraWords')).padStart(4)} (${sum('keptExtraRuns')})  ${String(sum('cutMissingWords')).padStart(5)} (${sum('cutMissingRuns')})`);
}
fs.writeFileSync(path.join(process.cwd(), `cutbench-${label}.json`), JSON.stringify(results, null, 2));
