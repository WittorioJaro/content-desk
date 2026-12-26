// Several projects at once: what cdedit runs share on this Mac must not lose or half-write anything.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { alone, makeWhole } from '../lib/shared-state.mjs';
import { claimSourceIds } from '../lib/source-ids.mjs';
import { project } from '../lib/config.mjs';

const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const node = (code, env) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`))));
});
const lib = (n) => JSON.stringify(new URL(`../lib/${n}`, import.meta.url).href);

test('agents in different projects write the B-roll index and motion usage without losing each other’s', { skip: process.platform !== 'darwin' }, async (t) => {
  const home = temp(t), dir = path.join(home, 'editor', 'broll');
  fs.mkdirSync(dir, { recursive: true });
  const clips = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`c${i}`, { id: `c${i}`, path: `/lib/c${i}.mov`, rel: `c${i}.mov`, name: `c${i}.mov` }]));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ version: 1, clips }));
  await Promise.all([0, 1, 2, 3].map((n) => node(`
    import { describe, markUsed } from ${lib('broll.mjs')};
    import { recordMotionUsage } from ${lib('motion-library.mjs')};
    describe('c${n}', { text: 'A desk with a lamp ${n}' });
    for (let i = 0; i < 12; i++) { markUsed('/lib/c0.mov', 'P${n}-' + i); recordMotionUsage('tpl', { project: 'P${n}' }); }
  `, { CONTENT_DESK_HOME: home })));
  const ix = JSON.parse(fs.readFileSync(path.join(dir, 'index.json')));
  assert.equal(Object.values(ix.clips).filter((c) => c.description).length, 4);
  assert.equal(ix.clips.c0.uses, 48);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'editor/motion/usage.json'))).templates.tpl.uses, 48);
});

test('the screen is recorded by one project at a time, and a failure lets the next in', { skip: process.platform !== 'darwin' }, async (t) => {
  const lock = path.join(temp(t), 'screen.lock');
  let now = 0, most = 0, waits = 0;
  const one = (fail) => alone(lock, async () => { now++; most = Math.max(most, now); await new Promise((r) => setTimeout(r, 30)); now--; if (fail) throw new Error('no window'); }, { every: 5, onWait: () => waits++ });
  const r = await Promise.allSettled([one(), one(true), one()]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.equal(most, 1);
  assert.equal(waits, 2);
});

test('a shared file appears whole or not at all', async (t) => {
  const f = path.join(temp(t), 'font.ttf');
  await makeWhole(f, async (tmp) => { fs.writeFileSync(tmp, 'half'); assert.equal(fs.existsSync(f), false); fs.appendFileSync(tmp, ' done'); });
  assert.equal(fs.readFileSync(f, 'utf8'), 'half done');
  assert.throws(() => makeWhole(`${f}.b`, (tmp) => { fs.writeFileSync(tmp, 'x'); throw new Error('stopped'); }));
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ['font.ttf']);
});

test('a source name that now means another take loses the old take’s transcript', (t) => {
  const root = temp(t), P = project(root);
  fs.mkdirSync(P.transcripts, { recursive: true }); fs.mkdirSync(P.analysis, { recursive: true });
  for (const n of ['A1', 'A2']) { fs.writeFileSync(path.join(P.transcripts, `${n}.json`), '{}'); fs.writeFileSync(path.join(P.analysis, `${n}.json`), '{}'); }
  assert.deepEqual(claimSourceIds(P, { A1: { path: 'one.mov' }, A2: { path: 'two.mov' } }), []);
  assert.deepEqual(claimSourceIds(P, { A1: { path: 'zero.mov' }, A2: { path: 'two.mov' } }), ['A1']);
  assert.deepEqual(fs.readdirSync(P.transcripts), ['A2.json']);
  assert.deepEqual(fs.readdirSync(P.analysis), ['A2.json']);
});

test('a short is its own project, also before it has an edit', (t) => {
  const root = temp(t);
  fs.mkdirSync(path.join(root, 'Recordings')); fs.mkdirSync(path.join(root, 'Edit'));
  fs.writeFileSync(path.join(root, 'Edit/edit.json'), '{}');
  const short = path.join(root, 'Shorts', 'first-tip');
  fs.mkdirSync(path.join(short, 'Edit'), { recursive: true });
  assert.equal(project(short).root, short);
  assert.equal(project(path.join(short, 'Edit')).root, short);
  assert.equal(project(path.join(root, 'Recordings')).root, root);
});
