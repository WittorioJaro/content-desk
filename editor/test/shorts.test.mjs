import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sliceEdit, slugFor, checkMoments, momentsNow, snapToWords } from '../../app/ui/shared/shorts.mjs';
import { cropWindow, clipWindow, windowPosition, dragReframe, cropFilter } from '../../app/ui/shared/frame.mjs';
import { layout, check, framingAt, emptyEdit, resolveZooms } from '../../app/ui/shared/timeline.mjs';
import { chunkArgs } from '../lib/render.mjs';

const near = (a, b, e = 1e-3) => assert.ok(Math.abs(a - b) < e, `${a} is not ${b}`);
const video = () => ({
  ...emptyEdit({ title: 'Long one', fps: 25 }), rev: 9, notes: 'n',
  sources: { A1: { path: 'Recordings/TAKE_1/TAKE_1.mov', duration: 100, width: 1920, height: 1080, face: { x: 0.7, y: 0.4, h: 0.2 } }, A2: { path: 'Recordings/TAKE_2/TAKE_2.mov', duration: 50, width: 1920, height: 1080 } },
  clips: [{ id: 'c1', src: 'A1', in: 0, out: 20, text: 'one' }, { id: 'c2', src: 'A1', in: 30, out: 50, gain: -3, zoom: 1.1, text: 'two' }, { id: 'c3', src: 'A2', in: 5, out: 25, text: 'three' }],
  overlays: [{ id: 'b1', kind: 'broll', layer: 'full', file: 'x.mp4', at: { src: 'A1', t: 35 }, dur: 4, label: 'City' }],
  zooms: [{ id: 'z1', at: { src: 'A1', t: 36 }, dur: 2, to: 1.2, style: 'punch', focus: [0.9, 0.3] }, { id: 'z2', at: { src: 'A1', t: 12 }, dur: 4, to: 1.1 }],
  captions: { style: 'boxed', on: false, position: 0.9, fix: { a: 'B' }, cues: [{ id: 'k1', src: 'A1', in: 40, out: 41, text: 'kept' }, { id: 'k2', src: 'A1', in: 2, out: 3, text: 'gone' }] },
});

test('a short is the clips of the range, split at its edges, with their settings', () => {
  const v = video(), before = JSON.stringify(v);
  const { edit, dropped } = sliceEdit(v, { from: 15, to: 42, title: 'Tip', place: (p) => `../../${p}` });
  assert.equal(JSON.stringify(v), before, 'the video is only read');
  assert.deepEqual(edit.clips.map((c) => [c.id, c.src, c.in, c.out]), [['c1', 'A1', 15, 20], ['c2', 'A1', 30, 50], ['c3', 'A2', 5, 7]]);
  assert.deepEqual([edit.clips[1].gain, edit.clips[1].zoom, edit.clips[1].text, edit.clips[0].text], [-3, 1.1, 'two', undefined]);
  near(layout(edit).duration, 27);
  assert.deepEqual([edit.width, edit.height, edit.fps, edit.title, edit.short.from, edit.short.to], [1080, 1920, 25, 'Tip', 15, 42]);
  assert.equal(edit.sources.A1.path, '../../Recordings/TAKE_1/TAKE_1.mov');
  assert.deepEqual(edit.grade, v.grade);
  assert.deepEqual(edit.zooms.map((z) => z.id), ['z1'], 'a zoom cut in half stays behind');
  near(resolveZooms(edit)[0].start, 11);
  assert.deepEqual(dropped.map((o) => o.label), ['City']);
  assert.deepEqual(edit.captions, { style: 'boxed', fix: { a: 'B' }, cues: [{ id: 'k1', src: 'A1', in: 40, out: 41, text: 'kept' }] }, 'captions are on');
  assert.equal(edit.notes, undefined);
  assert.deepEqual(check(edit).errors, []);
});

test('slicing: sources that aren’t used go, a flash of the next clip too, nonsense is refused', () => {
  const one = sliceEdit(video(), { from: 21, to: 40.04 }).edit;
  assert.deepEqual([Object.keys(one.sources), one.clips.length], [['A1'], 1]);
  assert.equal(sliceEdit({ ...video(), brand: 'press' }, { from: 0, to: 5 }).edit.brand, 'press', 'the look of its video');
  assert.equal(sliceEdit({ ...video(), captions: undefined }, { from: 0, to: 5 }).edit.captions.style, 'pop');
  near(layout(sliceEdit(video(), { from: 50, to: 500 }).edit).duration, 10);
  for (const [from, to] of [[5, 5.2], [9, 3], [70, 80], [NaN, 4]]) assert.throws(() => sliceEdit(video(), { from, to }), RangeError);
});

test('names of shorts are always safe folder names', () => {
  assert.equal(slugFor('  Żółta łódź: 3 tips! '), 'zolta-lodz-3-tips');
  assert.equal(slugFor('../../etc'), 'etc');
  assert.equal(slugFor('日本'), 'short');
  assert.equal(slugFor('Tip', ['tip', 'tip-2']), 'tip-3');
  for (const t of ['x'.repeat(300), 'a--b', '-', `${'a'.repeat(55)}!b`]) assert.match(slugFor(t, ['short']), /^(?!.{65})[a-z0-9]+(-[a-z0-9]+)*$/);
});

test('the crop: full height, around the face, never past the edges', () => {
  const w = cropWindow(1920, 1080, 1080, 1920, 0.7);
  near(w.w, 0.3164); near(w.x + w.w / 2, 0.7); near(w.h, 1);
  assert.equal(cropWindow(1920, 1080, 1080, 1920, 0).x, 0);
  near(cropWindow(1920, 1080, 1080, 1920, 1).x, 1 - w.w);
  assert.deepEqual(cropWindow(1080, 1920, 1080, 1920, 0.1), { x: 0, y: 0, w: 1, h: 1 });
  const { edit } = sliceEdit(video(), { from: 15, to: 42 });
  const at = (id) => { const k = clipWindow(edit, edit.clips.find((c) => c.id === id)); return k.x + k.w / 2; };
  near(at('c1'), 0.7); near(at('c3'), 0.5);
  edit.reframe = { x: 0.4 }; edit.clips[0].reframe = { x: 0.6 };
  near(at('c1'), 0.6); near(at('c3'), 0.4);
  near(dragReframe(edit, edit.clips[0], 0.5), 0.6 + 0.5 * w.w); near(dragReframe(edit, edit.clips[0], 99), 1 - w.w / 2);
  assert.equal(windowPosition(cropWindow(1920, 1080, 1080, 1920, 1)), '100% 50%');
  assert.equal(clipWindow(video(), video().clips[0]), null);
  assert.deepEqual(framingAt(edit, layout(edit), resolveZooms(edit), 11.5).focus, [0.5, 0.3], 'a zoom keeps the middle');
  assert.deepEqual(check({ ...edit, reframe: { x: 2 } }).errors, ['reframe must be { x } with x between 0 and 1']);
  assert.match(check({ ...edit, overlays: [{ id: 'g1', kind: 'title', layer: 'over', scene: 's', label: 'T', at: { src: 'A1', t: 31 }, dur: 1 }] }).errors.join(), /made for wide video/);
});

test('the export crops a vertical video and leaves a wide one as it was', () => {
  const graph = (edit) => {
    const lay = layout(edit), pr = { video: { matrix: 'bt709' } };
    const args = chunkArgs({ edit, lay, ovs: [], zs: [], W: edit.width, H: edit.height, fpsR: '25', fps: 25, sources: { A1: { file: 'a', probe: pr }, A2: { file: 'b', probe: pr } } }, 0, 50, 'o', 'hevc');
    return args[args.indexOf('-filter_complex') + 1];
  };
  const wide = { ...video(), overlays: [], zooms: [] };
  assert.doesNotMatch(graph(wide), /setsar|crop=/);
  assert.match(graph(sliceEdit(wide, { from: 0, to: 5 }).edit), /crop=w='min\(iw,trunc\(ih\*0\.5625\d*\/2\)\*2\)'.*clip\(0\.7\*iw-ow\/2.*scale=1080:1920/);
  assert.equal(cropFilter(wide, wide.clips[0]), null);
});

test('proposals: only checked fields are kept, anything wrong is named', () => {
  const v = video(), ok = { from: '0:12', to: 40, title: ' A \n title ', reason: 'Works', evil: '<b>', path: '/etc' };
  const { moments, errors } = checkMoments([ok], v);
  assert.deepEqual(errors, []);
  assert.deepEqual(Object.keys(moments[0]), ['id', 'from', 'to', 'title', 'reason', 'start', 'end']);
  assert.deepEqual([moments[0].from, moments[0].to, moments[0].title], [12, 40, 'A title']);
  const bad = (m) => checkMoments([m], v).errors.join();
  assert.match(bad({ ...ok, from: 'soon' }), /must be seconds/);
  assert.match(bad({ ...ok, to: 200 }), /outside the video/);
  assert.match(bad({ ...ok, to: 14 }), /2\.0 s long/);
  assert.match(bad({ ...ok, title: '' }), /needs a title/);
  assert.match(bad({ ...ok, reason: null }), /needs a reason/);
  assert.match(checkMoments([ok, { ...ok, from: 13 }], v).errors.join(), /mostly the same/);
  for (const junk of [null, 'x', {}, [], [null], [[]]]) assert.equal(checkMoments(junk, v).moments.length, 0);
  assert.ok(checkMoments([null], v).errors.length);
  // After a recut they are still on the same words, and one that was cut away is gone.
  const later = video(); later.clips[0].out = 10;
  const [m] = momentsNow({ moments }, later);
  near(m.from, 10); near(m.to, 30, 0.02);
  assert.deepEqual(momentsNow({ moments: [...moments, { id: 'm9' }, null] }, { ...video(), clips: [video().clips[2]] }), []);
  assert.deepEqual(momentsNow('junk', v), []);
  assert.deepEqual(snapToWords(1.2, 3.1, [{ t: 1, e: 1.5 }, { t: 3, e: 3.4 }]), { from: 0.95, to: 3.52 });
});

test('cdedit shorts: a whole project beside the video, which stays as it was', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cd-shorts-')));
  try {
    const dir = path.join(root, 'My video'), put = (f, x) => { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof x === 'string' ? x : JSON.stringify(x)); };
    const v = video();
    for (const id of ['A1', 'A2']) {
      v.sources[id].proxy = `Edit/proxies/${id}-k.mp4`;
      put(v.sources[id].path, 'movie'); put(v.sources[id].proxy, 'proxy'); put(`Edit/proxies/${id}-k.flac`, 'flac');
      put(`Edit/transcripts/${id}.json`, { words: [{ w: 'hi', s: 16, e: 17 }] });
      put(`Edit/proxies/${id}-strip.json`, { proxy: v.sources[id].proxy });
    }
    put('Edit/edit.json', v);
    const run = (project, ...a) => spawnSync(process.execPath, [new URL('../bin/cdedit.mjs', import.meta.url).pathname, 'shorts', ...a, '--json', '--project', project], { encoding: 'utf8', env: { ...process.env, CONTENT_DESK_HOME: path.join(root, 'home') } });
    const before = fs.readFileSync(path.join(dir, 'Edit/edit.json'), 'utf8');
    const r = run(dir, 'add', '--from', '15', '--to', '42', '--title', 'First tip');
    assert.equal(r.status, 0, r.stderr);
    const [made] = JSON.parse(r.stdout), short = path.join(dir, 'Shorts/first-tip');
    assert.equal(made.folder, short);
    const e = JSON.parse(fs.readFileSync(path.join(short, 'Edit/edit.json'), 'utf8'));
    assert.equal(path.join(short, e.sources.A1.path), path.join(dir, 'Recordings/TAKE_1/TAKE_1.mov'));
    assert.equal(fs.statSync(path.join(short, e.sources.A1.proxy)).ino, fs.statSync(path.join(dir, v.sources.A1.proxy)).ino, 'not a second copy');
    assert.ok(fs.existsSync(path.join(short, 'Edit/transcripts/A1.json')) && !fs.existsSync(path.join(short, 'Recordings')));
    assert.equal(fs.readFileSync(path.join(dir, 'Edit/edit.json'), 'utf8'), before);
    assert.equal(JSON.parse(run(dir, 'add', '--from', '0', '--to', '9', '--title', 'First tip').stdout)[0].slug, 'first-tip-2');
    assert.deepEqual(JSON.parse(run(dir).stdout).map((s) => s.slug), ['first-tip', 'first-tip-2']);
    assert.match(run(short, 'add', '--from', '0', '--to', '9').stderr, /a short already/);
    assert.match(run(dir, 'add', '--from', '9', '--to', '9.1').stderr, /at least/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'Shorts')), ['first-tip', 'first-tip-2'], 'nothing half made is left');

    put('m.json', [{ from: 15, to: 42, title: 'It’s good', reason: 'r' }]);
    assert.equal(run(dir, 'propose', '--file', path.join(dir, 'm.json')).status, 0);
    assert.match(run(dir, 'propose', '--moments', '[{"from":1}]').stderr, /nothing saved/);
    assert.deepEqual(JSON.parse(run(dir, 'moments').stdout).moments.map((m) => m.id), ['m1'], 'a bad answer keeps the last good one');
    assert.equal(JSON.parse(run(dir, 'add', '--moments', 'm1').stdout)[0].slug, 'its-good');
    assert.equal(run(short, 'frame', '--x', '0.25').status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(short, 'Edit/edit.json'), 'utf8')).reframe, { x: 0.25 });
    assert.match(run(short, 'frame', '--x', '7').stderr, /not changed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
