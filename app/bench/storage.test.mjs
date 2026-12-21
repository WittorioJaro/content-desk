import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

test('bench refuses an occupied destination and excludes work and original media', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'fixture');
  const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('setup-playback.mjs', import.meta.url)), root, out]);
  for (const file of ['Edit/edit.json', 'Edit/work/render-a/chunk.mp4', 'Recordings/TAKE_x/TAKE_x.mov']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive:true});
    fs.writeFileSync(path.join(root, file), '{}');
  }
  assert.equal(run().status, 0);
  assert.notEqual(run().status, 0, 'never overwrite a fixture or arbitrary user directory');
  const project = path.join(out, 'projects/Test Project');
  assert.equal(fs.statSync(path.join(project, 'Recordings/TAKE_x/TAKE_x.mov')).size, 0);
  assert.equal(fs.existsSync(path.join(project, 'Edit/work')), false);
});

test('agent cannot export finals, long drafts or drafts outside scratch', () => {
  const cli = new URL('../../editor/bin/cdedit.mjs', import.meta.url);
  for (const args of [[], ['--draft'], ['--draft','--to','31'], ['--draft','--to','2','--out','copy.mp4']]) {
    const run = spawnSync(process.execPath, [fileURLToPath(cli), 'render', ...args], {
      env: { ...process.env, CDEDIT_AGENT: 'test', CDEDIT_WORK: os.tmpdir() }, encoding: 'utf8',
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Agent review is limited/);
  }
});
