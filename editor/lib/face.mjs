// Where the speaker's face is in a take: frames across it, Apple Vision's face detector (native/faces.swift,
// compiled once per Mac), the median of the biggest face. Zooms, punch-ins and the picture-in-picture circle
// aim at it unless told otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { EDITOR_ROOT, dataRoot } from './config.mjs';
import { FFMPEG, must, run, round3, hashKey, which } from './util.mjs';
import { makeWhole } from './shared-state.mjs';

const SRC = path.join(EDITOR_ROOT, 'native', 'faces.swift');

async function detector() {
  const key = await hashKey(fs.readFileSync(SRC, 'utf8'));
  const bin = path.join(dataRoot(), 'editor', 'bin', `cdface-${key}`);
  if (fs.existsSync(bin)) return bin;
  if (!which('swiftc')) return null;
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const r = await makeWhole(bin, (tmp) => run('swiftc', ['-O', SRC, '-o', tmp]));
  return r.code === 0 && fs.existsSync(bin) ? bin : null;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

/** { x, y, h } of the face (center, normalized; h = face height) in `file`, or null when none was found. */
export async function findFace(file, duration, workDir, { n = 9 } = {}) {
  const bin = await detector();
  if (!bin) return null;
  const dir = path.join(workDir, `faces-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const frames = [];
    for (let i = 0; i < n; i++) {
      const f = path.join(dir, `${i}.jpg`);
      await must(FFMPEG(), ['-v', 'error', '-y', '-ss', ((duration * (i + 0.5)) / n).toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=960:-2', f]);
      frames.push(f);
    }
    const r = await run(bin, frames);
    const best = r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).faces.sort((a, b) => b.w * b.h - a.w * a.h)[0]).filter((f) => f && f.confidence > 0.5);
    if (best.length < Math.ceil(n / 3)) return null;
    return { x: round3(median(best.map((f) => f.x + f.w / 2))), y: round3(median(best.map((f) => f.y + f.h / 2))), h: round3(median(best.map((f) => f.h))) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
