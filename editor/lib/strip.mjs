// What the editor draws the A-roll track with, like a real editor: a filmstrip (one small frame every `step`
// seconds of the source, tiled into one JPEG) and the waveform (peak level every 10 ms). Made from the proxy
// (graded, the processed voice) next to it in Edit/proxies/, once per proxy.
//
//   <src>-strip.jpg + <src>-strip.json { step, cols, rows, tw, th, n, proxy }
//   <src>-peaks.json { rate: 100, peaks: [0..255, …], proxy }
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, must, readJSON, writeJSON } from './util.mjs';
import { decodePCM } from './sync.mjs';

export const TW = 160, TH = 90;
const RATE = 100;

/** Filmstrip and peaks for every source with a proxy; skips what's already made from the same proxy. */
export async function makeStrips(P, edit, { log = () => {}, force = false } = {}) {
  const made = {};
  for (const [id, s] of Object.entries(edit.sources || {})) {
    if (!s.proxy) continue;
    const proxy = P.abs(s.proxy);
    if (!fs.existsSync(proxy)) continue;
    const jf = path.join(P.proxies, `${id}-strip.json`), pf = path.join(P.proxies, `${id}-peaks.json`);
    const meta = readJSON(jf, null), peaks = fs.existsSync(pf) ? readJSON(pf, null) : null;
    if (!force && meta?.proxy === s.proxy && peaks?.proxy === s.proxy) { made[id] = meta; continue; }
    log(`filmstrip and waveform: source ${id}`);
    const dur = s.duration || 0;
    const step = Math.max(1, Math.ceil(dur / 1500));
    const n = Math.max(1, Math.ceil(dur / step));
    const cols = 20, rows = Math.ceil(n / cols);
    const jpg = path.join(P.proxies, `${id}-strip.jpg`);
    // One frame from the middle of each step, scaled down, tiled.
    await must(FFMPEG(), ['-v', 'error', '-y', '-skip_frame', 'nokey', '-i', proxy, '-vf', `fps=1/${step}:start_time=${step / 2},scale=${TW}:${TH}:force_original_aspect_ratio=increase,crop=${TW}:${TH},tile=${cols}x${rows}`, '-frames:v', '1', '-q:v', '5', jpg])
      .catch(() => must(FFMPEG(), ['-v', 'error', '-y', '-i', proxy, '-vf', `fps=1/${step},scale=${TW}:${TH}:force_original_aspect_ratio=increase,crop=${TW}:${TH},tile=${cols}x${rows}`, '-frames:v', '1', '-q:v', '5', jpg]));
    const m = { step, cols, rows, tw: TW, th: TH, n, proxy: s.proxy };
    writeJSON(jf, m);
    const pcm = await decodePCM(proxy, 8000);
    const hop = 8000 / RATE, out = new Array(Math.ceil(pcm.length / hop));
    let max = 1e-6;
    for (let i = 0; i < out.length; i++) {
      let p = 0;
      for (let k = i * hop, e = Math.min(pcm.length, k + hop); k < e; k++) { const v = Math.abs(pcm[k]); if (v > p) p = v; }
      out[i] = p; if (p > max) max = p;
    }
    // Scaled to the loudest peak, with a gentle curve so quiet speech still shows.
    writeJSON(pf, { rate: RATE, proxy: s.proxy, peaks: out.map((p) => Math.round(255 * Math.pow(p / max, 0.7))) });
    made[id] = m;
  }
  return made;
}
