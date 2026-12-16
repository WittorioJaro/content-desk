import fs from 'node:fs';
import { readJSON, writeJSON, UserError } from './util.mjs';

// Timeline mutators can increment rev locally. Compare against what was actually loaded.
const bases = new WeakMap();
export function trackEdit(edit, original = edit) {
  bases.set(edit, JSON.stringify(original));
  return edit;
}

export function saveEdit(P, edit) {
  // Darwin O_EXLOCK uses the same advisory lock as Rust File::lock. Lock a stable
  // sibling because writeJSON replaces the timeline inode. Closing releases it even on exit.
  const exclusive = process.platform === 'darwin' ? 0x20 : 0;
  const fd = fs.openSync(P.timeline + '.lock', fs.constants.O_CREAT | fs.constants.O_RDWR | exclusive, 0o600);
  try {
    const current = fs.existsSync(P.timeline) ? readJSON(P.timeline) : null;
    if (JSON.stringify(current) !== bases.get(edit)) {
      throw new UserError('Timeline changed during this command. Reload and retry. No edits were overwritten.');
    }
    const next = { ...edit, rev: Math.max(edit.rev || 0, current?.rev || 0) + 1, updatedAt: new Date().toISOString() };
    writeJSON(P.timeline, next);
    Object.assign(edit, next);
    trackEdit(edit);
  } finally { fs.closeSync(fd); }
}
