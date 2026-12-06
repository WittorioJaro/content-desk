// Word-level transcripts, one per source, in one format:
//   { src, language, engine, duration, words: [{ w, s, e, p }], snaps: [t], dismissedSnaps?: [t] }
// Takes from the Record step already have one (<TAKE>_transcript.json, Apple's on-device speech, with ✂ snaps);
// anything else is transcribed with Whisper (mlx-whisper, large-v3-turbo, on the GPU).
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, must, readJSON, writeJSON, which, round3, UserError } from './util.mjs';

export const WHISPER_MODEL = process.env.CDEDIT_WHISPER_MODEL || 'mlx-community/whisper-large-v3-turbo';

/** The Record step's transcript next to a take, if there is one. */
export function recorderTranscript(videoPath) {
  const dir = path.dirname(videoPath), base = path.basename(videoPath).replace(/\.[^.]+$/, '');
  const f = path.join(dir, `${base}_transcript.json`);
  return fs.existsSync(f) ? f : null;
}

export function fromRecorder(file, src) {
  const j = readJSON(file);
  const words = [];
  for (const seg of j.segments || []) for (const w of seg.words || []) {
    const t = String(w.text || '').trim();
    if (t) words.push({ w: t, s: round3(w.start), e: round3(w.end), p: w.confidence ?? null });
  }
  // snaps: the speaker's mistake marks (snaps heard live + ones marked by hand); dismissedSnaps: ones they removed.
  return { src, language: j.language || '', engine: `recorder (${j.engine || 'Apple speech'})`, duration: j.videoDuration, words, snaps: j.snaps || [], dismissedSnaps: j.dismissedSnaps || [] };
}

export function fromWhisper(j, src, duration) {
  const words = [];
  for (const seg of j.segments || []) for (const w of seg.words || []) {
    const t = String(w.word || '').trim();
    if (t) words.push({ w: t, s: round3(w.start), e: round3(w.end), p: w.probability != null ? Math.round(w.probability * 100) / 100 : null });
  }
  return { src, language: j.language || '', engine: `whisper (${WHISPER_MODEL})`, duration, words, snaps: [] };
}

/** 16 kHz mono WAV of a source's first audio track (cached in work/). */
export async function audio16k(P, src, file) {
  const out = path.join(P.work, `${src}_16k.wav`);
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(file).mtimeMs) return out;
  fs.mkdirSync(P.work, { recursive: true });
  await must(FFMPEG(), ['-v', 'error', '-y', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out]);
  return out;
}

export async function whisper(wav, { language, log } = {}) {
  const bin = which('mlx_whisper');
  if (!bin) throw new UserError('mlx_whisper is not installed. Install it with: uv tool install mlx-whisper');
  const outDir = path.dirname(wav);
  const args = [wav, '--model', WHISPER_MODEL, '--word-timestamps', 'True', '--output-format', 'json', '--output-dir', outDir, '--verbose', 'False',
    '--condition-on-previous-text', 'False', '--hallucination-silence-threshold', '2'];
  if (language) args.push('--language', language);
  log?.(`whisper: ${path.basename(wav)}`);
  await must(bin, args, { env: { HF_HUB_DOWNLOAD_TIMEOUT: '120' } });
  // mlx_whisper names the output after the input up to its first dot
  return readJSON(path.join(outDir, path.basename(wav).split('.')[0] + '.json'));
}

/** Makes sure Edit/transcripts/<src>.json exists for every source. */
export async function transcribeAll(P, edit, { force = false, language, log } = {}) {
  const done = {};
  for (const [src, s] of Object.entries(edit.sources)) {
    const out = path.join(P.transcripts, `${src}.json`);
    const file = P.abs(s.path);
    const rec = recorderTranscript(file);
    // A Record-step transcript changed since (mistakes marked or removed by hand): take it again.
    const stale = rec && fs.existsSync(out) && fs.statSync(rec).mtimeMs > fs.statSync(out).mtimeMs && readJSON(out).engine?.startsWith('recorder');
    if (!force && !stale && fs.existsSync(out)) { done[src] = readJSON(out); continue; }
    let t;
    if (rec && !force) {
      t = fromRecorder(rec, src);
      log?.(`${src}: using the Record step's transcript (${t.words.length} words)`);
    } else {
      const wav = await audio16k(P, src, file);
      t = fromWhisper(await whisper(wav, { language, log }), src, s.duration);
      log?.(`${src}: transcribed ${t.words.length} words (${t.language})`);
    }
    writeJSON(out, t);
    done[src] = t;
  }
  return done;
}
