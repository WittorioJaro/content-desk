// Sources are named A1, A2… in the order of their takes, and what is known about each (transcript, analysis) is
// cached under that name. A new edit names them again, and takes can move between videos, so A1 may now be another
// recording: its old transcript must not be read as the new one's.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON } from './util.mjs';

const file = (P) => path.join(P.edit, 'sources.json');

/** Which take each name last stood for: written by `init`, else read from the newest archived timeline. */
function known(P) {
  const own = readJSON(file(P), null);
  if (own) return own;
  const dir = path.join(P.edit, 'history');
  const last = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^edit-.*\.json$/.test(n)).sort().at(-1) : null;
  const sources = last ? readJSON(path.join(dir, last), {}).sources || {} : {};
  return Object.fromEntries(Object.entries(sources).map(([id, s]) => [id, s.path]));
}

/** Drops cached results of names that now stand for another take. Returns those names. */
export function claimSourceIds(P, sources) {
  const before = known(P), changed = [];
  for (const [id, s] of Object.entries(sources)) {
    if (!before[id] || before[id] === s.path) continue;
    changed.push(id);
    fs.rmSync(path.join(P.transcripts, `${id}.json`), { force: true });
    for (const n of fs.existsSync(P.analysis) ? fs.readdirSync(P.analysis) : []) {
      if (n.startsWith(`${id}.`) || n.startsWith(`sync-${id}-`)) fs.rmSync(path.join(P.analysis, n), { force: true });
    }
  }
  writeJSON(file(P), Object.fromEntries(Object.entries(sources).map(([id, s]) => [id, s.path])));
  return changed;
}
