// The fast editing loop: previews while editing and masters only at export, several timeline changes in one call,
// handing back answers without re-checking everything, partial drafts that only touch their own range, and overlay
// proxies made side by side.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import * as TL from '../../app/ui/shared/timeline.mjs';
import { context, render, renderAudio } from '../lib/render.mjs';
import { makeProxies, mapLimit, proxyLosslessAudio } from '../lib/proxy.mjs';
import { project } from '../lib/config.mjs';
import { probe } from '../lib/media.mjs';
import { measureLoudness } from '../lib/audio.mjs';
import { frameRecording } from '../lib/screen.mjs';

const CDEDIT = path.resolve(import.meta.dirname, '../bin/cdedit.mjs');
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 50e6 });

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-fast-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** A project folder with `edit` as its timeline (sources are empty files unless a test makes real ones). */
function cliProject(t, change = () => {}) {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'Edit'));
  fs.writeFileSync(path.join(dir, 'take.mov'), '');
  const edit = TL.emptyEdit({ title: 't', fps: 30, width: 1920, height: 1080 });
  Object.assign(edit, {
    rev: 1,
    sources: { A1: { path: 'take.mov', duration: 100 } },
    clips: [{ id: 'c1', src: 'A1', in: 0, out: 30 }, { id: 'c2', src: 'A1', in: 40, out: 70 }],
    zooms: [{ id: 'z1', at: { src: 'A1', t: 10 }, dur: 2, to: 1.15, style: 'punch' }],
  });
  change(edit, dir);
  fs.writeFileSync(path.join(dir, 'Edit/edit.json'), JSON.stringify(edit));
  return dir;
}
const timelineFile = (dir) => path.join(dir, 'Edit/edit.json');
const readEdit = (dir) => JSON.parse(fs.readFileSync(timelineFile(dir), 'utf8'));
function cli(dir, args, { input, env = {} } = {}) {
  const clean = { ...process.env, CONTENT_DESK_HOME: path.join(dir, '.desk') };
  delete clean.CDEDIT_AGENT; delete clean.CDEDIT_WORK;
  return spawnSync(process.execPath, [CDEDIT, ...args, '--project', dir], { encoding: 'utf8', input: input ?? '', env: { ...clean, ...env } });
}
const ok = (r) => { assert.equal(r.status, 0, r.stdout + r.stderr); return r; };
/** A graphic's folder with a scene cheap enough to render for real. */
function graphic(dir, id, cfg = {}) {
  const g = path.join(dir, 'Edit/graphics', id);
  fs.mkdirSync(g, { recursive: true });
  fs.writeFileSync(path.join(g, 'scene.mjs'), `export const meta = { duration: 0.5, layer: 'full' };
export default function render(ctx, t, api) {
  ctx.fillStyle = '#0000ff'; ctx.fillRect(0, 0, 1920, 1080);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(300 + t * 900, 300, 500, 400);
}
`);
  fs.writeFileSync(path.join(g, 'scene.json'), JSON.stringify({ duration: 0.5, layer: 'full', label: id, ...cfg }));
  return g;
}
const placedGraphic = (id, t, over = {}) => ({ id, kind: 'graphic', layer: 'full', label: id, scene: `Edit/graphics/${id}/scene.mjs`, at: { src: 'A1', t }, dur: 0.5, ...over });

test('needsRender asks for a preview, needsMasterRender for the export-size file', () => {
  const legacy = placedGraphic('g1', 5, { file: 'g/render.mp4', rendered: 0.5 });
  assert.deepEqual([TL.needsRender(legacy), TL.needsMasterRender(legacy)], [false, false], 'an old edit.json with a master is done');
  legacy.renderKey = TL.renderKey(legacy);
  assert.equal(TL.needsMasterRender(legacy), false);

  const preview = placedGraphic('g1', 5, { preview: 'g/preview.mp4', rendered: 0.5, previewOnly: true });
  preview.renderKey = TL.renderKey(preview);
  for (const file of [undefined, 'g/preview.mp4', 'g/render.mp4']) {
    assert.deepEqual([TL.needsRender({ ...preview, file }), TL.needsMasterRender({ ...preview, file })], [false, true], `previewed, file ${file}`);
  }
  assert.equal(TL.needsMasterRender({ ...preview, file: 'preview.mov', previewOnly: undefined }), true, 'a preview is never a master');

  const full = { ...legacy, preview: 'g/preview.mp4', masterRenderKey: TL.renderKey(legacy) };
  assert.deepEqual([TL.needsRender(full), TL.needsMasterRender(full)], [false, false]);
  for (const change of [{ dur: 1 }, { props: { text: 'new' } }, { anim: { in: 'pop' } }]) {
    const o = { ...full, ...change };
    assert.deepEqual([TL.needsRender(o), TL.needsMasterRender(o)], [true, true], JSON.stringify(change));
    o.renderKey = TL.renderKey(o);
    assert.deepEqual([TL.needsRender(o), TL.needsMasterRender(o)], [false, true], 'preview caught up, master did not');
  }
  assert.equal(TL.needsMasterRender({ id: 'b', kind: 'broll', file: 'x.mov' }), false, 'not a scene');
  assert.equal(TL.needsMasterRender(null), false);
});

test('cdedit batch applies mixed operations in order and saves once', (t) => {
  const clip = (dir) => { ff('-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=30:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'b.mp4')); };
  const dir = cliProject(t, (edit, d) => clip(d));
  const ops = [
    { op: 'remove', id: 'z1' },
    { op: 'zoom', id: 'z2', at: 'A1@12', dur: 2, to: 1.2, style: 'punch', focus: [0.4, 0.3] },
    { op: 'place', id: 'b1', file: path.join(dir, 'b.mp4'), at: { src: 'A1', t: 27.8 }, dur: 2, kind: 'broll', fadeIn: 0.2 }, // ends 0.2 s before the cut
    { op: 'clip', action: 'trim', id: 'c2', out: 60 },
    { op: 'clip', action: 'split', at: 40 },
    { op: 'clip', action: 'remove', from: 45, to: 50 },
    { op: 'set', values: { notes: 'batched' } },
  ];
  const r = ok(cli(dir, ['batch'], { input: JSON.stringify(ops) }));
  assert.match(r.stdout, /7 operations/);
  const e = readEdit(dir);
  assert.deepEqual(e.zooms.map((z) => [z.id, z.focus]), [['z2', [0.4, 0.3]]]);
  const b1 = e.overlays.find((o) => o.id === 'b1');
  assert.equal(b1.fadeIn, 0.2);
  assert.equal(b1.dur, 2.2, 'its end snapped onto the cut');
  assert.equal(TL.layout(e).duration, 45);
  assert.equal(e.notes, 'batched');
  assert.deepEqual(TL.check(e).errors, []);

  ok(cli(dir, ['batch', '--ops', JSON.stringify([{ op: 'place', at: 'A1@5', file: path.join(dir, 'b.mp4') }, { op: 'remove', id: 'z2' }])]));
  assert.deepEqual(readEdit(dir).overlays.map((o) => o.id), ['b1', 'b2'], 'no id picks a free one');
});

test('cdedit batch changes nothing when any operation or the result is invalid', (t) => {
  const dir = cliProject(t);
  const before = fs.readFileSync(timelineFile(dir), 'utf8');
  const good = { op: 'zoom', id: 'z9', at: 'A1@20', dur: 2, style: 'punch' };
  for (const [ops, message] of [
    [[good, { op: 'remove', id: 'nope' }], /operation 2 \(remove nope\).*nothing called nope/s],
    [[good, { op: 'zoom', id: 'z8', at: 'A1@20.5', dur: 2, style: 'punch' }], /z9 and z8 overlap/],
    [[good, { op: 'zoom', id: 'z1', at: 'A1@25' }], /z1 already exists/],
    [[good, { op: 'zoom', at: 'A1@25', duration: 3 }], /doesn't take "duration"/],
    [[good, { op: 'clip', action: 'trim', id: 'nope', in: 1 }], /operation 2/],
    [[good, { op: 'set', values: { 'grade.look': 'none' } }], /locked to the house style/],
    [[{ op: 'explode' }], /op must be one of/],
    [[], /at least one/],
  ]) {
    const r = cli(dir, ['batch', '--ops', JSON.stringify(ops)]);
    assert.notEqual(r.status, 0, JSON.stringify(ops));
    assert.match(r.stderr, message);
    assert.equal(fs.readFileSync(timelineFile(dir), 'utf8'), before);
  }
  // Order within the batch doesn't matter to the check: z1's slot is taken before z1 goes.
  ok(cli(dir, ['batch', '--ops', JSON.stringify([{ op: 'zoom', id: 'z2', at: 'A1@10', dur: 2, style: 'punch' }, { op: 'remove', id: 'z1' }])]));
});

test('cdedit finish --no-changes hands the job back without touching the timeline', (t) => {
  // An overlay whose file is gone and a source that isn't a video: a full finish could not pass.
  const dir = cliProject(t, (e) => { e.overlays = [{ id: 'b1', kind: 'broll', layer: 'full', label: 'b', file: 'gone.mov', at: { src: 'A1', t: 20 }, dur: 3 }]; });
  const before = fs.readFileSync(timelineFile(dir), 'utf8');
  assert.notEqual(cli(dir, ['finish', '--summary', 'x']).status, 0);
  ok(cli(dir, ['finish', '--no-changes', '--summary', 'It is 1:00 long.']));
  const job = JSON.parse(fs.readFileSync(path.join(dir, 'Edit/job.json'), 'utf8'));
  assert.equal(job.ready, true);
  assert.equal(job.summary, 'It is 1:00 long.');
  assert.equal(fs.readFileSync(timelineFile(dir), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(dir, 'Edit/proxies')), false);
});

test('graphics: several previews in one call, placed and finished without masters, which the export then makes', (t) => {
  const dir = cliProject(t, (e, d) => {
    ff('-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', path.join(d, 'take.mov'));
    Object.assign(e, { width: 640, height: 360, sources: { A1: { path: 'take.mov', duration: 3 } }, clips: [{ id: 'c1', src: 'A1', in: 0, out: 3 }], zooms: [] });
    for (const id of ['g1', 'g2', 'g3']) graphic(d, id);
    e.overlays = [placedGraphic('g1', 0), placedGraphic('g2', 1.2)];
  });
  const has = (id, f) => fs.existsSync(path.join(dir, 'Edit/graphics', id, f));
  const ov = (id) => readEdit(dir).overlays.find((o) => o.id === id);
  const agent = { CDEDIT_AGENT: 'test', CDEDIT_WORK: path.join(dir, 'scratch') };

  // The agent gets previews by default; a switch before an id doesn't swallow it.
  ok(cli(dir, ['graphic', 'render', '--force', 'g1', 'g3', '--all-stale'], { env: agent }));
  for (const id of ['g1', 'g2', 'g3']) assert.deepEqual([has(id, 'preview.mp4'), has(id, 'render.mp4')], [true, false], id);
  for (const id of ['g1', 'g2']) {
    const o = ov(id);
    assert.deepEqual([o.previewOnly, o.file, o.preview, o.renderKey, o.masterRenderKey], [true, `Edit/graphics/${id}/preview.mp4`, `Edit/graphics/${id}/preview.mp4`, TL.renderKey(o), undefined]);
  }
  assert.match(ok(cli(dir, ['graphic', 'render', '--all-stale', '--preview'])).stdout, /nothing to render/);

  ok(cli(dir, ['place', 'g3', '--at', 'A1@2.4']));
  assert.deepEqual([ov('g3').previewOnly, ov('g3').rendered, TL.needsRender(ov('g3')), TL.needsMasterRender(ov('g3'))], [true, 0.5, false, true]);

  ok(cli(dir, ['finish', '--summary', 'done']));
  ok(cli(dir, ['render', '--draft', '--from', '0', '--to', '1', '--out', path.join(dir, 'draft.mp4')]));
  assert.equal(has('g1', 'render.mp4'), false, 'neither handing over nor a draft makes masters');

  const out = path.join(dir, 'final.mp4');
  ok(cli(dir, ['render', '--codec', 'h264', '--out', out]));
  assert.ok(fs.existsSync(out));
  for (const id of ['g1', 'g2', 'g3']) {
    const o = ov(id);
    assert.ok(has(id, 'render.mp4'), id);
    assert.deepEqual([o.previewOnly, o.file, TL.needsRender(o), TL.needsMasterRender(o)], [undefined, `Edit/graphics/${id}/render.mp4`, false, false]);
  }
});

test('a partial draft cuts its sound from the leveled proxies, reads only what is on screen, and keeps frames and sync', async (t) => {
  const dir = tempDir(t), P = project(dir);
  fs.mkdirSync(path.join(dir, 'Edit'));
  // 440 Hz for 5 s, then 880 Hz: which half is heard shows where the sound was cut.
  ff('-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=10', '-f', 'lavfi', '-i', "aevalsrc='0.1*sin(2*PI*t*if(lt(t,5),440,880))':s=48000:d=10", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', path.join(dir, 'a.mov'));
  // A half-transparent graphic whose preview (HEVC with alpha) differs in color from its master.
  const g = path.join(dir, 'Edit/graphics/g1');
  fs.mkdirSync(g, { recursive: true });
  ff('-f', 'lavfi', '-i', 'color=c=blue@0.0:s=960x540:r=30:d=1,format=bgra,drawbox=x=0:y=0:w=480:h=540:color=lime@1.0:t=fill:replace=1', '-c:v', 'hevc_videotoolbox', '-alpha_quality', '0.8', '-b:v', '6M', '-tag:v', 'hvc1', path.join(g, 'preview.mov'));
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=30:d=1,format=yuva444p10le', '-c:v', 'prores_ks', '-profile:v', '4444', path.join(g, 'render.mov'));
  const edit = TL.emptyEdit({ title: 'D', fps: 30, width: 640, height: 360 });
  edit.sources.A1 = { path: 'a.mov', duration: 10, fps: 30, width: 640, height: 360 };
  edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 3 }, { id: 'c2', src: 'A1', in: 6, out: 10 }];
  edit.overlays = [
    placedGraphic('g1', 7, { layer: 'over', file: 'Edit/graphics/g1/render.mov', preview: 'Edit/graphics/g1/preview.mov', rendered: 1, dur: 1 }), // out 4–5
    { id: 'b1', kind: 'broll', layer: 'full', label: 'gone', file: 'gone.mov', at: { src: 'A1', t: 0.5 }, dur: 1 }, // out 0.5–1.5
  ];

  const ctx = await context(P, edit, { W: 1280, H: 720, from: 2.5, to: 4.5, draft: true });
  assert.deepEqual(Object.keys(ctx.overlays), ['g1'], 'b1 is out of range: never opened, so its missing file is fine');
  assert.equal(path.basename(ctx.overlays.g1.file), 'preview.mov');
  assert.equal(path.basename((await context(P, edit, { from: 2.5, to: 4.5 })).overlays.g1.file), 'render.mov');
  await assert.rejects(context(P, edit, { draft: true }), /No such file/, 'the whole timeline does need it');

  const tone = (wav, from) => { // zero crossings per second / 2
    const pcm = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(from), '-t', '0.3', '-i', wav, '-ac', '1', '-ar', '48000', '-f', 's16le', '-']);
    let n = 0;
    for (let i = 2; i < pcm.length; i += 2) if ((pcm.readInt16LE(i - 2) < 0) !== (pcm.readInt16LE(i) < 0)) n++;
    return n / 2 / (pcm.length / 2 / 48000);
  };
  const near = (a, b) => assert.ok(Math.abs(a - b) < b * 0.05, `${a} Hz, expected about ${b}`);
  const checkDraft = async (cached) => {
    const out = path.join(dir, `draft-${cached}.mp4`);
    const r = await render(P, edit, { quality: 'draft', from: 2.5, to: 4.5, out });
    assert.equal(!!r.loudness.cached, cached);
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-count_frames', out], { encoding: 'utf8' })).streams;
    const v = info.find((s) => s.codec_type === 'video'), a = info.find((s) => s.codec_type === 'audio');
    assert.equal(Number(v.nb_read_frames), 60);
    assert.ok(Math.abs(Number(v.duration) - Number(a.duration)) < 0.05, `${v.duration} / ${a.duration}`);
    near(tone(out, 0.1), 440); // c1's last half second
    near(tone(out, 0.6), 880); // and c2 right after the cut
    near(tone(out, 1.5), 880);
    const m = await measureLoudness(out);
    assert.ok(Math.abs(Number(m.input_i) + 14) < 2, `voice at ${m.input_i} LUFS`);
    // Out 4.3: the preview's green half, and the A-roll through its transparent half.
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', '1.8', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 50e6 });
    const at = (x) => [...raw.subarray((360 * 1280 + x) * 3, (360 * 1280 + x) * 3 + 3)];
    const [left, right] = [at(300), at(1000)];
    assert.ok(left[1] > 150 && left[0] < 90, `preview's green on the left, got ${left}`);
    assert.ok(right[0] > 120 && right[1] < 90, `A-roll through the transparent half, got ${right}`);
  };
  await checkDraft(false);
  await makeProxies(P, { ...edit, overlays: [] });
  assert.ok(fs.existsSync(proxyLosslessAudio(P.abs(edit.sources.A1.proxy))));
  await checkDraft(true);
  // An uncached range starts mid-clip, too, and is exactly as long as asked.
  const wav = path.join(dir, 'slice.wav');
  await renderAudio(ctx, wav, { from: 2.5, to: 4.5 });
  assert.ok(Math.abs((await probe(wav)).duration - 2) < 0.001);
  near(tone(wav, 0.1), 440);
});

test('a draft uses a B-roll proxy as it is (already graded), and only while it matches the overlay', async (t) => {
  const dir = tempDir(t), P = project(dir);
  fs.mkdirSync(path.join(dir, 'Edit'));
  ff('-f', 'lavfi', '-i', 'color=c=gray:s=640x360:r=30:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'a.mov'));
  const edit = TL.emptyEdit({ title: 'B', fps: 30, width: 640, height: 360 });
  edit.sources.A1 = { path: 'a.mov', duration: 1 };
  edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 1 }];
  edit.overlays = [{ id: 'b1', kind: 'broll', layer: 'full', label: 'b', file: 'a.mov', at: { src: 'A1', t: 0 }, dur: 1 }];
  await makeProxies(P, edit);
  const input = async (o, opts = { draft: true }) => (await context(P, { ...edit, overlays: [o] }, opts)).overlays.b1;
  const [b1] = edit.overlays;
  const draft = await input(b1);
  assert.deepEqual([draft.file, draft.lut], [P.abs(b1.preview), null]);
  const final = await input(b1, {});
  assert.equal(final.file, P.abs('a.mov'));
  assert.ok(final.lut, 'the original still gets the grade');
  assert.equal((await input({ ...b1, fit: 'contain' })).file, P.abs('a.mov'), 'a stale proxy is not used');
  assert.equal((await input(b1, { draft: true, W: 720, H: 1280 })).file, P.abs('a.mov'), 'proxies are 16:9');
});

test('makeProxies builds overlay proxies side by side, sharing equal ones, and reuses them next time', async (t) => {
  const dir = tempDir(t), P = project(dir);
  fs.mkdirSync(path.join(dir, 'Edit'));
  const colors = ['red', 'green', 'blue', 'yellow', 'white', 'black'];
  for (const c of colors) ff('-f', 'lavfi', '-i', `color=c=${c}:s=320x180:r=30:d=0.5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, `${c}.mp4`));
  ff('-f', 'lavfi', '-i', 'color=c=red:s=320x180', '-frames:v', '1', path.join(dir, 'still.png'));
  const files = [...colors.map((c) => `${c}.mp4`), 'red.mp4', 'still.png'];
  const edit = TL.emptyEdit({ fps: 30, width: 320, height: 180 });
  edit.overlays = files.map((file, i) => ({ id: `o${i}`, kind: i === 7 ? 'image' : 'screen', layer: 'full', file, at: { src: 'A1', t: i }, dur: 0.5 }));
  const logs = [];
  await makeProxies(P, edit, { log: (m) => logs.push(m) });
  for (const o of edit.overlays) assert.equal((await probe(P.abs(o.preview))).video.width, 1920, o.id);
  assert.equal(edit.overlays[0].preview, edit.overlays[6].preview, 'the same file and settings share a proxy');
  assert.equal(new Set(edit.overlays.map((o) => o.preview)).size, 7);
  assert.equal(logs.length, 6, 'and it is encoded once');
  assert.deepEqual(fs.readdirSync(P.proxies).filter((f) => f.includes('.part')), []);

  const previews = edit.overlays.map((o) => o.preview), made = previews.map((p) => fs.statSync(P.abs(p)).mtimeMs);
  await makeProxies(P, edit, { log: (m) => logs.push(m) });
  assert.equal(logs.length, 6);
  assert.deepEqual(edit.overlays.map((o) => o.preview), previews);
  assert.deepEqual(previews.map((p) => fs.statSync(P.abs(p)).mtimeMs), made);
});

test('framing a screen recording with preview: 1080p at 30 fps', async (t) => {
  const dir = tempDir(t);
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=1280x720:r=60:d=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'recording.mp4'));
  const size = async (o) => { const r = await frameRecording(dir, { backgroundLoop: '/nonexistent' }, { autoBlur: false, ...o }); const { video: v } = await probe(r.file); return [v.width, v.height, Math.round(v.fps)]; };
  assert.deepEqual(await size({ preview: true }), [1920, 1080, 30]);
  assert.deepEqual(await size({ preview: true, W: 2160, H: 3840 }), [1080, 1920, 30], 'a portrait edit keeps its shape');
  assert.deepEqual(await size({ W: 1280, H: 720 }), [1280, 720, 60]);
});

test('mapLimit keeps order and the limit, and waits for running work before failing', async () => {
  let running = 0, most = 0, finished = 0;
  const work = (fail) => async (x) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, x === fail ? 1 : 15));
    running--; finished++;
    if (x === fail) throw new Error(`no ${x}`);
    return x * 2;
  };
  assert.deepEqual(await mapLimit([1, 2, 3, 4, 5, 6], 4, work()), [2, 4, 6, 8, 10, 12]);
  assert.equal(most, 4);
  finished = 0;
  await assert.rejects(mapLimit([1, 2, 3, 4, 5, 6], 4, work(1)), /no 1/);
  assert.deepEqual([running, finished], [0, 4]);
});

test('batch graphic render saves succeeded graphics to edit.json even when another scene fails QA', (t) => {
  const dir = cliProject(t, (e, d) => {
    graphic(d, 'good');
    const bad = path.join(d, 'Edit/graphics/bad');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'scene.mjs'), "export const meta = { duration: 1.5, layer: 'full' };\nexport default (ctx) => { ctx.fillStyle = '#ff7a3c'; ctx.fillRect(400, 400, 400, 200); };\n");
    fs.writeFileSync(path.join(bad, 'scene.json'), JSON.stringify({ duration: 1.5, layer: 'full', label: 'bad' }));
    e.overlays = [placedGraphic('good', 0), placedGraphic('bad', 2, { dur: 1.5 })];
  });
  const r = cli(dir, ['graphic', 'render', 'good', 'bad', '--preview']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /bad:.*NO_MOTION/s);
  const good = readEdit(dir).overlays.find((o) => o.id === 'good');
  assert.equal(good.previewOnly, true);
  assert.equal(TL.needsRender(good), false, 'the graphic that passed is saved and will not re-render');
});
