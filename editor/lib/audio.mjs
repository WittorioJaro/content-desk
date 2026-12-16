// Voice processing presets and deterministic loudness pipeline.
//
// Shared by both previews (proxy.mjs) and final exports (render.mjs) so what you hear in the app is what exports:
//   1. Mono downmix (equal-weight average: never +6 dB dual-mono overload) -> 48 kHz dual-mono stereo.
//   2. High-pass (removes DC offset & sub-75 Hz rumble) + very gentle, natural EQ (no afftdn FFT denoising,
//      no deesser, no brittle 11 kHz boost).
//   3. Level-independent pre-leveling to -18 LUFS (linear gain) so every recording hits the gentle compressor at
//      the exact same operating point regardless of mic gain.
//   4. Gentle soft-knee peak compression (2:1, makeup=1 / 0 dB) for natural consistency without pumping.
//   5. Exact linear gain to target LUFS (default -14 LUFS) + 4x-oversampled transparent true-peak limiter
//      (level=false, default <= -1.0 dBTP). Never falls back to ffmpeg loudnorm's dynamic AGC pumping mode.
import fs from 'node:fs';
import { FFMPEG, must, run, UserError } from './util.mjs';
import { HOUSE_STYLE } from '../../app/ui/shared/house-style.mjs';

export const AUDIO_CHAIN_VERSION = HOUSE_STYLE.audioVersion;

// Reference loudness before gentle dynamics so quiet and hot recordings behave identically.
const PRE_LEVEL_LUFS = -18;
const SILENCE_FLOOR_LUFS = -65;

export const PRESETS = {
  // DJI Mic 2 transmitter clipped on the chest: clean DC/rumble removal, light chest-boom trim, and a subtle,
  // wide presence lift to offset off-axis chest placement. Natural and transparent; no spectral denoising.
  'dji-mic-2': [
    'highpass=f=75:poles=2',
    'equalizer=f=220:t=q:w=1.0:g=-1.2',
    'equalizer=f=3000:t=q:w=1.0:g=1.0',
  ],
  // Any other mic: clean low end only.
  neutral: [
    'highpass=f=75:poles=2',
  ],
  none: [],
};

// Post-pre-level gentle dynamics (operating at -18 LUFS stereo). `makeup=1` is unity (0 dB).
export const DYNAMICS = {
  'dji-mic-2': 'acompressor=threshold=-14dB:ratio=2:attack=12:release=150:knee=6:makeup=1',
  neutral: 'acompressor=threshold=-14dB:ratio=1.8:attack=12:release=150:knee=6:makeup=1',
  none: null,
};

export function chain(preset) {
  const key = preset ?? HOUSE_STYLE.audio.preset;
  const c = PRESETS[key];
  if (!c) throw new UserError(`audio preset must be one of ${Object.keys(PRESETS).join(', ')}`);
  return c;
}

export function dynamics(preset) {
  const key = preset ?? HOUSE_STYLE.audio.preset;
  if (!(key in DYNAMICS)) throw new UserError(`audio preset must be one of ${Object.keys(PRESETS).join(', ')}`);
  return DYNAMICS[key];
}

/** Equal-weight mono downmix of any channel layout (never sums dual-mono +6 dB). */
export function toMono(channels) {
  if (!channels || channels === 1) return 'aformat=channel_layouts=mono';
  const w = (1 / channels).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return `pan=mono|c0=${Array.from({ length: channels }, (_, i) => `${w}*c${i}`).join('+')}`;
}

/** 4x-oversampled transparent true-peak safety limiter (`level=false` prevents hidden +1 dB auto-makeup). */
export function truePeakLimiter(truePeakDb = HOUSE_STYLE.audio.truePeak) {
  // Aim 0.1 dB below the target ceiling so inter-sample peaks stay strictly <= truePeakDb after resampling/AAC.
  const lin = Math.min(1, Math.max(0.05, Math.pow(10, (truePeakDb - 0.1) / 20)));
  return `aresample=192000,alimiter=limit=${lin.toFixed(5)}:attack=5:release=50:asc=true:level=false,aresample=48000`;
}

/** EBU R128 loudness measurement (integrated LUFS, true peak, LRA). */
export async function measureLoudness(file, { lufs = HOUSE_STYLE.audio.lufs, truePeak = HOUSE_STYLE.audio.truePeak } = {}) {
  const r = await run(FFMPEG(), ['-hide_banner', '-nostats', '-i', file, '-af', `loudnorm=I=${lufs}:TP=${truePeak}:LRA=11:print_format=json`, '-f', 'null', '-']);
  const m = r.stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
  if (!m) throw new Error('loudnorm measurement failed:\n' + r.stderr.split('\n').slice(-8).join('\n'));
  return JSON.parse(m[0]);
}

function clampGain(db, lo = -30, hi = 40) {
  if (!Number.isFinite(db)) return 0;
  return Math.max(lo, Math.min(hi, db));
}

/**
 * Runs the full deterministic voice chain on `inFile` (any mono/stereo audio or video source) and writes a
 * stereo 48 kHz 24-bit WAV to `outWav`. Used by both proxy generation and final export.
 */
export async function processVoice(inFile, outWav, {
  preset = HOUSE_STYLE.audio.preset,
  lufs = HOUSE_STYLE.audio.lufs,
  truePeak = HOUSE_STYLE.audio.truePeak,
  channels = 2,
  stream = '0:a:0',
} = {}) {
  const eq = chain(preset);
  const dyn = dynamics(preset);
  const preWav = outWav.replace(/\.wav$/, '.pre.wav');
  const dynWav = outWav.replace(/\.wav$/, '.dyn.wav');
  try {
    // Stage 1: 48 kHz -> mono average -> EQ -> dual-mono stereo (32-bit float preserves full headroom).
    const af1 = ['aresample=48000', toMono(channels), ...eq, 'pan=stereo|c0=c0|c1=c0'].join(',');
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', inFile, '-map', stream, '-af', af1, '-c:a', 'pcm_f32le', preWav]);
    const m1 = await measureLoudness(preWav, { lufs, truePeak });
    const rawLufs = Number(m1.input_i);
    const silent = !Number.isFinite(rawLufs) || rawLufs <= SILENCE_FLOOR_LUFS;

    let stageIn = preWav;
    let postLufs = rawLufs;
    let preGainDb = 0;

    // Stage 2: linear pre-level to -18 LUFS -> gentle soft-knee peak compressor.
    if (dyn && !silent) {
      preGainDb = clampGain(PRE_LEVEL_LUFS - rawLufs);
      await must(FFMPEG(), ['-v', 'error', '-y', '-i', preWav, '-af', `volume=${preGainDb.toFixed(3)}dB,${dyn}`, '-c:a', 'pcm_f32le', dynWav]);
      const m2 = await measureLoudness(dynWav, { lufs, truePeak });
      postLufs = Number(m2.input_i);
      stageIn = dynWav;
    }

    // Stage 3: exact linear gain to target LUFS + 4x-oversampled true-peak limiter -> 24-bit 48 kHz stereo WAV.
    const finalGainDb = silent || !Number.isFinite(postLufs) || postLufs <= SILENCE_FLOOR_LUFS ? 0 : clampGain(lufs - postLufs);
    const af3 = `volume=${finalGainDb.toFixed(3)}dB,${truePeakLimiter(truePeak)}`;
    await must(FFMPEG(), ['-v', 'error', '-y', '-i', stageIn, '-af', af3, '-c:a', 'pcm_s24le', outWav]);

    const after = await measureLoudness(outWav, { lufs, truePeak });
    return {
      before: Number.isFinite(rawLufs) ? rawLufs : -99,
      after: Number(after.input_i),
      truePeak: Number(after.input_tp),
      lra: Number(after.input_lra),
      preGainDb: Math.round(preGainDb * 100) / 100,
      finalGainDb: Math.round(finalGainDb * 100) / 100,
    };
  } finally {
    fs.rmSync(preWav, { force: true });
    fs.rmSync(dynWav, { force: true });
  }
}

/** Normalizes a mono voice file linearly to target LUFS / truePeak and writes stereo 48 kHz 24-bit WAV. */
export async function normalize(inFile, outFile, { lufs = HOUSE_STYLE.audio.lufs, truePeak = HOUSE_STYLE.audio.truePeak } = {}) {
  return processVoice(inFile, outFile, { preset: 'none', lufs, truePeak, channels: 1, stream: '0:a:0' });
}
