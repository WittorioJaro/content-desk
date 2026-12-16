import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackEdit, saveEdit } from '../lib/timeline-store.mjs';

test('a late command cannot overwrite newer edits or resurrect an archived timeline', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const P = {timeline:path.join(dir, 'edit.json')};
  const first = trackEdit({rev:0, clips:[]}, null);
  saveEdit(P, first);
  const stale = trackEdit(structuredClone(first));
  first.clips.push({in:1,out:3});
  saveEdit(P, first);
  stale.rev++;
  assert.throws(() => saveEdit(P, stale), /changed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(P.timeline)), first);
  fs.renameSync(P.timeline, P.timeline + '.archived');
  assert.throws(() => saveEdit(P, first), /changed/);
  assert.equal(fs.existsSync(P.timeline), false);
});
