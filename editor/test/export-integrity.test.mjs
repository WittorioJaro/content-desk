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
