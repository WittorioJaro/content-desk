// The cut, as one continuous preview file (Edit/proxies/flat/), for the app's <video> fallback player. Playing
// the cut from the sources switches between two <video>s at every cut, and WebKit doesn't buffer a paused,
// seeked video, so each cut waited for data. One file plays through every cut.
//
// Each clip is its own small video piece (cached by source, in point and length), joined without re-encoding;
// the sound is cut from the proxy's lossless FLAC companion (when present, avoiding double lossy AAC encoding)
// with 8 ms half-sine cut fades matching export, then encoded once to 320k AAC.
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, must, hashKey } from './util.mjs';
import { proxyLosslessAudio } from './proxy.mjs';
import { HOUSE_STYLE, houseStyleFingerprint } from '../../app/ui/shared/house-style.mjs';

const FLAT_CACHE_VERSION = 'f3';
const TRACK_TIMESCALE = '120000'; // exact integer ticks/frame for 23.976, 24, 25, 29.97, 30, 50, 59.94 and 60 fps

/** The frame rate as ffmpeg wants it (29.97 is 30000/1001, exactly), and its value. */
export function rate(fps) {
  for (const base of [24, 30, 60]) {
    if (Math.abs(fps - (base * 1000) / 1001) < 0.01) return { arg: `${base * 1000}/1001`, value: (base * 1000) / 1001 };
  }
  return { arg: String(fps), value: fps };
}

/** Frames each clip gets in the file (at least one), and where it starts there. */
export function plan(clips, fps) {
  const { value } = rate(fps);
  let at = 0;
  return clips.map(([, inn, out]) => {
    const frames = Math.max(1, Math.round((out - inn) * value));
    const seg = { start: at, dur: frames / value, frames };
    at += seg.dur;
    return seg;
  });
}

const VT = ['-c:v', 'h264_videotoolbox', '-b:v', '3500k', '-g', '15', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
  '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

/**
 * clips: [[proxy (project-relative), in, out], ...] in timeline order. Returns { file, segs }.
 */
export async function makeFlat(P, clips, fps, { log = () => {} } = {}) {
  if (!clips.length) throw new Error('no clips');
  const dir = path.join(P.proxies, 'flat');
  fs.mkdirSync(dir, { recursive: true });
  const r = rate(fps), segs = plan(clips, fps);
  const stamp = (abs) => { const s = fs.statSync(abs); return `${s.size}:${Math.round(s.mtimeMs)}`; };
  const stamps = new Map();
  const audioInputFor = new Map();
  for (const [f] of clips) {
    if (!stamps.has(f)) {
      const absV = P.abs(f);
      const flac = proxyLosslessAudio(absV);
      const absA = fs.existsSync(flac) ? flac : absV;
      audioInputFor.set(f, absA);
      stamps.set(f, `${stamp(absV)}|${absA === absV ? 'mp4' : `flac:${stamp(absA)}`}`);
    }
  }
  const key = await hashKey(JSON.stringify([
    clips.map(([f, a, b]) => [f, stamps.get(f), a, b]),
    r.arg,
    houseStyleFingerprint(),
    HOUSE_STYLE.render.audioBitrate,
    FLAT_CACHE_VERSION,
  ]));
  const out = path.join(dir, `flat-${key}.mp4`);
  if (fs.existsSync(out)) return { file: P.rel(out), segs };

  // Video: one piece per clip, frame-exact (decoded from the keyframe before, encoded alike so they join as-is).
  const pieces = await Promise.all(clips.map(async ([f, inn], i) => path.join(dir, `seg-${await hashKey(JSON.stringify([f, stamps.get(f), inn, segs[i].frames, r.arg, 's2']))}.mp4`)));
  const seenTodo = new Set();
  const todo = [];
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (seenTodo.has(p) || fs.existsSync(p)) continue;
    seenTodo.add(p);
    todo.push([p, i]);
  }
  if (todo.length) log(`preview: ${todo.length} of ${clips.length} clips`);
  await pool(todo, 3, async ([p, i]) => {
    const [f, inn] = clips[i];
    const tmp = `${p}.${process.pid}.part.mp4`;
    try {
      await must(FFMPEG(), ['-v', 'error', '-y', '-ss', String(inn), '-i', P.abs(f), '-map', '0:v:0', '-an',
        '-vf', `fps=${r.arg},tpad=stop_mode=clone:stop_duration=0.5`, '-frames:v', String(segs[i].frames), ...VT, '-video_track_timescale', TRACK_TIMESCALE, tmp]);
      fs.renameSync(tmp, p);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  // Sound: every clip cut from its lossless FLAC companion (falling back to proxy MP4), 8 ms half-sine cut fades
  // matching export, joined in one pass and encoded ONCE to 320k AAC.
  const srcs = [...new Set(clips.map(([f]) => f))];
  const uses = srcs.map((f) => clips.filter(([g]) => g === f).length);
  const split = srcs.map((f, k) => `[${k}:a]aresample=48000,aformat=channel_layouts=stereo,asplit=${uses[k]}${Array.from({ length: uses[k] }, (_, j) => `[s${k}_${j}]`).join('')}`);
  const used = srcs.map(() => 0);
  const trims = clips.map(([f, inn], i) => {
    const k = srcs.indexOf(f), j = used[k]++;
    const dur = segs[i].dur;
    const fd = Math.min(0.008, dur / 4);
    const fadeIn = i > 0 ? `,afade=t=in:d=${fd.toFixed(5)}:curve=hsin` : '';
    const fadeOut = i < clips.length - 1 ? `,afade=t=out:st=${Math.max(0, dur - fd).toFixed(5)}:d=${fd.toFixed(5)}:curve=hsin` : '';
    return `[s${k}_${j}]atrim=start=${inn}:duration=${dur},asetpts=PTS-STARTPTS,apad=whole_dur=${dur},atrim=end=${dur}${fadeIn}${fadeOut}[a${i}]`;
  });
  const graph = [...split.map((s, k) => (uses[k] === 1 ? s.replace(/asplit=1\[(\w+)\]$/, 'anull[$1]') : s)), ...trims,
    `${clips.map((_, i) => `[a${i}]`).join('')}concat=n=${clips.length}:v=0:a=1[a]`].join(';');
  const tag = `${key}-${process.pid}`;
  const list = path.join(dir, `list-${tag}.txt`), wav = path.join(dir, `sound-${tag}.m4a`);
  const graphFile = path.join(dir, `graph-${tag}.txt`);
  const tmp = `${out}.${process.pid}.part.mp4`;
  try {
    fs.writeFileSync(list, pieces.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    fs.writeFileSync(graphFile, graph);
    await must(FFMPEG(), ['-v', 'error', '-y', ...srcs.flatMap((f) => ['-i', audioInputFor.get(f)]), '-/filter_complex', graphFile,
      '-map', '[a]', '-c:a', 'aac', '-b:a', HOUSE_STYLE.render.audioBitrate, wav]);
    await must(FFMPEG(), ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-i', wav, '-map', '0:v:0', '-map', '1:a:0',
      '-c', 'copy', '-movflags', '+faststart', tmp]);
    fs.renameSync(tmp, out);
  } finally {
    for (const f of [list, wav, graphFile, tmp]) fs.rmSync(f, { force: true });
  }

  // Keep this cut and the one before it (undo); pieces only while a kept cut uses them.
  const flats = fs.readdirSync(dir).filter((f) => /^flat-.*\.mp4$/.test(f)).map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const f of flats.slice(2)) fs.rmSync(f, { force: true });
  const keep = new Set(pieces);
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (/^seg-.*\.mp4$/.test(f) && !keep.has(p) && fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
  }
  return { file: P.rel(out), segs };
}
