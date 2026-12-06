// Edit/job.json: what the editing agent is doing, for the app to show. The app writes it when it starts the
// agent (state "running") and finalizes it when the agent exits; the agent reports progress with
// `cdedit status --phase <id> --message "..."`.
import fs from 'node:fs';
import { readJSON, writeJSON, UserError } from './util.mjs';

export const PHASES = [
  ['prepare', 'Reading the takes'],
  ['transcribe', 'Transcribing'],
  ['cut', 'Cutting pauses and bad takes'],
  ['plan', 'Planning the edit'],
  ['graphics', 'Making graphics'],
  ['broll', 'Placing B-roll'],
  ['screens', 'Recording screens'],
  ['look', 'Color and sound'],
  ['review', 'Checking the result'],
  ['finish', 'Making previews'],
];
const IDS = PHASES.map(([id]) => id);

export function newJob({ id, brief, sessionId, pid } = {}) {
  const now = new Date().toISOString();
  return {
    id: id || `job-${Date.now()}`, state: 'running', startedAt: now, updatedAt: now, sessionId: sessionId || null, pid: pid || null, brief: brief || null,
    phase: 'prepare', message: 'Starting', progress: null,
    phases: PHASES.map(([pid2, label]) => ({ id: pid2, label, state: pid2 === 'prepare' ? 'active' : 'pending' })),
    log: [],
  };
}

export function readJob(file) { return fs.existsSync(file) ? readJSON(file, null) : null; }

/** Moves the job to `phase` (earlier phases done, skipped ones marked), sets the message, appends to the log. */
export function update(file, { phase, message, progress, skip = [] } = {}) {
  const job = readJob(file) || newJob();
  if (phase && !IDS.includes(phase)) throw new UserError(`phase must be one of: ${IDS.join(', ')}`);
  for (const s of skip) {
    if (!IDS.includes(s)) throw new UserError(`can't skip "${s}": phases are ${IDS.join(', ')}`);
    const p = job.phases.find((x) => x.id === s);
    if (p && p.state !== 'done') p.state = 'skipped';
  }
  if (phase) {
    const idx = IDS.indexOf(phase);
    job.phases.forEach((p, i) => {
      if (i < idx && p.state !== 'skipped') p.state = 'done';
      if (i === idx) p.state = 'active';
      if (i > idx && p.state === 'active') p.state = 'pending';
    });
    job.phase = phase;
  }
  if (message != null) job.message = String(message).slice(0, 300);
  job.progress = progress == null ? null : Math.max(0, Math.min(1, Number(progress)));
  job.updatedAt = new Date().toISOString();
  if (message) job.log = [...(job.log || []), { t: job.updatedAt, phase: job.phase, message: job.message }].slice(-300);
  writeJSON(file, job);
  return job;
}

export function finishJob(file, { summary } = {}) {
  const job = readJob(file) || newJob();
  job.phases.forEach((p) => { if (p.state === 'active' || p.state === 'pending') p.state = p.state === 'active' ? 'done' : p.state; });
  job.phase = 'finish';
  job.phases.find((p) => p.id === 'finish').state = 'done';
  if (summary) job.summary = summary;
  job.message = 'Ready to review';
  job.updatedAt = new Date().toISOString();
  job.ready = true;
  writeJSON(file, job);
  return job;
}
