// The quick-change protocol's guarantees, through the CLI the agent uses: a new zoom never takes over an existing
// one's id, moving needs --move, `at` describes a moment in one call, and a file on a drive that isn't connected
// doesn't block handing the edit back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CDEDIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/cdedit.mjs');

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-quick-'));
  fs.mkdirSync(path.join(dir, 'Edit'));
  fs.writeFileSync(path.join(dir, 'take.mov'), '');
  const edit = {
    version: 1, rev: 1, title: 't', width: 1920, height: 1080, fps: 30,
    sources: { A1: { path: 'take.mov', duration: 100 } },
    clips: [{ id: 'c1', src: 'A1', in: 0, out: 50 }],
    zooms: [{ id: 'z1', at: { src: 'A1', t: 10 }, dur: 2, to: 1.15 }],
    overlays: [{ id: 'b1', kind: 'broll', layer: 'full', label: 'desk', file: '/Volumes/NoSuchDrive-cdedit-test/x.mov', at: { src: 'A1', t: 20 }, dur: 3 }],
  };
  fs.writeFileSync(path.join(dir, 'Edit/edit.json'), JSON.stringify(edit));
  return dir;
}
const run = (dir, ...args) => spawnSync(process.execPath, [CDEDIT, ...args, '--project', dir], { encoding: 'utf8' });
const zooms = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'Edit/edit.json'), 'utf8')).zooms;

test('a taken id is never silently moved; no id picks a free one; --move moves on purpose', () => {
  const dir = project();
  const r1 = run(dir, 'zoom', 'z1', '--at', 'A1@30', '--dur', '2');
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /z1 already exists.*--move/s);
  assert.equal(zooms(dir).find((z) => z.id === 'z1').at.t, 10);

  const r2 = run(dir, 'zoom', '--at', 'A1@30', '--dur', '2');
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(zooms(dir).map((z) => z.id).sort(), ['z1', 'z2']);
  assert.equal(zooms(dir).find((z) => z.id === 'z1').at.t, 10);

  const r3 = run(dir, 'zoom', 'z1', '--at', 'A1@40', '--dur', '2', '--move');
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(zooms(dir).find((z) => z.id === 'z1').at.t, 40);
});

test('`at` tells what is at a moment, including when the A-roll is covered', () => {
  const dir = project();
  const r = run(dir, 'at', '0:21');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /A1@21/);
  assert.match(r.stdout, /covered here by b1/);
});

test('a file on a drive that is not connected is a warning, not an error', () => {
  const dir = project();
  const r = run(dir, 'check');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /drive that isn't connected.*b1/);
});

test('place --speed auto sets 0.5x on a 60fps B-roll clip on a 30fps timeline', () => {
  const dir = project();
  const clip60 = path.join(dir, 'clip60.mp4');
  const gen = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=60:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip60]);
  assert.equal(gen.status, 0);
  const r = run(dir, 'place', 'slow1', '--file', clip60, '--kind', 'broll', '--at', 'A1@5', '--dur', '3', '--speed', 'auto');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /0\.5×/);
  const edit = JSON.parse(fs.readFileSync(path.join(dir, 'Edit/edit.json'), 'utf8'));
  const ov = edit.overlays.find((o) => o.id === 'slow1');
  assert.equal(ov.speed, 0.5);
  const tl = run(dir, 'timeline');
  assert.match(tl.stdout, /@0\.5×/);
});
