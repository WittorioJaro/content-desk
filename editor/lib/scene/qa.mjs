// Deterministic pixel, motion, and layout QA for rendered graphics + timeline visual continuity checks.
// Follows the safety-only rule: hard `errors` are reserved strictly for objective render defects (blank scene,
// frozen non-animating scene, upscaled blurry raster image); layout/composition findings are returned as
// structured `warnings` with coordinates so the agent or reviewer can inspect and fix them.
import { W, H, holdTime } from './api.mjs';
import { layout, resolveOverlays, resolveZooms, cutTimes } from '../../../app/ui/shared/timeline.mjs';

/** Extracts sorted timed beat seconds in (0, duration) from scene props (`beats`, `*At`, `{ at }`). */
export function extractBeats(props = {}, duration = 5) {
  const ts = [];
  for (const [k, v] of Object.entries(props || {})) {
    if (/At$/.test(k) && typeof v === 'number') ts.push(v);
    else if (k === 'beats' && Array.isArray(v)) {
      for (const b of v) ts.push(typeof b === 'number' ? b : Number(b?.t ?? b?.at));
    } else if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.at === 'number') {
      ts.push(v.at);
    }
  }
  return [...new Set(ts.filter((t) => Number.isFinite(t) && t > 0.05 && t < duration - 0.05).map((t) => Math.round(t * 100) / 100))].sort((a, b) => a - b);
}

/**
 * Beat-aware contact sheet timestamps (up to 9 tiles): always includes frame 0, entrance midpoint, every timed
 * beat (+0.25 s into each beat so transitions are visible), the settled hold, exit midpoint, and final frame.
 */
export function sheetTimestamps(duration, props = {}, fps = 30) {
  const last = Math.max(0, duration - 1 / Math.max(1, fps));
  const hold = holdTime(duration);
  const raw = [
    0,
    Math.min(duration * 0.15, 0.5),
    ...extractBeats(props, duration).map((b) => Math.min(last, b + 0.2)),
    duration * 0.45,
    hold,
    Math.max(0, duration - 0.3),
    last,
  ];
  const sorted = raw.filter((t) => Number.isFinite(t)).map((t) => Math.max(0, Math.min(last, t))).sort((a, b) => a - b);
  const picked = [];
  const minGap = Math.max(0.12, duration / 18);
  for (const t of sorted) {
    if (!picked.length || t - picked[picked.length - 1] >= minGap || t === last) {
      if (picked.length && t === last && t - picked[picked.length - 1] < minGap * 0.5) picked[picked.length - 1] = t;
      else picked.push(Math.round(t * 1000) / 1000);
    }
  }
  // Cap to 9 tiles (3x3 grid), always keeping first, hold, and last.
  if (picked.length <= 9) return picked;
  const keep = [picked[0]];
  const inner = picked.slice(1, -1);
  for (let i = 0; i < 7; i++) keep.push(inner[Math.round((i / 6) * (inner.length - 1))]);
  keep.push(picked[picked.length - 1]);
  return [...new Set(keep)];
}

/** Computes speaker face box in logical 1920x1080 px from normalized `{ x, y, h }`. */
export function faceBoxLogical(face) {
  if (!face || !Number.isFinite(face.x) || !Number.isFinite(face.y)) return null;
  const fh = (face.h || 0.28) * H;
  const fw = fh * 0.85;
  return { x: Math.round(face.x * W - fw / 2), y: Math.round(face.y * H - fh * 0.55), w: Math.round(fw), h: Math.round(fh * 1.15) };
}

function rectOverlap(a, b) {
  if (!a || !b) return 0;
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
}

/**
 * Fast pixel analysis of an RGBA frame buffer (subsampled to ~480px wide).
 * Returns `{ t, over, visibleShare, lumaStd, bounds, clipEdges, edgeSliver, faceOverlap, pipOverlap, sig }`.
 */
export function inspectFrame(rgba, w, h, { t = 0, over = false, face = null, pipRect = null } = {}) {
  const step = Math.max(1, Math.floor(w / 480));
  const sw = Math.ceil(w / step), sh = Math.ceil(h / step);
  const total = sw * sh;
  let vis = 0, sumY = 0, sumY2 = 0;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  let clipL = 0, clipR = 0, clipT = 0, clipB = 0;
  const sig = new Uint8Array(64); // 8x8 downsampled signature for motion diffing
  const sigCount = new Uint32Array(64);
  const sigAcc = new Uint32Array(64);
  const fb = faceBoxLogical(face);
  let faceHits = 0, faceCells = 0, pipHits = 0, pipCells = 0;

  for (let sy = 0; sy < sh; sy++) {
    const y = Math.min(h - 1, sy * step);
    const ly = (y / h) * H;
    const by = Math.min(7, Math.floor((sy * 8) / sh));
    for (let sx = 0; sx < sw; sx++) {
      const x = Math.min(w - 1, sx * step);
      const lx = (x / w) * W;
      const idx = (y * w + x) * 4;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2], a = rgba[idx + 3];
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      sumY += lum; sumY2 += lum * lum;
      const bi = by * 8 + Math.min(7, Math.floor((sx * 8) / sw));
      sigAcc[bi] += over ? ((lum * a) >> 8) + a : lum;
      sigCount[bi]++;
      const fg = over ? a > 16 : true;
      if (fg) {
        if (over) {
          vis++;
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
          if (a > 80) {
            if (x <= step) clipL++;
            if (x >= w - 1 - step) clipR++;
            if (y <= step) clipT++;
            if (y >= h - 1 - step) clipB++;
          }
        }
      }
      if (over && fb && lx >= fb.x && lx <= fb.x + fb.w && ly >= fb.y && ly <= fb.y + fb.h) {
        faceCells++;
        if (a > 70) faceHits++;
      }
      if (over && pipRect && lx >= pipRect.x && lx <= pipRect.x + pipRect.w && ly >= pipRect.y && ly <= pipRect.y + pipRect.h) {
        pipCells++;
        if (a > 70) pipHits++;
      }
    }
  }
  for (let i = 0; i < 64; i++) sig[i] = sigCount[i] ? Math.min(255, Math.round(sigAcc[i] / sigCount[i])) : 0;

  const meanY = sumY / Math.max(1, total);
  const lumaStd = Math.sqrt(Math.max(0, sumY2 / Math.max(1, total) - meanY * meanY));
  const bounds = x1 >= 0 ? { x: Math.round((x0 / w) * W), y: Math.round((y0 / h) * H), w: Math.round(((x1 - x0 + step) / w) * W), h: Math.round(((y1 - y0 + step) / h) * H) } : null;
  const clipEdges = [];
  if (over) {
    if (clipL >= 3) clipEdges.push('left');
    if (clipR >= 3) clipEdges.push('right');
    if (clipT >= 3) clipEdges.push('top');
    if (clipB >= 3) clipEdges.push('bottom');
  }

  // Edge-sliver check on full scenes: outermost pixel row/col starkly different & uniform vs 4 px inside.
  let edgeSliver = null;
  if (!over && w >= 64 && h >= 64) {
    const rowDiff = (yOut, yIn) => {
      let acc = 0, cnt = 0, outSum = 0, outSq = 0;
      for (let x = 0; x < w; x += step) {
        const i1 = (yOut * w + x) * 4, i2 = (yIn * w + x) * 4;
        const l1 = (rgba[i1] * 77 + rgba[i1 + 1] * 150 + rgba[i1 + 2] * 29) >> 8;
        const l2 = (rgba[i2] * 77 + rgba[i2 + 1] * 150 + rgba[i2 + 2] * 29) >> 8;
        acc += Math.abs(l1 - l2); outSum += l1; outSq += l1 * l1; cnt++;
      }
      const m = outSum / cnt, sd = Math.sqrt(Math.max(0, outSq / cnt - m * m));
      return acc / cnt > 45 && sd < 6;
    };
    const colDiff = (xOut, xIn) => {
      let acc = 0, cnt = 0, outSum = 0, outSq = 0;
      for (let y = 0; y < h; y += step) {
        const i1 = (y * w + xOut) * 4, i2 = (y * w + xIn) * 4;
        const l1 = (rgba[i1] * 77 + rgba[i1 + 1] * 150 + rgba[i1 + 2] * 29) >> 8;
        const l2 = (rgba[i2] * 77 + rgba[i2 + 1] * 150 + rgba[i2 + 2] * 29) >> 8;
        acc += Math.abs(l1 - l2); outSum += l1; outSq += l1 * l1; cnt++;
      }
      const m = outSum / cnt, sd = Math.sqrt(Math.max(0, outSq / cnt - m * m));
      return acc / cnt > 45 && sd < 6;
    };
    const slivers = [];
    if (rowDiff(0, 4)) slivers.push('top');
    if (rowDiff(h - 1, h - 5)) slivers.push('bottom');
    if (colDiff(0, 4)) slivers.push('left');
    if (colDiff(w - 1, w - 5)) slivers.push('right');
    if (slivers.length) edgeSliver = slivers;
  }

  return {
    t: Math.round(t * 1000) / 1000,
    over,
    visibleShare: over ? vis / Math.max(1, total) : (lumaStd > 0.5 ? 1 : 0),
    lumaStd: Math.round(lumaStd * 100) / 100,
    bounds,
    clipEdges,
    edgeSliver,
    faceOverlap: faceCells ? faceHits / faceCells : 0,
    pipOverlap: pipCells ? pipHits / pipCells : 0,
    sig,
  };
}

/** Max per-cell difference across all sampled frames (0 = completely frozen). */
function maxSignatureDiff(samples) {
  let maxD = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[0].sig, b = samples[i].sig;
    for (let k = 0; k < a.length; k++) {
      const d = Math.abs(a[k] - b[k]);
      if (d > maxD) maxD = d;
    }
  }
  return maxD;
}

/**
 * Evaluates collected frame samples from a scene render.
 * Returns `{ errors: [string], warnings: [string], metrics }`.
 */
/**
 * Share of pixels (0..1) that differ by more than `tol` in any RGBA channel between two same-size RGBA buffers.
 * Used by the purity check: a frame reached by seeking back to t must match the frame rendered in order.
 */
export function frameDiff(a, b, tol = 8) {
  if (a.length !== b.length) return 1;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > tol || Math.abs(a[i + 1] - b[i + 1]) > tol || Math.abs(a[i + 2] - b[i + 2]) > tol || Math.abs(a[i + 3] - b[i + 3]) > tol) n++;
  }
  return n / (a.length / 4);
}

export function evaluateSceneQA(samples, { duration = 5, over = false, allowStatic = false, upscaledImages = [], impure = [], openingPixelDiff = null, id = 'scene' } = {}) {
  const errors = [], warnings = [];
  if (!samples.length) return { errors, warnings, metrics: {} };
  // Every frame must be a pure function of t: the export renders in order, but the editor, stills, re-renders at a
  // new length and chunked exports all jump straight to a time.
  for (const x of impure) {
    errors.push(`NOT_PURE (${id}): the frame at ${x.t.toFixed(2)}s looks different when seeked to directly (${(x.share * 100).toFixed(1)}% of pixels) than when played up to it — the scene keeps state between frames (values accumulated in cdSeek, a timeline that isn't paused, timers, unseeded randomness). Compute everything from t`);
  }

  const mid = samples.filter((s) => s.t >= duration * 0.25 && s.t <= duration * 0.8);
  const checkSet = mid.length ? mid : samples;
  const maxVis = Math.max(...checkSet.map((s) => s.visibleShare));
  const maxStd = Math.max(...checkSet.map((s) => s.lumaStd));
  if (over ? maxVis < 0.0002 : maxStd < 0.5) {
    errors.push(`EMPTY_SCENE (${id}): rendered frames are blank/uniform across the hold window — check props, alpha, and render()`);
  }

  const motionDiff = maxSignatureDiff(samples);
  if (!allowStatic && duration >= 1.2 && samples.length >= 4 && motionDiff === 0 && errors.length === 0) {
    errors.push(`NO_MOTION (${id}): every sampled frame across ${duration.toFixed(1)}s is pixel-identical — check that render() uses \`t\` / \`api.anim\` / \`api.out\``);
  }
  // Prevent still/frozen openings where the graphic sits motionless for ~0.65-1s before animation starts.
  if (!allowStatic && duration >= 1.5 && openingPixelDiff != null && errors.length === 0) {
    if (openingPixelDiff < 0.0015) {
      errors.push(`FROZEN_OPENING (${id}): the first 0.65s is visually static (${(openingPixelDiff * 100).toFixed(2)}% pixels changed) — start visible eased motion immediately at t = 0 instead of holding a still opening frame`);
    } else if (openingPixelDiff < 0.008) {
      warnings.push(`SLOW_OPENING (${id}): barely perceptible motion in the first 0.65s (${(openingPixelDiff * 100).toFixed(2)}% pixels changed) — make the entrance animation read clearly from frame 0`);
    }
  }

  for (const u of upscaledImages) {
    if (u.ratio > 1.35) {
      errors.push(`UPSCALED_IMAGE (${id}): image drawn at ${u.ratio.toFixed(2)}× native resolution (${u.natW}×${u.natH} -> ${Math.round(u.drawW)}×${Math.round(u.drawH)}) — use a higher-res asset or smaller frame`);
    }
  }

  // Objective layout & compositing warnings (non-blocking).
  const clipped = new Set();
  for (const s of checkSet) for (const e of s.clipEdges || []) clipped.add(e);
  if (clipped.size) {
    warnings.push(`EDGE_CLIP (${id}): foreground pixels touch the ${[...clipped].join('/')} frame edge — text or graphic may be cut off`);
  }
  const slivers = new Set();
  for (const s of checkSet) for (const e of s.edgeSliver || []) slivers.add(e);
  if (slivers.size) {
    warnings.push(`EDGE_SLIVER (${id}): 1–2 px contrasting border strip detected on ${[...slivers].join('/')} edge`);
  }
  const maxFaceOv = Math.max(...checkSet.map((s) => s.faceOverlap || 0));
  if (over && maxFaceOv > 0.2) {
    warnings.push(`FACE_OVERLAP (${id}): covers ${Math.round(maxFaceOv * 100)}% of the speaker's face — move it to the clear side or lower third`);
  }
  const maxPipOv = Math.max(...checkSet.map((s) => s.pipOverlap || 0));
  if (over && maxPipOv > 0.15) {
    warnings.push(`PIP_OVERLAP (${id}): overlaps ${Math.round(maxPipOv * 100)}% of the bottom-right PiP circle — move it to side "left"`);
  }
  if (over && samples.length >= 4 && maxVis >= 0.0002) {
    const firstVis = samples.find((s) => s.visibleShare >= 0.0002)?.t ?? duration;
    const lastVis = [...samples].reverse().find((s) => s.visibleShare >= 0.0002)?.t ?? 0;
    if (firstVis > 1.2) warnings.push(`DEAD_TIME (${id}): nothing visible for the first ${firstVis.toFixed(1)}s`);
    if (duration - lastVis > 1.2) warnings.push(`DEAD_TIME (${id}): nothing visible for the last ${(duration - lastVis).toFixed(1)}s`);
  }

  const holdSample = checkSet[Math.floor(checkSet.length / 2)] || samples[0];
  return {
    errors,
    warnings,
    metrics: {
      motionDiff,
      openingPixelDiff: openingPixelDiff == null ? null : Math.round(openingPixelDiff * 10000) / 10000,
      visibleShare: Math.round(maxVis * 10000) / 10000,
      bounds: holdSample.bounds,
      faceOverlap: Math.round(maxFaceOv * 100) / 100,
      pipOverlap: Math.round(maxPipOv * 100) / 100,
    },
  };
}

/**
 * Timeline-level visual continuity warnings (Scarlet's brief-pictures & return-framing rules):
 * - GRAPHIC_END_BEFORE_CUT: an "over" graphic fades out 0.08–0.8 s before a hard cut (usually cleaner held to cut).
 * - BRIEF_THROUGH_FADE: two full overlays separated by < 1.2 s where fades leave only a fleeting face glimpse.
 * - RETURN_FRAMING: a full overlay ends < 1.5 s before a zoom begins (camera snaps back then immediately zooms).
 */
export function continuityChecks(edit, lay = layout(edit)) {
  const warnings = [];
  const ovs = resolveOverlays(edit, lay);
  const zs = resolveZooms(edit, lay);
  const cuts = cutTimes(lay);
  const full = ovs.filter((o) => o.layer === 'full');

  for (const o of ovs) {
    if (o.layer === 'over') {
      const c = cuts.find((t) => t - o.end > 0.08 && t - o.end < 0.75);
      if (c != null) {
        warnings.push(`${o.id} ends ${(c - o.end).toFixed(2)}s before a cut at ${c.toFixed(2)}s: consider extending it onto the cut so it doesn't awkwardly fade out right before the jump`);
      }
    }
  }
  for (let i = 1; i < full.length; i++) {
    const a = full[i - 1], b = full[i];
    const gap = b.start - a.end;
    const fadeTail = (a.fadeOut || 0) + (b.fadeIn || 0);
    if (gap >= 0.6 && gap < 1.2 && fadeTail >= 0.3) {
      warnings.push(`brief A-roll glimpse (${gap.toFixed(2)}s) between ${a.id} and ${b.id} through fades: close the gap or give the face ≥ 2 s`);
    }
  }
  for (const o of full) {
    const z = zs.find((k) => k.start >= o.end - 0.05 && k.start - o.end < 1.5);
    if (z) {
      warnings.push(`${o.id} ends ${(z.start - o.end).toFixed(2)}s before zoom ${z.id} starts: viewer sees the face snap back then immediately zoom`);
    }
  }
  return warnings;
}

export { rectOverlap };
