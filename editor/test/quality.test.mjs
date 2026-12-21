// End-to-end & unit verification for all 8 agentic editing quality improvements:
//   #1 forced alignment helpers, spoken-number expansion, adaptive word refinement, transcript holes
//   #2 windowed snap detection, attempt spans, click:retake scoring, rephrase detection, same-word splice
//   #3 frame-grid cut snapping, post-cut acoustic & verbatim join audit
//   #4 drawElement animated-scene non-freeze, push-zoom snapping & mid-clip warning, tabular number
//   #5 layout-safe api.text (maxWidth/wrap/safeMargin), face & PiP avoidance
//   #6 deterministic pixel/motion QA gate (EMPTY_SCENE, NO_MOTION, UPSCALED_IMAGE, EDGE_CLIP, EDGE_SLIVER, FACE_OVERLAP)
//   #7 beat-aware sheet timestamps, continuityChecks
//   #8 clock-frozen HTML/CSS/SVG scene render + real FFmpeg 10-bit perspective zoom final render
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { expandSpokenNumber, refineWordBoundaries, findTranscriptHoles } from '../lib/align.mjs';
import { detectSnaps } from '../lib/snaps.mjs';
import { phrases, speechMask } from '../lib/analyze.mjs';
import { planToClips, cutsMarkdown, sameWordSplice, auditCut, quietestFrame } from '../lib/cut.mjs';
import { scoreCut } from '../lib/cutscore.mjs';
import { makeApiCore, drawElement, isAnimatedScene, W, H } from '../lib/scene/api.mjs';
import { sheetTimestamps, inspectFrame, evaluateSceneQA, continuityChecks } from '../lib/scene/qa.mjs';
import { renderScene } from '../lib/scene/render.mjs';
import { render } from '../lib/render.mjs';
import { probe } from '../lib/media.mjs';
import { loadSettings, brandKit } from '../lib/config.mjs';
import { FFMPEG, must } from '../lib/util.mjs';
import * as TL from '../../app/ui/shared/timeline.mjs';

const dummyNF = { drawBackdrop() {}, create: () => ({}), draw() {} };

// ---- #1: spoken-number expansion, word boundary refinement, transcript holes -----------------------------

test('#1: spoken-number expansion handles integers, currency, decimals, percents and years', () => {
  assert.ok(expandSpokenNumber('70').includes('seventy'));
  assert.ok(expandSpokenNumber('$7.63').some((v) => v.includes('seven') && v.includes('sixty three')));
  assert.ok(expandSpokenNumber('€9').includes('nine euros'));
  assert.ok(expandSpokenNumber('5.5').includes('five point five'));
  assert.ok(expandSpokenNumber('100%').includes('one hundred percent'));
  assert.ok(expandSpokenNumber('2026').includes('twenty twenty six'));
  assert.deepEqual(expandSpokenNumber('hello'), ['hello']);
});

test('#1: refineWordBoundaries pulls drifted word onset back to real speech edge', () => {
  const db = new Float32Array(300).fill(-70); // 3.0s at 10ms
  for (let f = 90; f < 140; f++) db[f] = -18; // true speech 0.90s..1.40s
  const { mask } = speechMask(db);
  // ASR timestamp drifted +110ms late (1.01..1.35)
  const res = refineWordBoundaries([{ w: 'hello', s: 1.01, e: 1.35 }], db, mask, 0.01);
  assert.ok(res[0].s <= 0.92, `expected onset pulled back near 0.90, got ${res[0].s}`);
  assert.ok(res[0].e >= 1.38, `expected offset extended near 1.40, got ${res[0].e}`);
});

test('#1: findTranscriptHoles detects untranscribed speech in pause gaps while ignoring snaps', () => {
  const db = new Float32Array(600).fill(-70); // 6s
  for (let f = 50; f < 100; f++) db[f] = -18;  // word 1: 0.5..1.0
  for (let f = 200; f < 250; f++) db[f] = -18; // untranscribed false start: 2.0..2.5
  for (let f = 350; f < 355; f++) db[f] = -15; // tiny snap burst at 3.52
  for (let f = 450; f < 500; f++) db[f] = -18; // word 2: 4.5..5.0
  const { mask } = speechMask(db);
  const holes = findTranscriptHoles(
    [{ w: 'first', s: 0.5, e: 1.0 }, { w: 'second', s: 4.5, e: 5.0 }],
    mask,
    6.0,
    [{ t: 3.52, sure: true }],
  );
  assert.equal(holes.length, 1);
  assert.ok(holes[0].from <= 2.0 && holes[0].to >= 2.5, JSON.stringify(holes[0]));
});

// ---- #2: windowed snap detection, attempt spans, click:retake, rephrase, same-word splice -----------------

test('#2: windowed snap detector stays sensitive on long 60s takes', () => {
  const SR = 16000;
  let seed = 13;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296 - 0.5; };
  const x = new Float32Array(SR * 55);
  for (let i = 0; i < x.length; i++) x[i] = 0.0004 * rnd();
  // Active speech throughout
  for (let sec = 1; sec < 52; sec += 2) {
    for (let i = sec * SR; i < (sec + 1.2) * SR; i++) x[i] += 0.18 * Math.sin((2 * Math.PI * 170 * i) / SR);
  }
  // Place a finger snap at 42.5s
  for (let k = 0; k < 0.04 * SR; k++) x[Math.round(42.5 * SR) + k] += rnd() * 0.9 * Math.exp(-k / (0.008 * SR));
  const snaps = detectSnaps(x);
  assert.ok(snaps.some((s) => Math.abs(s.t - 42.5) < 0.03 && s.sure), JSON.stringify(snaps));
});

test('#2: analyze attributes snap attempt spans, auto-scores click:retake, and flags rephrased retakes', () => {
  const words = [];
  let t = 1;
  const add = (txt, pause = 0) => {
    t += pause;
    for (const w of txt.split(' ')) { words.push({ w, s: t, e: t + 0.25, p: 0.9 }); t += 0.3; }
  };
  add('building a fast local video editor takes real effort', 0);
  add('and it breaks when cuts drift', 0.5);
  const snapT = t + 0.1;
  add('building a fast local video editor takes serious engineering', 0.8);
  const clickT = t + 0.05;
  add('seriously building a fast local video editor', 0.4);
  const n = Math.ceil((t + 2) * 100);
  const db = new Float32Array(n).fill(-70);
  for (const w of words) for (let f = Math.floor(w.s * 100); f < Math.ceil(w.e * 100); f++) db[f] = -18;
  const ps = phrases({ words, snaps: [] }, db, { snaps: [{ t: snapT, sure: true }, { t: clickT, sure: false }] });
  assert.ok(ps[1].flags.includes('snap'));
  assert.equal(ps[1].attemptFrom, 1, 'attempt should trace back to phrase #1');
  assert.ok(ps[2].flags.includes('click:retake'), `expected click:retake, got ${JSON.stringify(ps[2].flags)}`);
  const md = cutsMarkdown({ title: 't', sources: { A1: { path: 'a.mov', duration: t + 2 } } }, { A1: { phrases: ps } });
  assert.match(md, /attempt likely from #1/);
  assert.match(md, /likely quick snap/);
});

test('#2: sameWordSplice aligns repeated word onsets by dB envelope correlation', () => {
  const db = new Float32Array(300).fill(-65);
  // Identical 120ms rising-falling envelope at 1.00s and 2.00s
  const shape = [-55, -42, -28, -20, -18, -19, -22, -26, -32, -40, -50, -58];
  shape.forEach((v, i) => { db[100 + i] = v; db[200 + i] = v; });
  // Even if droppedWord.s was 30ms off (1.03 instead of 1.00), correlation recovers ~1.00
  const sp = sameWordSplice(db, { w: 'where', s: 1.03, e: 1.15 }, { w: 'where', s: 2.0, e: 2.12 });
  assert.ok(sp && sp.r >= 0.95 && Math.abs(sp.spliceOut - 1.0) <= 0.015, JSON.stringify(sp));
});

// ---- #3: frame-grid cut snapping + post-cut acoustic & verbatim join audit -------------------------------

test('#3: planToClips snaps clip edges onto exact project frames and auditCut catches clipped edges, stutters & repeats', () => {
  const words = [];
  let t = 1;
  const add = (txt, pause = 0) => {
    t += pause;
    for (const w of txt.split(' ')) { words.push({ w, s: t, e: t + 0.25, p: 0.9 }); t += 0.3; }
  };
  add('hello world today', 0);
  add('bad false start here', 0.9);
  add('hello world today again', 0.9);
  const dur = t + 2;
  const db = new Float32Array(Math.ceil(dur * 100)).fill(-70);
  for (const w of words) for (let f = Math.floor(w.s * 100); f < Math.ceil(w.e * 100); f++) db[f] = -18;
  const ps = phrases({ words, snaps: [] }, db);
  const edit = { fps: 30, sources: { A1: { duration: dur } } };
  const analyses = { A1: { phrases: ps, thresholdDb: -38, snaps: [] } };
  const clips = planToClips(edit, analyses, { A1: db }, { pace: 'tight', drop: [2] });
  for (const c of clips) {
    const fi = Math.round(c.in * 30), fo = Math.round(c.out * 30);
    assert.ok(Math.abs(c.in - fi / 30) < 0.002, `in ${c.in} not frame-aligned`);
    assert.ok(Math.abs(c.out - fo / 30) < 0.002, `out ${c.out} not frame-aligned`);
  }
  // Audit should flag the doubled "hello world today" across c1 and c2!
  const issues = auditCut(edit, clips, analyses, { A1: db });
  assert.ok(issues.some((i) => i.type === 'doubledPhrase'), JSON.stringify(issues));
  // Force a mid-word cut edge and a tiny stutter clip -> audit must flag both
  const badClips = [
    { id: 'c1', src: 'A1', in: 1.0, out: 1.15, text: 'hel' }, // ends mid-word at -18dB AND < 0.75s
    { id: 'c2', src: 'A1', in: 3.1, out: 5.0, text: 'rest' },
  ];
  const badIssues = auditCut(edit, badClips, analyses, { A1: db });
  assert.ok(badIssues.some((i) => i.type === 'clippedEdge'), JSON.stringify(badIssues));
  assert.ok(badIssues.some((i) => i.type === 'stutterClip'), JSON.stringify(badIssues));
  assert.ok(quietestFrame(db, 0.5, 0.9, 30) >= 0.5);
});

test('#3/#8: scoreCut computes edited-scale composite watchability × match score', () => {
  const words = [
    { src: 'A1', w: 'a', s: 1, e: 1.3 },
    { src: 'A1', w: 'b', s: 1.4, e: 1.7 },
    { src: 'A1', w: 'c', s: 1.8, e: 2.1 },
  ];
  const s = scoreCut(words, [{ src: 'A1', in: 0.9, out: 2.2 }], [{ src: 'A1', in: 0.9, out: 2.2 }]);
  assert.equal(s.compositeScore, 1);
  assert.equal(s.watchability, 1);
});

// ---- #4: drawElement non-freeze on animated scenes + push zoom snap-back & warnings ----------------------

test('#4: drawElement keeps animated/beat-driven scenes running live instead of freezing at holdTime', () => {
  const seen = [];
  const mod = { meta: { layer: 'full' }, default: (ctx, t) => { seen.push(t); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 50, 50); } };
  assert.equal(isAnimatedScene(mod, {}), true);
  const cv = createCanvas(480, 270), c = cv.getContext('2d');
  const api = makeApiCore({ NF: dummyNF, loadImage: async () => null, duration: 5, fps: 30, scale: 0.25 });
  drawElement(c, mod, 0.3, api, {}, { anim: { in: 'fade', inDur: 0.5 } }, 0.25);
  assert.equal(seen[0], 0.3, 'animated full scene should receive real t=0.3, not holdTime(5)');
});

test('#4: push zoom ending near a cut snaps onto the cut; ending mid-clip emits a snap-back warning', () => {
  const e = TL.emptyEdit({ fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 60 };
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 10 }, { id: 'c2', src: 'A1', in: 20, out: 30 }];
  e.zooms = [
    { id: 'z1', at: { src: 'A1', t: 7 }, dur: 2.7, to: 1.15, style: 'push' }, // ends at 9.7 (0.3s before cut at 10)
    { id: 'z2', at: { src: 'A1', t: 22 }, dur: 2.0, to: 1.15, style: 'push' }, // ends mid-clip at 14.0
  ];
  const fixed = TL.fixPushZooms(e);
  assert.equal(fixed.length, 1);
  assert.equal(fixed[0].id, 'z1');
  assert.equal(e.zooms[0].dur, 3);
  const w = TL.check(e).warnings;
  assert.ok(!w.some((x) => x.includes('z1')), 'z1 should have no snap-back warning after snapping');
  assert.ok(w.some((x) => x.includes('z2') && x.includes('snap back')), JSON.stringify(w));
});

// ---- #5: layout-safe api.text (maxWidth/wrap/safeMargin) + face/PiP avoidance ----------------------------

test('#5: api.text auto-fits maxWidth, wraps text, and api.clearSide avoids face and PiP', () => {
  const cv = createCanvas(1920, 1080), ctx = cv.getContext('2d');
  const api = makeApiCore({ NF: dummyNF, loadImage: async () => null, duration: 4, fps: 30, scale: 1, face: { x: 0.65, y: 0.45, h: 0.3 }, pipRect: TL.pipLogicalRect() });
  const wFit = api.text(ctx, 'A very long headline that would otherwise overflow the card width easily', 100, 300, { size: 72, maxWidth: 420 });
  assert.ok(wFit <= 425, `auto-fit text width ${wFit} exceeded maxWidth 420`);
  const wrapped = api.wrapText(ctx, 'one two three *four* five six seven eight', { size: 64 }, 360, 4);
  assert.ok(wrapped.length >= 2, JSON.stringify(wrapped));
  assert.equal(api.clearSide('auto'), 'left', 'face on right (x=0.65) -> clearSide should pick left');
  assert.equal(api.clearSide('right', { avoidPip: true }), 'left', 'active PiP on bottom-right -> avoidPip picks left');
});

// ---- #6 & #7: pixel/motion QA gate, beat-aware sheets, continuityChecks ----------------------------------

test('#6 & #7: pixel QA gate catches EMPTY_SCENE, NO_MOTION, UPSCALED_IMAGE, EDGE_CLIP, FACE_OVERLAP & continuityChecks', () => {
  const ts = sheetTimestamps(6, { beats: [1.2, 2.8, 4.1] }, 30);
  assert.equal(ts[0], 0);
  assert.ok(ts.some((t) => Math.abs(t - 1.4) < 0.25), JSON.stringify(ts));
  assert.ok(ts[ts.length - 1] > 5.8);

  // Blank transparent buffer -> EMPTY_SCENE
  const emptyBuf = new Uint8Array(160 * 90 * 4);
  const sEmpty = inspectFrame(emptyBuf, 160, 90, { t: 2, over: true });
  const qaEmpty = evaluateSceneQA([sEmpty, { ...sEmpty, t: 3 }], { duration: 5, over: true });
  assert.ok(qaEmpty.errors.some((e) => e.startsWith('EMPTY_SCENE')), JSON.stringify(qaEmpty));

  // Identical non-empty buffers -> NO_MOTION + EDGE_CLIP + FACE_OVERLAP
  const boxBuf = new Uint8Array(160 * 90 * 4);
  for (let y = 0; y < 90; y++) for (let x = 0; x < 160; x++) {
    const i = (y * 160 + x) * 4;
    if (x < 100 && y > 20 && y < 70) { boxBuf[i] = 255; boxBuf[i + 1] = 255; boxBuf[i + 2] = 255; boxBuf[i + 3] = 255; }
  }
  const s1 = inspectFrame(boxBuf, 160, 90, { t: 0.5, over: true, face: { x: 0.35, y: 0.5, h: 0.3 } });
  const samples = [0.5, 1.5, 2.5, 3.5].map((t) => ({ ...s1, t }));
  const qaStatic = evaluateSceneQA(samples, { duration: 4, over: true, upscaledImages: [{ natW: 200, natH: 100, drawW: 600, drawH: 300, ratio: 3.0 }] });
  assert.ok(qaStatic.errors.some((e) => e.startsWith('NO_MOTION')));
  assert.ok(qaStatic.errors.some((e) => e.startsWith('UPSCALED_IMAGE')));
  assert.ok(qaStatic.warnings.some((w) => w.startsWith('EDGE_CLIP')));
  assert.ok(qaStatic.warnings.some((w) => w.startsWith('FACE_OVERLAP')));

  // Frozen opening (< 0.15% pixels changed in first 0.65s) -> FROZEN_OPENING hard error; subtle opening -> SLOW_OPENING warning
  const movedSamples = [
    { ...s1, t: 0, sig: new Uint8Array(64).fill(10) },
    { ...s1, t: 0.65, sig: new Uint8Array(64).fill(10) },
    { ...s1, t: 2.0, sig: new Uint8Array(64).fill(80) },
    { ...s1, t: 3.5, sig: new Uint8Array(64).fill(120) },
  ];
  const qaFrozenOpen = evaluateSceneQA(movedSamples, { duration: 4, over: false, openingPixelDiff: 0.0004 });
  assert.ok(qaFrozenOpen.errors.some((e) => e.startsWith('FROZEN_OPENING')), JSON.stringify(qaFrozenOpen));
  const qaSlowOpen = evaluateSceneQA(movedSamples, { duration: 4, over: false, openingPixelDiff: 0.004 });
  assert.equal(qaSlowOpen.errors.length, 0);
  assert.ok(qaSlowOpen.warnings.some((w) => w.startsWith('SLOW_OPENING')), JSON.stringify(qaSlowOpen));
  const qaFastOpen = evaluateSceneQA(movedSamples, { duration: 4, over: false, openingPixelDiff: 0.04 });
  assert.equal(qaFastOpen.errors.length, 0);
  assert.ok(!qaFastOpen.warnings.some((w) => w.startsWith('SLOW_OPENING')));

  // Continuity checks
  const e = TL.emptyEdit({ fps: 30, width: 1920, height: 1080 });
  e.sources.A1 = { path: 'a.mov', duration: 60 };
  e.clips = [{ id: 'c1', src: 'A1', in: 0, out: 10 }, { id: 'c2', src: 'A1', in: 20, out: 35 }];
  e.overlays = [
    { id: 't1', kind: 'title', layer: 'over', file: 't1.mov', at: { src: 'A1', t: 6 }, dur: 3.5, label: 't1' }, // ends 0.5s before cut at 10
    { id: 'b1', kind: 'broll', layer: 'full', file: 'b1.mp4', at: { src: 'A1', t: 21 }, dur: 3, label: 'b1' }, // ends at 14.0
  ];
  e.zooms = [{ id: 'z1', at: { src: 'A1', t: 24.5 }, dur: 2, to: 1.15, style: 'punch' }]; // starts 0.5s after b1 ends
  const cw = continuityChecks(e);
  assert.ok(cw.some((w) => w.includes('t1') && w.includes('before a cut')), JSON.stringify(cw));
  assert.ok(cw.some((w) => w.includes('b1') && w.includes('zoom z1')), JSON.stringify(cw));
});

// ---- #8 + Real Final Render Verification (Canvas + Clock-Frozen HTML + 10-bit FFmpeg Export) -------------

test('#8 & Final Render: renders HTML/CSS/SVG scene, rejects frozen scene, and exports 10-bit zoomed final MP4', { timeout: 60000 }, async () => {
  const kit = brandKit(loadSettings());
  if (!fs.existsSync(kit.fonts.rubik)) return; // skip on CI without brand kit
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-quality-'));
  try {
    // 1. Frozen canvas scene must be REJECTED by pixel QA gate (NO_MOTION)
    const badDir = path.join(tmp, 'bad-static');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'scene.mjs'), `export const meta = { duration: 1.5, layer: 'over' }; export default function(ctx){ ctx.fillStyle='#ff7a3c'; ctx.fillRect(400,400,200,100); }`);
    fs.writeFileSync(path.join(badDir, 'scene.json'), JSON.stringify({ duration: 1.5, layer: 'over', props: {} }));
    await assert.rejects(
      () => renderScene(badDir, { kit, width: 640, height: 360, fps: 15, id: 'bad-static' }),
      /NO_MOTION/,
    );
    assert.ok(fs.existsSync(path.join(badDir, 'sheet.jpg')), 'sheet.jpg should still be written on QA failure for inspection');

    // 2. Clock-frozen HTML/CSS/SVG scene renders deterministically with poster.jpg + sheet.jpg + render.mp4
    const htmlDir = path.join(tmp, 'html-scene');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.copyFileSync(path.resolve('scenes/html-starter.html'), path.join(htmlDir, 'scene.html'));
    fs.writeFileSync(path.join(htmlDir, 'scene.json'), JSON.stringify({ duration: 1.5, layer: 'full', html: true, props: { text: 'ship *clean* edits' } }));
    const hInfo = await renderScene(htmlDir, { kit, width: 1280, height: 720, fps: 15, id: 'html-scene' });
    assert.ok(fs.existsSync(hInfo.file) && fs.existsSync(path.join(htmlDir, 'poster.jpg')) && fs.existsSync(path.join(htmlDir, 'sheet.jpg')));
    const hProbe = await probe(hInfo.file);
    assert.equal(hProbe.video.width, 1280);
    assert.ok(Math.abs(hProbe.duration - 1.5) < 0.15, `expected ~1.5s, got ${hProbe.duration}`);

    // 3. Real final FFmpeg export with 10-bit perspective zoom + multi-zoom focus + HTML graphic overlay
    const projDir = path.join(tmp, 'proj');
    const P = {
      root: projDir,
      edit: path.join(projDir, 'Edit'),
      work: path.join(projDir, 'Edit/work'),
      luts: path.join(projDir, 'Edit/luts'),
      exports: path.join(projDir, 'Exports'),
      title: 'Test',
      abs: (p) => (path.isAbsolute(p) ? p : path.join(projDir, p)),
      rel: (p) => path.relative(projDir, p),
    };
    fs.mkdirSync(P.work, { recursive: true });
    const srcFile = path.join(projDir, 'A1.mov');
    await must(FFMPEG(), [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', srcFile,
    ]);
    const edit = TL.emptyEdit({ title: 'FinalQA', fps: 30, width: 1280, height: 720 });
    edit.sources.A1 = { path: 'A1.mov', duration: 4, fps: 30, width: 1280, height: 720, face: { x: 0.5, y: 0.4, h: 0.3 } };
    edit.clips = [{ id: 'c1', src: 'A1', in: 0, out: 2 }, { id: 'c2', src: 'A1', in: 2, out: 4 }];
    edit.zooms = [
      { id: 'z1', at: { src: 'A1', t: 0.2 }, dur: 1.8, to: 1.15, style: 'push', focus: [0.4, 0.4] },
      { id: 'z2', at: { src: 'A1', t: 2.2 }, dur: 1.2, to: 1.2, style: 'punch', focus: [0.6, 0.45] },
    ];
    edit.overlays = [
      { id: 'g1', kind: 'graphic', layer: 'full', file: hInfo.file, at: { src: 'A1', t: 2.0 }, dur: 1.5, label: 'html' },
    ];
    const outMp4 = path.join(P.exports, 'final-test.mp4');
    const r = await render(P, edit, { quality: 'final', codec: 'hevc', out: outMp4 });
    assert.ok(fs.existsSync(r.file));
    const pr = await probe(r.file);
    assert.equal(pr.video.width, 1280);
    assert.equal(pr.video.height, 720);
    assert.ok(Math.abs(pr.duration - 4.0) < 0.15, `expected ~4.0s final export, got ${pr.duration}`);
    assert.ok(pr.audio, 'final export must have normalized audio');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
