import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  AUDIO_CHAIN_VERSION,
  PRESETS,
  DYNAMICS,
  chain,
  dynamics,
  toMono,
  truePeakLimiter,
  processVoice,
  measureLoudness,
} from '../lib/audio.mjs';
import { makeProxies, proxyLosslessAudio, sourceProxyKey } from '../lib/proxy.mjs';
import { makeFlat } from '../lib/flat.mjs';
import { project } from '../lib/config.mjs';
import { emptyEdit } from '../../app/ui/shared/timeline.mjs';
import { HOUSE_STYLE } from '../../app/ui/shared/house-style.mjs';

function makeFixtureTake(file, { amp = 0.015, snapAmp = 0.6, dur = 5 } = {}) {
  // Dual-mono 48 kHz 24-bit WAV/MOV with realistic quiet speech-like harmonic bursts, room tone, and a loud snap.
  const sr = 48000;
  const n = Math.round(sr * dur);
  const wav = file.replace(/\.mov$/, '.wav');
  const pcm = Buffer.alloc(n * 2 * 2); // 16-bit stereo PCM for fast fixture generation
  let seed = 1337;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // DC offset (-0.0025 like DJI USB ADC) + very low room floor (-76 dBFS)
    let v = -0.0025 + rand() * 0.0003;
    // Active speech windows: 1.0..2.4s and 2.8..4.6s
    const speaking = (t >= 1.0 && t <= 2.4) || (t >= 2.8 && t <= 4.6);
    if (speaking) {
      const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.2 * t);
      v += amp * env * (
        0.55 * Math.sin(2 * Math.PI * 145 * t) +
        0.30 * Math.sin(2 * Math.PI * 430 * t) +
        0.15 * Math.sin(2 * Math.PI * 1650 * t) +
        0.08 * Math.sin(2 * Math.PI * 3400 * t)
      );
    }
    // Loud transient snap at 0.5s (tests that transients never force loudnorm dynamic pumping)
    if (t >= 0.50 && t < 0.51) {
      const k = Math.sin(Math.PI * (t - 0.50) / 0.01);
      v += snapAmp * k * Math.sin(2 * Math.PI * 2200 * t);
    }
    const s = Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
    pcm.writeInt16LE(s, i * 4);
    pcm.writeInt16LE(s, i * 4 + 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(2, 22);
  hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 4, 28); hdr.writeUInt16LE(4, 32); hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(wav, Buffer.concat([hdr, pcm]));
  execFileSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=#334455:s=640x360:r=30:d=${dur}`,
    '-i', wav,
    '-c:v', 'h264_videotoolbox', '-b:v', '1500k', '-pix_fmt', 'yuv420p',
    '-c:a', 'pcm_s24le', '-shortest', file,
  ]);
  fs.rmSync(wav, { force: true });
}

test('audio chain removes afftdn/deesser, averages stereo cleanly, and uses level=false true-peak limiter', () => {
  const dji = chain('dji-mic-2');
  assert.ok(dji.every((f) => !f.startsWith('afftdn')), 'dji-mic-2 must not run afftdn');
  assert.ok(dji.every((f) => !f.startsWith('deesser')), 'dji-mic-2 must not run deesser');
  assert.ok(dji.every((f) => !f.includes('f=11000')), 'dji-mic-2 must not boost 11 kHz');
  assert.ok(dji.some((f) => f.startsWith('highpass=')), 'dji-mic-2 keeps highpass for DC/rumble');

  assert.equal(toMono(1), 'aformat=channel_layouts=mono');
  assert.equal(toMono(2), 'pan=mono|c0=0.5*c0+0.5*c1');
  assert.ok(!toMono(2).includes('c0+c1'), 'toMono(2) must average, not sum +6 dB');

  const dyn = dynamics('dji-mic-2');
  assert.ok(dyn && dyn.includes('makeup=1'), 'compressor makeup must be unity (1), not +6 dB (2)');
  assert.equal(dynamics('none'), null);

  const lim = truePeakLimiter(-1);
  assert.ok(lim.includes('aresample=192000'), 'true-peak limiter must oversample');
  assert.ok(lim.includes('level=false'), 'alimiter must set level=false so it adds no hidden makeup gain');
  assert.equal(AUDIO_CHAIN_VERSION, HOUSE_STYLE.audioVersion);
  assert.deepEqual(Object.keys(PRESETS), Object.keys(DYNAMICS));
});

test('processVoice hits -14 LUFS / <= -1 dBTP deterministically on both quiet and hot inputs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-audio-'));
  try {
    const quietTake = path.join(dir, 'quiet.mov');
    const hotTake = path.join(dir, 'hot.mov');
    // Quiet take matches real DJI Mic 2 levels (~-40 LUFS speech, snap ~15 dB above speech peak)
    makeFixtureTake(quietTake, { amp: 0.015, snapAmp: 0.08, dur: 5 });
    makeFixtureTake(hotTake, { amp: 0.20, snapAmp: 0.5, dur: 5 });

    const outQ1 = path.join(dir, 'q1.wav');
    const outQ2 = path.join(dir, 'q2.wav');
    const outHot = path.join(dir, 'hot.wav');

    const r1 = await processVoice(quietTake, outQ1, { preset: 'dji-mic-2', lufs: -14, truePeak: -1, channels: 2 });
    const r2 = await processVoice(quietTake, outQ2, { preset: 'dji-mic-2', lufs: -14, truePeak: -1, channels: 2 });
    const rHot = await processVoice(hotTake, outHot, { preset: 'dji-mic-2', lufs: -14, truePeak: -1, channels: 2 });

    // Target loudness & strict true-peak ceiling on both quiet (-40 LUFS) and hot (-18 LUFS) takes
    assert.ok(Math.abs(r1.after - (-14)) < 0.4, `quiet take LUFS ${r1.after} should be near -14`);
    assert.ok(r1.truePeak <= -0.95, `quiet take TP ${r1.truePeak} must be <= -1 dBTP`);
    assert.ok(Math.abs(rHot.after - (-14)) < 0.4, `hot take LUFS ${rHot.after} should be near -14`);
    assert.ok(rHot.truePeak <= -0.95, `hot take TP ${rHot.truePeak} must be <= -1 dBTP`);

    // Determinism: identical input produces bit-identical WAV output
    assert.equal(r1.after, r2.after);
    assert.equal(r1.truePeak, r2.truePeak);
    const h1 = crypto.createHash('sha256').update(fs.readFileSync(outQ1)).digest('hex');
    const h2 = crypto.createHash('sha256').update(fs.readFileSync(outQ2)).digest('hex');
    assert.equal(h1, h2, 'two runs of processVoice on the same input must be bit-identical');

    // DC offset removed cleanly
    const f32 = execFileSync('ffmpeg', ['-v', 'error', '-i', outQ1, '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1']);
    const samples = new Float32Array(f32.buffer, f32.byteOffset, f32.byteLength / 4);
    let mean = 0;
    for (let i = 4800; i < samples.length; i++) mean += samples[i];
    mean /= (samples.length - 4800);
    assert.ok(Math.abs(mean) < 1e-4, `DC offset should be removed (got ${mean})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('proxies keep lossless FLAC companion + 320k AAC, flat avoids double lossy encode, and cache keys include style', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdedit-proxy-'));
  try {
    const recDir = path.join(dir, 'Recordings', 'TAKE_1');
    fs.mkdirSync(recDir, { recursive: true });
    const take = path.join(recDir, 'TAKE_1.mov');
    makeFixtureTake(take, { amp: 0.03, snapAmp: 0.3, dur: 4 });

    const P = project(dir);
    const edit = emptyEdit({ title: 'Audio Test', fps: 30, width: 640, height: 360 });
    edit.sources.A1 = { path: P.rel(take), duration: 4, fps: 30, width: 640, height: 360 };
    edit.clips = [
      { id: 'c1', src: 'A1', in: 1.0, out: 2.3 },
      { id: 'c2', src: 'A1', in: 2.8, out: 3.9 },
    ];

    // Cache key invalidates when grade or audio settings change
    const sz = fs.statSync(take).size;
    const kHouse = await sourceProxyKey(take, sz, { grade: { look: 'warm-cinema', strength: 0.8 }, audio: { preset: 'dji-mic-2', lufs: -14, truePeak: -1 } }, {});
    const kPreset = await sourceProxyKey(take, sz, { grade: { look: 'warm-cinema', strength: 0.8 }, audio: { preset: 'neutral', lufs: -14, truePeak: -1 } }, {});
    const kLook = await sourceProxyKey(take, sz, { grade: { look: 'clean', strength: 0.8 }, audio: { preset: 'dji-mic-2', lufs: -14, truePeak: -1 } }, {});
    assert.notEqual(kHouse, kPreset);
    assert.notEqual(kHouse, kLook);

    await makeProxies(P, edit);
    const proxyAbs = P.abs(edit.sources.A1.proxy);
    const flacAbs = proxyLosslessAudio(proxyAbs);
    assert.ok(fs.existsSync(proxyAbs), 'proxy MP4 exists');
    assert.ok(fs.existsSync(flacAbs), 'lossless FLAC companion exists');

    // Verify proxy MP4 has high-bitrate 48 kHz stereo AAC (>= 250 kbps)
    const pInfo = JSON.parse(execFileSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'a:0', proxyAbs], { encoding: 'utf8' }));
    assert.equal(pInfo.streams[0].codec_name, 'aac');
    assert.equal(Number(pInfo.streams[0].sample_rate), 48000);
    assert.ok(Number(pInfo.streams[0].bit_rate) >= 240000, `expected high-bitrate AAC, got ${pInfo.streams[0].bit_rate}`);

    // Verify flat preview builds cleanly from the lossless FLAC companion at high bitrate
    const flatRes = await makeFlat(P, edit.clips.map((c) => [edit.sources[c.src].proxy, c.in, c.out]), 30);
    const flatAbs = P.abs(flatRes.file);
    assert.ok(fs.existsSync(flatAbs));
    const fInfo = JSON.parse(execFileSync('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'a:0', flatAbs], { encoding: 'utf8' }));
    assert.equal(fInfo.streams[0].codec_name, 'aac');
    assert.ok(Number(fInfo.streams[0].bit_rate) >= 240000, `flat AAC bitrate should be high, got ${fInfo.streams[0].bit_rate}`);
    const flatMeas = await measureLoudness(flatAbs);
    assert.ok(Number(flatMeas.input_tp) <= -0.9, `flat TP ${flatMeas.input_tp} should respect -1 dBTP`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
