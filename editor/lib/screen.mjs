// Screen recordings of things mentioned in the video — built for Screen-Studio-grade sharpness & smoothness.
//
// - Web (`recordWeb`): a scripted browser session captured frame by frame as lossless PNGs at 30 fps by default (zero JPEG
//   text fringing), live-capturing UI transitions after clicks, with a smooth eased vector cursor, press bounce,
//   click ripple, and HEVC 10-bit output.
// - Native (`recordNative`): Apple ScreenCaptureKit (native/screenrec.swift, compiled once per Mac) capturing a
//   clean Retina 2× window or display at locked 60 fps directly to 10-bit HEVC + 120 Hz cursor/click telemetry
//   (cursor.json), with fallback to macOS screencapture if swiftc is unavailable.
// - Framing (`frameRecording`): composites the recording at 10-bit 4:4:4 (preserving up to 60 fps) in a rounded
//   shadowed block over the brand background, with spring-smoothed HiDPI cursor + click ripples (from cursor.json)
//   and smooth eased push-in or click-triggered auto-zoom.
import fs from 'node:fs';
import path from 'node:path';
import { alpha } from '../../app/ui/shared/theme.mjs';
import { cornerRatio } from '../../app/ui/shared/restyle.mjs';
import { ensureLoop } from './brand/background.mjs';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { EDITOR_ROOT, dataRoot } from './config.mjs';
import { FFMPEG, must, openWith, run, readJSON, writeJSON, hashKey, which, round3, UserError } from './util.mjs';
import { alone, makeWhole } from './shared-state.mjs';
import { probe } from './media.mjs';

const SCREENREC_SRC = path.join(EDITOR_ROOT, 'native', 'screenrec.swift');

const CURSOR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 28 28"><path d="M6 3.5v19.2l5-4.7 3.2 7.3 3.3-1.4-3.2-7.2h6.9z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`;

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const easeInOut = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
const easeInOutQuint = (p) => (p < 0.5 ? 16 * p * p * p * p * p : 1 - Math.pow(-2 * p + 2, 5) / 2);

// ---- native ScreenCaptureKit binary -----------------------------------------------------------------------

async function nativeRecorder() {
  if (!fs.existsSync(SCREENREC_SRC) || !which('swiftc')) return null;
  const key = await hashKey(fs.readFileSync(SCREENREC_SRC, 'utf8'));
  const bin = path.join(dataRoot(), 'editor', 'bin', `cdscreenrec-${key}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const r = await makeWhole(bin, (tmp) => run('swiftc', ['-O', '-parse-as-library', SCREENREC_SRC, '-o', tmp]));
  return r.code === 0 && fs.existsSync(bin) ? bin : null;
}

/** Lists shareable macOS windows and displays via ScreenCaptureKit. */
export async function listNativeWindows() {
  const bin = await nativeRecorder();
  if (!bin) throw new UserError('ScreenCaptureKit helper requires macOS swiftc (Xcode Command Line Tools)');
  const r = await run(bin, ['--list']);
  if (r.code !== 0) throw new UserError(r.stderr.trim() || 'Could not list windows');
  return JSON.parse(r.stdout);
}

/**
 * Inspects a native macOS app window's live Accessibility tree off-camera (returns normalized 0..1 coordinates
 * for buttons, inputs, tabs, and labels so the agent can choreograph a zero-pause native recording).
 */
export async function inspectNative({ app, windowId } = {}) {
  const bin = await nativeRecorder();
  if (!bin) throw new UserError('ScreenCaptureKit helper requires macOS swiftc (Xcode Command Line Tools)');
  const args = ['--inspect'];
  if (windowId != null) args.push('--window', String(windowId));
  else if (app) args.push('--app', app);
  else throw new UserError('screen inspect needs --app <name> or --window <id> (or --url <url>)');
  const r = await run(bin, args);
  if (r.code !== 0) throw new UserError(r.stderr.trim() || 'Could not inspect window');
  return JSON.parse(r.stdout);
}

/**
 * Scans a recorded video for sensitive text (API keys, emails, private/Tailscale IPs, card numbers, and
 * custom terms) using Apple Vision OCR on the Neural Engine. Returns normalized top-left blur regions.
 */
export async function scanBlur(videoPath, { blurTerms = [], sampleFps = 2 } = {}) {
  const bin = await nativeRecorder();
  if (!bin) return { duration: 0, width: 0, height: 0, regions: [] };
  const args = ['--scan-blur', path.resolve(videoPath), '--sample-fps', String(sampleFps)];
  if (blurTerms.length) args.push('--blur-terms', blurTerms.join(','));
  const r = await run(bin, args);
  if (r.code !== 0) throw new UserError(r.stderr.trim() || 'Vision OCR blur scan failed');
  return JSON.parse(r.stdout);
}

// ---- idle/pause detection & compression (eliminates dead stalls in screen recordings) ---------------------

/**
 * Detects dead pauses from per-frame luma diffs (sampled at `sampleDt`) + optional cursor telemetry.
 * A span is idle when pixels barely change AND cursor stays still AND no click happens inside it.
 * Returns [{ start, end }] in seconds.
 */
export function detectIdleSpans(diffs = [], sampleDt = 0.1, cursorData = null, { minIdle = 0.55, diffThresh = 0.75, cursorSpeedThresh = 0.015 } = {}) {
  if (!diffs.length || !(sampleDt > 0)) return [];
  const samples = cursorData?.samples || [];
  const clicks = cursorData?.clicks || [];
  const cursorSpeedAt = (t0, t1) => {
    if (samples.length < 2) return 0;
    let first = null, last = null;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (s.t >= t0 && s.t <= t1) { if (!first) first = s; last = s; }
      else if (s.t > t1) break;
    }
    if (!first || !last || last.t <= first.t) return 0;
    return Math.hypot(last.x - first.x, last.y - first.y) / Math.max(0.05, last.t - first.t);
  };
  const hasClickIn = (t0, t1) => clicks.some((c) => c.t >= t0 - 0.12 && c.t <= t1 + 0.12);

  const spans = [];
  let runStart = null;
  for (let i = 0; i < diffs.length; i++) {
    const t0 = i * sampleDt, t1 = (i + 1) * sampleDt;
    const isIdle = diffs[i] < diffThresh && cursorSpeedAt(t0, t1) < cursorSpeedThresh && !hasClickIn(t0, t1);
    if (isIdle) {
      if (runStart == null) runStart = t0;
    } else if (runStart != null) {
      if (t0 - runStart >= minIdle) spans.push({ start: round3(runStart), end: round3(t0) });
      runStart = null;
    }
  }
  if (runStart != null) {
    const end = diffs.length * sampleDt;
    if (end - runStart >= minIdle) spans.push({ start: round3(runStart), end: round3(end) });
  }
  return spans;
}

/**
 * Converts idle spans into a continuous piecewise timeline map where active segments play at 1× and the
 * interior of each long dead pause speeds up smoothly (`speedUp`, e.g. 5×) while keeping a brief `keepBeat`
 * lead/tail margin so transitions never feel jarring.
 * Returns { segments: [{ inStart, inEnd, outStart, outEnd, speed }], outDuration, saved, remap(t) }.
 */
export function buildTimeMap(duration, idleSpans = [], { speedUp = 5, keepBeat = 0.22 } = {}) {
  const segs = [];
  let curIn = 0, curOut = 0;
  const push = (a, b, sp) => {
    const len = b - a;
    if (len <= 0.02) return;
    const outLen = len / sp;
    segs.push({ inStart: round3(a), inEnd: round3(b), outStart: round3(curOut), outEnd: round3(curOut + outLen), speed: sp });
    curOut += outLen;
  };
  for (const sp of idleSpans) {
    // Keep a short breathing beat at the start/end of each idle span; compress the dead middle.
    const a = clamp(sp.start + keepBeat * 0.5, curIn, duration);
    const b = clamp(sp.end - keepBeat * 0.5, a, duration);
    if (b - a < 0.3) continue;
    if (a > curIn) push(curIn, a, 1);
    push(a, b, speedUp);
    curIn = b;
  }
  if (curIn < duration) push(curIn, duration, 1);
  if (!segs.length) push(0, duration, 1);
  const outDuration = round3(curOut);
  const remap = (t) => {
    for (const s of segs) {
      if (t <= s.inEnd + 1e-4) {
        const clamped = clamp(t, s.inStart, s.inEnd);
        return round3(s.outStart + (clamped - s.inStart) / s.speed);
      }
    }
    return outDuration;
  };
  return { segments: segs, outDuration, saved: round3(Math.max(0, duration - outDuration)), remap };
}

/** Remaps `cursor.json` timestamps through a pause-compression timeMap so cursor + auto-zoom stay locked. */
export function remapCursorData(cursorData, timeMap) {
  if (!cursorData || !timeMap) return cursorData;
  return {
    ...cursorData,
    samples: (cursorData.samples || []).map((s) => ({ ...s, t: timeMap.remap(s.t) })),
    clicks: (cursorData.clicks || []).map((c) => ({ ...c, t: timeMap.remap(c.t) })),
  };
}

/** Samples per-frame grayscale luma diffs of a video at ~10 fps via a fast low-res ffmpeg pipe. */
async function measureVideoDiffs(videoPath, sampleFps = 10) {
  const sw = 160, sh = 90, fsiz = sw * sh;
  const r = await new Promise((resolve, reject) => {
    const p = spawn(FFMPEG(), [
      '-hide_banner', '-v', 'error', '-i', videoPath,
      '-vf', `fps=${sampleFps},scale=${sw}:${sh},format=gray`,
      '-f', 'rawvideo', '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(err || 'ffmpeg diff failed'))));
  });
  const n = Math.floor(r.length / fsiz);
  const diffs = [];
  for (let i = 1; i < n; i++) {
    let acc = 0;
    const o1 = i * fsiz, o0 = (i - 1) * fsiz;
    for (let j = 0; j < fsiz; j++) acc += Math.abs(r[o1 + j] - r[o0 + j]);
    diffs.push(acc / fsiz);
  }
  return diffs;
}

/**
 * Compresses dead pauses (> 0.55s of still screen + still cursor) in `inputFile` in-place (or to a temp
 * replaced file) and remaps `cursor.json` + `blur.json` to match. Returns `{ changed, duration, saved, spans }`.
 */
export async function compressPauses(dir, inputFile, { fps = 60, minIdle = 0.55, speedUp = 5, keepBeat = 0.22, log = () => {} } = {}) {
  const pr = await probe(inputFile);
  if (!(pr.duration > 1.2)) return { changed: false, duration: pr.duration, saved: 0, spans: 0 };
  const sampleFps = 10;
  const diffs = await measureVideoDiffs(inputFile, sampleFps);
  const cursorFile = path.join(dir, 'cursor.json');
  const cursorData = fs.existsSync(cursorFile) ? readJSON(cursorFile, null) : null;
  const idleSpans = detectIdleSpans(diffs, 1 / sampleFps, cursorData, { minIdle });
  if (!idleSpans.length) return { changed: false, duration: pr.duration, saved: 0, spans: 0 };
  const timeMap = buildTimeMap(pr.duration, idleSpans, { speedUp, keepBeat });
  if (timeMap.saved < 0.35 || timeMap.segments.length <= 1) {
    return { changed: false, duration: pr.duration, saved: 0, spans: 0 };
  }
  const tmpOut = path.join(dir, `.trimmed-${process.pid}.mp4`);
  const parts = [];
  const concatInputs = [];
  timeMap.segments.forEach((seg, idx) => {
    const pts = seg.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${seg.speed}`;
    parts.push(`[0:v]trim=start=${seg.inStart.toFixed(4)}:end=${seg.inEnd.toFixed(4)},setpts=${pts}[s${idx}]`);
    concatInputs.push(`[s${idx}]`);
  });
  const graph = [...parts, `${concatInputs.join('')}concat=n=${timeMap.segments.length}:v=1:a=0,fps=${fps}[out]`].join(';');
  log(`screen: compressing ${idleSpans.length} dead pause${idleSpans.length === 1 ? '' : 's'} (-${timeMap.saved.toFixed(1)}s)`);
  try {
    await must(FFMPEG(), [
      '-hide_banner', '-v', 'error', '-y', '-i', inputFile,
      '-filter_complex', graph, '-map', '[out]',
      '-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', (pr.video?.width || 1920) >= 2560 ? '50M' : '25M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
      '-movflags', '+faststart', tmpOut,
    ]);
    fs.renameSync(tmpOut, inputFile);
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
  if (cursorData) writeJSON(cursorFile, remapCursorData(cursorData, timeMap));
  const blurFile = path.join(dir, 'blur.json');
  if (fs.existsSync(blurFile)) {
    const bd = readJSON(blurFile, null);
    if (bd?.regions) {
      bd.regions = bd.regions.map((r) => ({ ...r, start: timeMap.remap(r.start ?? 0), end: timeMap.remap(r.end ?? pr.duration) }));
      bd.duration = timeMap.outDuration;
      writeJSON(blurFile, bd);
    }
  }
  return { changed: true, duration: timeMap.outDuration, saved: timeMap.saved, spans: idleSpans.length };
}

/**
 * Builds an FFmpeg filter snippet applying time-ranged boxblur patches over `[inLabel]` -> `[outLabel]`
 * for normalized top-left regions `[{ x, y, w, h, start?, end? }]` at video resolution `bw x bh`.
 */
export function buildBlurFilterGraph(regions = [], bw, bh, inLabel = 'rv0', outLabel = 'rvb') {
  const valid = (regions || []).filter((r) => Number.isFinite(r.x) && Number.isFinite(r.y) && r.w > 0.004 && r.h > 0.004).slice(0, 24);
  if (!valid.length) return [];
  const chains = [];
  let prev = inLabel;
  valid.forEach((r, idx) => {
    const rx = Math.max(0, Math.min(bw - 4, Math.round(r.x * bw)));
    const ry = Math.max(0, Math.min(bh - 4, Math.round(r.y * bh)));
    const rw = Math.max(4, Math.min(bw - rx, Math.round(r.w * bw)));
    const rh = Math.max(4, Math.min(bh - ry, Math.round(r.h * bh)));
    // Clamp luma and chroma radii safely for both 4:4:4 and 4:2:0 subsampled streams.
    const lumaRad = Math.max(1, Math.min(18, Math.floor(Math.min(rw, rh) / 2) - 1));
    const chromaRad = Math.max(0, Math.min(lumaRad, Math.floor(Math.min(rw, rh) / 4) - 1));
    const next = idx === valid.length - 1 ? outLabel : `rvb_${idx}`;
    const en = (Number.isFinite(r.start) && Number.isFinite(r.end))
      ? `:enable='between(t,${Math.max(0, r.start).toFixed(3)},${Math.max(r.start + 0.05, r.end).toFixed(3)})'`
      : '';
    chains.push(`[${prev}]split[rb_m_${idx}][rb_c_${idx}]`);
    chains.push(`[rb_c_${idx}]crop=${rw}:${rh}:${rx}:${ry},boxblur=${lumaRad}:2:${chromaRad}:2[rb_b_${idx}]`);
    chains.push(`[rb_m_${idx}][rb_b_${idx}]overlay=${rx}:${ry}:format=yuv444p10${en}[${next}]`);
    prev = next;
  });
  return chains;
}

// ---- spring cursor smoothing & click auto-zoom ------------------------------------------------------------

/**
 * Critically-damped 2nd-order spring smoother over raw cursor telemetry (`samples: [{ t, x, y, down }]`).
 * Returns per-frame cursor state at `fps`: [{ t, x, y, vx, vy, down, clickAge }].
 */
export function smoothCursorPath(samples = [], clicks = [], fps = 60, duration = 0, { stiffness = 170, damping = 26 } = {}) {
  const n = Math.max(1, Math.round(duration * fps));
  if (!samples.length) return [];
  const dt = 1 / fps;
  let si = 0;
  let x = samples[0].x, y = samples[0].y, vx = 0, vy = 0;
  const out = [];
  for (let f = 0; f < n; f++) {
    const t = f * dt;
    while (si + 1 < samples.length && samples[si + 1].t <= t) si++;
    const s0 = samples[si];
    const s1 = samples[Math.min(samples.length - 1, si + 1)];
    const span = s1.t - s0.t;
    const k = span > 1e-5 ? clamp((t - s0.t) / span, 0, 1) : 0;
    const tx = s0.x + (s1.x - s0.x) * k;
    const ty = s0.y + (s1.y - s0.y) * k;
    // Sub-step integration (4×) so the spring stays unconditionally stable at any fps.
    const sub = 4, h = dt / sub;
    for (let u = 0; u < sub; u++) {
      const ax = (tx - x) * stiffness - vx * damping;
      const ay = (ty - y) * stiffness - vy * damping;
      vx += ax * h; vy += ay * h;
      x += vx * h; y += vy * h;
    }
    let clickAge = -1;
    for (let c = clicks.length - 1; c >= 0; c--) {
      const age = t - clicks[c].t;
      if (age >= 0 && age < 0.45) { clickAge = age; break; }
    }
    out.push({ t, x, y, vx, vy, down: !!s0.down, clickAge });
  }
  return out;
}

/**
 * Clusters nearby clicks into smooth Screen-Studio-style zoom windows:
 * [{ start, peakStart, peakEnd, end, x, y, scale }].
 */
export function computeAutoZooms(clicks = [], duration = 0, { scale = 1.4, hold = 1.5, ramp = 0.55, mergeGap = 1.4 } = {}) {
  if (!clicks.length || !(duration > 1.2) || !(scale > 1.02)) return [];
  const sorted = [...clicks].filter((c) => c.t >= 0.15 && c.t <= duration - 0.3).sort((a, b) => a.t - b.t);
  if (!sorted.length) return [];
  const clusters = [];
  for (const c of sorted) {
    const prev = clusters[clusters.length - 1];
    if (prev && c.t - prev.lastT <= mergeGap) {
      prev.lastT = c.t;
      prev.xs.push(c.x);
      prev.ys.push(c.y);
    } else {
      clusters.push({ firstT: c.t, lastT: c.t, xs: [c.x], ys: [c.y] });
    }
  }
  const zooms = [];
  for (const cl of clusters) {
    const start = Math.max(0, cl.firstT - 0.35);
    const peakStart = Math.min(duration, start + ramp);
    const peakEnd = Math.min(duration - 0.1, Math.max(peakStart + 0.3, cl.lastT + hold));
    const end = Math.min(duration, peakEnd + ramp);
    if (end - start < 0.9) continue;
    const x = clamp(cl.xs.reduce((a, b) => a + b, 0) / cl.xs.length, 0.12, 0.88);
    const y = clamp(cl.ys.reduce((a, b) => a + b, 0) / cl.ys.length, 0.12, 0.88);
    const prev = zooms[zooms.length - 1];
    if (prev && start < prev.end + 0.25) {
      prev.peakEnd = Math.max(prev.peakEnd, peakEnd);
      prev.end = Math.max(prev.end, end);
      prev.x = (prev.x + x) / 2;
      prev.y = (prev.y + y) / 2;
    } else {
      zooms.push({ start: round3(start), peakStart: round3(peakStart), peakEnd: round3(peakEnd), end: round3(end), x: round3(x), y: round3(y), scale });
    }
  }
  return zooms;
}

/** Builds an ffmpeg perspective zoom expression for smooth auto-zooms (or eased push-in when zooms is empty). */
export function screenZoomFilter(zooms, totalFrames, fps, { push = 0.04 } = {}) {
  const ease = (p) => `if(lt(${p},0.5),4*pow(${p},3),1-pow(-2*${p}+2,3)/2)`;
  if (!zooms.length) {
    if (!(push > 0)) return null;
    const p = `clip(in/${Math.max(1, totalFrames)},0,1)`;
    const pre = `st(0,1+${push}*${ease(p)});`;
    const x0 = `'${pre}W/2-W/ld(0)/2'`, y0 = `'${pre}H/2-H/ld(0)/2'`;
    const x1 = `'${pre}W/2+W/ld(0)/2'`, y1 = `'${pre}H/2+H/ld(0)/2'`;
    return `perspective=x0=${x0}:y0=${y0}:x1=${x1}:y1=${y0}:x2=${x0}:y2=${y1}:x3=${x1}:y3=${y1}:interpolation=cubic:sense=source:eval=frame`;
  }
  const T = `(in/${fps.toFixed(6)})`;
  let zExpr = '1', fxExpr = '0.5', fyExpr = '0.5';
  for (const z of [...zooms].reverse()) {
    const rIn = Math.max(0.1, z.peakStart - z.start);
    const rOut = Math.max(0.1, z.end - z.peakEnd);
    const k = `if(lt(${T},${z.peakStart}),${ease(`clip((${T}-${z.start})/${rIn},0,1)`)},if(gt(${T},${z.peakEnd}),${ease(`clip((${z.end}-${T})/${rOut},0,1)`)},1))`;
    const active = `gte(${T},${z.start})*lt(${T},${z.end})`;
    zExpr = `if(${active},1+${(z.scale - 1).toFixed(4)}*${k},${zExpr})`;
    fxExpr = `if(${active},${z.x},${fxExpr})`;
    fyExpr = `if(${active},${z.y},${fyExpr})`;
  }
  const pre = `st(0,${zExpr});st(1,${fxExpr});st(2,${fyExpr});`;
  const X = `clip(ld(1)*W-W/ld(0)/2,0,W-W/ld(0))`, Y = `clip(ld(2)*H-H/ld(0)/2,0,H-H/ld(0))`;
  const x1 = `${X}+W/ld(0)`, y2 = `${Y}+H/ld(0)`;
  const q = (s) => `'${pre}${s}'`;
  return `perspective=x0=${q(X)}:y0=${q(Y)}:x1=${q(x1)}:y1=${q(Y)}:x2=${q(X)}:y2=${q(y2)}:x3=${q(x1)}:y3=${q(y2)}:interpolation=cubic:sense=source:eval=frame`;
}

/** Draws a crisp HiDPI macOS-style vector cursor with shadow, click press bounce, and orange ripple. */
function drawCursor(ctx, x, y, { scale = 1, pressed = false, clickAge = -1, tilt = 0, accent = '#ff7a3c' } = {}) {
  ctx.save();
  if (clickAge >= 0 && clickAge < 0.45) {
    const p = clickAge / 0.45;
    const ease = 1 - Math.pow(1 - p, 3);
    ctx.beginPath();
    ctx.arc(x, y, (8 + ease * 28) * scale, 0, Math.PI * 2);
    ctx.strokeStyle = alpha(accent, (1 - ease) * 0.9);
    ctx.lineWidth = Math.max(1.5, 2.5 * scale * (1 - ease * 0.4));
    ctx.stroke();
  }
  const bounce = pressed ? 0.86 : 1;
  ctx.translate(x, y);
  if (Math.abs(tilt) > 0.002) ctx.rotate(clamp(tilt, -0.18, 0.18));
  ctx.scale(scale * bounce, scale * bounce);
  ctx.shadowColor = 'rgba(0,0,0,0.48)';
  ctx.shadowBlur = 7 * scale;
  ctx.shadowOffsetY = 2.5 * scale;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 21.5);
  ctx.lineTo(5.6, 16.4);
  ctx.lineTo(9.2, 24.4);
  ctx.lineTo(12.8, 22.8);
  ctx.lineTo(9.2, 14.9);
  ctx.lineTo(16.6, 14.9);
  ctx.closePath();
  ctx.fillStyle = '#111111';
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 1.7;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.restore();
}

/** Renders the transparent smoothed-cursor overlay video at `bw x bh` @ `fps` into `outMov`. */
async function renderCursorTrack(outMov, track, { bw, bh, fps, accent }) {
  const cv = createCanvas(bw, bh);
  const ctx = cv.getContext('2d');
  const scale = Math.max(1, bw / 1400);
  const ff = spawn(FFMPEG(), [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${bw}x${bh}`, '-framerate', String(fps), '-i', '-',
    '-vf', 'format=gbrap,unpremultiply=inplace=1,scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le',
    '-c:v', 'prores_ks', '-profile:v', '4444', '-qscale:v', '6', '-vendor', 'apl0', outMov,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  ff.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg cursor: ' + err.slice(-400))))));
  ff.stdin.on('error', () => {});
  for (const pt of track) {
    ctx.clearRect(0, 0, bw, bh);
    if (pt.x >= -0.05 && pt.x <= 1.05 && pt.y >= -0.05 && pt.y <= 1.05) {
      drawCursor(ctx, pt.x * bw, pt.y * bh, { scale, pressed: pt.down, clickAge: pt.clickAge, tilt: pt.vx * 0.08, accent });
    }
    const buf = Buffer.from(cv.data());
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
  }
  ff.stdin.end();
  await done;
  return outMov;
}

// ---- web capture ------------------------------------------------------------------------------------------

async function launch() {
  const { chromium } = await import('playwright');
  try { return await chromium.launch({ headless: true }); } catch {
    return chromium.launch({ channel: 'chrome', headless: true });
  }
}

/**
 * Inspects a web page off-camera via Playwright, returning visible interactive elements with clean CSS
 * selectors and bounding boxes so the agent can script a single zero-pause 60 fps recording.
 */
export async function inspectWeb(url, { width = 1920, height = 1080, dismiss = true } = {}) {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: 'dark' });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => page.waitForLoadState('load'));
    await page.waitForTimeout(450);
    if (dismiss) {
      for (const sel of ['button:has-text("Accept")', 'button:has-text("Accept all")', 'button:has-text("Got it")', 'button:has-text("I agree")']) {
        const b = page.locator(sel).first();
        if (await b.isVisible().catch(() => false)) { await b.click({ timeout: 1500 }).catch(() => {}); await page.waitForTimeout(200); break; }
      }
    }
    const info = await page.evaluate(() => {
      const els = [];
      const nodes = document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="tab"],[role="menuitem"],h1,h2,h3');
      const cssEscape = (s) => s.replace(/["\\]/g, '\\$&');
      for (const el of nodes) {
        if (els.length >= 160) break;
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > window.innerHeight * 2.5) continue;
        const st = getComputedStyle(el);
        if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) < 0.05) continue;
        const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 70);
        const tag = el.tagName.toLowerCase();
        let selector = tag;
        if (el.id) selector = `#${CSS.escape(el.id)}`;
        else if (el.getAttribute('data-testid')) selector = `[data-testid="${cssEscape(el.getAttribute('data-testid'))}"]`;
        else if (el.getAttribute('aria-label')) selector = `${tag}[aria-label="${cssEscape(el.getAttribute('aria-label'))}"]`;
        else if (el.getAttribute('placeholder')) selector = `${tag}[placeholder="${cssEscape(el.getAttribute('placeholder'))}"]`;
        else if (text && (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'tab')) {
          selector = `${tag}:has-text("${cssEscape(text.slice(0, 36))}")`;
        }
        els.push({
          tag,
          role: el.getAttribute('role') || undefined,
          text: text || undefined,
          selector,
          x: Math.round((r.left + r.width / 2) * 10) / 10,
          y: Math.round((r.top + r.height / 2) * 10) / 10,
          w: Math.round(r.width),
          h: Math.round(r.height),
        });
      }
      return { title: document.title, url: location.href, scrollHeight: document.documentElement.scrollHeight, elements: els };
    });
    return info;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Records a scripted web session to <dir>/recording.mp4 (lossless PNG capture at the timeline's 30 fps unless `fps` says otherwise -> HEVC 10-bit),
 * with automatic zero-jitter DOM auto-blur of sensitive data (passwords, API keys, emails, private IPs,
 * custom selectors/terms) and crisp curved cursor choreography.
 */
export async function recordWeb(dir, { actions, width = 1920, height = 1080, scale = 2, fps = 30, autoBlur = true, blurText = [], blurSelectors = [], log = () => {} }) {
  if (!Array.isArray(actions) || !actions.length) throw new UserError('screen record needs --actions (a JSON list, see the skill)');
  if (actions[0].do !== 'goto') throw new UserError('the first action must be { "do": "goto", "url": ... }');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'recording.mp4');
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: 'dark' });
  const W = width * scale, H = height * scale;
  const ff = spawn(FFMPEG(), [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
    '-vf', `scale=${W}:${H}:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p10le`,
    '-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', W >= 3000 ? '50M' : '25M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart', out,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = '';
  ff.stderr.on('data', (d) => { ffErr += d; });
  const ffDone = new Promise((res, rej) => ff.on('close', (c) => (c === 0 ? res() : rej(new Error('ffmpeg: ' + ffErr.slice(-500))))));
  let cursor = { x: width * 0.6, y: height * 0.55 }, frames = 0, zoom = { s: 1, x: 0.5, y: 0.5 };
  let blurredCount = 0;

  const installAutoBlur = async () => {
    if (!autoBlur && !blurText.length && !blurSelectors.length) return;
    const count = await page.evaluate(({ enabled, terms, selectors }) => {
      if (!document.getElementById('__cd_blur_css')) {
        const st = document.createElement('style');
        st.id = '__cd_blur_css';
        const baseSel = enabled
          ? 'input[type="password"],[data-sensitive],[data-private],[autocomplete*="cc-"],[autocomplete="current-password"]'
          : '';
        const extra = [baseSel, ...(selectors || []), '.__cd_redacted'].filter(Boolean).join(',');
        st.textContent = `${extra}{filter:blur(9px) !important;-webkit-filter:blur(9px) !important;user-select:none !important;}`;
        document.head.appendChild(st);
      }
      const patterns = enabled ? [
        /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{14,}|pk_(?:live|test)_[A-Za-z0-9]{14,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/,
        /(?:api[_-]?key|secret|token|password|passwd|bearer)\s*[:=]\s*[^\s,;]{6,}/i,
        /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
        /\b(?:100\.\d{1,3}|192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1]))\.\d{1,3}\.\d{1,3}(?::\d{2,5})?\b/,
        /\b(?:\d{4}[- ]?){3}\d{4}\b/,
      ] : [];
      const lowerTerms = (terms || []).map((t) => t.toLowerCase()).filter(Boolean);
      const matches = (txt) => {
        if (!txt || txt.length < 3) return false;
        const low = txt.toLowerCase();
        for (const t of lowerTerms) if (low.includes(t)) return true;
        for (const re of patterns) if (re.test(txt)) return true;
        return false;
      };
      const scan = () => {
        let hits = 0;
        const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = w.nextNode())) {
          const el = node.parentElement;
          if (!el || el.id === '__cd_cursor' || el.closest('#__cd_cursor') || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
          if (matches(node.nodeValue)) { el.classList.add('__cd_redacted'); hits++; }
        }
        for (const inp of document.querySelectorAll('input,textarea')) {
          if (matches(inp.value)) { inp.classList.add('__cd_redacted'); hits++; }
        }
        return hits;
      };
      const n = scan();
      if (!window.__cd_blur_obs && document.body) {
        window.__cd_blur_obs = new MutationObserver(() => scan());
        window.__cd_blur_obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      }
      return n;
    }, { enabled: autoBlur, terms: blurText, selectors: blurSelectors }).catch(() => 0);
    blurredCount = Math.max(blurredCount, count || 0);
  };
  const installCursor = async () => {
    await page.evaluate(({ svg, c }) => {
      if (document.getElementById('__cd_cursor')) return;
      const d = document.createElement('div');
      d.id = '__cd_cursor';
      d.innerHTML = `<span class="ptr">${svg}</span><i></i>`;
      d.style.cssText = `position:fixed;left:${c.x}px;top:${c.y}px;z-index:2147483647;pointer-events:none;width:32px;height:32px;margin:-4px 0 0 -7px;filter:drop-shadow(0 2px 4px rgba(0,0,0,.48))`;
      const ptr = d.querySelector('.ptr');
      ptr.style.cssText = 'display:block;transform-origin:6px 4px;';
      const r = d.querySelector('i');
      r.style.cssText = 'position:absolute;left:-14px;top:-14px;width:44px;height:44px;border-radius:50%;border:2.5px solid #ff7a3c;opacity:0;transform:scale(.35)';
      document.documentElement.appendChild(d);
    }, { svg: CURSOR_SVG, c: cursor });
  };
  const setCursor = (x, y, ripple = -1, pressed = false) => page.evaluate(({ x, y, ripple, pressed }) => {
    const d = document.getElementById('__cd_cursor'); if (!d) return;
    d.style.left = `${x}px`; d.style.top = `${y}px`;
    const ptr = d.querySelector('.ptr');
    if (ptr) ptr.style.transform = pressed ? 'scale(0.86)' : '';
    const r = d.querySelector('i');
    if (ripple >= 0) {
      const e = 1 - Math.pow(1 - ripple, 3);
      r.style.opacity = String(Math.max(0, 1 - e));
      r.style.transform = `scale(${0.35 + e * 1.15})`;
    } else r.style.opacity = '0';
  }, { x, y, ripple, pressed });
  const setZoom = (z) => page.evaluate(({ s, x, y }) => {
    const el = document.documentElement;
    el.style.transformOrigin = `${x * 100}% ${y * 100}%`;
    el.style.transform = s === 1 ? '' : `scale(${s})`;
  }, z);
  let lastShot = null;
  const writeFrame = async (buf) => {
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    frames++;
  };
  const shoot = async () => {
    lastShot = await page.screenshot({ type: 'png', animations: 'allow' });
    await writeFrame(lastShot);
  };
  // Static holds reuse the last PNG frame instead of taking 60 identical screenshots/sec (much faster & identical).
  const hold = async (s) => {
    const n = Math.round(s * fps);
    if (n <= 0) return;
    await shoot();
    for (let i = 1; i < n; i++) await writeFrame(lastShot);
  };
  // Captures live frames across a real-time UI transition (CSS animations, modal openings, dropdowns).
  const captureLive = async (s, { rippleStart = -1 } = {}) => {
    const n = Math.max(1, Math.round(s * fps));
    const stepMs = 1000 / fps;
    for (let i = 0; i < n; i++) {
      if (rippleStart >= 0) {
        const rip = (rippleStart + i / fps) / 0.4;
        await setCursor(cursor.x, cursor.y, rip <= 1 ? rip : -1, false);
      }
      const t0 = Date.now();
      await shoot();
      const wait = stepMs - (Date.now() - t0);
      if (wait > 2) await page.waitForTimeout(wait);
    }
  };
  const target = async (to) => {
    if (typeof to === 'number') return { y: to };
    const loc = page.locator(to).first();
    await loc.waitFor({ state: 'attached', timeout: 8000 }).catch(() => { throw new UserError(`screen record: can't find "${to}" on the page`); });
    const box = await loc.boundingBox();
    if (!box) throw new UserError(`screen record: "${to}" is not visible`);
    return { el: loc, box, x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  try {
    for (const a of actions) {
      const s = Math.max(0, a.s ?? 0);
      log(`screen: ${a.do} ${a.url || a.to || ''}`);
      if (a.do === 'goto') {
        await page.goto(a.url, { waitUntil: 'networkidle', timeout: 45000 }).catch(() => page.waitForLoadState('load'));
        await page.waitForTimeout(450);
        await installAutoBlur();
        await installCursor();
        await hold(a.s ?? 0.25);
      } else if (a.do === 'dismiss') {
        for (const sel of ['button:has-text("Accept")', 'button:has-text("Accept all")', 'button:has-text("Got it")', 'button:has-text("I agree")', 'button:has-text("Allow all")', '[aria-label="Close"]']) {
          const b = page.locator(sel).first();
          if (await b.isVisible().catch(() => false)) { await b.click({ timeout: 2000 }).catch(() => {}); await page.waitForTimeout(250); break; }
        }
        await installAutoBlur();
      } else if (a.do === 'blur') {
        if (a.selector) blurSelectors = [...blurSelectors, a.selector];
        if (a.text) blurText = [...blurText, a.text];
        await installAutoBlur();
      } else if (a.do === 'key') {
        await page.keyboard.press(String(a.key || 'Enter'));
        await installAutoBlur();
        await installCursor();
        await captureLive(s || 0.35);
      } else if (a.do === 'wait') {
        if (a.live) await captureLive(s || 1);
        else await hold(s || 1);
      } else if (a.do === 'scroll') {
        const from = await page.evaluate(() => scrollY);
        let to;
        if (typeof a.to === 'number') to = a.to;
        else { const t = await target(a.to); to = from + t.box.y - height * (a.offset ?? 0.2); }
        const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
        to = Math.max(0, Math.min(max, to));
        const n = Math.max(1, Math.round((s || 1.5) * fps));
        for (let i = 1; i <= n; i++) { await page.evaluate((y) => scrollTo(0, y), from + (to - from) * easeInOutQuint(i / n)); await shoot(); }
      } else if (a.do === 'move' || a.do === 'hover') {
        const t = await target(a.to);
        const n = Math.max(1, Math.round((s || 0.8) * fps)), c0 = { ...cursor };
        const arc = Math.min(28, Math.hypot(t.x - c0.x, t.y - c0.y) * 0.06);
        for (let i = 1; i <= n; i++) {
          const k = easeInOutQuint(i / n);
          cursor = { x: c0.x + (t.x - c0.x) * k, y: c0.y + (t.y - c0.y) * k - Math.sin(Math.PI * k) * arc };
          await setCursor(cursor.x, cursor.y); await shoot();
        }
        if (a.do === 'hover') { await page.mouse.move(cursor.x, cursor.y); await captureLive(0.35); }
      } else if (a.do === 'click') {
        if (a.to != null) {
          const t = await target(a.to);
          if (Math.hypot(t.x - cursor.x, t.y - cursor.y) > 4) {
            const n = Math.max(1, Math.round(0.55 * fps)), c0 = { ...cursor };
            const arc = Math.min(24, Math.hypot(t.x - c0.x, t.y - c0.y) * 0.05);
            for (let i = 1; i <= n; i++) {
              const k = easeInOutQuint(i / n);
              cursor = { x: c0.x + (t.x - c0.x) * k, y: c0.y + (t.y - c0.y) * k - Math.sin(Math.PI * k) * arc };
              await setCursor(cursor.x, cursor.y); await shoot();
            }
          }
        }
        // Subtle press-down squeeze before the real click, then live-capture the ripple + UI transition.
        const pressF = Math.max(2, Math.round(0.06 * fps));
        for (let i = 0; i < pressF; i++) { await setCursor(cursor.x, cursor.y, -1, true); await shoot(); }
        await page.mouse.click(cursor.x, cursor.y);
        await installAutoBlur();
        await installCursor();
        const settle = Math.max(0.35, s || 0.5);
        await captureLive(Math.min(0.42, settle), { rippleStart: 0 });
        await installAutoBlur();
        await installCursor();
        await setCursor(cursor.x, cursor.y, -1, false);
        if (settle > 0.42) await hold(settle - 0.42);
      } else if (a.do === 'type') {
        const t = await target(a.to);
        if (Math.hypot(t.x - cursor.x, t.y - cursor.y) > 4) {
          const mn = Math.max(1, Math.round(0.4 * fps)), c0 = { ...cursor };
          const arc = Math.min(20, Math.hypot(t.x - c0.x, t.y - c0.y) * 0.05);
          for (let i = 1; i <= mn; i++) {
            const k = easeInOutQuint(i / mn);
            cursor = { x: c0.x + (t.x - c0.x) * k, y: c0.y + (t.y - c0.y) * k - Math.sin(Math.PI * k) * arc };
            await setCursor(cursor.x, cursor.y); await shoot();
          }
        }
        await t.el.click();
        const text = String(a.text || ''), n = Math.max(text.length, Math.round((s || Math.max(0.5, text.length / 22)) * fps));
        let typed = 0;
        for (let i = 1; i <= n; i++) {
          const want = Math.round((i / n) * text.length);
          if (want > typed) { await page.keyboard.type(text.slice(typed, want)); typed = want; }
          await shoot();
        }
        if (a.enter) { await page.keyboard.press('Enter'); await installAutoBlur(); await captureLive(0.45); await installCursor(); }
      } else if (a.do === 'zoom') {
        const t = a.to ? await target(a.to) : { x: width / 2, y: height / 2 };
        const z1 = { s: a.scale || 1.4, x: t.x / width, y: t.y / height }, z0 = { ...zoom };
        const n = Math.max(1, Math.round((s || 1.1) * fps));
        for (let i = 1; i <= n; i++) {
          const k = easeInOutQuint(i / n);
          zoom = { s: z0.s + (z1.s - z0.s) * k, x: z0.x + (z1.x - z0.x) * k, y: z0.y + (z1.y - z0.y) * k };
          await setZoom(zoom); await shoot();
        }
      } else if (a.do === 'unzoom') {
        const z0 = { ...zoom }, n = Math.max(1, Math.round((s || 0.8) * fps));
        for (let i = 1; i <= n; i++) { const k = easeInOutQuint(i / n); zoom = { ...z0, s: z0.s + (1 - z0.s) * k }; await setZoom(zoom); await shoot(); }
      } else {
        throw new UserError(`screen record: unknown action "${a.do}"`);
      }
    }
  } finally {
    ff.stdin.end();
    await browser.close().catch(() => {});
  }
  await ffDone;
  const meta = { kind: 'web', url: actions[0].url, actions, fps, frames, duration: frames / fps, width: W, height: H, autoBlur, blurredElements: blurredCount, file: out, recordedAt: new Date().toISOString() };
  writeJSON(path.join(dir, 'screen.json'), meta);
  return meta;
}

// ---- native capture (Apple ScreenCaptureKit) --------------------------------------------------------------

/**
 * Captures a native macOS app window or display at 60 fps Retina HEVC 10-bit via Apple ScreenCaptureKit,
 * recording 120 Hz cursor/click telemetry to `cursor.json` for Screen-Studio-style cursor smoothing & auto-zoom.
 * Falls back to `/usr/sbin/screencapture` only if swiftc is unavailable.
 */
export function recordNative(dir, o) {
  // Brings an app to the front and clicks in it: two agents doing that at once would film each other's work.
  return alone(path.join(dataRoot(), 'editor', 'screen.lock'), () => recordNativeAlone(dir, o),
    { onWait: () => o.log?.('screen: another video is recording the screen, waiting for it') });
}

async function recordNativeAlone(dir, { app, windowId, display, seconds = 8, fps = 60, actions = null, script, showCursor = false, trimPauses = true, autoBlur = true, blurText = [], log = () => {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const raw = path.join(dir, 'native.mov'), out = path.join(dir, 'recording.mp4');
  const cursorFile = path.join(dir, 'cursor.json');
  const actionsFile = actions ? path.join(dir, `.actions-${process.pid}.json`) : null;
  const bin = await nativeRecorder();

  if (bin) {
    if (app) {
      await openWith(['-a', app]);
      await new Promise((r) => setTimeout(r, 700));
    }
    const args = ['--out', raw, '--fps', String(fps)];
    if (actionsFile) {
      writeJSON(actionsFile, actions);
      args.push('--actions', actionsFile);
      if (seconds && seconds !== 8) args.push('--seconds', String(seconds));
    } else {
      args.push('--seconds', String(seconds));
    }
    if (display != null) args.push('--display', String(display));
    else if (windowId != null) args.push('--window', String(windowId));
    else if (app) args.push('--app', app);
    if (showCursor) args.push('--show-cursor');
    else args.push('--cursor', cursorFile);
    log(`screen: ScreenCaptureKit ${fps} fps (${app || (display != null ? `display ${display}` : `window ${windowId}`)})${actions ? ` + ${actions.length} choreographed actions` : ''}`);
    try {
      const rec = run(bin, args);
      if (script && !actions) { await new Promise((r) => setTimeout(r, 400)); await run('/usr/bin/osascript', ['-e', script]); }
      const r = await rec;
      if (r.code !== 0 || !fs.existsSync(raw)) {
        throw new UserError(`ScreenCaptureKit capture failed: ${r.stderr.trim() || 'check Screen Recording / Accessibility permission'}`);
      }
    } finally {
      if (actionsFile) fs.rmSync(actionsFile, { force: true });
    }
    // Lossless remux into MP4 (zero re-encode, keeps 10-bit HEVC 60fps verbatim) with faststart.
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', raw, '-c:v', 'copy', '-movflags', '+faststart', out]);
    fs.rmSync(raw, { force: true });

    let pauseStats = { changed: false, saved: 0, spans: 0 };
    if (trimPauses) {
      pauseStats = await compressPauses(dir, out, { fps, log });
    }
    let blurRegions = [];
    if (autoBlur || blurText.length) {
      try {
        log('screen: scanning for sensitive data (Apple Vision OCR)');
        const scanned = await scanBlur(out, { blurTerms: blurText });
        blurRegions = scanned.regions || [];
        writeJSON(path.join(dir, 'blur.json'), scanned);
      } catch (e) {
        log(`screen: OCR blur scan skipped (${e.message})`);
      }
    }
    const pr = await probe(out);
    const hasCursor = !showCursor && fs.existsSync(cursorFile);
    const meta = {
      kind: 'native', engine: 'screencapturekit', app: app || null, display: display ?? null, windowId: windowId ?? null,
      fps: round3(pr.video?.fps || fps), duration: pr.duration, width: pr.video.width, height: pr.video.height,
      cursor: hasCursor ? 'cursor.json' : null, performedActions: actions ? actions.length : 0,
      pausesCompressed: pauseStats.spans, pauseSecondsSaved: pauseStats.saved,
      blurRegions: blurRegions.length, file: out, recordedAt: new Date().toISOString(),
    };
    writeJSON(path.join(dir, 'screen.json'), meta);
    return meta;
  }

  // Fallback when swiftc isn't installed.
  if (!app) throw new UserError('screen native needs --app <name> (or install Xcode Command Line Tools for ScreenCaptureKit)');
  await openWith(['-a', app]);
  await new Promise((r) => setTimeout(r, 1500));
  const b = await run('/usr/bin/osascript', ['-e', `tell application "System Events" to tell (first process whose name is "${app}") to get {position, size} of front window`]);
  const nums = b.stdout.match(/-?\d+/g)?.map(Number);
  if (!nums || nums.length < 4) throw new UserError(`Couldn't find a window of "${app}" (is it running, and does the agent's app have Accessibility permission?)`);
  const [x, y, w, h] = nums;
  const rec = run('/usr/sbin/screencapture', ['-v', '-V', String(seconds), '-R', `${x},${y},${w},${h}`, '-x', raw]);
  if (script) { await new Promise((r) => setTimeout(r, 400)); await run('/usr/bin/osascript', ['-e', script]); }
  const r = await rec;
  if (r.code !== 0 || !fs.existsSync(raw)) throw new UserError(`screencapture failed (Screen Recording permission?): ${r.stderr.trim()}`);
  await must(FFMPEG(), ['-v', 'error', '-y', '-i', raw, '-vf', `fps=${fps},format=yuv420p10le`, '-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', '40M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le', '-movflags', '+faststart', out]);
  fs.rmSync(raw, { force: true });
  const pr = await probe(out);
  const meta = { kind: 'native', engine: 'screencapture', app, fps, duration: pr.duration, width: pr.video.width, height: pr.video.height, file: out, recordedAt: new Date().toISOString() };
  writeJSON(path.join(dir, 'screen.json'), meta);
  return meta;
}

// ---- framing (10-bit 4:4:4 + spring cursor + smooth auto-zoom) --------------------------------------------

/**
 * The brand's screen block: composites the recording at 10-bit 4:4:4 into a rounded shadowed frame over the
 * brand background (preserving up to 60 fps), encodes HEVC 10-bit, and when `cursor.json` telemetry is present
 * renders a spring-smoothed HiDPI cursor + click ripples and optional click-triggered smooth auto-zoom.
 * `preview`: 1920x1080 at 30 fps, for iterating; frame it again without it before the export.
 */
export async function frameRecording(dir, kit, { W = 3840, H = 2160, push = 0.04, fps, autoZoom = true, zoomScale = 1.4, cursor = true, autoBlur = true, blurText = [], blurRegions = null, trimPauses = false, inputFile, preview = false, log = () => {} } = {}) {
  if (preview) {
    // Quick look: 1080p at 30 fps (the short side is what's 1080, so portrait edits keep their shape).
    const k = Math.min(1, 1080 / Math.min(W, H));
    W = Math.round(W * k / 2) * 2; H = Math.round(H * k / 2) * 2;
    fps ??= 30;
  }
  const rec = inputFile ? path.resolve(inputFile) : path.join(dir, 'recording.mp4');
  if (!fs.existsSync(rec)) throw new UserError(`No recording in ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  if (trimPauses) {
    await compressPauses(dir, rec, { fps: fps || 60, log });
  }
  const pr = await probe(rec);
  const outFps = fps || Math.min(60, Math.max(30, Math.round(pr.video.fps || 30)));
  const s = W / 1920;
  const ar = pr.video.width / pr.video.height;
  let bw = Math.round(1600 * s), bh = Math.round(bw / ar);
  if (bh > 900 * s) { bh = Math.round(900 * s); bw = Math.round(bh * ar); }
  bw -= bw % 2; bh -= bh % 2;
  const theme = kit.theme || null;
  const r = 16 * s * (theme ? cornerRatio(theme) : 1), pad = Math.round(80 * s);
  const mask = createCanvas(bw, bh), m = mask.getContext('2d');
  m.fillStyle = '#fff'; m.beginPath(); m.roundRect(0, 0, bw, bh, r); m.fill();
  const maskFile = path.join(dir, 'mask.png'); fs.writeFileSync(maskFile, await mask.encode('png'));
  const fr = createCanvas(bw + pad * 2, bh + pad * 2), f = fr.getContext('2d');
  f.shadowColor = 'rgba(0,0,0,.55)'; f.shadowBlur = 60 * s; f.shadowOffsetY = 20 * s;
  f.fillStyle = theme ? theme.colors.ink850 : '#121110'; f.beginPath(); f.roundRect(pad, pad, bw, bh, r); f.fill();
  const frameFile = path.join(dir, 'frame.png'); fs.writeFileSync(frameFile, await fr.encode('png'));
  const border = createCanvas(bw, bh), b = border.getContext('2d');
  b.strokeStyle = theme ? alpha(theme.colors.cream, 0.14) : 'rgba(239,233,225,.14)'; b.lineWidth = s; b.beginPath(); b.roundRect(s / 2, s / 2, bw - s, bh - s, r); b.stroke();
  const borderFile = path.join(dir, 'border.png'); fs.writeFileSync(borderFile, await border.encode('png'));

  const out = path.join(dir, 'framed.mp4');
  const D = pr.duration;
  const bg = theme ? await ensureLoop(kit, { log }) : kit.backgroundLoop;
  const totalFrames = Math.max(1, Math.round(D * outFps));

  // Resolve visual blur regions (explicit --blur-boxes + cached or fresh Apple Vision OCR blur.json).
  const blurFile = path.join(dir, 'blur.json');
  const screenMeta = readJSON(path.join(dir, 'screen.json'), {});
  let activeBlurs = Array.isArray(blurRegions) ? [...blurRegions] : [];
  if (autoBlur || blurText.length) {
    let cached = fs.existsSync(blurFile) ? readJSON(blurFile, null) : null;
    // Re-scan if custom blurText was provided or if framing a raw external/native recording without blur.json.
    if ((!cached || blurText.length) && screenMeta.kind !== 'web') {
      try {
        cached = await scanBlur(rec, { blurTerms: blurText });
        writeJSON(blurFile, cached);
      } catch {}
    }
    if (cached?.regions?.length) activeBlurs.push(...cached.regions);
  }
  const blurChains = buildBlurFilterGraph(activeBlurs, bw, bh, 'rv0', 'rvb');
  const recAfterBlur = blurChains.length ? 'rvb' : 'rv0';

  // Optional spring-smoothed cursor overlay + click auto-zooms from ScreenCaptureKit cursor.json.
  const cursorJsonPath = path.join(dir, 'cursor.json');
  const cursorData = cursor && fs.existsSync(cursorJsonPath) ? readJSON(cursorJsonPath, null) : null;
  let cursorMov = null;
  let zooms = [];
  if (cursorData?.samples?.length) {
    const track = smoothCursorPath(cursorData.samples, cursorData.clicks || [], outFps, D);
    if (track.length) {
      cursorMov = path.join(dir, `.cursor-${process.pid}.mov`);
      await renderCursorTrack(cursorMov, track, { bw, bh, fps: outFps, accent: kit.theme?.colors.orange });
    }
    if (autoZoom && cursorData.clicks?.length) {
      // Map normalized window coordinates into framed 4K coordinates so zoom focuses accurately on the click.
      const ox = (W - bw) / 2, oy = (H - bh) / 2;
      const framedClicks = cursorData.clicks.map((c) => ({
        t: c.t,
        x: (ox + c.x * bw) / W,
        y: (oy + c.y * bh) / H,
      }));
      zooms = computeAutoZooms(framedClicks, D, { scale: zoomScale });
    }
  }

  const zoomF = screenZoomFilter(zooms, totalFrames, outFps, { push });
  const pushFilter = zoomF
    ? `format=yuv444p10le,${zoomF},format=yuv420p10le`
    : 'format=yuv420p10le';

  const inputs = [
    ...(fs.existsSync(bg) ? ['-stream_loop', '-1', '-i', bg] : ['-f', 'lavfi', '-i', `color=c=0x202428:s=${W}x${H}:r=${outFps}:d=${D}`]),
    '-i', rec,
    '-loop', '1', '-i', maskFile,
    '-loop', '1', '-i', frameFile,
    '-loop', '1', '-i', borderFile,
    ...(cursorMov ? ['-i', cursorMov] : []),
  ];
  const graph = [
    `[0:v]fps=${outFps},scale=${W}:${H}:flags=lanczos,trim=duration=${D.toFixed(3)},setpts=PTS-STARTPTS,format=yuv444p10le${theme ? '' : ',colorchannelmixer=rr=.7:gg=.7:bb=.7'}[bg]`,
    `[1:v]fps=${outFps},scale=${bw}:${bh}:flags=lanczos,format=yuva444p10le[rv0]`,
    ...blurChains,
    ...(cursorMov ? [`[${recAfterBlur}][5:v]overlay=0:0:format=yuv444p10:shortest=1[rv]`] : [`[${recAfterBlur}]null[rv]`]),
    `[2:v]format=gray,scale=${bw}:${bh}[mk]`,
    `[rv][mk]alphamerge[rm]`,
    `[4:v]format=yuva444p10le[bd]`,
    `[rm][bd]overlay=0:0:format=yuv444p10[rb]`,
    `[3:v]format=yuva444p10le[fr]`,
    `[bg][fr]overlay=(W-w)/2:(H-h)/2+${Math.round(12 * s)}:format=yuv444p10[b1]`,
    `[b1][rb]overlay=(W-w)/2:(H-h)/2:format=yuv444p10:shortest=1,${pushFilter}[out]`,
  ];

  try {
    await must(FFMPEG(), [
      '-hide_banner', '-v', 'error', '-y',
      ...inputs,
      '-filter_complex', graph.join(';'),
      '-map', '[out]', '-t', D.toFixed(3),
      '-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', W >= 3000 ? '50M' : '22M', '-maxrate', W >= 3000 ? '70M' : '32M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
      '-movflags', '+faststart', out,
    ]);
  } finally {
    for (const f2 of [maskFile, frameFile, borderFile, ...(cursorMov ? [cursorMov] : [])]) fs.rmSync(f2, { force: true });
  }
  return { file: out, duration: D, fps: outFps, width: W, height: H, zooms: zooms.length, cursor: !!cursorMov, blurs: activeBlurs.length };
}
