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

test('saveEdit refuses to save a timeline edit that introduces a 1-2 frame A-roll flash', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-sliver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const P = { timeline: path.join(dir, 'edit.json') };
  const base = trackEdit({
    version: 1, rev: 0, fps: 30, width: 1920, height: 1080,
    sources: { A1: { path: 'a.mov', duration: 60 } },
    clips: [{ id: 'c1', src: 'A1', in: 0, out: 30 }],
    overlays: [{ id: 'b1', kind: 'broll', layer: 'full', file: 'b1.mov', label: 'b1', at: { src: 'A1', t: 5 }, dur: 3 }],
    zooms: [],
  }, null);
  saveEdit(P, base);

  // Adding b2 with a 2-frame gap (0.067s) must be refused by saveEdit
  base.overlays.push({ id: 'b2', kind: 'broll', layer: 'full', file: 'b2.mov', label: 'b2', at: { src: 'A1', t: 8.067 }, dur: 3 });
  assert.throws(() => saveEdit(P, base), /A-roll flash/);

  // Closing the gap onto b1.end (8.0) succeeds
  base.overlays[1].at.t = 8.0;
  saveEdit(P, base);
  assert.equal(JSON.parse(fs.readFileSync(P.timeline, 'utf8')).overlays.length, 2);
});
