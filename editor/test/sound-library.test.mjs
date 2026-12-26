// The sound library, recipes, cue points and automatic effects.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { emptyEdit, check } from '../../app/ui/shared/timeline.mjs';
import { resolveSounds } from '../../app/ui/shared/sounds.mjs';
import * as library from '../lib/sound/library.mjs';
import { runRecipe, TEMPLATE } from '../lib/sound/recipe.mjs';
import { readMix, writeFlac } from '../lib/sound/files.mjs';
import * as d from '../lib/sound/dsp.mjs';
import { resolveCues, evaluate, declared, CUE_KINDS } from '../lib/sound/cues.mjs';
import { autoSounds } from '../lib/sound/auto.mjs';
import { project } from '../lib/config.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-sounds-')), scenes = path.join(import.meta.dirname, '../scenes');
let items;
before(async () => { process.env.CONTENT_DESK_HOME = path.join(tmp, 'home'); items = await library.list(); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const db = (x) => 20 * Math.log10(Math.max(1e-9, x));

test('starter pack: clean files at one loudness, in clearly different moods', async () => {
  const sfx = items.filter((x) => x.kind === 'sfx'), music = items.filter((x) => x.kind === 'music');
  assert.ok(sfx.length >= 25, `${sfx.length} effects`);
  assert.ok(music.length >= 6 && new Set(music.map((x) => x.mood)).size === music.length);
  await Promise.all(items.map(async (x) => {
    const m = await readMix(library.fileOf(x)), n = m.L.length, top = db(d.peak(m));
    assert.ok(top < -1, `${x.id} peaks at ${top.toFixed(2)} dB`);
    assert.ok(x.lufs <= -17.5 && x.lufs >= -23, `${x.id} is ${x.lufs} LUFS`);
    for (const ch of [m.L, m.R]) {
      assert.ok(Math.abs(ch.reduce((a, b) => a + b, 0) / n) < 1e-3, `${x.id} has DC`);
      assert.ok(db(Math.abs(ch[0])) < -60 && db(Math.max(...ch.slice(-48).map(Math.abs))) < -50, `${x.id} clicks at an edge`);
    }
    if (x.kind === 'sfx') assert.ok(x.hit >= 0 && x.hit < x.len && x.cues.every((c) => CUE_KINDS.includes(c)), x.id);
  }));
});

test('starter music loops without a seam', async () => {
  await Promise.all(items.filter((x) => x.kind === 'music').map(async (x) => {
    const { L } = await readMix(library.fileOf(x)), at = Math.round(x.loopAt * d.SR);
    assert.ok(x.len > x.loopAt + 1 && at < L.length, x.id);
    // Played round after round: no step at the seam that isn't normal inside the music, and no hole after it.
    const second = (i) => (L[at + i] || 0) + (i >= 0 ? L[i] : 0);
    let inside = 0; for (let i = 1; i < at; i++) inside = Math.max(inside, Math.abs(L[i] - L[i - 1]));
    let seam = 0; for (let i = -400; i < 400; i++) seam = Math.max(seam, Math.abs(second(i) - second(i - 1)));
    assert.ok(seam <= inside * 1.05, `${x.id}: step ${seam} vs ${inside}`);
    const rms = (f, n) => { let s = 0; for (let i = 0; i < n; i++) s += f(i) ** 2; return db(Math.sqrt(s / n)); };
    assert.ok(rms(second, 48000) > rms((i) => L[Math.floor(at / 2) + i], 48000) - 9, `${x.id} drops out after the seam`);
  }));
});

test('recipes: the same one makes the same sound; anything impure or broken is refused', async () => {
  for (const kind of ['sfx', 'music']) {
    const f = path.join(tmp, `${kind}.mjs`);
    fs.writeFileSync(f, TEMPLATE[kind]);
    const [a, b] = [await runRecipe(f), await runRecipe(f)];
    assert.deepEqual(Buffer.from(a.mix.L.buffer), Buffer.from(b.mix.L.buffer));
    assert.equal(!!a.loopAt, kind === 'music');
  }
  const bad = async (body, re) => { const f = path.join(tmp, `bad-${Math.random()}.mjs`); fs.writeFileSync(f, `export default (d, r) => { ${body} }`); await assert.rejects(runRecipe(f), re); };
  await bad('return d.make(0.1, () => Math.random());', /not Math\.random/);
  await bad('return d.make(0.1, () => NaN);', /not a number/);
  await bad('return d.mix(0.5);', /silence/);
  await bad('return d.mix(900);', /180 seconds/);
  await bad('return 3;', /must return a mix/);
});

test('library: search, own files, renaming, deleting; a project keeps its copy', async () => {
  assert.equal(library.search(items, 'soft whoosh')[0].id, 'whoosh-soft');
  assert.deepEqual(library.search(items, 'tense', { kind: 'music' }).map((x) => x.id), ['undercurrent']);
  assert.equal(library.search(items, 'zzz').length, 0);
  const wav = path.join(tmp, 'Door slam_01.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=300:d=0.5:r=44100', '-ac', '1', wav]);
  const x = await library.addFile(wav, { tags: 'door, Hit', license: 'CC0', from: 'https://example.com/door' });
  assert.deepEqual([x.id, x.name, x.kind, x.tags, x.license], ['door-slam-01', 'Door slam 01', 'sfx', ['door', 'hit'], 'CC0']);
  assert.ok(Math.abs(x.len - 0.5) < 0.01);
  const P = project(path.join(tmp, 'Video'));
  const a = await library.useSound(P, x), b = await library.useSound(P, x);
  assert.equal(a.file, 'Edit/sounds/door-slam-01.flac');
  assert.equal(a.file, b.file);
  await library.edit(x.id, { name: 'Door', favorite: true });
  await library.edit('tick', { tags: 'clock', favorite: true });
  await library.remove(x.id);
  assert.ok(fs.existsSync(P.abs(a.file)));
  assert.equal(await library.find('Door'), null);
  await library.remove('glitch');
  // Making the starter pack again (its code changed) keeps what the person did to it.
  const index = path.join(library.libraryDir(), 'index.json'), lib = JSON.parse(fs.readFileSync(index, 'utf8'));
  fs.writeFileSync(index, JSON.stringify({ ...lib, starter: 'old', removed: [...lib.removed, ...lib.items.filter((i) => i.kind === 'music').map((i) => i.id)] }));
  const again = await library.list();
  assert.equal(again.some((i) => i.id === 'glitch'), false);
  assert.deepEqual([again.find((i) => i.id === 'tick').tags, again.find((i) => i.id === 'tick').favorite], [['clock'], true]);
  await assert.rejects(library.addFile(path.join(import.meta.dirname, 'sounds.test.mjs')), /can't read|no sound/);
});

test('every built-in scene declares cues that follow its props', () => {
  for (const f of fs.readdirSync(scenes).filter((x) => /\.(html|mjs)$/.test(x) && x !== 'html-starter.html')) {
    const { cues, defaults } = declared(path.join(scenes, f));
    assert.ok(cues?.length, `${f} has no cues`);
    for (const c of cues) {
      assert.ok(CUE_KINDS.includes(c.kind), `${f}: ${c.kind}`);
      const items = c.each && !Array.isArray(defaults[c.each]) ? { [c.each]: ['a', 'b', 'c'] } : {};
      for (const D of [4, 7]) for (const k of ['at', 'len']) if (c[k] != null) assert.ok(Number.isFinite(evaluate(c[k], { ...defaults, ...items }, { D, i: 0, n: 3 })), `${f}: ${c[k]}`);
    }
  }
  const pipeline = declared(path.join(scenes, 'pipeline.html')).cues;
  assert.deepEqual(resolveCues(pipeline, { steps: [1, 2, 3], beats: [0.5, 1.5, 2.9] }, 5).map((c) => c.t), [0.6, 1.6, 3]);
  const gauge = declared(path.join(scenes, 'gauge-ring.html')).cues;
  assert.equal(resolveCues(gauge, { landAt: 2.2 }, 6).find((c) => c.kind === 'land').t, 2.2);
  assert.ok(Number.isNaN(evaluate('process.exit(1)', {}, { D: 3 })));
  assert.ok(Number.isNaN(evaluate('constructor', {}, { D: 3 })));
});

test('auto effects: few, quiet, on the beat, varied, and never on top of what a person placed', async () => {
  const P = project(path.join(tmp, 'Auto')), e = emptyEdit({ title: 'T' });
  e.sources.A1 = { path: 'a.mov', duration: 90, fps: 30, width: 1920, height: 1080 };
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 90 }];
  e.overlays = ['kinetic-title.html', 'pipeline.html', 'contrast-shift.html', 'title.mjs', 'kinetic-title.html', 'gauge-ring.html'].map((f, i) => ({
    id: `g${i}`, kind: 'graphic', layer: f === 'title.mjs' ? 'over' : 'full', file: 'x.mov', scene: path.join(scenes, f), rendered: 5, dur: 5, at: { src: 'A1', t: i ? i * 14 : 0 }, label: f,
    props: f === 'pipeline.html' ? { steps: [1, 2, 3], beats: [0.5, 1.5, 2.5] } : {},
  }));
  const use = async (x) => ({ kind: 'sfx', file: `Edit/sounds/${x.id}.flac`, sound: x.id, len: x.len, lufs: x.lufs, label: x.name, gain: x.gain });
  const all = await library.list();
  await autoSounds(P, e, all, { use });
  const snd = resolveSounds(e), hit = (s) => s.start + all.find((x) => x.id === s.sound).hit - (s.trim || 0);
  assert.deepEqual(check(e).warnings.filter((w) => /sound|effect/.test(w)), []);
  assert.deepEqual(snd.filter((s) => s.on === 'g1').map((s) => Math.round(hit(s) * 10) / 10), [14.6, 15.6, 16.6]);
  for (const s of snd) assert.ok(s.gain <= -13, `${s.id} at ${s.gain}`);
  const entrances = snd.filter((s) => ['g0', 'g4'].includes(s.on)).map((s) => s.sound);
  assert.equal(new Set(entrances).size, 2, 'the same whoosh twice');
  assert.ok(snd.filter((s) => s.on === 'g0')[0].start >= 0);
  // Again: replaces its own, keeps theirs.
  const mine = e.sounds.find((s) => s.on === 'g5'); delete mine.auto; mine.gain = -20;
  const n = e.sounds.length;
  await autoSounds(P, e, all, { use });
  assert.equal(e.sounds.length, n);
  assert.equal(e.sounds.filter((s) => s.gain === -20 && s.on === 'g5').length, 1);
});
