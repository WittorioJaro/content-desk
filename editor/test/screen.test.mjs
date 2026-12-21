import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, must, writeJSON, readJSON } from '../lib/util.mjs';
import {
  detectIdleSpans,
  buildTimeMap,
  remapCursorData,
  buildBlurFilterGraph,
  compressPauses,
  scanBlur,
  smoothCursorPath,
  computeAutoZooms,
} from '../lib/screen.mjs';

test('detectIdleSpans & buildTimeMap compress dead pauses while preserving cursor/click sync', () => {
  // 10 fps samples over 5.0 s: active 0..1s, dead pause 1.0..3.0s, active 3.0..5.0s
  const diffs = [];
  for (let i = 0; i < 50; i++) diffs.push(i >= 10 && i < 30 ? 0.05 : 8.5);
  const cursor = {
    samples: [
      { t: 0.2, x: 0.2, y: 0.2, down: false },
      { t: 0.8, x: 0.5, y: 0.5, down: false },
      { t: 1.5, x: 0.5, y: 0.5, down: false },
      { t: 2.8, x: 0.5, y: 0.5, down: false },
      { t: 3.5, x: 0.8, y: 0.6, down: false },
    ],
    clicks: [{ t: 0.8, x: 0.5, y: 0.5 }, { t: 3.6, x: 0.8, y: 0.6 }],
  };
  const spans = detectIdleSpans(diffs, 0.1, cursor, { minIdle: 0.55 });
  assert.equal(spans.length, 1);
  assert.ok(spans[0].start >= 0.9 && spans[0].start <= 1.15, JSON.stringify(spans));
  assert.ok(spans[0].end >= 2.9 && spans[0].end <= 3.1, JSON.stringify(spans));

  const tm = buildTimeMap(5.0, spans, { speedUp: 5, keepBeat: 0.22 });
  assert.ok(tm.saved > 1.2 && tm.outDuration < 3.8, JSON.stringify(tm));
  assert.equal(tm.remap(0.8), 0.8);
  assert.ok(tm.remap(3.6) < 2.5, `expected remapped click < 2.5, got ${tm.remap(3.6)}`);

  const remapped = remapCursorData(cursor, tm);
  assert.equal(remapped.clicks.length, 2);
  assert.equal(remapped.clicks[0].t, 0.8);
  assert.equal(remapped.clicks[1].t, tm.remap(3.6));
});

test('detectIdleSpans does NOT trim spans where the cursor is actively moving or clicking', () => {
  // Static screen (0 diff) for 2s, but cursor is gliding smoothly across the screen
  const diffs = Array(20).fill(0.0);
  const samples = Array.from({ length: 40 }, (_, i) => ({ t: i * 0.05, x: 0.1 + i * 0.02, y: 0.5, down: false }));
  const spans = detectIdleSpans(diffs, 0.1, { samples, clicks: [] });
  assert.equal(spans.length, 0);
});

test('buildBlurFilterGraph builds valid time-ranged boxblur chains with safe radius clamping', () => {
  const chains = buildBlurFilterGraph([
    { x: 0.1, y: 0.2, w: 0.25, h: 0.04, start: 0.5, end: 3.2 },
    { x: 0.6, y: 0.8, w: 0.15, h: 0.01, start: 1.0, end: 2.0 }, // very thin height -> radius safely clamped
  ], 1600, 900, 'rv0', 'rvb');
  assert.equal(chains.length, 6);
  assert.match(chains[1], /boxblur=\d+:2/);
  assert.match(chains[2], /enable='between\(t,0\.500,3\.200\)'/);
  assert.match(chains[5], /\[rvb\]$/);
});

test('smoothCursorPath & computeAutoZooms stay stable on choreographed clicks', () => {
  const samples = [
    { t: 0, x: 0.2, y: 0.2, down: false },
    { t: 0.5, x: 0.7, y: 0.4, down: true },
    { t: 2.0, x: 0.7, y: 0.4, down: false },
  ];
  const clicks = [{ t: 0.5, x: 0.7, y: 0.4 }];
  const track = smoothCursorPath(samples, clicks, 60, 2.5);
  assert.equal(track.length, 150);
  assert.ok(Math.abs(track[track.length - 1].x - 0.7) < 0.02);
  const zooms = computeAutoZooms(clicks, 2.5, { scale: 1.4 });
  assert.equal(zooms.length, 1);
  assert.equal(zooms[0].scale, 1.4);
});

test('end-to-end: Apple Vision OCR scanBlur detects API key, email & private IP on a real video', { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-screen-ocr-'));
  try {
    const png = path.join(tmp, 'frame.png');
    const mp4 = path.join(tmp, 'sample.mp4');
    const cv = createCanvas(1280, 720);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#111214';
    ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = '#f2f1ee';
    ctx.font = 'bold 34px Menlo';
    ctx.fillText('Dashboard Overview', 80, 120);
    ctx.fillText('Email: alice.demo@example.com', 80, 260);
    ctx.fillText(`Key: ${['sk', 'proj', '9876543210abcdefghij'].join('-')}`, 80, 380);
    ctx.fillText('Server: 100.64.10.20:8765', 80, 500);
    ctx.fillText('Client: AcmeSecretCorp', 80, 620);
    fs.writeFileSync(png, await cv.encode('png'));

    await must(FFMPEG(), [
      '-hide_banner', '-v', 'error', '-y',
      '-loop', '1', '-i', png, '-t', '1.5', '-r', '30',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4,
    ]);

    const res = await scanBlur(mp4, { blurTerms: ['AcmeSecretCorp'], sampleFps: 2 });
    const kinds = new Set((res.regions || []).map((r) => r.kind));
    assert.ok(res.regions.length >= 3, `expected >= 3 sensitive regions, got ${JSON.stringify(res.regions)}`);
    assert.ok(kinds.has('email'), `missing email in ${JSON.stringify(res.regions)}`);
    assert.ok(kinds.has('secret'), `missing secret in ${JSON.stringify(res.regions)}`);
    assert.ok(kinds.has('ip'), `missing ip in ${JSON.stringify(res.regions)}`);
    assert.ok(kinds.has('custom'), `missing custom term in ${JSON.stringify(res.regions)}`);
    // Verify the blur filter graph compiles and renders cleanly via ffmpeg!
    const blurChains = buildBlurFilterGraph(res.regions, 1280, 720, '0:v', 'out');
    const blurredMp4 = path.join(tmp, 'blurred.mp4');
    await must(FFMPEG(), [
      '-hide_banner', '-v', 'error', '-y', '-i', mp4,
      '-filter_complex', blurChains.join(';'), '-map', '[out]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', blurredMp4,
    ]);
    assert.ok(fs.existsSync(blurredMp4) && fs.statSync(blurredMp4).size > 1000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('end-to-end: compressPauses trims a 2.5s dead stall and remaps cursor.json', { timeout: 45000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-screen-pause-'));
  try {
    const mp4 = path.join(tmp, 'recording.mp4');
    // 1s moving testsrc -> 2.5s frozen color -> 1s moving testsrc = 4.5s total
    await must(FFMPEG(), [
      '-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=1',
      '-f', 'lavfi', '-i', 'color=c=0x111111:size=320x180:rate=30:duration=2.5',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[out]', '-map', '[out]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4,
    ]);
    writeJSON(path.join(tmp, 'cursor.json'), {
      version: 1, fps: 30, width: 320, height: 180, scale: 1,
      samples: [
        { t: 0.2, x: 0.2, y: 0.2, down: false },
        { t: 1.5, x: 0.2, y: 0.2, down: false },
        { t: 4.0, x: 0.8, y: 0.8, down: false },
      ],
      clicks: [{ t: 0.5, x: 0.2, y: 0.2 }, { t: 4.0, x: 0.8, y: 0.8 }],
    });
    const r = await compressPauses(tmp, mp4, { fps: 30 });
    assert.equal(r.changed, true, JSON.stringify(r));
    assert.ok(r.saved >= 1.4, `expected >= 1.4s saved, got ${r.saved}`);
    assert.ok(r.duration < 3.1, `expected compressed duration < 3.1s, got ${r.duration}`);
    const cur = readJSON(path.join(tmp, 'cursor.json'));
    assert.ok(cur.clicks[1].t < 2.8, `expected remapped second click < 2.8s, got ${cur.clicks[1].t}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
