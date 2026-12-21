import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { destination } from '../lib/archive.mjs';

const script = fileURLToPath(new URL('../native/archive.py', import.meta.url));
function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-archive-'));
  t.after(() => fs.rmSync(temp, {recursive:true, force:true}));
  const project = path.join(temp, 'Take one');
  const dest = path.join(temp, 'Archive with spaces');
  fs.mkdirSync(dest);
  for (const name of ['Edit/edit.json', 'Edit/work/render/audio.wav', 'Edit/graphics/scene.js', 'Recordings/phone.mov', 'Exports/final.mp4', 'Article.md']) {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, 'data ' + name);
  }
  return {project, dest};
}

test('archive destinations allow mounted paths and SSH aliases, never SSH arguments', () => {
  for (const s of ['homeserver:~/backups', 'user@nas.local:/video library', '/Volumes/Family/Video']) assert.equal(destination(s), s);
  for (const s of ['-oProxyCommand=x:/tmp', 'host;echo:/tmp', 'foo', 'me:relative', '']) assert.throws(() => destination(s));
});

test('verified snapshot keeps originals and excludes scratch, retry never overwrites', t => {
  const {project, dest} = fixture(t);
  const output = execFileSync('python3', [script, project, dest], {encoding:'utf8'});
  const result = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(result.count, 5);
  const checks = JSON.parse(fs.readFileSync(path.join(result.path, 'SHA256.json')));
  for (const [name, hash] of Object.entries(checks)) {
    const actual = fs.readFileSync(path.join(result.path, 'Project', name));
    assert.deepEqual(actual, fs.readFileSync(path.join(project,name)));
    assert.equal(hash, createHash('sha256').update(actual).digest('hex'));
  }
  assert.equal(fs.existsSync(path.join(result.path, 'Project/Edit/work')), false);
  assert.notEqual(spawnSync('python3', [script, project, dest]).status, 0);
  assert.equal(fs.readdirSync(dest).length, 1);
});

test('interrupted receiver drops partial files, source links and nested destinations are refused', t => {
  const {project, dest} = fixture(t);
  const input = JSON.stringify({directory:dest, name:'Example', files:{'take.mov':[128,0]}}) + '\npartial';
  const aborted = spawnSync('python3', [script, 'receive'], {input});
  assert.notEqual(aborted.status, 0);
  assert.notEqual(spawnSync('python3', [script, project, path.join(project,'Edit')]).status, 0);
  fs.symlinkSync(dest, path.join(project,'external'));
  assert.notEqual(spawnSync('python3', [script, project, dest]).status, 0);
  assert.deepEqual(fs.readdirSync(dest), []);
});
