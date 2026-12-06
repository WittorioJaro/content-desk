// Small previews for the app's editor (Edit/proxies/): every source graded with its LUT and with the processed,
// level-matched voice; every overlay at 960 px (graphics already have theirs from rendering). The editor plays
// these live, so what you see while nudging is the export's grade, framing and sound.
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, must, hashKey, writeJSON } from './util.mjs';
import { probe } from './media.mjs';
import { lutFile, inputTransformFor, isIdentity } from './color.mjs';
import { chain as voiceChain, toMono, measureLoudness, loudnormPass2 } from './audio.mjs';

const PW = 960, PH = 540;

function colorIn(v) {
  const m = v.matrix === 'bt2020nc' || v.matrix === 'bt2020c' ? 'bt2020' : 'bt709';
  return `in_color_matrix=${m}:in_range=${v.range === 'pc' ? 'pc' : 'tv'}`;
}

async function videoFilter(P, pr, { look, strength, correction, grade }) {
  const v = pr.video;
  const opts = { input: inputTransformFor(v), correction: correction || {}, look: grade ? look : 'none', strength };
  const lut = isIdentity(opts) ? null : await lutFile(P.luts, opts);
  return [`scale=${PW}:${PH}:force_original_aspect_ratio=increase:flags=bicubic:${colorIn(v)}`, `crop=${PW}:${PH}`, 'format=gbrp16le',
    ...(lut ? [`lut3d=file='${lut}':interp=tetrahedral`] : []), 'scale=out_color_matrix=bt709:out_range=tv', 'format=yuv420p'].join(',');
}

const vt = ['-c:v', 'h264_videotoolbox', '-b:v', '3500k', '-g', '10', '-profile:v', 'high', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];

/** Makes missing proxies; records them in edit.json (sources[x].proxy, overlays[i].preview). Returns edit. */
export async function makeProxies(P, edit, { log = () => {}, force = false } = {}) {
  fs.mkdirSync(P.proxies, { recursive: true });
  const grade = edit.grade || {};
  for (const [id, s] of Object.entries(edit.sources)) {
    const file = P.abs(s.path), pr = await probe(file);
    const key = await hashKey(JSON.stringify([file, fs.statSync(file).size, grade, s.correct || {}, edit.audio || {}, 'p3']));
    const out = path.join(P.proxies, `${id}-${key}.mp4`);
    if (!force && fs.existsSync(out)) { s.proxy = P.rel(out); continue; }
    log(`proxy: source ${id}`);
    const vf = await videoFilter(P, pr, { look: grade.look, strength: grade.strength ?? 0.8, correction: s.correct, grade: true });
    // Voice: the export's chain, gain matched to the target loudness over the whole take.
    const af0 = `aresample=48000,${toMono(pr.audio?.channels)},${voiceChain(edit.audio?.preset).join(',') || 'anull'}`;
    const tmpWav = path.join(P.work, `${id}.proxy-voice.wav`);
    fs.mkdirSync(P.work, { recursive: true });
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', file, '-map', '0:a:0', '-af', `${af0},pan=stereo|c0=c0|c1=c0`, '-c:a', 'pcm_f32le', tmpWav]);
    const opts = { lufs: edit.audio?.lufs ?? -14, truePeak: edit.audio?.truePeak ?? -1 };
    const meas = await measureLoudness(tmpWav, opts);
    await must(FFMPEG(), ['-v', 'error', '-y', '-hwaccel', 'videotoolbox', '-i', file, '-i', tmpWav, '-map', '0:v:0', '-map', '1:a:0', '-vf', vf,
      '-af', `${loudnormPass2(meas, opts)},aresample=48000`, ...vt, '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]);
    fs.rmSync(tmpWav, { force: true });
    for (const old of fs.readdirSync(P.proxies)) if (old.startsWith(`${id}-`) && path.join(P.proxies, old) !== out) fs.rmSync(path.join(P.proxies, old), { force: true });
    s.proxy = P.rel(out);
  }
  for (const o of edit.overlays || []) {
    if (o.scene) {
      const dir = path.dirname(P.abs(o.scene));
      const prev = ['preview.mov', 'preview.mp4'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
      if (prev) o.preview = P.rel(prev);
      continue;
    }
    const file = P.abs(o.file);
    if (!fs.existsSync(file)) continue;
    const pr = await probe(file);
    const key = await hashKey(JSON.stringify([file, fs.statSync(file).size, o.kind === 'broll' ? grade : null, o.correct || {}, 'p3']));
    if (pr.image) {
      const out = path.join(P.proxies, `img-${key}.jpg`);
      if (force || !fs.existsSync(out)) await must(FFMPEG(), ['-v', 'error', '-y', '-i', file, '-vf', `scale=${PW}:${PH}:force_original_aspect_ratio=decrease`, out]);
      o.preview = P.rel(out);
      continue;
    }
    const out = path.join(P.proxies, `ov-${key}.mp4`);
    if (force || !fs.existsSync(out)) {
      log(`proxy: ${o.id} (${path.basename(file)})`);
      const vf = await videoFilter(P, pr, { look: grade.look, strength: grade.strength ?? 0.8, correction: o.correct, grade: o.kind === 'broll' });
      await must(FFMPEG(), ['-v', 'error', '-y', '-hwaccel', 'videotoolbox', '-i', file, '-map', '0:v:0', ...(pr.audio ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', '96k', '-ac', '2'] : []),
        '-vf', vf, ...vt, '-movflags', '+faststart', out]);
    }
    o.preview = P.rel(out);
  }
  return edit;
}

export { writeJSON };
