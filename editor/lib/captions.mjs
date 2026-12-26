// The export's caption layer: the cues from app/ui/shared/captions.mjs drawn with Skia into a transparent video
// of just the band they can draw in (captionBand, full width), which render.mjs overlays on every chunk. Rendered once per
// export range and cached by what it shows, so re-exports and single frames are cheap.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { FFMPEG, readJSON } from './util.mjs';
import { requireBrandKit, loadSettings } from './config.mjs';
import { ensureFonts } from './scene/runtime.mjs';
import { captionSettings, captionCues, captionKey, captionBand, captionFrame, drawCaptions, CAPTION_BAND } from '../../app/ui/shared/captions.mjs';
import { DEFAULT_THEME } from '../../app/ui/shared/theme.mjs';

// The cache key includes the drawing code itself, so a change to how captions look re-renders them.
const CODE = crypto.createHash('sha1').update(fs.readFileSync(new URL('../../app/ui/shared/captions.mjs', import.meta.url))).digest('hex');
const even = (v) => Math.round(v / 2) * 2;

/** The transcripts of the edit's sources: { [src]: [{ w, s, e }] }. */
export function loadWords(P, edit) {
  const words = {};
  for (const src of Object.keys(edit.sources || {})) {
    const f = path.join(P.transcripts, `${src}.json`);
    if (fs.existsSync(f)) words[src] = readJSON(f).words || [];
  }
  return words;
}

/** The cues for this edit (on the output clock), or [] when captions are off. */
export function cuesFor(P, edit, lay) {
  return captionSettings(edit) ? captionCues(edit, loadWords(P, edit), { lay }) : [];
}

/** Where a band ({ y, h }, logical px) sits in a W x H frame (device px). */
export function bandGeometry(W, H, band = CAPTION_BAND) {
  const s = W / captionFrame({ width: W, height: H }).w, y = even(band.y * s);
  return { y, h: Math.min(even(band.h * s), Math.floor((H - y) / 2) * 2), scale: s };
}

/**
 * Renders output frames [F0, F1) of the caption band to a QuickTime RLE file (alpha). Returns
 * { file, F0, y, h } (y: where it goes on the frame), or null when no cue falls in the range.
 */
export async function captionTrack({ cues, settings, theme = DEFAULT_THEME, kit, W, H, fps, fpsR, F0, F1, dir, onFrame }) {
  const T0 = F0 / fps, T1 = F1 / fps;
  if (!cues.some((c) => c.end > T0 && c.start < T1)) return null;
  const frame = captionFrame({ width: W, height: H }), band = captionBand(cues, { settings, frame }), g = bandGeometry(W, H, band);
  const key = crypto.createHash('sha1').update(JSON.stringify([CODE, cues.filter((c) => c.end > T0 && c.start < T1), settings, theme, W, H, fpsR, F0, F1])).digest('hex').slice(0, 16);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `captions-${key}.mov`);
  if (fs.existsSync(file)) return { file, F0, y: g.y, h: g.h };
  ensureFonts(kit || requireBrandKit(loadSettings())); // the faces of the video's brand, registered with Skia
  const tmp = file.replace(/\.mov$/, `.${process.pid}.tmp.mov`);
  const p = spawn(FFMPEG(), ['-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${g.h}`, '-framerate', fpsR, '-i', '-',
    // QuickTime RLE (lossless, alpha): it stores only the lines that changed from the frame before, so held and
    // empty frames, most of the track, cost next to nothing.
    '-vf', 'format=gbrap,unpremultiply=inplace=1,format=argb', '-c:v', 'qtrle', tmp], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg (captions) failed:\n' + err.trim().split('\n').slice(-8).join('\n')))));
  });
  p.stdin.on('error', () => {});
  const write = (buf) => new Promise((res) => (p.stdin.write(buf) ? res() : p.stdin.once('drain', res)));
  const canvas = createCanvas(W, g.h), ctx = canvas.getContext('2d');
  const blank = Buffer.alloc(W * g.h * 4);
  let lastKey = null, last = blank;
  try {
    for (let f = F0; f < F1; f++) {
      const T = f / fps;
      const k = captionKey(cues, T);
      if (k === '') { last = blank; lastKey = ''; }
      else if (k === null || k !== lastKey) {
        ctx.clearRect(0, 0, W, g.h);
        drawCaptions(ctx, T, cues, { settings, theme, frame, scale: g.scale, top: g.y / g.scale });
        last = Buffer.from(canvas.data());
        lastKey = k;
      }
      await write(last);
      if (onFrame && (f - F0) % 30 === 0) onFrame(f - F0, F1 - F0);
    }
  } finally {
    p.stdin.end();
  }
  await done;
  fs.renameSync(tmp, file);
  // Keep the few newest tracks (a full export and some frames), not one per edit forever.
  const old = fs.readdirSync(dir).filter((f) => /^captions-\w+\.mov$/.test(f)).map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs).slice(4);
  for (const f of old) fs.rmSync(f, { force: true });
  return { file, F0, y: g.y, h: g.h };
}
