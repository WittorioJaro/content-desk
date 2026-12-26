// `cdedit captions` and captions in `cdedit batch`, through the CLI the agent uses, and the export drawing the same
// edited captions as the window.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { emptyEdit } from '../../app/ui/shared/timeline.mjs';
import * as CAP from '../../app/ui/shared/captions.mjs';
import { ensureFonts } from '../lib/scene/runtime.mjs';
import { requireBrandKit, loadSettings } from '../lib/config.mjs';

const CDEDIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/cdedit.mjs');
const said = 'We asked cloud to build a tiny desk app. It took nine months and a lot of tea.'.split(' ');
const words = said.map((w, i) => ({ w, s: +(0.5 + i * 0.35).toFixed(3), e: +(0.5 + i * 0.35 + 0.3).toFixed(3) }));

function project(t, media = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-captions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'Edit/transcripts'), { recursive: true });
  if (media) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x406080:s=1280x720:r=30:d=8', '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=8:a=0.1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'pcm_s16le', path.join(dir, 'take.mov')]);
  else fs.writeFileSync(path.join(dir, 'take.mov'), '');
  const e = emptyEdit({ title: 'Tea & desks', fps: 30, width: 1280, height: 720 });
  e.sources.A1 = { path: 'take.mov', duration: 8, fps: 30, width: 1280, height: 720 };
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 8 }];
  fs.writeFileSync(path.join(dir, 'Edit/edit.json'), JSON.stringify(e));
  fs.writeFileSync(path.join(dir, 'Edit/transcripts/A1.json'), JSON.stringify({ words }));
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'Edit/edit.json'), 'utf8'));
  const env = { ...process.env };
  delete env.CDEDIT_AGENT;
  const run = (...args) => spawnSync(process.execPath, [CDEDIT, ...args, '--project', dir], { encoding: 'utf8', env });
  const good = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const list = () => JSON.parse(good('captions', 'list', '--json')).cues;
  return { dir, read, run, good, list };
}

test('an agent proofreads: list, set by id and by time, fix, split, merge, hide, add, reset, off and on', (t) => {
  const { read, run, good, list } = project(t);
  assert.match(run('captions', 'set', '1', '--text', 'x').stderr, /captions are off/);
  good('captions', 'on', '--style', 'boxed', '--position', 'top', '--size', '1.2', '--accent', '#33c9a6', '--words', '3', '--no-upper');
  assert.deepEqual(read().captions, { style: 'boxed', position: 'top', size: 1.2, accent: '#33c9a6', words: 3, upper: false });
  assert.match(good('captions', 'fix', 'cloud=Claude'), /Claude.*1 caption/);
  assert.match(good('captions', 'list'), /A1@0\.5 .*We asked Claude/);
  assert.match(good('captions', 'set', '0:00.8', '--text', 'We asked Claude Code'), /k1 .*We asked Claude Code/);
  // The automatic id still finds it once it's changed.
  good('captions', 'set', 'A1@0.5', '--style', 'punch', '--end', '1.62');
  assert.equal(read().captions.cues.length, 1);
  assert.equal(read().captions.cues[0].style, 'punch');
  good('captions', 'split', 'k1', '--at', '0.8');
  assert.deepEqual(list().slice(0, 2).map((c) => c.text), ['We', 'asked Claude Code']);
  good('captions', 'merge', 'k1');
  assert.equal(list()[0].text, 'We asked Claude Code');
  good('captions', 'hide', '2');
  assert.ok(list()[1].hidden);
  good('captions', 'add', '7', '--text', 'The end', '--dur', '0.8');
  assert.deepEqual(list().at(-1), { ...list().at(-1), text: 'The end', start: 7, end: 7.8, free: true });
  assert.match(run('captions', 'hide', '7.9').stderr, /no caption at/);
  good('captions', 'off');
  assert.equal(read().captions.on, false);
  assert.match(good('check'), /valid/);
  good('captions', 'on');
  assert.equal(list()[0].text, 'We asked Claude Code');
  good('captions', 'reset', 'all');
  assert.ok(list().every((c) => c.auto));
  good('captions', 'fix', 'cloud=');
  assert.equal(list()[0].text, 'We asked cloud');
  assert.match(run('captions', 'on', '--style', 'neon').stderr, /pop, karaoke/);
  assert.match(run('captions', 'on', '--size', '7').stderr, /size must be between/);
});

test('batch: all of it or none', (t) => {
  const { read, run, good, list } = project(t);
  const ops = [{ op: 'captions', action: 'on', style: 'clean', upper: false }, { op: 'captions', action: 'fix', words: { cloud: 'Claude' } }, { op: 'captions', action: 'set', at: 'out@4', text: 'It took ages' }, { op: 'zoom', at: 'out@1', dur: 2, to: 1.1, style: 'punch' }];
  const bad = run('batch', '--ops', JSON.stringify([...ops, { op: 'captions', action: 'hide', id: 'k9' }]));
  assert.match(bad.stderr, /operation 5 .*k9.*Nothing was changed/s);
  assert.equal(read().captions, undefined);
  good('batch', '--ops', JSON.stringify(ops));
  assert.equal(read().captions.upper, false);
  assert.ok(list().some((c) => c.text === 'It took ages'));
  assert.equal(read().zooms.length, 1);
});

test('srt goes next to the exports', (t) => {
  const { dir, good } = project(t);
  const out = good('captions', 'srt').trim();
  const file = path.join(dir, 'Exports', 'Tea & desks.srt');
  assert.ok(out.startsWith(fs.realpathSync(dir)) || out.startsWith(dir));
  assert.match(fs.readFileSync(file, 'utf8'), /^1\n00:00:00,\d+ --> .*\nWe asked cloud to build a tiny desk app\.\n\n2\n/);
});

test('the export shows edited captions exactly as the window draws them', { timeout: 120000 }, (t) => {
  ensureFonts(requireBrandKit(loadSettings()));
  const { dir, read, good } = project(t, true);
  good('captions', 'on', '--style', 'boxed');
  good('captions', 'set', '0.8', '--text', 'We asked Claude Code');
  good('captions', 'set', '4', '--text', 'NINE MONTHS', '--style', 'punch', '--position', 'top');
  const file = path.join(dir, 'out.mp4');
  good('render', '--draft', '--from', '0', '--to', '5', '--out', file);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=out_color_matrix=bt709:out_range=pc,format=rgba', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 1e9 });
  const W = 1280, H = 720, size = W * H * 4, e = read();
  const cues = CAP.captionCues(e, { A1: words }), settings = CAP.captionSettings(e);
  let inked = 0;
  for (const f of [20, 40, 47, 100, 132, 140]) {
    const px = raw.subarray(f * size, (f + 1) * size), cv = createCanvas(W, H), ctx = cv.getContext('2d');
    // The flat background as it came out of the grade, with the window's drawing on it.
    ctx.putImageData(new ImageData(Uint8ClampedArray.from({ length: size }, (_, i) => (i % 4 === 3 ? 255 : px[(H / 2) * W * 4 + 40 + (i % 4)])), W, H), 0, 0);
    CAP.drawCaptions(ctx, f / 30, cues, { settings, frame: CAP.captionFrame(e), scale: W / 1920 });
    const want = cv.data();
    let off = 0, ink = 0;
    for (let i = 0; i < size; i += 4) {
      if (Math.abs(want[i] - want[40]) + Math.abs(want[i + 2] - want[42]) > 40) ink++;
      if (Math.abs(want[i + 1] - px[i + 1]) > 60) off++; // luma: the draft's chroma is subsampled
    }
    inked += ink;
    assert.ok(off < Math.max(150, ink * 0.03), `frame ${f}: ${off} of ${ink} pixels differ`);
  }
  assert.ok(inked > 50000, `${inked}`);
});
