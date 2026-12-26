#!/usr/bin/env node
// A small project to check music and sound effects with: 32 s of (macOS) speech with pauses, its transcript, a
// picture, and three graphics.
//
//   CONTENT_DESK_HOME=<temp> node app/bench/sounds-fixture.mjs <project dir>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { emptyEdit } from '../ui/shared/timeline.mjs';

const P = path.resolve(process.argv[2]), root = path.join(import.meta.dirname, '../..');
if (!process.env.CONTENT_DESK_HOME) throw new Error('set CONTENT_DESK_HOME to a temporary folder');
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
const cd = (...a) => execFileSync('node', [path.join(root, 'editor/bin/cdedit.mjs'), ...a, '--project', P], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const tmp = path.join(P, 'tmp');
for (const d of ['Edit/transcripts', 'Edit/proxies', 'Recordings/TAKE_1', 'tmp', 'Media']) fs.mkdirSync(path.join(P, d), { recursive: true });

// Two short gaps (the music must not move) and two real pauses (it comes up).
const LINES = [[0.8, 'This is how a small team ships a video every single week.'], [4.9, 'First we write it down, then we record, and then we edit.'], [9.6, 'It took nine hours before, and now it takes about one.'],
  [17.2, 'So where did the time go? Mostly into looking for things.'], [21.6, 'Now every take lands in one folder, already cut and labelled.'], [28.8, 'That is the whole idea.']];
const words = [], inputs = [], DUR = 32;
LINES.forEach(([at, text], i) => {
  const f = path.join(tmp, `l${i}.aiff`);
  execFileSync('say', ['-r', '185', '-o', f, text]);
  const wav = path.join(tmp, `l${i}.wav`);
  ff('-i', f, '-af', 'silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse', '-ar', '48000', '-ac', '1', wav);
  const len = (fs.statSync(wav).size - 44) / 96000, ws = text.split(' '), all = ws.reduce((n, w) => n + w.length + 1, 0);
  let t = at;
  for (const w of ws) { const d = (len * (w.length + 1)) / all; words.push({ w, s: +t.toFixed(3), e: +(t + d * 0.94).toFixed(3) }); t += d; }
  inputs.push(['-i', wav, at]);
});
ff(...inputs.flatMap(([a, b]) => [a, b]), '-filter_complex', `${inputs.map(([, , at], i) => `[${i}]adelay=${Math.round(at * 1000)}[a${i}]`).join(';')};${inputs.map((_, i) => `[a${i}]`).join('')}amix=inputs=${inputs.length}:normalize=0,apad=whole_dur=${DUR},atrim=end=${DUR}[o]`, '-map', '[o]', path.join(tmp, 'voice.wav'));
const take = path.join(P, 'Recordings/TAKE_1/TAKE_1.mov');
ff('-f', 'lavfi', '-i', `gradients=s=1280x720:c0=#3a2c22:c1=#14181c:x0=0:y0=0:x1=1280:y1=720:speed=0.01:r=30:d=${DUR}`, '-i', path.join(tmp, 'voice.wav'), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '15', '-c:a', 'aac', '-b:a', '192k', take);
fs.rmSync(tmp, { recursive: true });
ff('-f', 'lavfi', '-i', 'sine=f=330:d=1.2:r=44100', '-af', 'afade=t=out:d=1.1', path.join(P, 'Media/My ding.wav'));

const e = emptyEdit({ title: 'Test Project', width: 1280, height: 720 });
e.sources.A1 = { path: 'Recordings/TAKE_1/TAKE_1.mov', duration: DUR, width: 1280, height: 720, fps: 30 };
e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 13.2 }, { id: 'c2', src: 'A1', in: 14, out: DUR }];
e.audio.preset = 'neutral';
e.styleOverrides = { 'audio.preset': { value: 'neutral', reason: 'a synthetic voice' } };
fs.writeFileSync(path.join(P, 'Edit/edit.json'), JSON.stringify(e, null, 2));
fs.writeFileSync(path.join(P, 'Edit/transcripts/A1.json'), JSON.stringify({ words }));
const graphics = [['g1', 'pipeline', 4.7, 4.6, { steps: [{ label: 'write' }, { label: 'record' }, { label: 'edit' }], beats: [0.3, 1.5, 2.7] }], ['g2', 'gauge-ring', 10.1, 3.1, { percent: 89, label: 'less time', landAt: 1.3 }], ['g3', 'badge-callout', 20.9, 3.5, { label: 'one folder' }]];
for (const [id, tpl, , dur, props] of graphics) cd('graphic', 'new', id, '--template', tpl, '--props', JSON.stringify(props), '--dur', String(dur));
cd('graphic', 'render', ...graphics.map((g) => g[0]), '--preview');
cd('batch', '--ops', JSON.stringify(graphics.map(([id, , at, dur]) => ({ op: 'place', id, at: `out@${at}`, dur }))));
cd('proxy');
cd('strip');
console.log(P);
