// What the person put in the project folder for this video, besides the takes: screen recordings, logos and
// screenshots, extra footage, music. Everything in there is meant for the video, so the agent lists it first.
//
// Screen recordings and other footage with sound are synced against the A-roll (sync.mjs): one made while
// recording the A-roll plays in step with it through every cut.
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { probe, isVideo, isImage } from './media.mjs';
import { syncFile, isGood } from './sync.mjs';
import { FFMPEG, must, tc, hashKey } from './util.mjs';
import { layout, srcToOut } from '../../app/ui/shared/timeline.mjs';

const SKIP_DIRS = new Set(['Edit', 'Exports', 'Publish', 'node_modules', '.git']);
const AUDIO = /\.(mp3|m4a|wav|aiff?|flac|aac)$/i;
const DOCS = /\.(md|txt|pdf|docx?)$/i;
const SCREEN_NAME = /screen ?(recording|shot|capture)|nagranie ekranu|bildschirmaufnahme|enregistrement|screencast|obs|cleanshot/i;

function walk(dir, depth, out, root) {
  if (depth < 0) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.startsWith('._')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (dir === root && (SKIP_DIRS.has(e.name) || fs.existsSync(path.join(p,'edit.json')))) continue;
      walk(p, depth - 1, out, root);
    } else if (e.isFile()) out.push(p);
  }
}

/** The takes themselves and the Record step's sidecars are not assets. */
function isTakeFile(P, f, sources) {
  if (sources.has(f)) return true;
  const rel = path.relative(P.recordings, f);
  if (rel.startsWith('..')) return false;
  return /^TAKE_[^/]+\/TAKE_[^/]+(\.|_)/.test(rel) && !SCREEN_NAME.test(path.basename(f));
}

/**
 * [{ file, rel, type: 'screen'|'footage'|'image'|'audio'|'doc', duration?, width?, height?, sound?, sync? }]
 * `sync` (screen recordings and footage with sound): the best match among the A-roll sources, when it's good.
 */
export async function inventory(P, edit, { log = () => {}, doSync = true } = {}) {
  const files = [];
  walk(P.root, 3, files, P.root);
  const sources = new Set(Object.values(edit?.sources || {}).map((s) => P.abs(s.path)));
  const out = [];
  for (const f of files.sort()) {
    if (isTakeFile(P, f, sources)) continue;
    const rel = P.rel(f);
    if (isImage(f)) {
      let pr = null; try { pr = await probe(f); } catch {}
      out.push({ file: f, rel, type: 'image', width: pr?.video?.width, height: pr?.video?.height });
    } else if (isVideo(f)) {
      let pr; try { pr = await probe(f); } catch { continue; }
      if (!pr.video) continue;
      const camera = !!(pr.tags['com.apple.quicktime.make'] || pr.tags['com.apple.quicktime.model']);
      const type = /(^|[/\\])b[ _-]?roll[/\\]/i.test(rel) ? 'footage'
        : SCREEN_NAME.test(rel) || !camera ? 'screen' : 'footage';
      const a = { file: f, rel, type, duration: pr.duration, width: pr.video.width, height: pr.video.height, fps: Math.round(pr.video.fps), sound: !!pr.audio };
      if (doSync && edit && pr.audio && pr.duration >= 8) {
        let best = null;
        for (const src of Object.keys(edit.sources)) {
          log(`syncing ${path.basename(f)} with ${src}`);
          const r = await syncFile(P, edit, f, src);
          if (isGood(r) && (!best || r.confidence > best.confidence)) best = r;
        }
        if (best) a.sync = best;
      }
      out.push(a);
    } else if (AUDIO.test(f)) out.push({ file: f, rel, type: 'audio' });
    else if (DOCS.test(f) && !/^(Article|Video)\.md$/.test(path.basename(f))) out.push({ file: f, rel, type: 'doc' });
  }
  return out;
}

/**
 * A contact sheet of a video asset: 12 frames, each labelled with its time in the file and, when it's synced,
 * where that moment is in the cut video ("out 2:14", or "cut" when that part of the A-roll was removed).
 */
export async function assetSheet(P, edit, a) {
  const key = await hashKey(JSON.stringify([a.file, a.duration, a.sync?.start, (edit?.clips || []).length, edit?.rev]));
  const dir = path.join(P.analysis, 'assets');
  const out = path.join(dir, `${path.basename(a.file).replace(/[^\w.-]+/g, '_')}-${key}.jpg`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(dir, { recursive: true });
  const n = 12, cw = 480, ch = 270, lab = 26;
  const times = Array.from({ length: n }, (_, i) => (a.duration * (i + 0.5)) / n);
  const lay = edit ? layout(edit) : null;
  const cv = createCanvas(cw * 4, (ch + lab) * 3), ctx = cv.getContext('2d');
  ctx.fillStyle = '#0b0a09'; ctx.fillRect(0, 0, cv.width, cv.height);
  for (let i = 0; i < n; i++) {
    const tmp = path.join(dir, `.f${process.pid}-${i}.jpg`);
    await must(FFMPEG(), ['-v', 'error', '-y', '-ss', times[i].toFixed(2), '-i', a.file, '-frames:v', '1', '-vf', `scale=${cw}:${ch}:force_original_aspect_ratio=decrease`, tmp]);
    const img = await loadImage(fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
    const x = (i % 4) * cw, y = Math.floor(i / 4) * (ch + lab);
    ctx.drawImage(img, x + (cw - img.width) / 2, y + (ch - img.height) / 2);
    let label = `file ${tc(times[i], false)}`;
    if (a.sync && lay) {
      const o = srcToOut(lay, { src: a.sync.src, t: a.sync.start + times[i] });
      label += o.kept ? `  ·  out ${tc(o.t, false)}` : '  ·  cut';
    }
    ctx.fillStyle = '#f3efe6'; ctx.font = '17px Menlo, monospace';
    ctx.fillText(label, x + 8, y + ch + 19);
  }
  fs.writeFileSync(out, cv.toBuffer('image/jpeg', 82));
  return out;
}
