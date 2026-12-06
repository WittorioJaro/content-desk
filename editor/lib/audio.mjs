// Voice processing presets. The chain runs on the cut voice (mono), then the whole track is loudness-normalized
// in two passes (EBU R128 measure, then linear gain to the target, e.g. -14 LUFS / -1 dBTP for YouTube) and
// sent out as stereo (dual mono).
import fs from 'node:fs';
import { FFMPEG, must, run, UserError } from './util.mjs';

export const PRESETS = {
  // DJI Mic 2 transmitter clipped on the chest, recorded on the Mac: takes out chest boom and boxiness, adds a
  // little presence, tames the bright esses it's known for, gentle compression for an even level.
  'dji-mic-2': [
    'highpass=f=75:poles=2',
    'afftdn=nr=6:nf=-48:tn=1',
    'equalizer=f=180:t=q:w=1.1:g=-2.5',
    'equalizer=f=480:t=q:w=1.6:g=-1.2',
    'equalizer=f=3400:t=q:w=1.3:g=1.6',
    'equalizer=f=11000:t=q:w=0.9:g=0.8',
    'deesser=i=0.3:m=0.5:f=0.5:s=o',
    'acompressor=threshold=-22dB:ratio=2.6:attack=8:release=140:knee=6:makeup=2',
  ],
  // Any other mic: clean low end, gentle compression.
  neutral: [
    'highpass=f=70:poles=2',
    'acompressor=threshold=-22dB:ratio=2:attack=10:release=160:knee=6:makeup=1.5',
  ],
  none: [],
};

export function chain(preset) {
  const c = PRESETS[preset || 'dji-mic-2'];
  if (!c) throw new UserError(`audio preset must be one of ${Object.keys(PRESETS).join(', ')}`);
  return c;
}

/** Mono downmix of any channel layout (a single DJI transmitter on a stereo receiver is often one side only). */
export function toMono(channels) {
  if (!channels || channels === 1) return 'aformat=channel_layouts=mono';
  // Sum, not average, then let the normalizer set the level: a silent second channel costs nothing.
  return `pan=mono|c0=${Array.from({ length: channels }, (_, i) => `c${i}`).join('+')}`;
}

/** Pass 1 of loudnorm: measured values for pass 2. */
export async function measureLoudness(file, { lufs = -14, truePeak = -1 } = {}) {
  const r = await run(FFMPEG(), ['-hide_banner', '-nostats', '-i', file, '-af', `loudnorm=I=${lufs}:TP=${truePeak}:LRA=11:print_format=json`, '-f', 'null', '-']);
  const m = r.stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
  if (!m) throw new Error('loudnorm measurement failed:\n' + r.stderr.split('\n').slice(-8).join('\n'));
  return JSON.parse(m[0]);
}

export function loudnormPass2(meas, { lufs = -14, truePeak = -1 } = {}) {
  return `loudnorm=I=${lufs}:TP=${truePeak}:LRA=11:measured_I=${meas.input_i}:measured_TP=${meas.input_tp}:measured_LRA=${meas.input_lra}:measured_thresh=${meas.input_thresh}:offset=${meas.target_offset}:linear=true`;
}

/** Normalizes a mono voice file to the target and writes it as stereo 48 kHz WAV. */
export async function normalize(inFile, outFile, opts) {
  // Measure and normalize the stereo (dual mono) signal: it reads ~3 dB louder than the same voice in mono.
  const stereo = outFile.replace(/\.wav$/, '.stereo.wav');
  await must(FFMPEG(), ['-v', 'error', '-y', '-i', inFile, '-af', 'pan=stereo|c0=c0|c1=c0', '-c:a', 'pcm_f32le', stereo]);
  const meas = await measureLoudness(stereo, opts);
  await must(FFMPEG(), ['-v', 'error', '-y', '-i', stereo, '-af', `${loudnormPass2(meas, opts)},aresample=48000`, '-c:a', 'pcm_s24le', outFile]);
  fs.rmSync(stereo, { force: true });
  const after = await measureLoudness(outFile, opts);
  return { before: Number(meas.input_i), after: Number(after.input_i), truePeak: Number(after.input_tp) };
}
