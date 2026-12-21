import fs from 'node:fs';
import { readJSON, writeJSON, UserError } from './util.mjs';
import { slivers } from '../../app/ui/shared/timeline.mjs';

// Timeline mutators can increment rev locally. Compare against what was actually loaded.
const bases = new WeakMap();
export function trackEdit(edit, original = edit) {
  bases.set(edit, JSON.stringify(original));
  return edit;
}

const sliverKey = (x) => `${x.id}:${x.edge}:${x.kind || ''}:${x.other || ''}:${x.to}`;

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
    if (edit?.clips?.length && edit?.overlays?.length) {
      const prevKeys = new Set((current?.clips?.length && current?.overlays?.length ? slivers(current) : []).map(sliverKey));
      const fresh = slivers(edit).filter((x) => !prevKeys.has(sliverKey(x)));
      if (fresh.length) {
        const desc = fresh.map((x) => (x.kind === 'transition'
          ? `${x.id} → ${x.other} exposes ${x.gap.toFixed(2)} s of A-roll during transition (overlap onto out ${x.to.toFixed(2)})`
          : x.other
            ? `${x.id} → ${x.other} leaves a ${x.gap.toFixed(2)} s A-roll flash (close onto out ${x.to.toFixed(2)})`
            : `${x.id} ${x.edge} leaves a ${x.gap.toFixed(2)} s A-roll flash near cut at out ${x.to.toFixed(2)}`));
        throw new UserError('Refused to save timeline with a brief A-roll flash:\n- ' + desc.join('\n- '));
      }
    }
    const next = { ...edit, rev: Math.max(edit.rev || 0, current?.rev || 0) + 1, updatedAt: new Date().toISOString() };
    writeJSON(P.timeline, next);
    Object.assign(edit, next);
    trackEdit(edit);
  } finally { fs.closeSync(fd); }
}
