import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { destination, recoverOffload } from '../lib/archive.mjs';

const script = fileURLToPath(new URL('../native/archive.py', import.meta.url));
const last = out => JSON.parse(out.trim().split('\n').at(-1));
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
  for (const s of ['my-server:~/backups', 'user@nas.local:/video library', '/Volumes/Family/Video']) assert.equal(destination(s), s);
  for (const s of ['-oProxyCommand=x:/tmp', 'host;echo:/tmp', 'foo', 'me:relative', '']) assert.throws(() => destination(s));
});

test('verified snapshot keeps originals and excludes scratch, an unchanged retry adopts the same snapshot', t => {
  const {project, dest} = fixture(t);
  const output = execFileSync('python3', [script, 'send', project, dest], {encoding:'utf8'});
  const result = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(result.count, 5);
  const checks = JSON.parse(fs.readFileSync(path.join(result.path, 'SHA256.json')));
  for (const [name, hash] of Object.entries(checks)) {
    const actual = fs.readFileSync(path.join(result.path, 'Project', name));
    assert.deepEqual(actual, fs.readFileSync(path.join(project,name)));
    assert.equal(hash, createHash('sha256').update(actual).digest('hex'));
  }
  assert.equal(fs.existsSync(path.join(result.path, 'Project/Edit/work')), false);
  const again = last(execFileSync('python3', [script, 'send', project, dest], {encoding:'utf8'}));
  assert.equal(again.existing, true);
  assert.equal(again.path, result.path);
  assert.equal(fs.readdirSync(dest).length, 1);
});

test('interrupted receiver drops partial files, source links and nested destinations are refused', t => {
  const {project, dest} = fixture(t);
  const input = JSON.stringify({directory:dest, name:'Example', files:{'take.mov':[128,0]}}) + '\npartial';
  const aborted = spawnSync('python3', [script, 'receive'], {input});
  assert.notEqual(aborted.status, 0);
  assert.notEqual(spawnSync('python3', [script, 'send', project, path.join(project,'Edit')]).status, 0);
  fs.symlinkSync(dest, path.join(project,'external'));
  assert.notEqual(spawnSync('python3', [script, 'send', project, dest]).status, 0);
  assert.deepEqual(fs.readdirSync(dest), []);
});

const py = (...args) => spawnSync('python3', [script, ...args], {encoding:'utf8'});
// The real Trash is the user's. Tests swap in a fake osascript that moves into the fixture instead.
function withTrash(t, fail = false) {
  const {project, dest} = fixture(t);
  const bin = path.join(path.dirname(project), 'trash.py');
  const trash = path.join(path.dirname(project), 'Trash');
  fs.mkdirSync(trash);
  fs.writeFileSync(bin, `
import sys, types, runpy, subprocess, shutil, pathlib
real = subprocess.run
def run(cmd, **kw):
    if cmd[0] != '/usr/bin/osascript': return real(cmd, **kw)
    if ${fail ? 'True' : 'False'}: return types.SimpleNamespace(returncode=1, stdout='', stderr='no trash here')
    shutil.move(cmd[-1], ${JSON.stringify(trash)})
    return types.SimpleNamespace(returncode=0, stdout='', stderr='')
subprocess.run = run
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
`);
  const offload = snapshot => spawnSync('python3', [bin, script, 'offload', project, dest, snapshot], {encoding:'utf8'});
  fs.mkdirSync(path.join(project, 'Publish'));
  fs.writeFileSync(path.join(project, 'Publish/thumb.png'), 'thumb');
  return {project, dest, trash, offload, snapshot: last(py('send', project, dest).stdout).path};
}
const tree = root => fs.readdirSync(root, {recursive:true}).filter(f => fs.statSync(path.join(root,f)).isFile()).sort();

test('offload moves verified media to the Trash, keeps drafts and thumbnails, and restore brings it back', t => {
  const {project, dest, trash, offload, snapshot} = withTrash(t);
  const before = tree(project).filter(f => !f.startsWith('Edit/work'));
  const run = offload(snapshot);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(last(run.stdout).freed > 0);
  assert.deepEqual(tree(project), ['Article.md', 'Publish/thumb.png']);
  assert.deepEqual(fs.readdirSync(project).filter(f => f.startsWith('.desk')), []);
  assert.equal(fs.readdirSync(trash).length, 1);
  fs.writeFileSync(path.join(project, 'Article.md'), 'edited since');
  const back = py('restore', project, dest, snapshot);
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual(last(back.stdout), {restored: 4, kept: 2});
  assert.deepEqual(tree(project), before);
  assert.equal(fs.readFileSync(path.join(project, 'Article.md'), 'utf8'), 'edited since');
  assert.equal(fs.readFileSync(path.join(project, 'Recordings/phone.mov'), 'utf8'), 'data Recordings/phone.mov');
});

test('offload refuses and changes nothing when anything differs from the archive', t => {
  const {project, trash, offload, snapshot} = withTrash(t);
  const cases = [
    () => { fs.writeFileSync(path.join(project, 'Recordings/new.mov'), 'recorded later'); return () => fs.rmSync(path.join(project, 'Recordings/new.mov')); },
    () => { const f = path.join(snapshot, 'Project/Recordings/phone.mov'), was = fs.readFileSync(f); fs.writeFileSync(f, 'bit rot'); return () => fs.writeFileSync(f, was); },
    () => { const f = path.join(snapshot, 'Project/Exports/final.mp4'), was = fs.readFileSync(f); fs.rmSync(f); return () => fs.writeFileSync(f, was); },
    () => { fs.renameSync(snapshot, snapshot + ' gone'); return () => fs.renameSync(snapshot + ' gone', snapshot); },
  ];
  for (const breakIt of cases) {
    const undo = breakIt();
    const before = tree(project);
    assert.notEqual(offload(snapshot).status, 0);
    assert.deepEqual(tree(project), before);
    assert.deepEqual(fs.readdirSync(trash), []);
    undo();
  }
  assert.equal(offload(snapshot).status, 0, 'works once everything matches again');
});

test('a failed Trash move puts everything back, and a killed one is recovered', t => {
  const {project, offload, snapshot} = withTrash(t, true);
  const before = tree(project);
  const run = offload(snapshot);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Local files are unchanged/);
  assert.deepEqual(tree(project), before);
  const dead = spawnSync('true').pid;
  const staging = path.join(project, `.desk-offload-${dead}-abc`, 'bundle');
  fs.mkdirSync(staging, {recursive:true});
  fs.renameSync(path.join(project, 'Recordings'), path.join(staging, 'Recordings'));
  recoverOffload(project);
  assert.deepEqual(tree(project), before);
  assert.deepEqual(fs.readdirSync(project).filter(f => f.startsWith('.desk')), []);
});

test('a damaged archive never lands in the project on restore', t => {
  const {project, dest, offload, snapshot} = withTrash(t);
  assert.equal(offload(snapshot).status, 0);
  fs.writeFileSync(path.join(snapshot, 'Project/Recordings/phone.mov'), 'data Recordings/phone.MOV');
  const run = py('restore', project, dest, snapshot);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Checksum failed/);
  assert.deepEqual(tree(project), ['Article.md', 'Publish/thumb.png']);
});
