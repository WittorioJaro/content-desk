// Rendering edit.json with ffmpeg.
//
// - Audio first: every clip's voice cut from its source (8 ms fades at each cut, so no clicks), the voice chain
//   (audio.mjs), then loudness-normalized as a whole and written as stereo.
// - Video in chunks of ~40 s of output, each its own small ffmpeg graph with only the inputs it needs: the clip
//   pieces in it (seeked, frame-exact against the global output clock so picture never drifts from sound) and
//   the overlays active in it. Clips are framed (punch-ins, animated zooms), graded with their LUT (color.mjs),
//   and overlays composited on top in 10-bit 4:4:4. Captions (when the project has them on) go on last, from one
//   transparent band video rendered for the whole range first (captions.mjs).
// - Chunks are joined without re-encoding and muxed with the audio.
import fs from 'node:fs';
import { exportTitle, publishExport, renderScratch, verifyExport } from './export-file.mjs';
import path from 'node:path';
import { FFMPEG, must, run, round3, UserError, writeJSON } from './util.mjs';
import { probe } from './media.mjs';
import { lutFile, inputTransformFor, isIdentity } from './color.mjs';
import { toMono, processVoice, truePeakLimiter } from './audio.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { layout, resolveOverlays, resolveZooms, check, syncPieces, faceFocus, pipCrop, pipLayout, PIP, fullTransitionPlan, overlaySpeed } from '../../app/ui/shared/timeline.mjs';
import { HOUSE_STYLE, resolveStyle } from '../../app/ui/shared/house-style.mjs';
import { captionSettings } from '../../app/ui/shared/captions.mjs';
import { cuesFor, captionTrack } from './captions.mjs';

export function fpsRational(fps) {
  for (const [v, r] of [[23.976, '24000/1001'], [29.97, '30000/1001'], [59.94, '60000/1001']]) if (Math.abs(fps - v) < 0.01) return r;
  return String(Math.round(fps * 1000) / 1000);
}
const fpsValue = (r) => { const [a, b] = String(r).split('/').map(Number); return b ? a / b : a; };
function fpsTimebase(r) {
  const s = String(r);
  if (s.includes('/')) { const [a, b] = s.split('/'); return `${b}/${a}`; }
  const n = Number(s);
  return Number.isInteger(n) ? `1/${n}` : `1000/${Math.round(n * 1000)}`;
}
function escapeFilterPath(p) {
  return String(p)
    .replace(/\\/g, '\\\\\\\\')
    .replace(/:/g, '\\\\:')
    .replace(/'/g, "\\\\\\'")
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}
const audioStream = (inputIdx, pr) => (pr?.audio?.index != null ? `${inputIdx}:${pr.audio.index}` : `${inputIdx}:a:0`);
function atempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s < 0.5) { parts.push('atempo=0.5'); s /= 0.5; }
  while (s > 2.0) { parts.push('atempo=2.0'); s /= 2.0; }
  if (Math.abs(s - 1) > 1e-4) parts.push(`atempo=${s.toFixed(5)}`);
  return parts.join(',');
}

export const ENCODERS = {
  hevc: (W) => ['-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-b:v', W >= 3000 ? '40M' : '14M', '-maxrate', W >= 3000 ? '60M' : '20M', '-tag:v', 'hvc1', '-pix_fmt', 'p010le'],
  h264: (W) => ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-b:v', W >= 3000 ? '45M' : '16M', '-maxrate', W >= 3000 ? '60M' : '24M', '-pix_fmt', 'nv12'],
  prores: () => ['-c:v', 'prores_videotoolbox', '-profile:v', 'hq', '-pix_fmt', 'p210le'],
  draft: () => ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', '-b:v', '5M', '-pix_fmt', 'nv12'],
};
const TEN_BIT = { hevc: true, prores: true, h264: false, draft: false };

/** Everything a render needs, resolved once: layout, overlays, probes, LUTs. */
export async function context(P, edit, { W = edit.width, H = edit.height } = {}) {
  const { errors } = check(edit);
  if (errors.length) throw new UserError('edit.json has problems; fix them first (cdedit check):\n- ' + errors.join('\n- '));
  const lay = layout(edit), ovs = resolveOverlays(edit, lay), zs = resolveZooms(edit, lay);
  const { grade } = resolveStyle(edit);
  const sources = {};
  for (const [id, s] of Object.entries(edit.sources)) {
    const file = P.abs(s.path), pr = await probe(file);
    const lutOpts = { input: inputTransformFor(pr.video), correction: s.correct || {}, look: grade.look, strength: grade.strength };
    sources[id] = { file, probe: pr, lut: isIdentity(lutOpts) ? null : await lutFile(P.luts, lutOpts) };
  }
  const overlays = {};
  for (const o of ovs) {
    const file = P.abs(o.file), pr = await probe(file);
    let lut = null;
    if (o.kind === 'broll' && pr.video) {
      const lutOpts = { input: inputTransformFor(pr.video), correction: o.correct || {}, look: grade.look, strength: grade.strength };
      lut = isIdentity(lutOpts) ? null : await lutFile(P.luts, lutOpts);
    } else if (pr.video?.hdr) {
      lut = await lutFile(P.luts, { input: inputTransformFor(pr.video), look: 'none' });
    }
    overlays[o.id] = { file, probe: pr, lut };
  }
  const fpsR = fpsRational(edit.fps);
  const pipCache = new Map();
  for (const o of ovs) {
    if (o.style !== 'pip') continue;
    const g = pipGeometry(W, H, pipCrop(edit, o), o);
    const k = `${g.shape}-${g.w}x${g.h}`;
    if (!pipCache.has(k)) pipCache.set(k, pipAssets(P.luts, W, H, o));
  }
  const pip = pipCache.size ? pipCache.values().next().value : null;
  const cap = captionSettings(edit);
  const captions = cap ? { style: cap.style, cues: cuesFor(P, edit, lay) } : null;
  return { P, edit, lay, ovs, zs, sources, overlays, W, H, fpsR, fps: fpsValue(fpsR), pip, pipCache, captions, capTrack: null };
}

// ---- picture in picture ---------------------------------------------------------------------------------

/** Where the speaker's PiP overlay goes (circle or rounded card, any corner, configurable size). */
export function pipGeometry(W, H, crop = { x: 0.5, y: 0.45, q: 0.62 }, o = {}) {
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  const side = Math.min(W, H);
  const l = pipLayout(W, H, o);
  const pad = even(side * 0.012);
  const qh = Math.min(H, even(side * crop.q));
  const qw = Math.min(W, even(qh * (l.w / l.h)));
  const cx = Math.round(Math.min(W - qw, Math.max(0, crop.x * W - qw / 2)));
  const cy = Math.round(Math.min(H - qh, Math.max(0, crop.y * H - qh / 2)));
  return { D: l.h, w: l.w, h: l.h, q: qh, qw, qh, cx, cy, x: l.x, y: l.y, pad, R: l.h + 2 * pad, rw: l.w + 2 * pad, rh: l.h + 2 * pad, radius: l.radius, shape: l.shape, pos: l.pos };
}

/** The PiP mask (white shape) and ring (thin cream border with soft shadow), drawn once per shape & size. */
export function pipAssets(dir, W, H, o = {}) {
  const g = pipGeometry(W, H, undefined, o);
  fs.mkdirSync(dir, { recursive: true });
  const tag = g.shape === 'circle' ? `${g.D}` : `${g.shape}-${g.w}x${g.h}`;
  const mask = path.join(dir, `pip-mask-${tag}.png`), ring = path.join(dir, `pip-ring-${tag}.png`);
  if (!fs.existsSync(mask)) {
    const c = createCanvas(g.w, g.h), x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, g.w, g.h);
    x.fillStyle = '#fff';
    x.beginPath();
    if (g.shape === 'circle') x.arc(g.w / 2, g.h / 2, g.D / 2 - 1, 0, Math.PI * 2);
    else x.roundRect(1, 1, g.w - 2, g.h - 2, g.radius);
    x.fill();
    fs.writeFileSync(mask, c.toBuffer('image/png'));
  }
  if (!fs.existsSync(ring)) {
    const c = createCanvas(g.rw, g.rh), x = c.getContext('2d'), lw = Math.max(2, H / 360);
    x.shadowColor = 'rgba(0,0,0,0.55)'; x.shadowBlur = g.pad * 1.6;
    x.strokeStyle = 'rgba(243,239,230,0.92)'; x.lineWidth = lw;
    x.beginPath();
    if (g.shape === 'circle') x.arc(g.rw / 2, g.rh / 2, g.D / 2 - lw / 2, 0, Math.PI * 2);
    else x.roundRect(g.pad + lw / 2, g.pad + lw / 2, g.w - lw, g.h - lw, Math.max(2, g.radius - lw / 2));
    x.stroke();
    fs.writeFileSync(ring, c.toBuffer('image/png'));
  }
  return { mask, ring };
}

// ---- framing (zoom) expressions --------------------------------------------------------------------------

const ease = (p) => `if(lt(${p},0.5),4*pow(${p},3),1-pow(-2*${p}+2,3)/2)`;

/** ffmpeg expression for the animated zoom factor at output time T (an expression string). */
function zoomExpr(zooms, T) {
  let e = '1';
  for (const z of [...zooms].reverse()) {
    const a = round3(z.start), b = round3(z.end), to = z.to || 1.12, d = b - a;
    if (!(d >= 1e-3)) continue;
    let k;
    if ((z.style || 'push') === 'push') k = ease(`clip((${T}-${a})/${d},0,1)`);
    else {
      const r = Math.min(0.3, d / 3);
      k = `if(lt(${T}-${a},${r}),${ease(`((${T}-${a})/${r})`)},if(gt(${T}-${a},${d - r}),${ease(`((${b}-${T})/${r})`)},1))`;
    }
    e = `if(gte(${T},${a})*lt(${T},${b}),1+${to - 1}*${k},${e})`;
  }
  return e;
}

/** ffmpeg expression for the active focus [fx, fy] at output time T, honoring each zoom's own focus. */
function zoomFocusExpr(zooms, T, [dfx, dfy]) {
  let fx = String(dfx), fy = String(dfy);
  for (const z of [...zooms].reverse()) {
    if (!z.focus) continue;
    const a = round3(z.start), b = round3(z.end);
    if (!(b - a >= 1e-3)) continue;
    fx = `if(gte(${T},${a})*lt(${T},${b}),${z.focus[0]},${fx})`;
    fy = `if(gte(${T},${a})*lt(${T},${b}),${z.focus[1]},${fy})`;
  }
  return [fx, fy];
}

/** perspective filter that crops toward focus by Zexpr (expression in `in`), output = input size, cubic sub-pixel. */
function perspectiveZoom(Zexpr, [fx, fy]) {
  const pre = `st(0,${Zexpr});st(1,${fx});st(2,${fy});`;
  const X = `clip(ld(1)*W-W/ld(0)/2,0,W-W/ld(0))`, Y = `clip(ld(2)*H-H/ld(0)/2,0,H-H/ld(0))`;
  const x1 = `${X}+W/ld(0)`, y2 = `${Y}+H/ld(0)`;
  const q = (s) => `'${pre}${s}'`;
  return `perspective=x0=${q(X)}:y0=${q(Y)}:x1=${q(x1)}:y1=${q(Y)}:x2=${q(X)}:y2=${q(y2)}:x3=${q(x1)}:y3=${q(y2)}:interpolation=cubic:sense=source:eval=frame`;
}

function staticZoom(z, [fx, fy]) {
  return `crop=w='trunc(iw/${z}/2)*2':h='trunc(ih/${z}/2)*2':x='clip(${fx}*iw-ow/2,0,iw-ow)':y='clip(${fy}*ih-oh/2,0,ih-oh)'`;
}

function colorIn(pr) {
  const v = pr.video;
  const m = v.matrix === 'bt2020nc' || v.matrix === 'bt2020c' ? 'bt2020' : v.matrix === 'smpte170m' || v.matrix === 'bt470bg' ? 'bt601' : 'bt709';
  return `in_color_matrix=${m}:in_range=${v.range === 'pc' ? 'pc' : 'tv'}`;
}

const toYuv444 = (alpha) => `scale=out_color_matrix=bt709:out_range=tv,format=${alpha ? 'yuva444p10le' : 'yuv444p10le'}`;

// ---- one chunk -------------------------------------------------------------------------------------------

/** ffmpeg args rendering output frames [F0, F1) to outFile (video only). */
export function chunkArgs(ctx, F0, F1, outFile, encoder) {
  const { lay, ovs, zs, W, H, fpsR, fps } = ctx;
  const tb = fpsTimebase(fpsR);
  const T0 = F0 / fps, T1 = F1 / fps;
  const args = ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1'];
  const graph = [];
  let n = 0;
  const segs = [];
  for (const c of lay.clips) {
    const fa = Math.max(F0, Math.round(c.start * fps)), fb = Math.min(F1, Math.round(c.end * fps));
    if (fb <= fa) continue;
    const src = ctx.sources[c.src];
    const srcIn = c.in + (fa / fps - c.start);
    args.push('-hwaccel', 'videotoolbox', '-ss', Math.max(0, srcIn).toFixed(4), '-t', ((fb - fa) / fps + 0.25).toFixed(4), '-i', src.file);
    const i = n++;
    const segT = (`(${(fa / fps).toFixed(5)}+n/${fps.toFixed(6)})`);
    const myZooms = zs.filter((z) => z.start < fb / fps && z.end > fa / fps && round3(z.end) - round3(z.start) >= 1e-3);
    const focus = c.focus || faceFocus(ctx.edit, c.src);
    const f = [`[${i}:v]fps=${fpsR},tpad=stop_mode=clone:stop_duration=0.3,trim=end_frame=${fb - fa},setpts=PTS-STARTPTS`];
    // Framing in full 10-bit 4:4:4 YUV (preserves 10-bit camera precision and avoids 4:2:0 subsampling blur),
    // then one Lanczos resize + conversion to 16-bit RGB for the grade.
    if (myZooms.length) {
      const Texpr = segT.replace('n/', 'in/');
      const Z = `(${c.zoom || 1})*(${zoomExpr(myZooms, Texpr)})`;
      f.push('format=yuv444p10le', perspectiveZoom(Z, zoomFocusExpr(myZooms, Texpr, focus)));
    } else if (c.zoom && c.zoom > 1) {
      f.push(staticZoom(c.zoom, focus));
    }
    f.push(`scale=${W}:${H}:flags=lanczos:${colorIn(src.probe)},format=gbrp16le`);
    if (src.lut) f.push(`lut3d=file=${escapeFilterPath(src.lut)}:interp=tetrahedral`);
    f.push(toYuv444(false));
    graph.push(f.join(',') + `[s${segs.length}]`);
    segs.push(`[s${segs.length}]`);
  }
  if (!segs.length) throw new Error(`chunk ${F0}-${F1} has no clips`);
  graph.push(`${segs.join('')}concat=n=${segs.length}:v=1:a=0,settb=${tb},setpts=N[base]`);
  const fullPlan = fullTransitionPlan(ovs, fps);
  const active = ovs.filter((o) => o.start < T1 && o.end > T0).sort((a, b) => {
    if (a.layer !== b.layer) return a.layer === 'full' ? -1 : 1;
    if (a.layer === 'full') return (fullPlan.rank.get(a.id) ?? 0) - (fullPlan.rank.get(b.id) ?? 0);
    return a.start - b.start;
  });
  // Every overlay is played as pieces: one for a normal overlay, one per run of A-roll for a synced recording
  // (its picture follows the A-roll through the cuts).
  const plan = [];
  for (const o of active) {
    const sp = o.sync ? 1 : overlaySpeed(o);
    const all = o.sync ? syncPieces(o, lay) : [{ start: o.start, end: o.end, media: o.trim || 0 }];
    for (const p of all) {
      // On whole frames, rounded like the clips, so pieces meet the cuts exactly.
      const fa = Math.max(F0, Math.round(p.start * fps)), fb = Math.min(F1, Math.round(p.end * fps));
      if (fb <= fa) continue;
      const a = fa / fps;
      plan.push({ o, a, b: fb / fps, fa, fb, media: Math.max(0, p.media + (a - p.start) * sp), speed: sp, first: Math.round(o.start * fps) === fa, last: Math.round(o.end * fps) === fb });
    }
  }
  const pips = plan.filter((x) => x.o.style === 'pip');
  let cur = '[base]';
  const baseCopies = [];
  if (pips.length) {
    graph.push(`[base]split=${pips.length + 1}[b0]${pips.map((_, k) => `[pb${k}]`).join('')}`);
    cur = '[b0]';
    pips.forEach((_, k) => baseCopies.push(`[pb${k}]`));
  }
  let pipN = 0;
  for (const x of plan) {
    const { o } = x;
    const info = ctx.overlays[o.id];
    const startFrame = x.fa - F0, nF = x.fb - x.fa;
    const len = nF / fps;
    const oStartF = Math.round(o.start * fps), oEndF = Math.round(o.end * fps);
    const intoF = Math.max(0, x.fa - oStartF);
    const into = intoF / fps;
    const ovDur = Math.max(1 / fps, (oEndF - oStartF) / fps);
    const fadeIn = o.fadeIn ? Math.min(o.fadeIn, ovDur) : 0;
    const fadeOut = o.fadeOut && !fullPlan.suppressFadeOut.has(o.id) ? Math.min(o.fadeOut, ovDur) : 0;
    const fadeOutSt = Math.max(0, ovDur - fadeOut);
    const needFadeIn = fadeIn > 0 && into < fadeIn - 1e-6;
    const needFadeOut = fadeOut > 0 && into + len > fadeOutSt + 1e-6;
    if (info.probe.image) args.push('-loop', '1', '-framerate', fpsR, '-t', (len + 0.2).toFixed(4), '-i', info.file);
    else args.push(...(info.probe.video?.alpha ? [] : ['-hwaccel', 'videotoolbox']), '-ss', x.media.toFixed(4), '-t', (len * x.speed + 0.25).toFixed(4), '-i', info.file);
    const i = n++;
    const alpha = o.layer === 'over' || needFadeIn || needFadeOut || !!info.probe.video?.alpha;
    // Scale PTS *before* fps= so 60 fps B-roll at speed=0.5 plays every single captured frame 1:1 at 30 fps.
    const ptsScale = x.speed !== 1 ? `setpts=(PTS-STARTPTS)/${x.speed.toFixed(6)},` : '';
    const f = [`[${i}:v]${ptsScale}fps=${fpsR},tpad=stop_mode=clone:stop_duration=0.3,trim=end_frame=${nF},settb=${tb},setpts=N`];
    const v = info.probe.video;
    if (o.motion === 'push') {
      const p = `clip((${into.toFixed(4)}+in/${fps.toFixed(6)})/${Math.max(0.5, o.dur).toFixed(4)},0,1)`;
      f.push(v?.alpha ? 'format=yuva444p10le' : 'format=yuv444p10le', perspectiveZoom(`1+0.06*${p}`, o.focus || [0.5, 0.5]));
    }
    const rgb = v?.alpha ? 'gbrap16le' : 'gbrp16le';
    const padColor = o.layer === 'over' && v?.alpha ? '0x00000000' : '0x0b0a09';
    if ((o.fit || 'cover') === 'contain') f.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos:${colorIn(info.probe)},format=${rgb},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${padColor}`);
    else f.push(`scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos:${colorIn(info.probe)},format=${rgb},crop=${W}:${H}`);
    if (info.lut) f.push(`lut3d=file=${escapeFilterPath(info.lut)}:interp=tetrahedral`);
    f.push(toYuv444(alpha));
    // Evaluate fades on the overlay's continuous clock so fades never crash or jump across chunk boundaries.
    if (needFadeIn || needFadeOut) {
      f.push(`settb=${tb}`, `setpts=N+${intoF}`);
      if (needFadeIn) f.push(`fade=t=in:st=0:d=${fadeIn.toFixed(5)}:alpha=1`);
      if (needFadeOut) f.push(`fade=t=out:st=${fadeOutSt.toFixed(5)}:d=${fadeOut.toFixed(5)}:alpha=1`);
    }
    f.push(`settb=${tb}`, `setpts=N+${startFrame}`);
    const enable = `enable='between(n,${startFrame},${startFrame + nF - 1})'`;
    graph.push(f.join(',') + `[o${i}]`);
    graph.push(`${cur}[o${i}]overlay=format=yuv444p10:eof_action=pass:repeatlast=0:${enable}[v${i}]`);
    cur = `[v${i}]`;
    if (o.style === 'pip') {
      // The speaker overlaid on top of the screen recording: circle or rounded card, any corner, cropped around the face.
      const g = pipGeometry(W, H, pipCrop(ctx.edit, o), o);
      const pa = ctx.pipCache?.get(`${g.shape}-${g.w}x${g.h}`) || ctx.pip || pipAssets(ctx.P.luts, W, H, o);
      const k = pipN++;
      const pipFade = Math.min(0.25, ovDur / 2);
      const pipOutSt = Math.max(0, ovDur - pipFade);
      const needPipIn = pipFade > 0 && into < pipFade - 1e-6;
      const needPipOut = pipFade > 0 && into + len > pipOutSt + 1e-6;
      const fadeC = (needPipIn || needPipOut)
        ? `,settb=${tb},setpts=N+${intoF}`
          + (needPipIn ? `,fade=t=in:st=0:d=${pipFade.toFixed(5)}:alpha=1` : '')
          + (needPipOut ? `,fade=t=out:st=${pipOutSt.toFixed(5)}:d=${pipFade.toFixed(5)}:alpha=1` : '')
        : '';
      args.push('-loop', '1', '-framerate', fpsR, '-t', (len + 0.2).toFixed(4), '-i', pa.mask);
      const mi = n++;
      args.push('-loop', '1', '-framerate', fpsR, '-t', (len + 0.2).toFixed(4), '-i', pa.ring);
      const ri = n++;
      graph.push(`${baseCopies[k]}trim=start_frame=${startFrame}:end_frame=${startFrame + nF},settb=${tb},setpts=N,crop=${g.qw}:${g.qh}:${g.cx}:${g.cy},scale=${g.w}:${g.h}:flags=lanczos,format=yuva444p10le[pf${k}]`);
      graph.push(`[${mi}:v]scale=${g.w}:${g.h},format=gray,trim=end_frame=${nF},settb=${tb},setpts=N[pm${k}]`);
      graph.push(`[pf${k}][pm${k}]alphamerge${fadeC},settb=${tb},setpts=N+${startFrame}[pc${k}]`);
      graph.push(`[${ri}:v]scale=${g.rw}:${g.rh}:out_color_matrix=bt709:out_range=tv,format=yuva444p10le,trim=end_frame=${nF},settb=${tb},setpts=N${fadeC},settb=${tb},setpts=N+${startFrame}[pr${k}]`);
      graph.push(`${cur}[pc${k}]overlay=x=${g.x}:y=${g.y}:format=yuv444p10:eof_action=pass:repeatlast=0:${enable}[vp${k}]`);
      graph.push(`[vp${k}][pr${k}]overlay=x=${g.x - g.pad}:y=${g.y - g.pad}:format=yuv444p10:eof_action=pass:repeatlast=0:${enable}[vr${k}]`);
      cur = `[vr${k}]`;
    }
  }
  const ct = ctx.capTrack;
  if (ct && F0 >= ct.F0) {
    // Captions: the band for this chunk, on top of everything (the speaker's circle included).
    args.push('-ss', ((F0 - ct.F0) / fps).toFixed(5), '-t', ((F1 - F0) / fps + 0.25).toFixed(4), '-i', ct.file);
    const i = n++;
    graph.push(`[${i}:v]fps=${fpsR},tpad=stop_mode=clone:stop_duration=0.3,trim=end_frame=${F1 - F0},settb=${tb},setpts=N,${toYuv444(true)}[cap]`);
    graph.push(`${cur}[cap]overlay=x=0:y=${ct.y}:format=yuv444p10:eof_action=pass:repeatlast=0[vcap]`);
    cur = '[vcap]';
  }
  const tenBit = TEN_BIT[encoder] ?? false;
  graph.push(`${cur}format=${tenBit ? 'yuv420p10le' : 'yuv420p'}[out]`);
  args.push('-filter_complex', graph.join(';'), '-map', '[out]', '-frames:v', String(F1 - F0), '-r', fpsR);
  args.push(...ENCODERS[encoder](W), '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', '-an', outFile);
  return args;
}

async function runFfmpeg(args, onTime) {
  const r = await run(FFMPEG(), args, {
    onStdout: (s) => {
      const m = [...s.matchAll(/out_time_us=(\d+)/g)].pop();
      if (m && onTime) onTime(Number(m[1]) / 1e6);
    },
  });
  if (r.code !== 0) throw new Error('ffmpeg failed:\n' + r.stderr.trim().split('\n').slice(-15).join('\n'));
}

// ---- audio ----------------------------------------------------------------------------------------------

/** The cut voice, processed and normalized: a stereo 48 kHz WAV exactly as long as the edit. */
export async function renderAudio(ctx, outWav, { log } = {}) {
  const { edit, lay, fps } = ctx;
  const work = path.dirname(outWav);
  const voice = path.join(work, 'voice.wav');
  const usedCounts = new Map();
  for (const c of lay.clips) usedCounts.set(c.src, (usedCounts.get(c.src) || 0) + 1);
  const order = Object.keys(ctx.sources).filter((id) => usedCounts.has(id));
  const args = ['-hide_banner', '-nostdin', '-y', '-v', 'error'];
  for (const id of order) args.push('-i', ctx.sources[id].file);
  const graph = [];
  order.forEach((id, k) => {
    const pr = ctx.sources[id].probe;
    if (!pr.audio) throw new UserError(`source ${id} has no audio`);
    const count = usedCounts.get(id);
    const split = count === 1 ? `anull[a${k}_0]` : `asplit=${count}${Array.from({ length: count }, (_, j) => `[a${k}_${j}]`).join('')}`;
    graph.push(`[${audioStream(k, pr)}]aresample=48000,${toMono(pr.audio.channels)},${split}`);
  });
  const counters = order.map(() => 0);
  const pieces = lay.clips.map((c, i) => {
    const k = order.indexOf(c.src), j = counters[k]++;
    const d = c.out - c.in, fd = Math.min(0.008, d / 4);
    // Pad short source audio tails to exact clip duration so subsequent clips never drift out of sync.
    graph.push(`[a${k}_${j}]atrim=start=${c.in.toFixed(5)}:end=${c.out.toFixed(5)},asetpts=PTS-STARTPTS,apad=whole_dur=${d.toFixed(6)},atrim=end=${d.toFixed(6)},afade=t=in:d=${fd.toFixed(6)}:curve=hsin,afade=t=out:st=${Math.max(0, d - fd).toFixed(5)}:d=${fd.toFixed(6)}:curve=hsin${c.gain ? `,volume=${Number(c.gain).toFixed(2)}dB` : ''}[p${i}]`);
    return `[p${i}]`;
  });
  const targetDur = Math.max(lay.duration, Math.max(1, Math.round(lay.duration * fps)) / fps);
  graph.push(`${pieces.join('')}concat=n=${pieces.length}:v=0:a=1,apad=whole_dur=${targetDur.toFixed(6)}[voice]`);
  args.push('-filter_complex', graph.join(';'), '-map', '[voice]', '-c:a', 'pcm_f32le', voice);
  log?.('audio: cutting voice clips');
  await must(FFMPEG(), args);
  log?.('audio: processing and leveling voice');
  const { audio } = resolveStyle(edit);
  let res;
  try {
    res = await processVoice(voice, outWav, {
      preset: audio.preset,
      lufs: audio.lufs,
      truePeak: audio.truePeak,
      channels: 1,
      stream: '0:a:0',
    });
  } finally {
    fs.rmSync(voice, { force: true });
  }
  // Overlay audio (B-roll/screen recordings with volume > 0) is mixed on top of the normalized voice.
  const withSound = ctx.ovs.filter((o) => (o.volume || 0) > 0 && !o.sync && o.end > o.start + 1e-4 && ctx.overlays[o.id].probe.audio); // a synced recording's sound is the same speech
  if (withSound.length) {
    const mixed = outWav.replace(/\.wav$/, '.mix.wav');
    const a = ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-i', outWav];
    const g = [];
    withSound.forEach((o, i) => {
      const dur = o.end - o.start;
      const sp = overlaySpeed(o);
      const fi = Math.min(0.15, dur / 3), fo = Math.min(0.2, dur / 3);
      a.push('-ss', String(o.trim || 0), '-t', (dur * sp).toFixed(5), '-i', ctx.overlays[o.id].file);
      const ms = Math.round(o.start * 1000);
      const tempo = sp !== 1 ? `,${atempoChain(sp)},atrim=end=${dur.toFixed(5)}` : '';
      g.push(`[${audioStream(i + 1, ctx.overlays[o.id].probe)}]aresample=48000,aformat=channel_layouts=stereo${tempo},volume=${o.volume},afade=t=in:d=${fi.toFixed(5)},afade=t=out:st=${Math.max(0, dur - fo).toFixed(5)}:d=${fo.toFixed(5)},adelay=${ms}|${ms}[m${i}]`);
    });
    g.push(`[0:a]${withSound.map((_, i) => `[m${i}]`).join('')}amix=inputs=${withSound.length + 1}:duration=first:normalize=0,${truePeakLimiter(audio.truePeak)}[out]`);
    a.push('-filter_complex', g.join(';'), '-map', '[out]', '-c:a', 'pcm_s24le', mixed);
    try {
      await must(FFMPEG(), a);
      fs.renameSync(mixed, outWav);
    } finally {
      fs.rmSync(mixed, { force: true });
    }
  }
  return { ...res, duration: lay.duration };
}

// ---- whole render ----------------------------------------------------------------------------------------

/**
 * Renders the edit. quality: "final" (edit size, codec from settings) or "draft" (1280x720, fast).
 * onProgress({ phase, done, total, message }).
 */
export async function render(P, edit, { quality = 'final', codec = 'hevc', out, onProgress = () => {}, chunkSeconds = 40, parallel = 2, from = 0, to = Infinity } = {}) {
  const draft = quality === 'draft';
  const W = draft ? 1280 : edit.width, H = draft ? Math.round(1280 * edit.height / edit.width / 2) * 2 : edit.height;
  const encoder = draft ? 'draft' : codec;
  const ctx = await context(P, edit, { W, H });
  const work = renderScratch(P.work);
  try {
    const t0 = Date.now();
    onProgress({ phase: 'audio', done: 0, total: 1, message: 'Processing the voice' });
    const wav = path.join(work, 'audio.wav');
    const loud = await renderAudio(ctx, wav, { log: (m) => onProgress({ phase: 'audio', message: m }) });
    const all = Math.max(1, Math.round(ctx.lay.duration * ctx.fps));
    const Fa = Math.max(0, Math.min(all - 1, Math.round(from * ctx.fps))), Fb = Math.max(Fa + 1, Math.min(all, Math.round(Math.min(to, ctx.lay.duration) * ctx.fps)));
    const partial = Fa > 0 || Fb < all;
    const total = Fb - Fa;
    if (ctx.captions?.cues.length) {
      onProgress({ phase: 'captions', done: 0, total: Fb - Fa, message: 'Drawing the captions' });
      ctx.capTrack = await captionTrack({ cues: ctx.captions.cues, style: ctx.captions.style, W, H, fps: ctx.fps, fpsR: ctx.fpsR, F0: Fa, F1: Fb, dir: path.join(work, 'captions'),
        onFrame: (done, all) => onProgress({ phase: 'captions', done, total: all, message: `Drawing the captions ${Math.round((done / all) * 100)}%` }) });
    }
    const step = Math.max(1, Math.round(chunkSeconds * ctx.fps));
    const chunks = [];
    for (let f = Fa, k = 0; f < Fb; f += step, k++) chunks.push({ k, F0: f, F1: Math.min(Fb, f + step), file: path.join(work, `chunk-${String(k).padStart(4, '0')}.${encoder === 'prores' ? 'mov' : 'mp4'}`), done: 0 });
    const report = () => {
      const done = chunks.reduce((a, c) => a + c.done, 0);
      const el = (Date.now() - t0) / 1000;
      onProgress({ phase: 'video', done, total, message: `Rendering video ${Math.round((done / total) * 100)}%`, elapsed: el });
    };
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const c = chunks[next++];
        await runFfmpeg(chunkArgs(ctx, c.F0, c.F1, c.file, encoder), (t) => { c.done = Math.min(c.F1 - c.F0, Math.round(t * ctx.fps)); report(); });
        c.done = c.F1 - c.F0; report();
      }
    };
    const workers = Array.from({ length: Math.min(parallel, chunks.length) }, worker);
    try { await Promise.all(workers); }
    catch (error) {
      next = chunks.length;
      await Promise.allSettled(workers);
      throw error;
    }
    onProgress({ phase: 'mux', message: 'Joining' });
    const list = path.join(work, 'chunks.txt');
    fs.writeFileSync(list, chunks.map((c) => `file '${c.file.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
    const target = out || path.join(P.exports, `${exportTitle(edit.title || P.title)}${draft ? ' (draft)' : ''}${partial ? ` ${Math.round(Fa / ctx.fps)}-${Math.round(Fb / ctx.fps)}s` : ''}.${encoder === 'prores' ? 'mov' : 'mp4'}`);
    await publishExport(target, async temp => {
      // Bound the WAV input only. -shortest can discard the last HEVC frame
      // when sample rounding ends the audio a few microseconds before the video.
      await must(FFMPEG(), ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, ...(partial ? ['-ss', (Fa / ctx.fps).toFixed(5)] : []), '-t', (total / ctx.fps).toFixed(6), '-i', wav, '-map', '0:v', '-map', '1:a',
      '-c:v', 'copy', ...(encoder === 'prores' ? ['-c:a', 'pcm_s24le'] : ['-c:a', 'aac', '-b:a', draft ? '192k' : HOUSE_STYLE.render.audioBitrate]), '-movflags', '+faststart', temp]);
      await verifyExport(temp, total, ctx.fps);
    });
    const result = { file: target, duration: round3(total / ctx.fps), seconds: round3((Date.now() - t0) / 1000), loudness: loud, width: W, height: H, codec: encoder };
    onProgress({ phase: 'done', message: 'Done', result });
    return result;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** One output frame as a PNG (what the export will show at time T): for checking framing, grade and overlays. */
export async function renderFrame(P, edit, T, outPng, { width = 1920 } = {}) {
  const H = Math.round(width * edit.height / edit.width / 2) * 2;
  const ctx = await context(P, edit, { W: width, H });
  const F = Math.min(Math.max(0, Math.round(ctx.lay.duration * ctx.fps) - 1), Math.max(0, Math.round(T * ctx.fps)));
  const scratch = renderScratch(P.work);
  const tmp = path.join(scratch, 'frame.mov');
  const capDir = path.join(scratch, 'captions');
  try {
    if (ctx.captions?.cues.length) ctx.capTrack = await captionTrack({ cues: ctx.captions.cues, style: ctx.captions.style, W: ctx.W, H: ctx.H, fps: ctx.fps, fpsR: ctx.fpsR, F0: F, F1: F + 1, dir: capDir });
    const args = chunkArgs(ctx, F, F + 1, tmp, 'prores');
    await runFfmpeg(args);
    fs.mkdirSync(path.dirname(outPng), { recursive: true });
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', tmp, '-frames:v', '1', '-vf', 'scale=out_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24', outPng]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return outPng;
}

export { writeJSON };
