// ffprobe wrapper: the facts about a media file the editor needs (size after rotation, fps, color, audio).
import fs from 'node:fs';
import { FFPROBE, must, UserError } from './util.mjs';

const cache = new Map();

function rate(s) {
  if (!s || s === '0/0') return 0;
  const [a, b] = String(s).split('/').map(Number);
  return b ? a / b : a;
}

/**
 * @returns {{ path, duration, video: null | { width, height, fps, fpsRational, codec, pixFmt, range, transfer, primaries, matrix, rotation, hdr, alpha },
 *            audio: null | { channels, sampleRate, codec }, image: boolean }}
 */
export async function probe(file) {
  if (!fs.existsSync(file)) throw new UserError(`No such file: ${file}`);
  const st = fs.statSync(file);
  const key = `${file}:${st.size}:${st.mtimeMs}`;
  if (cache.has(key)) return cache.get(key);
  const r = await must(FFPROBE(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(r.stdout);
  const v = j.streams.find((s) => s.codec_type === 'video' && !(s.disposition?.attached_pic));
  const a = j.streams.find((s) => s.codec_type === 'audio' && s.codec_name !== 'apac');
  const image = !!v && /^(png|mjpeg|webp|bmp|tiff|gif)$/.test(v.codec_name) && !(parseFloat(j.format.duration) > 0.5);
  let video = null;
  if (v) {
    let rotation = 0;
    for (const sd of v.side_data_list || []) if (sd.rotation != null) rotation = Number(sd.rotation);
    if (v.tags?.rotate) rotation = -Number(v.tags.rotate);
    rotation = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
    const swap = rotation === 90 || rotation === 270;
    const transfer = v.color_transfer || 'unknown';
    video = {
      width: swap ? v.height : v.width,
      height: swap ? v.width : v.height,
      fps: rate(v.avg_frame_rate) || rate(v.r_frame_rate),
      fpsRational: v.r_frame_rate,
      codec: v.codec_name,
      pixFmt: v.pix_fmt,
      range: v.color_range === 'pc' || /^yuvj/.test(v.pix_fmt || '') ? 'pc' : 'tv',
      transfer,
      primaries: v.color_primaries || 'unknown',
      matrix: v.color_space || 'unknown',
      rotation,
      hdr: transfer === 'arib-std-b67' ? 'hlg' : transfer === 'smpte2084' ? 'pq' : null,
      alpha: /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(v.pix_fmt || '') || (v.codec_name === 'prores' && v.profile === '4444'),
    };
  }
  const out = {
    path: file,
    duration: parseFloat(j.format.duration) || parseFloat(v?.duration) || 0,
    video,
    audio: a ? { channels: a.channels, sampleRate: Number(a.sample_rate), codec: a.codec_name, index: a.index } : null,
    image,
    tags: j.format.tags || {},
  };
  cache.set(key, out);
  return out;
}

export const isVideo = (f) => /\.(mov|mp4|m4v|mkv|webm|mts|avi)$/i.test(f);
export const isImage = (f) => /\.(png|jpe?g|webp|heic|tiff?)$/i.test(f);
