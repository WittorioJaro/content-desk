// Targeted regression tests for media integrity and timing in render.mjs, flat.mjs, and proxy.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { render, context, chunkArgs, renderAudio, pipGeometry } from '../lib/render.mjs';
import { makeFlat } from '../lib/flat.mjs';
import { makeProxies } from '../lib/proxy.mjs';
import { probe } from '../lib/media.mjs';
import { smoothCursorPath, computeAutoZooms, frameRecording } from '../lib/screen.mjs';
import { emptyEdit } from '../../app/ui/shared/timeline.mjs';

function makeProject(root) {
  const P = {
    root,
    edit: path.join(root, 'Edit'),
    work: path.join(root, 'Edit', 'work'),
    luts: path.join(root, 'Edit', 'luts'),
    exports: path.join(root, 'Exports'),
    proxies: path.join(root, 'Edit', 'proxies'),
    transcripts: path.join(root, 'Edit', 'transcripts'),
    title: 'Test',
    abs: (p) => (path.isAbsolute(p) ? p : path.join(root, p)),
    rel: (p) => path.relative(root, p),
  };
  fs.mkdirSync(P.work, { recursive: true });
  return P;
}

function ffprobeJson(file, extra = []) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', ...extra, file], { encoding: 'utf8' }));
}

function sampleCenterPixels(videoFile, W, H, frames) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', videoFile, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 50e6 });
  const fsz = W * H * 3;
  const cx = Math.floor(W / 2), cy = Math.floor(H / 2);
  const out = [];
  for (let f = 0; f < frames; f++) {
    const off = f * fsz + (cy * W + cx) * 3;
    out.push([raw[off], raw[off + 1], raw[off + 2]]);
  }
  return out;
}

test('render.mjs: exact overlay frame placement at 29.97 fps has no 1-frame shift or final-frame dropout', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-ov-ntsc-'));
  try {
    const P = makeProject(tmp);
    const blue = path.join(tmp, 'blue.mov');
    const green = path.join(tmp, 'green.mov');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30000/1001:d=1', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', blue]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=30000/1001:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', green]);

    const edit = emptyEdit({ title: 'NTSC-OV', fps: 29.97, width: 320, height: 180 });
    edit.sources.A1 = { path: 'blue.mov', duration: 1, fps: 29.97, width: 320, height: 180 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 1 }];
    // Start at frame 2 (2 * 1001/30000 = 0.066733s, where toFixed(5) previously truncated PTS by 1 frame) for 5 frames (f2..f6).
    edit.overlays = [{ id: 'o1', kind: 'broll', layer: 'full', file: 'green.mov', at: { src: 'A1', t: 2 * 1001 / 30000 }, dur: 5 * 1001 / 30000, label: 'g' }];

    const ctx = await context(P, edit);
    const out = path.join(tmp, 'chunk.mp4');
    execFileSync('ffmpeg', chunkArgs(ctx, 0, 10, out, 'h264'));
    const px = sampleCenterPixels(out, 320, 180, 10);
    const colors = px.map(([r, g, b]) => (g > b ? 'GREEN' : 'BLUE'));
    assert.deepEqual(colors, ['BLUE', 'BLUE', 'GREEN', 'GREEN', 'GREEN', 'GREEN', 'GREEN', 'BLUE', 'BLUE', 'BLUE']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render.mjs: overlay fadeOut and fadeIn span chunk boundaries smoothly without crashing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-fade-chunk-'));
  try {
    const P = makeProject(tmp);
    const black = path.join(tmp, 'black.mov');
    const white = path.join(tmp, 'white.mov');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=1.2', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', black]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=30:d=1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', white]);

    const edit = emptyEdit({ title: 'FadeChunk', fps: 30, width: 320, height: 180 });
    edit.sources.A1 = { path: 'black.mov', duration: 1.2, fps: 30, width: 320, height: 180 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 1.2 }];
    // Chunk boundary at 0.5s (frame 15). Overlay runs 0.1..0.7s with fadeOut=0.4s (fadeOut starts at 0.3s in chunk 0, ends at 0.7s in chunk 1).
    edit.overlays = [{ id: 'o1', kind: 'graphic', layer: 'full', file: 'white.mov', at: { src: 'A1', t: 0.1 }, dur: 0.6, fadeOut: 0.4, label: 'w' }];

    const out = path.join(P.exports, 'fade.mp4');
    await render(P, edit, { quality: 'final', codec: 'h264', chunkSeconds: 0.5, out });
    assert.ok(fs.existsSync(out));

    // Verify smooth monotonic fade across the chunk boundary (frames 13, 14 in chunk 0 -> 15, 16, 17, 18 in chunk 1).
    const px = sampleCenterPixels(out, 320, 180, 24);
    const luma = px.map(([r]) => r);
    assert.ok(luma[5] > 200, `overlay should be bright during hold (f5=${luma[5]})`);
    assert.ok(luma[13] > luma[14] && luma[14] > luma[15] && luma[15] > luma[16] && luma[16] > luma[17],
      `fadeOut should decrease monotonically across chunk boundary f13..f17: ${JSON.stringify(luma.slice(12, 21))}`);
    assert.ok(luma[21] < 20, `after overlay ends, frame should return to black (f21=${luma[21]})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render.mjs: short audio tail pads without A/V drift and 29.97 multi-chunk render keeps exact frame count', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-av-sync-'));
  try {
    const P = makeProject(tmp);
    // 1. Source whose audio stream is 100ms shorter than its 3.0s video stream.
    const shortA = path.join(tmp, 'short-a.mov');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=3.0',
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2.90',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', shortA,
    ]);
    const eShort = emptyEdit({ title: 'ShortA', fps: 30, width: 320, height: 180 });
    eShort.sources.A1 = { path: 'short-a.mov', duration: 3.0, fps: 30, width: 320, height: 180 };
    eShort.clips = [
      { id: 'c1', src: 'A1', in: 2.0, out: 3.0 }, // 1.0s video, only 0.90s audio
      { id: 'c2', src: 'A1', in: 0.0, out: 1.0 },
    ];
    const ctxS = await context(P, eShort);
    const wavS = path.join(P.work, 'short.wav');
    await renderAudio(ctxS, wavS);
    const prWav = await probe(wavS);
    assert.ok(Math.abs(prWav.duration - 2.0) < 0.01, `expected padded audio duration ~2.000s, got ${prWav.duration}s`);

    // 2. 29.97 fps multi-chunk render preserves all 150 frames without -shortest dropping the final frame.
    const ntsc = path.join(tmp, 'ntsc.mov');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30000/1001:d=5',
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=5',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', ntsc,
    ]);
    const eNtsc = emptyEdit({ title: 'NTSC', fps: 29.97, width: 320, height: 180 });
    eNtsc.sources.A1 = { path: 'ntsc.mov', duration: 5, fps: 29.97, width: 320, height: 180 };
    eNtsc.clips = [{ id: 'c1', src: 'A1', in: 0, out: 2.5 }, { id: 'c2', src: 'A1', in: 2.5, out: 5.0 }];
    const outNtsc = path.join(P.exports, 'ntsc.mp4');
    await render(P, eNtsc, { quality: 'final', codec: 'h264', chunkSeconds: 1.5, out: outNtsc });
    const info = ffprobeJson(outNtsc, ['-show_streams', '-count_frames']);
    const v = info.streams.find((s) => s.codec_type === 'video');
    const a = info.streams.find((s) => s.codec_type === 'audio');
    assert.equal(Number(v.nb_read_frames), 150, 'must keep all 150 NTSC frames');
    assert.ok(Math.abs(Number(v.duration) - Number(a.duration)) < 0.02, `video (${v.duration}s) and audio (${a.duration}s) must match`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render.mjs: handles portrait PiP, sub-ms tail zooms, and apostrophes/brackets in LUT paths', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-edge-'));
  const root = path.join(base, "Bob's [Test], v1:2");
  fs.mkdirSync(root, { recursive: true });
  try {
    const g = pipGeometry(180, 320);
    assert.ok(g.q <= 180 && g.cx >= 0 && g.cy >= 0 && g.D <= 180, `invalid portrait pipGeometry: ${JSON.stringify(g)}`);

    const P = makeProject(root);
    const port = path.join(root, 'port.mov');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=30:d=1',
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', port,
    ]);
    const edit = emptyEdit({ title: 'Edge', fps: 30, width: 180, height: 320 });
    edit.sources.A1 = { path: 'port.mov', duration: 1, fps: 30, width: 180, height: 320 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 1 }];
    edit.overlays = [{ id: 'o1', kind: 'screen', layer: 'full', style: 'pip', file: 'port.mov', at: { src: 'A1', t: 0.1 }, dur: 0.6, label: 'p' }];
    // Sub-ms zoom at the very end of the timeline where round3(start) === round3(end)
    edit.zooms = [{ id: 'z1', at: { src: 'A1', t: 0.9999 }, dur: 1.0, to: 1.2, style: 'push' }];

    const out = path.join(P.exports, 'edge.mp4');
    await render(P, edit, { quality: 'final', codec: 'h264', out });
    assert.ok(fs.existsSync(out));
    const pr = await probe(out);
    assert.equal(pr.video.width, 180);
    assert.equal(pr.video.height, 320);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('flat.mjs: deduplicates duplicate clips, pads short video tails, and keeps exact NTSC frame durations', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-flat-int-'));
  try {
    const P = makeProject(tmp);

    // 1. Short video tail (1.90s video + 2.00s audio) + duplicate clips in same makeFlat call
    const shortV = path.join(tmp, 'short-v.mp4');
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=1.90',
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2.00',
      '-c:v', 'h264_videotoolbox', '-b:v', '800k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', shortV,
    ]);
    const prShort = await probe(shortV);
    const fl1 = await makeFlat(P, [
      ['short-v.mp4', 1.0, prShort.duration],
      ['short-v.mp4', 0.2, 0.7],
      ['short-v.mp4', 0.2, 0.7], // exact duplicate slice
    ], 30);
    const info1 = ffprobeJson(P.abs(fl1.file), ['-show_streams', '-count_frames']);
    const v1 = info1.streams.find((s) => s.codec_type === 'video');
    const a1 = info1.streams.find((s) => s.codec_type === 'audio');
    const expectedFrames = fl1.segs.reduce((acc, g) => acc + g.frames, 0);
    assert.equal(Number(v1.nb_read_frames), expectedFrames, 'flat video must never drop frames on short tails');
    assert.ok(Math.abs(Number(v1.duration) - Number(a1.duration)) < 0.04, `video (${v1.duration}s) and audio (${a1.duration}s) must stay in sync`);

    // 2. Exact frame durations at 59.94 fps and 23.976 fps (no 500/501 or 1251/1252 timescale jitter)
    for (const [fps, fpsR, expectedTickDur] of [[59.94, '60000/1001', 2002], [23.976, '24000/1001', 5005]]) {
      const src = path.join(tmp, `src-${fps}.mp4`);
      execFileSync('ffmpeg', [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `color=c=blue:s=320x180:r=${fpsR}:d=2.5`,
        '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2.5',
        '-c:v', 'h264_videotoolbox', '-b:v', '800k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
      ]);
      const fl = await makeFlat(P, [[path.basename(src), 0, 2.0]], fps);
      const info = ffprobeJson(P.abs(fl.file), ['-show_streams', '-show_frames', '-select_streams', 'v:0', '-read_intervals', '%+#12']);
      assert.equal(info.streams[0].time_base, '1/120000');
      const durs = info.frames.map((fr) => fr.duration);
      assert.ok(durs.every((d) => d === expectedTickDur), `expected uniform ${expectedTickDur} tick frame durations at ${fps} fps, got ${JSON.stringify(durs)}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('proxy.mjs: honors fit=contain, preserves alpha overlays, and handles special chars in LUT paths', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-proxy-int-'));
  const root = path.join(base, "Alice's [Project]");
  fs.mkdirSync(root, { recursive: true });
  try {
    const P = makeProject(root);
    const src = path.join(root, 'A1.mov');
    const tall = path.join(root, 'tall.mov');
    const alpha = path.join(root, 'alpha.mov');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=1', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', src]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=yellow:s=180x320:r=30:d=0.6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tall]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red@0.5:s=320x180:r=30:d=0.6,format=yuva444p10le', '-c:v', 'prores_ks', '-profile:v', '4444', alpha]);

    const edit = emptyEdit({ title: 'ProxyInt', fps: 30, width: 320, height: 180 });
    edit.sources.A1 = { path: 'A1.mov', duration: 1, fps: 30, width: 320, height: 180 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 1 }];
    edit.overlays = [
      { id: 'o1', kind: 'screen', layer: 'full', fit: 'contain', file: 'tall.mov', at: { src: 'A1', t: 0 }, dur: 0.5, label: 'tall' },
      { id: 'o2', kind: 'graphic', layer: 'over', file: 'alpha.mov', at: { src: 'A1', t: 0.5 }, dur: 0.5, label: 'alpha' },
    ];

    await makeProxies(P, edit);
    assert.ok(fs.existsSync(P.abs(edit.sources.A1.proxy)), 'source proxy built despite apostrophe/brackets in path');

    // fit=contain portrait overlay must have dark pillarbox bars on top-left corner, not cropped yellow.
    const pxTall = execFileSync('ffmpeg', ['-v', 'error', '-i', P.abs(edit.overlays[0].preview), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 50e6 });
    assert.ok(pxTall[0] < 30 && pxTall[1] < 30 && pxTall[2] < 30, `expected dark pillarbox on contain overlay, got [${pxTall[0]},${pxTall[1]},${pxTall[2]}]`);

    // Transparent video overlay must produce .mov with alpha preserved (~128).
    assert.match(edit.overlays[1].preview, /\.mov$/, 'alpha overlay proxy must use .mov container');
    const pxAlpha = execFileSync('ffmpeg', ['-v', 'error', '-i', P.abs(edit.overlays[1].preview), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { maxBuffer: 50e6 });
    assert.ok(pxAlpha[3] >= 110 && pxAlpha[3] <= 145, `expected preserved semi-transparent alpha (~127), got ${pxAlpha[3]}`);

    // No leftover .part files
    const leftovers = fs.readdirSync(P.proxies).filter((f) => f.includes('.part.'));
    assert.deepEqual(leftovers, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('render.mjs: overlapping full-frame fadeOut and crossfade animate directly into next B-roll with zero A-roll bleed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-broll-trans-'));
  try {
    const P = makeProject(tmp);
    const blue = path.join(tmp, 'aroll-blue.mov');
    const red = path.join(tmp, 'b1-red.mov');
    const green = path.join(tmp, 'b2-green.mov');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', blue]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', red]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', green]);

    // 1. b1 (red) has fadeOut=0.4 over [0.6, 1.0); b2 (green) starts at 0.6 underneath b1 -> red fades directly into green, NEVER blue (A-roll).
    const e1 = emptyEdit({ title: 'FadeOutIntoB2', fps: 30, width: 320, height: 180 });
    e1.sources.A1 = { path: 'aroll-blue.mov', duration: 2, fps: 30, width: 320, height: 180 };
    e1.clips = [{ id: 'c1', src: 'A1', in: 0, out: 2 }];
    e1.overlays = [
      { id: 'b1', kind: 'broll', layer: 'full', file: 'b1-red.mov', at: { src: 'A1', t: 0 }, dur: 1.0, fadeOut: 0.4, label: 'red' },
      { id: 'b2', kind: 'broll', layer: 'full', file: 'b2-green.mov', at: { src: 'A1', t: 0.6 }, dur: 1.4, label: 'green' },
    ];
    const ctx1 = await context(P, e1);
    const out1 = path.join(tmp, 'fadeout-into-b2.mp4');
    execFileSync('ffmpeg', chunkArgs(ctx1, 0, 60, out1, 'h264'));
    const px1 = sampleCenterPixels(out1, 320, 180, 60);
    // Before transition (f10): pure red
    assert.ok(px1[10][0] > 180 && px1[10][1] < 40 && px1[10][2] < 40, `f10 should be red, got ${px1[10]}`);
    // Mid transition (f24 = 0.8s): blend of red + green, ZERO blue A-roll!
    assert.ok(px1[24][0] > 60 && px1[24][1] > 40 && px1[24][2] < 35, `f24 should blend red->green without blue A-roll, got ${px1[24]}`);
    // Across ALL 60 frames: blue channel never spikes (A-roll NEVER appears for even 1 frame!)
    for (let f = 0; f < 60; f++) {
      assert.ok(px1[f][2] < 40, `A-roll (blue) leaked on frame ${f}: rgb=${JSON.stringify(px1[f])}`);
    }
    // After transition (f35): pure green
    assert.ok(px1[35][1] > 100 && px1[35][0] < 40 && px1[35][2] < 40, `f35 should be green, got ${px1[35]}`);

    // 2. Crossfade (both b1 fadeOut=0.4 and b2 fadeIn=0.4 overlapped on [0.6, 1.0)): b1 stays opaque underneath b2's fadeIn -> zero blue bleed!
    const e2 = emptyEdit({ title: 'Crossfade', fps: 30, width: 320, height: 180 });
    e2.sources.A1 = { path: 'aroll-blue.mov', duration: 2, fps: 30, width: 320, height: 180 };
    e2.clips = [{ id: 'c1', src: 'A1', in: 0, out: 2 }];
    e2.overlays = [
      { id: 'b1', kind: 'broll', layer: 'full', file: 'b1-red.mov', at: { src: 'A1', t: 0 }, dur: 1.0, fadeOut: 0.4, label: 'red' },
      { id: 'b2', kind: 'broll', layer: 'full', file: 'b2-green.mov', at: { src: 'A1', t: 0.6 }, dur: 1.4, fadeIn: 0.4, label: 'green' },
    ];
    const ctx2 = await context(P, e2);
    const out2 = path.join(tmp, 'crossfade.mp4');
    execFileSync('ffmpeg', chunkArgs(ctx2, 0, 60, out2, 'h264'));
    const px2 = sampleCenterPixels(out2, 320, 180, 60);
    assert.ok(px2[24][0] > 60 && px2[24][1] > 40 && px2[24][2] < 35, `crossfade f24 should blend red->green without blue bleed, got ${px2[24]}`);
    for (let f = 0; f < 60; f++) {
      assert.ok(px2[f][2] < 40, `A-roll (blue) leaked during crossfade on frame ${f}: rgb=${JSON.stringify(px2[f])}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('screen quality: 1080p screen proxies, 60fps 10-bit HEVC framing with spring cursor & auto-zoom, and rounded corner A-roll PiP', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-screen-hq-'));
  try {
    const P = makeProject(tmp);
    const arollRed = path.join(tmp, 'aroll.mov');
    const scrDir = path.join(tmp, 'Edit', 'screens', 'demo');
    fs.mkdirSync(scrDir, { recursive: true });
    const scrRec = path.join(scrDir, 'recording.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=2', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', arollRed]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=1920x1080:r=60:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', scrRec]);

    // 1. Spring cursor smoother + click auto-zoom + 10-bit 60fps HEVC framing
    const samples = Array.from({ length: 120 }, (_, i) => ({
      t: i / 60,
      x: 0.2 + (i / 120) * 0.5 + (i % 2 === 0 ? 0.015 : -0.015), // noisy jitter
      y: 0.3 + (i / 120) * 0.3,
      down: i >= 45 && i <= 48,
    }));
    const clicks = [{ t: 0.75, x: 0.45, y: 0.45 }];
    const smooth = smoothCursorPath(samples, clicks, 60, 2);
    assert.equal(smooth.length, 120);
    // Verify high-frequency jitter is smoothed out (step-to-step acceleration much smaller than raw +/-0.03 flip)
    const rawDiff = Math.abs(samples[21].x - samples[20].x);
    const smoothDiff = Math.abs(smooth[21].x - smooth[20].x);
    assert.ok(smoothDiff < rawDiff * 0.4, `spring smoother should suppress jitter: raw=${rawDiff}, smooth=${smoothDiff}`);
    const zooms = computeAutoZooms(clicks, 2, { scale: 1.4 });
    assert.equal(zooms.length, 1);

    fs.writeFileSync(path.join(scrDir, 'cursor.json'), JSON.stringify({ version: 1, fps: 60, width: 1920, height: 1080, scale: 2, samples, clicks }));
    const framed = await frameRecording(scrDir, { backgroundLoop: '/nonexistent' }, { W: 1280, H: 720, autoZoom: true, zoomScale: 1.35, cursor: true });
    assert.equal(framed.fps, 60, '60fps screen recording must preserve 60fps when framed');
    assert.equal(framed.cursor, true);
    assert.equal(framed.zooms, 1);
    const prFramed = await probe(framed.file);
    assert.equal(prFramed.video.codec, 'hevc');
    assert.ok(prFramed.video.fps >= 59, `expected 60fps framed screen, got ${prFramed.video.fps}`);

    // 2. Screen recording proxy must upgrade to crisp 1920x1080 (not blurry 960x540)
    const edit = emptyEdit({ title: 'Explainer', fps: 30, width: 640, height: 360 });
    edit.sources.A1 = { path: 'aroll.mov', duration: 2, fps: 30, width: 640, height: 360 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 2 }];
    edit.overlays = [{
      id: 's1', kind: 'screen', layer: 'full', file: path.relative(tmp, framed.file),
      at: { src: 'A1', t: 0 }, dur: 2, label: 'demo',
      style: 'pip', pipShape: 'rounded', pipPos: 'bottom-left', pipSize: 0.32,
    }];
    await makeProxies(P, edit);
    const prProxy = await probe(P.abs(edit.overlays[0].preview));
    assert.equal(prProxy.video.width, 1920, 'screen proxy must be 1920px wide for readable UI text');
    assert.equal(prProxy.video.height, 1080);

    // 3. Export with rounded bottom-left A-roll PiP: red A-roll appears in bottom-left card, blue screen in bottom-right!
    const ctx = await context(P, edit);
    const out = path.join(tmp, 'explainer-pip.mp4');
    execFileSync('ffmpeg', chunkArgs(ctx, 10, 20, out, 'h264'));
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    const at = (x, y) => { const o = (y * 640 + x) * 3; return [raw[o], raw[o + 1], raw[o + 2]]; };
    const bl = at(85, 290); // inside bottom-left rounded A-roll card
    const br = at(540, 290); // bottom-right (screen recording, no PiP here)
    assert.ok(bl[0] > 140 && bl[2] < 60, `expected red A-roll in bottom-left PiP card, got rgb=${JSON.stringify(bl)}`);
    assert.ok(br[2] > 100 && br[0] < 60, `expected blue screen recording in bottom-right, got rgb=${JSON.stringify(br)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('render.mjs: 60fps B-roll at speed=0.5 on 30fps timeline plays every native 60fps frame 1:1 across chunk boundaries', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-slowmo-'));
  try {
    const P = makeProject(tmp);
    const aroll = path.join(tmp, 'aroll.mov');
    const broll60 = path.join(tmp, 'broll60.mov');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=1.2', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', aroll]);
    // 60 fps B-roll (0.6s = 36 source frames) where frame N has luma = 20 + N*6 (strictly distinct every single 60fps frame!).
    execFileSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', "color=c=black:s=320x180:r=60:d=0.6,geq=lum='clip(20+N*6,0,245)':cb=128:cr=128",
      '-f', 'lavfi', '-i', 'sine=f=660:r=48000:d=0.6',
      '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', broll60,
    ]);

    const edit = emptyEdit({ title: 'SlowMo60to30', fps: 30, width: 320, height: 180 });
    edit.sources.A1 = { path: 'aroll.mov', duration: 1.2, fps: 30, width: 320, height: 180 };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 1.2 }];
    // 0.6s of 60fps source plays for 1.2s at 30fps (36 output frames), spanning a 0.5s chunk boundary, with slow-mo audio mixed.
    edit.overlays = [{ id: 'b1', kind: 'broll', layer: 'full', file: 'broll60.mov', at: { src: 'A1', t: 0 }, dur: 1.2, speed: 0.5, volume: 0.3, label: 'slowmo' }];

    const out = path.join(P.exports, 'slowmo.mp4');
    await render(P, edit, { quality: 'final', codec: 'h264', chunkSeconds: 0.5, out });
    assert.ok(fs.existsSync(out));

    // Check frames 1..30: every single output frame must advance cleanly (~5-7 luma/frame, never duplicated pairs!)
    const px = sampleCenterPixels(out, 320, 180, 32);
    const luma = px.map(([r]) => r);
    for (let f = 1; f < 30; f++) {
      const step = luma[f] - luma[f - 1];
      assert.ok(step >= 3 && step <= 12, `frame ${f - 1}->${f} must step smoothly by 1 native 60fps frame (got ${luma[f - 1]}->${luma[f]}, step=${step}): ${JSON.stringify(luma.slice(0, 30))}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
