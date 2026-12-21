import { FFPROBE, must, UserError } from './util.mjs';
import fs from 'node:fs';
import path from 'node:path';

export function exportTitle(title) {
  return String(title || 'Video').replace(/[/\\\0]/g, '-').trim() || 'Video';
}

// A killed renderer cannot run finally. Reap only our private directories, never
// an old-style unowned render folder, symlink, or another live renderer's files.
export function renderScratch(dir) {
  fs.mkdirSync(dir, {recursive:true});
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    const match = /^\.desk-render-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if (error.code === 'ESRCH') fs.rmSync(path.join(dir, entry.name), {recursive:true, force:true});
    }
  }
  return fs.mkdtempSync(path.join(dir, `.desk-render-${process.pid}-`));
}

// Publish only a completed mux. Keep the extension so ffmpeg selects the right container.
export async function publishExport(target, mux) {
  const dir = path.dirname(target);
  const staging = renderScratch(dir);
  const temp = path.join(staging, 'mux' + path.extname(target));
  try {
    await mux(temp);
    if (!fs.statSync(temp).size) throw Error('Empty export');
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(staging, {recursive:true, force:true});
  }
}

// Check the newly muxed file before replacing a previous export.
export async function verifyExport(file, frames, fps) {
  const { stdout } = await must(FFPROBE(), ['-v', 'error', '-show_entries',
    'stream=codec_type,nb_frames,duration', '-of', 'json', file]);
  const { streams } = JSON.parse(stdout);
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  if (Number(video?.nb_frames) !== frames) {
    throw new UserError(`Incomplete export. Expected ${frames} video frames, got ${video?.nb_frames ?? 'none'}.`);
  }
  for (const [name, stream] of [['video', video], ['audio', audio]]) {
    const duration = Number(stream?.duration);
    if (!(duration > 0) || Math.abs(duration - frames / fps) > Math.max(1 / fps, 0.05)) {
      throw new UserError(`Exported ${name} duration does not match the timeline.`);
    }
  }
}
