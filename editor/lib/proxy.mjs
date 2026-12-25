// Small previews for the app's editor (Edit/proxies/): every source graded with its LUT and with the processed,
// level-matched voice; every overlay at 960 px (graphics already have theirs from rendering). The editor plays
// these live, so what you see and hear while nudging matches the export's grade, framing and sound.
//
// Each source proxy keeps a lossless FLAC companion (`<id>-<key>.flac`) alongside its 320k AAC MP4 so flat
// preview builds (flat.mjs) never re-encode already-lossy AAC.
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, must, hashKey, writeJSON, UserError } from './util.mjs';
import { probe } from './media.mjs';
import { lutFile, inputTransformFor, isIdentity } from './color.mjs';
import { processVoice, AUDIO_CHAIN_VERSION } from './audio.mjs';
import { HOUSE_STYLE, resolveStyle, houseStyleFingerprint } from '../../app/ui/shared/house-style.mjs';

const PW = 960, PH = 540;
const SW = 1920, SH = 1080; // screen recordings & images need crisp 1080p Lanczos so UI text stays readable
const PROXY_CACHE_VERSION = 'p5';
const OVERLAY_JOBS = 4; // overlay proxies encoded at once

function colorIn(v) {
  const m = v.matrix === 'bt2020nc' || v.matrix === 'bt2020c' ? 'bt2020' : v.matrix === 'smpte170m' || v.matrix === 'bt470bg' ? 'bt601' : 'bt709';
  return `in_color_matrix=${m}:in_range=${v.range === 'pc' ? 'pc' : 'tv'}`;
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

const audioStream = (pr) => (pr?.audio?.index != null ? `0:${pr.audio.index}` : '0:a:0');

async function videoFilter(P, pr, { look, strength, correction, grade, fit = 'cover', alpha = false, layer = 'full', w = PW, h = PH, sharp = false }) {
  const v = pr.video;
  const opts = { input: inputTransformFor(v), correction: correction || {}, look: grade ? look : 'none', strength };
  const lut = isIdentity(opts) ? null : await lutFile(P.luts, opts);
  const rgb = alpha ? 'gbrap16le' : 'gbrp16le';
  const padColor = alpha && layer === 'over' ? '0x00000000' : '0x0b0a09';
  const flags = sharp ? 'lanczos' : 'bicubic';
  const frame = fit === 'contain'
    ? [`scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=${flags}:${colorIn(v)}`, `format=${rgb}`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${padColor}`]
    : [`scale=${w}:${h}:force_original_aspect_ratio=increase:flags=${flags}:${colorIn(v)}`, `crop=${w}:${h}`, `format=${rgb}`];
  return [
    ...frame,
    ...(lut ? [`lut3d=file=${escapeFilterPath(lut)}:interp=tetrahedral`] : []),
    ...(alpha ? ['format=bgra'] : ['scale=out_color_matrix=bt709:out_range=tv', 'format=yuv420p']),
  ].join(',');
}

const vt = ['-c:v', 'h264_videotoolbox', '-b:v', '3500k', '-g', '15', '-profile:v', 'high', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];
const vtScreen = ['-c:v', 'h264_videotoolbox', '-b:v', '10M', '-maxrate', '16M', '-g', '30', '-profile:v', 'high', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];
const vtAlpha = ['-c:v', 'hevc_videotoolbox', '-alpha_quality', '0.8', '-b:v', '6M', '-tag:v', 'hvc1', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'];

/** Path of the lossless companion voice file for a proxy MP4. */
export function proxyLosslessAudio(proxyPath) {
  return String(proxyPath).replace(/\.mp4$/i, '.flac');
}

/** Deterministic cache key for a source proxy (invalidates whenever audio chain, house style, grade, or file changes). */
export async function sourceProxyKey(file, size, style, correction) {
  return hashKey(JSON.stringify([
    file,
    size,
    style.grade,
    correction || {},
    style.audio,
    houseStyleFingerprint(),
    AUDIO_CHAIN_VERSION,
    HOUSE_STYLE.render.audioBitrate,
    PROXY_CACHE_VERSION,
  ]));
}

/** Runs `fn(item, index)` over `items`, at most `limit` at a time. Results in order; on a failure, waits for what's running. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { next = items.length; throw e; }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
  return out;
}

/** Cache key of an overlay's proxy. `alpha`: whether its picture has transparency (known once it was probed). */
function overlayProxyKey(P, o, { grade }, alpha) {
  const file = P.abs(o.file), broll = o.kind === 'broll';
  return hashKey(JSON.stringify([file, fs.statSync(file).size, broll ? grade : null, broll ? (o.correct || {}) : {}, o.fit || 'cover', alpha, o.layer || 'full', o.kind === 'screen' ? [SW, SH, 'lanczos'] : null, houseStyleFingerprint(), PROXY_CACHE_VERSION]));
}

/** The overlay's recorded proxy if it's on disk and still matches its file and settings, else null. Never probes. */
export async function currentOverlayProxy(P, o, style) {
  if (!o.preview || !o.file || !fs.existsSync(P.abs(o.preview)) || !fs.existsSync(P.abs(o.file))) return null;
  for (const alpha of [false, true]) {
    const key = await overlayProxyKey(P, o, style, alpha);
    if ([`ov-${key}${alpha ? '.mov' : '.mp4'}`, `img-${key}.jpg`].includes(path.basename(o.preview))) return P.abs(o.preview);
  }
  return null;
}

/** Makes missing proxies; records them in edit.json (sources[x].proxy, overlays[i].preview). Returns edit. */
export async function makeProxies(P, edit, { log = () => {}, force = false } = {}) {
  fs.mkdirSync(P.proxies, { recursive: true });
  const style = resolveStyle(edit);
  const { grade, audio } = style;
  for (const [id, s] of Object.entries(edit.sources)) {
    const file = P.abs(s.path);
    const key = await sourceProxyKey(file, fs.statSync(file).size, style, s.correct);
    const out = path.join(P.proxies, `${id}-${key}.mp4`);
    const outFlac = proxyLosslessAudio(out);
    if (!force && fs.existsSync(out) && fs.existsSync(outFlac)) { s.proxy = P.rel(out); continue; }
    const pr = await probe(file);
    if (!pr.audio) throw new UserError(`source ${id} has no audio`);
    log(`proxy: source ${id}`);
    const vf = await videoFilter(P, pr, { look: grade.look, strength: grade.strength, correction: s.correct, grade: true });
    // Voice: exact same deterministic chain as export (render.mjs), saved losslessly to FLAC + 320k AAC in MP4.
    const tmpWav = path.join(P.work, `${id}.${process.pid}.proxy-voice.wav`);
    const tmpFlac = `${outFlac}.${process.pid}.part.flac`;
    const tmpMp4 = `${out}.${process.pid}.part.mp4`;
    fs.mkdirSync(P.work, { recursive: true });
    try {
      await processVoice(file, tmpWav, {
        preset: audio.preset,
        lufs: audio.lufs,
        truePeak: audio.truePeak,
        channels: pr.audio.channels || 2,
        stream: audioStream(pr),
      });
      await must(FFMPEG(), ['-v', 'error', '-y', '-i', tmpWav, '-c:a', 'flac', '-compression_level', '5', tmpFlac]);
      await must(FFMPEG(), ['-v', 'error', '-y', '-hwaccel', 'videotoolbox', '-i', file, '-i', tmpWav, '-map', '0:v:0', '-map', '1:a:0', '-vf', vf,
        ...vt, '-c:a', 'aac', '-b:a', HOUSE_STYLE.render.audioBitrate, '-movflags', '+faststart', tmpMp4]);
      fs.renameSync(tmpFlac, outFlac);
      fs.renameSync(tmpMp4, out);
    } finally {
      for (const f of [tmpWav, tmpFlac, tmpMp4]) fs.rmSync(f, { force: true });
    }
    for (const old of fs.readdirSync(P.proxies)) {
      if (!old.startsWith(`${id}-`)) continue;
      const p = path.join(P.proxies, old);
      if ((old.endsWith('.mp4') || old.endsWith('.flac')) && p !== out && p !== outFlac) fs.rmSync(p, { force: true });
    }
    s.proxy = P.rel(out);
  }
  // Overlays with the same file and settings share one proxy: build it once.
  const building = new Map();
  const once = (out, build) => {
    if (!building.has(out)) building.set(out, force || !fs.existsSync(out) ? build() : Promise.resolve());
    return building.get(out);
  };
  await mapLimit(edit.overlays || [], OVERLAY_JOBS, async (o, i) => {
    if (o.scene) {
      const dir = path.dirname(P.abs(o.scene));
      const prev = ['preview.mov', 'preview.mp4'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
      if (prev) o.preview = P.rel(prev);
      return;
    }
    const file = P.abs(o.file);
    if (!fs.existsSync(file)) return;
    if (!force && await currentOverlayProxy(P, o, style)) return;
    const pr = await probe(file);
    const alpha = !!pr.video?.alpha;
    const fit = o.fit || 'cover';
    const broll = o.kind === 'broll';
    const isScreen = o.kind === 'screen';
    const w = isScreen || pr.image ? SW : PW, h = isScreen || pr.image ? SH : PH;
    const key = await overlayProxyKey(P, o, style, alpha);
    if (pr.image) {
      const out = path.join(P.proxies, `img-${key}.jpg`);
      await once(out, async () => {
        const tmpImg = `${out}.${process.pid}.${i}.part.jpg`;
        try {
          await must(FFMPEG(), ['-v', 'error', '-y', '-i', file, '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos`, '-q:v', '2', tmpImg]);
          fs.renameSync(tmpImg, out);
        } finally {
          fs.rmSync(tmpImg, { force: true });
        }
      });
      o.preview = P.rel(out);
      return;
    }
    const ext = alpha ? '.mov' : '.mp4';
    const out = path.join(P.proxies, `ov-${key}${ext}`);
    await once(out, async () => {
      log(`proxy: ${o.id} (${path.basename(file)}${isScreen ? ', 1080p' : ''})`);
      const vf = await videoFilter(P, pr, { look: grade.look, strength: grade.strength, correction: broll ? o.correct : {}, grade: broll, fit, alpha, layer: o.layer || 'full', w, h, sharp: isScreen });
      const tmpOv = `${out}.${process.pid}.${i}.part${ext}`;
      try {
        await must(FFMPEG(), ['-v', 'error', '-y', ...(alpha ? [] : ['-hwaccel', 'videotoolbox']), '-i', file, '-map', '0:v:0',
          ...(pr.audio ? ['-map', audioStream(pr), '-c:a', 'aac', '-b:a', '192k', '-ac', '2'] : []),
          '-vf', vf, ...(alpha ? vtAlpha : isScreen ? vtScreen : vt), '-movflags', '+faststart', tmpOv]);
        fs.renameSync(tmpOv, out);
      } finally {
        fs.rmSync(tmpOv, { force: true });
      }
    });
    o.preview = P.rel(out);
  });
  return edit;
}

export { writeJSON };
