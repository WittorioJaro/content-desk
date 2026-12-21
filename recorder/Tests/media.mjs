// Run from the repo root via make test-media. Only the temporary project receives writes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { project } from '../../editor/lib/config.mjs';
import { render } from '../../editor/lib/render.mjs';
import { emptyEdit } from '../../app/ui/shared/timeline.mjs';

const ff = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', ...args], { maxBuffer: 64 << 20 });
function cadence(file, fps) {
  // Presentation order, not decode order (B frames).
  const pts = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 64 << 20 })
    .trim().split(/\s+/).map(Number).sort((a, b) => a - b);
  assert(pts.length > 1 && pts.every(Number.isFinite), 'missing video timestamps');
  const gaps = [];
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i] - pts[i - 1];
    if (dt > 1.5 / fps || dt <= 0) gaps.push({ at: pts[i - 1], ms: Math.round(dt * 1000) });
  }
  return { frames: pts.length, gaps: gaps.length, first: gaps[0], worst: gaps.sort((a,b) => b.ms - a.ms)[0] };
}

if (process.argv[2] === '--audit') {
  const fps = Number(process.argv[4]);
  assert(Number.isFinite(fps) && fps > 0, 'usage: --audit file.mov expectedFPS');
  const result = cadence(process.argv[3], fps);
  console.log(JSON.stringify(result));
  process.exitCode = result.gaps ? 1 : 0;
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-media-'));
  try { await exercise(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function exercise(dir) {
  const P = project(dir);
  const phone = P.abs('phone.mov'), mic = P.abs('mic.wav'), synced = P.abs('synced.mov');
  // One white frame and one loud noise burst a third of a second into every second.
  // Continuous seeded low-level noise provides a unique waveform for the sync engine.
  ff('-f', 'lavfi', '-i', "color=black:s=320x180:r=30:d=72,drawbox=color=white:t=fill:enable='eq(mod(n,30),10)'",
    '-f', 'lavfi', '-i', "anoisesrc=r=48000:d=72:seed=73,volume='if(between(mod(t,1),0.333,0.38),0.5,0.015)':eval=frame",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le', phone);
  ff('-i', phone, '-vn', '-af', 'asetrate=47998,aresample=48000,adelay=375', mic);
  execFileSync('recorder/build/recoverycheck', [phone], { stdio: 'inherit' });
  const env = { ...process.env };
  delete env.SYNC_DEBUG;
  const report = JSON.parse(execFileSync('recorder/build/mediacheck', [phone, mic, synced], { encoding: 'utf8', env }));
  console.log(report);
  assert.equal(report.method, 'audio-match');
  assert(Math.abs(report.offsetSeconds - 0.375) < 0.002 && Math.abs(report.driftPPM - 41.67) < 10);
  assert.equal(cadence(synced, 30).gaps, 0);
  const short = P.abs('disconnected.wav'), fallback = P.abs('fallback.mov');
  ff('-i', mic, '-t', '4', short);
  const rescue = JSON.parse(execFileSync('recorder/build/mediacheck', [phone, short, fallback], { encoding: 'utf8', env }));
  assert.equal(rescue.method, 'phone');
  assert.match(rescue.warnings.join(' '), /ended early/);
  const audioHash = file => ff('-i', file, '-map', '0:a:0', '-f', 'md5', '-').toString();
  assert.equal(audioHash(fallback), audioHash(phone));
  const damaged = P.abs('missing.mov');
  ff('-i', phone, '-t', '2', '-an', '-vf', "select='not(between(n,20,24))'", '-fps_mode', 'vfr', damaged);
  assert.equal(cadence(damaged, 30).worst.ms, 200);
  const nativeTiming = movie => JSON.parse(execFileSync('recorder/build/mediacheck', [movie], { encoding: 'utf8' }));
  assert.equal(nativeTiming(synced).gaps, 0);
  const detected = nativeTiming(damaged);
  assert.equal(detected.gaps, 1);
  assert(Math.abs(detected.longestIntervalMs - 200) < 1);
  const edit = emptyEdit({ title: 'alignment', width: 320, height: 180 });
  edit.sources.A1 = { path: 'synced.mov', duration: 72 };
  edit.clips = [1, 35, 69].map((t, i) => ({ id: 'c' + i, src: 'A1', in: t, out: t + 2 }));
  const { file } = await render(P, edit, { codec: 'h264', chunkSeconds: 1.5 });
  const excerpt = await render(P, { ...edit, fps: 29.981 }, {
    codec: 'hevc', from: 1, to: 5, out: P.abs('excerpt.mp4'),
  });
  assert.equal(cadence(excerpt.file, 29.981).frames, 120);
  assert.deepEqual(fs.readdirSync(P.work), []);
  console.log('PASS: fractional-rate HEVC excerpt retains all 120 frames and clears scratch');
  const result = cadence(file, 30);
  assert.equal(result.frames, 180);
  assert.equal(result.gaps, 0);
  const pixels = ff('-i', file, '-vf', 'scale=1:1,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-');
  const audio = ff('-i', file, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-');
  const samples = new Float32Array(audio.buffer, audio.byteOffset, audio.length / 4);
  assert.equal(pixels.length, 180);
  assert(Math.abs(samples.length - 288000) < 1600);
  for (let i = 0; i < pixels.length; i++) assert.equal(pixels[i] > 128, i % 30 === 10, 'flash at frame ' + i);
  for (let s = 0; s < 6; s++) {
    const power = Array.from({ length: 100 }, (_, i) => {
      const start = s * 48000 + i * 480;
      return samples.subarray(start, start + 480).reduce((sum, v) => sum + v * v, 0);
    });
    const peak = Math.max(...power);
    const onset = power.findIndex(v => v >= peak / 4);
    assert(peak > 0 && Math.abs(onset - 100 / 3) < 3.34, 'audio onset at ' + s + 's + ' + onset * 10 + 'ms');
  }
  console.log('PASS: injected gap detected, 180 decoded frames, 6 flash/burst pairs within one frame across cuts and render chunks');
}
