// Timeline-aware WebCodecs + Web Audio playback engine for the Edit step.
//
// Modeled after NLE playback engines (Resolve / Final Cut):
// - AudioContext is the master clock only while playing. Paused seeks decode into standalone buffers.
// - VideoDecoder decodes ~0.9 s of H.264 frames ahead across clip cuts into a sorted VideoFrame ring buffer.
// - AudioDecoder decodes ~2.5 s of AAC ahead into sample-aligned AudioBuffers with 3 ms cut micro-fades and
//   per-clip gain, scheduled ahead onto AudioContext so cuts, stop/play, and seeks never stall.
import { openMp4, sampleAt } from './mp4.js';

const VIDEO_LOOKAHEAD_S = 1.0;
const VIDEO_KEEP_BEHIND = 2;
const VIDEO_TARGET_FRAMES = 34;
const VIDEO_MAX_FRAMES = 80;
const AUDIO_CHUNK_S = 0.5;
const AUDIO_LOOKAHEAD_S = 2.5;
const AUDIO_SCHEDULE_S = 0.9;
const CUT_FADE_S = 0.008;
const STOP_FADE_S = 0.004;
const PLAY_FADE_S = 0.003;
const MAX_VIDEO_DECODERS = 4;

export function webCodecsSupported() {
  return typeof VideoDecoder === 'function'
    && typeof AudioDecoder === 'function'
    && (typeof AudioContext === 'function' || typeof webkitAudioContext === 'function');
}

const AudioCtx = typeof AudioContext === 'function' ? AudioContext : (typeof webkitAudioContext === 'function' ? webkitAudioContext : null);

function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }

/** Copies an AudioData frame into planar Float32 channel arrays, handling both interleaved f32 and f32-planar. */
function extractAudioPlanes(ad) {
  const ch = ad.numberOfChannels;
  const n = ad.numberOfFrames;
  const planes = Array.from({ length: ch }, () => new Float32Array(n));
  if (ad.format === 'f32-planar') {
    for (let c = 0; c < ch; c++) ad.copyTo(planes[c], { planeIndex: c });
  } else if (ad.format === 'f32') {
    const inter = new Float32Array(n * ch);
    ad.copyTo(inter, { planeIndex: 0 });
    for (let i = 0; i < n; i++) {
      const base = i * ch;
      for (let c = 0; c < ch; c++) planes[c][i] = inter[base + c];
    }
  } else {
    for (let c = 0; c < ch; c++) ad.copyTo(planes[c], { planeIndex: c, format: 'f32-planar' });
  }
  return planes;
}

/** `sounds` ({ start, stop }) plays the music and effects: on this clock and output, started and stopped with the voice. */
export function createPlayer(canvas, { onFrame, onDiag, sounds = null } = {}) {
  const ctx2d = canvas.getContext('2d', { alpha: false });
  let canvasW = 960, canvasH = 540;
  canvas.width = canvasW;
  canvas.height = canvasH;

  // Timeline state
  let clips = [];          // [{ start, end, in, out, dur, url, gain }]
  let duration = 0;
  let fps = 30;
  let topoKey = '';
  let timelineGeneration = 0;
  let T = 0;
  let playing = false;
  let rate = 1;
  let ready = false;
  let broken = false;

  // Source MP4 demuxers keyed by URL
  const sources = new Map(); // url -> Promise<Mp4Source>
  const loaded = new Map();  // url -> Mp4Source

  // Keep decoded samples across pauses, but release the hardware after a short pause.
  let ac = null;
  let masterGain = null;
  let playGain = null;
  let anchorT = 0;
  let anchorCtxT = 0;
  let smoothCtxT = 0;
  let anchorPerfT = 0;
  let awaitingPrime = false;
  let awaitingPrimeAt = 0;

  // Active scheduled AudioBufferSourceNodes
  const scheduled = new Set(); // { src, gain, clipIdx, startT, endT }
  let scheduledThroughT = -1;
  let audioGeneration = 0;

  // Audio clock health telemetry
  let lastWallClock = 0;
  let lastCtxClock = 0;
  let clockStalls = 0;
  let maxClockDriftMs = 0;

  // Decoded video ring buffer, sorted by outT: [{ outT, dur, frame, clipIdx }]
  const vBuf = [];
  let vDecoders = new Map(); // url -> { dec, lastClip, lastSample }
  let vSeq = 0;
  const vMeta = new Map();   // seq -> { gen, outT, dur, clipIdx, drop }
  let vGen = 0;
  let vInFlight = 0;         // non-dropped frames submitted to VideoDecoder and not yet emitted
  let vQueuedOutT = -1;      // timeline time of the furthest non-dropped frame submitted
  let vCursor = null;        // { clipIdx, sampleIdx, minSrcIdx, needKey }
  let vPumping = false;
  let vPumpAgain = false;
  let lastDrawnOutT = -1;
  let lastDrawnClip = -1;
  let wantDrawFirst = false; // draw the first decoded frame after a seek/init as soon as it lands
  let pendingSeekT = null;
  let seeking = false;
  let revBusy = false;
  let revLastT = -1;

  // Decoded audio lookahead buffer, sorted by startT: [{ startT, endT, buffer, clipIdx }]
  const aBuf = [];
  let aCursorT = 0;
  let aPumping = false;
  let aPumpAgain = false;
  let aGen = 0;

  // Subscribers for frame presentation (used by benchmark harness)
  const frameListeners = new Set();

  function diag(msg) { onDiag?.(msg); }

  let idleTimer, routeTimer, stalledSince = 0, recoveryTried = false;
  function closeOutput() {
    clearTimeout(idleTimer);
    clearTimeout(routeTimer);
    if (!ac) return;
    stopScheduledAudio(true);
    const old = ac;
    ac = masterGain = playGain = null;
    if (old.state !== 'closed') old.close().catch(e => diag('audio close: ' + e.message));
  }

  function outputChanged() {
    clearTimeout(routeTimer);
    if (!playing || rate < 0) { closeOutput(); return; }
    routeTimer = setTimeout(() => {
      if (playing && rate > 0) restartOutput('device change');
    }, 350);
  }

  function restartOutput(reason) {
    diag('reopening audio after ' + reason);
    closeOutput();
    ensureAudio();
    awaitingPrime = true;
    awaitingPrimeAt = performance.now();
    stalledSince = 0;
  }

  function ensureAudio() {
    clearTimeout(idleTimer);
    if (!ac && AudioCtx) {
      ac = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
      masterGain = ac.createGain();
      playGain = ac.createGain();
      playGain.gain.value = 0;
      playGain.connect(masterGain);
      masterGain.connect(ac.destination);
    }
    if (ac && ['suspended','interrupted'].includes(ac.state)) {
      ac.resume().catch(() => {});
    }
    return ac;
  }

  function clipIndexAt(t) {
    if (!clips.length) return -1;
    let lo = 0, hi = clips.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (clips[m].start <= t + 1e-5) lo = m;
      else hi = m - 1;
    }
    return lo;
  }

  function openSource(url) {
    if (loaded.has(url)) return Promise.resolve(loaded.get(url));
    if (sources.has(url)) return sources.get(url);
    const p = openMp4(url).then((src) => {
      if (sources.get(url) === p) loaded.set(url, src);
      return src;
    }).finally(() => {
      if (sources.get(url) === p) sources.delete(url);
    });
    sources.set(url, p);
    return p;
  }

  function getVideoDecoder(url, mp4) {
    let entry = vDecoders.get(url);
    if (entry && entry.dec.state === 'configured') {
      // Refresh LRU order.
      vDecoders.delete(url);
      vDecoders.set(url, entry);
      return entry;
    }
    if (entry) {
      try { entry.dec.close(); } catch {}
      vDecoders.delete(url);
    }
    while (vDecoders.size >= MAX_VIDEO_DECODERS) {
      const oldestKey = vDecoders.keys().next().value;
      const old = vDecoders.get(oldestKey);
      try { old.dec.close(); } catch {}
      vDecoders.delete(oldestKey);
    }
    const dec = new VideoDecoder({
      output: onVideoFrame,
      error: (e) => {
        diag(`VideoDecoder error (${url.split('/').pop()}): ${e?.message || e}`);
        vDecoders.delete(url);
      },
    });
    dec.configure({
      codec: mp4.video.codec,
      description: mp4.video.description,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true,
    });
    entry = { dec, lastClip: -1, lastSample: -1 };
    vDecoders.set(url, entry);
    return entry;
  }

  function clearVideoBuffer() {
    for (const item of vBuf) item.frame.close();
    vBuf.length = 0;
    vMeta.clear();
    vInFlight = 0;
    vQueuedOutT = -1;
  }

  function resetVideoDecoders() {
    for (const entry of vDecoders.values()) {
      try { entry.dec.close(); } catch {}
    }
    vDecoders.clear();
  }

  function drawEntry(entry, now) {
    const f = entry.frame;
    if (f.displayWidth && f.displayHeight && (canvasW !== f.displayWidth || canvasH !== f.displayHeight)) {
      canvasW = f.displayWidth;
      canvasH = f.displayHeight;
      canvas.width = canvasW;
      canvas.height = canvasH;
    }
    ctx2d.drawImage(f, 0, 0, canvasW, canvasH);
    lastDrawnOutT = entry.outT;
    lastDrawnClip = entry.clipIdx;
    onFrame?.(now, entry.outT);
    for (const fn of frameListeners) fn(now, entry.outT);
  }

  function onVideoFrame(frame) {
    const meta = vMeta.get(frame.timestamp);
    vMeta.delete(frame.timestamp);
    if (!meta || meta.gen !== vGen || meta.drop) {
      frame.close();
      return;
    }
    if (vInFlight > 0) vInFlight--;
    const entry = { outT: meta.outT, dur: meta.dur, frame, clipIdx: meta.clipIdx };
    // Insert in sorted outT order (almost always append at the end).
    let i = vBuf.length;
    while (i > 0 && vBuf[i - 1].outT > entry.outT) i--;
    vBuf.splice(i, 0, entry);

    // If we're waiting to display a sought/initial frame while paused, draw the very first kept frame immediately.
    if (wantDrawFirst) {
      wantDrawFirst = false;
      drawEntry(entry, performance.now());
    }
    while (vBuf.length > VIDEO_MAX_FRAMES) {
      // Never evict a frame at or ahead of the playhead: drop expired frames from the front, else farthest future.
      const drop = vBuf[0].outT < T - 0.1 ? vBuf.shift() : vBuf.pop();
      drop.frame.close();
    }
  }

  /** Positions the video decode cursor at timeline time `t` and kicks off non-blocking lookahead decoding. */
  function startVideoFrom(t) {
    vGen++;
    clearVideoBuffer();
    resetVideoDecoders();
    lastDrawnOutT = -1;
    wantDrawFirst = true;
    const ci = clipIndexAt(t);
    if (ci < 0) { vCursor = null; return; }
    const c = clips[ci];
    const mp4 = loaded.get(c.url);
    if (!mp4?.video) { vCursor = null; return; }
    const srcT = clamp(c.in + (t - c.start), c.in, c.out);
    const targetIdx = sampleAt(mp4.video, srcT);
    vCursor = { clipIdx: ci, sampleIdx: mp4.video.keyIdx[targetIdx], minSrcIdx: targetIdx, needKey: true };
    pumpVideo();
  }

  /** Advances the video decoder ahead of `T` across clip boundaries, never blocking the main thread. */
  async function pumpVideo() {
    if (vPumping) { vPumpAgain = true; return; }
    if (!clips.length || !vCursor || rate < 0) return;
    vPumping = true;
    const myGen = vGen;
    try {
      while (myGen === vGen && vCursor && vCursor.clipIdx < clips.length) {
        const headT = Math.max(vQueuedOutT, vBuf.length ? vBuf[vBuf.length - 1].outT : T);
        const lookahead = VIDEO_LOOKAHEAD_S * Math.max(1, Math.min(4, Math.abs(rate)));
        if (vBuf.length + vInFlight >= VIDEO_TARGET_FRAMES || (headT >= T + lookahead && vBuf.length + vInFlight >= 6)) break;

        const ci = vCursor.clipIdx;
        const c = clips[ci];
        const mp4 = loaded.get(c.url);
        if (!mp4?.video) { vCursor = null; break; }
        const vt = mp4.video;

        // If the cursor passed the end of this clip, step to the next clip's starting keyframe.
        if (vCursor.sampleIdx >= vt.count || vt.pts[vCursor.sampleIdx] >= c.out - 1e-4) {
          const nextCi = ci + 1;
          const nextUrl = nextCi < clips.length ? clips[nextCi].url : null;
          // Flush this source's VideoDecoder whenever we leave it (source switch or timeline end),
          // otherwise its last ~6–8 frames stay buffered inside VideoToolbox's reorder queue.
          if (nextUrl !== c.url) {
            const entry = vDecoders.get(c.url);
            if (entry && entry.dec.state === 'configured') {
              await entry.dec.flush().catch(() => {});
              if (myGen !== vGen) break;
            }
          }
          if (nextCi >= clips.length) {
            vCursor = null;
            break;
          }
          const nc = clips[nextCi];
          const nmp4 = loaded.get(nc.url);
          if (!nmp4?.video) { vCursor = null; break; }
          const idx = sampleAt(nmp4.video, nc.in);
          vCursor = { clipIdx: nextCi, sampleIdx: nmp4.video.keyIdx[idx], minSrcIdx: idx, needKey: true };
          continue;
        }

        const entry = getVideoDecoder(c.url, mp4);
        if (entry.dec.decodeQueueSize >= 12) break;

        // At 4x/8x shuttle, jump straight between keyframes so hardware decode never falls behind.
        const keyOnly = playing && rate >= 4;
        const si = vCursor.sampleIdx;
        const srcPts = vt.pts[si];
        const isKey = vt.isKey[si] === 1;

        // Prefetch the next 1 MB block ahead of the current sample so HTTP I/O never stalls decoding.
        mp4.prefetch(vt.offsets[si] + (512 << 10));
        const data = await mp4.read(vt.offsets[si], vt.sizes[si]);
        if (myGen !== vGen) break;
        if (entry.dec.state !== 'configured') break;

        const outT = c.start + Math.max(0, srcPts - c.in);
        const drop = si < vCursor.minSrcIdx;
        const seq = ++vSeq;
        if (!drop) {
          vInFlight++;
          if (outT > vQueuedOutT) vQueuedOutT = outT;
        }
        vMeta.set(seq, { gen: myGen, outT, dur: vt.dur[si], clipIdx: ci, drop });
        entry.dec.decode(new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: seq,
          duration: Math.round(vt.dur[si] * 1e6),
          data,
        }));
        entry.lastClip = ci;
        entry.lastSample = si;

        if (keyOnly && !drop) {
          let next = si + 1;
          while (next < vt.count && !vt.isKey[next]) next++;
          vCursor.sampleIdx = next;
        } else {
          vCursor.sampleIdx = si + 1;
        }
        vCursor.needKey = false;
      }
    } catch (e) {
      diag(`video pump: ${e?.message || e}`);
    } finally {
      vPumping = false;
      if (vPumpAgain) {
        vPumpAgain = false;
        // A seek during an in-flight read queued the newest cursor. Service it even while paused.
        if (ready) pumpVideo();
      }
    }
  }

  /** Decodes a single reverse-shuttle frame at timeline time `t` without touching the forward ring buffer. */
  async function decodeReverseFrame(t) {
    if (revBusy || Math.abs(t - revLastT) < 0.5 / fps) return;
    const ci = clipIndexAt(t);
    if (ci < 0) return;
    const c = clips[ci];
    const mp4 = loaded.get(c.url);
    if (!mp4?.video) return;
    revBusy = true;
    revLastT = t;
    const myGen = ++vGen;
    clearVideoBuffer();
    wantDrawFirst = true;
    try {
      const vt = mp4.video;
      const srcT = clamp(c.in + (t - c.start), c.in, c.out);
      const target = sampleAt(vt, srcT);
      const kIdx = vt.keyIdx[target];
      const entry = getVideoDecoder(c.url, mp4);
      for (let si = kIdx; si <= target; si++) {
        const data = await mp4.read(vt.offsets[si], vt.sizes[si]);
        if (myGen !== vGen || entry.dec.state !== 'configured') return;
        const seq = ++vSeq;
        const outT = c.start + (vt.pts[si] - c.in);
        vMeta.set(seq, { gen: myGen, outT, dur: vt.dur[si], clipIdx: ci, drop: si !== target });
        entry.dec.decode(new EncodedVideoChunk({
          type: vt.isKey[si] ? 'key' : 'delta',
          timestamp: seq,
          duration: Math.round(vt.dur[si] * 1e6),
          data,
        }));
      }
      await entry.dec.flush();
    } catch {
      // Ignore canceled reverse decodes.
    } finally {
      revBusy = false;
    }
  }

  /** Decodes one timeline audio chunk [startT, endT] inside clip `ci` into a sample-exact AudioBuffer. */
  async function decodeAudioChunk(ci, startT, endT, fadeIn, fadeOut) {
    const c = clips[ci];
    const mp4 = loaded.get(c.url);
    const at = mp4?.audio;
    const sr = at?.sampleRate || 48000;
    const ch = at?.channels || 2;
    const totalSamples = Math.max(1, Math.round((endT - startT) * sr));
    const buf = new AudioBuffer({ numberOfChannels: ch, length: totalSamples, sampleRate: sr });
    if (!at || !at.count) return buf;

    const srcStart = clamp(c.in + (startT - c.start), 0, mp4.duration);
    const srcEnd = clamp(c.in + (endT - c.start), srcStart, mp4.duration);
    const idx0 = sampleAt(at, srcStart);
    const idx1 = Math.min(at.count - 1, sampleAt(at, srcEnd) + 1);
    const preIdx = Math.max(0, idx0 - 2); // 2 AAC frames warm up MDCT overlap-add state

    mp4.prefetch(at.offsets[idx1] + (512 << 10));
    const frames = [];
    let decErr = null;
    const ad = new AudioDecoder({
      output: (a) => frames.push(a),
      error: (e) => { decErr = e; },
    });
    ad.configure({
      codec: at.codec,
      sampleRate: at.sampleRate,
      numberOfChannels: at.channels,
      description: at.description,
    });
    try {
      for (let i = preIdx; i <= idx1; i++) {
        const data = await mp4.read(at.offsets[i], at.sizes[i]);
        if (decErr || ad.state !== 'configured') break;
        // Pass non-negative raw media PTS to WebCodecs and re-apply the elst priming offset on output.
        const rawPts = Math.max(0, at.pts[i] - at.ptsShift);
        ad.decode(new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round(rawPts * 1e6),
          duration: Math.round(at.dur[i] * 1e6),
          data,
        }));
      }
      if (!decErr && ad.state === 'configured') await ad.flush();
    } finally {
      try { ad.close(); } catch {}
    }

    const outChannels = Array.from({ length: ch }, (_, k) => buf.getChannelData(k));
    const winStartSample = Math.round(srcStart * sr);
    for (const a of frames) {
      const fStartSample = Math.round((a.timestamp / 1e6 + at.ptsShift) * sr);
      const fLen = a.numberOfFrames;
      const copyStart = Math.max(0, winStartSample - fStartSample);
      const copyEnd = Math.min(fLen, winStartSample + totalSamples - fStartSample);
      if (copyEnd > copyStart) {
        const planes = extractAudioPlanes(a);
        const dstOff = fStartSample + copyStart - winStartSample;
        const count = copyEnd - copyStart;
        for (let k = 0; k < ch; k++) {
          const srcPlane = planes[Math.min(k, planes.length - 1)];
          outChannels[k].set(srcPlane.subarray(copyStart, copyStart + count), dstOff);
        }
      }
      a.close();
    }

    // 8 ms half-sine micro-fade at real clip cuts eliminates splice clicks and matches export (render.mjs).
    const fadeN = Math.min(Math.floor(CUT_FADE_S * sr), Math.floor(totalSamples / 2));
    if (fadeIn && fadeN > 1) {
      for (let k = 0; k < ch; k++) {
        const d = outChannels[k];
        for (let i = 0; i < fadeN; i++) d[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeN);
      }
    }
    if (fadeOut && fadeN > 1) {
      for (let k = 0; k < ch; k++) {
        const d = outChannels[k];
        for (let i = 0; i < fadeN; i++) d[totalSamples - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeN);
      }
    }
    return buf;
  }

  function clearAudioBuffer() {
    aBuf.length = 0;
  }

  function stopScheduledAudio(immediate = false) {
    audioGeneration++;
    scheduledThroughT = -1;
    sounds?.stop(immediate ? 0 : STOP_FADE_S + 0.002);
    if (!ac || !playGain) {
      scheduled.clear();
      return;
    }
    const now = ac.currentTime;
    playGain.gain.cancelScheduledValues(now);
    if (immediate) {
      playGain.gain.setValueAtTime(0, now);
      for (const s of scheduled) {
        try { s.src.stop(); s.src.disconnect(); s.gain.disconnect(); } catch {}
      }
      scheduled.clear();
      return;
    }
    playGain.gain.setValueAtTime(playGain.gain.value, now);
    playGain.gain.linearRampToValueAtTime(0, now + STOP_FADE_S);
    const old = [...scheduled];
    scheduled.clear();
    const stopAt = now + STOP_FADE_S + 0.002;
    for (const s of old) {
      try { s.src.stop(stopAt); } catch {}
    }
  }

  function startAudioFrom(t) {
    aGen++;
    clearAudioBuffer();
    aCursorT = t;
    pumpAudio();
  }

  async function pumpAudio() {
    if (aPumping) { aPumpAgain = true; return; }
    if (!clips.length) return;
    aPumping = true;
    const myGen = aGen;
    try {
      while (myGen === aGen && aCursorT < duration - 1e-4) {
        const targetAhead = T + AUDIO_LOOKAHEAD_S * Math.max(1, Math.min(4, Math.abs(rate)));
        if (aCursorT >= targetAhead) break;
        const ci = clipIndexAt(aCursorT);
        if (ci < 0) break;
        const c = clips[ci];
        const chunkStart = Math.max(c.start, aCursorT);
        const chunkEnd = Math.min(c.end, chunkStart + AUDIO_CHUNK_S);
        if (chunkEnd - chunkStart < 0.002) {
          aCursorT = c.end;
          continue;
        }
        const fadeIn = Math.abs(chunkStart - c.start) < 0.002 && ci > 0;
        const fadeOut = Math.abs(chunkEnd - c.end) < 0.002 && ci < clips.length - 1;
        const buffer = await decodeAudioChunk(ci, chunkStart, chunkEnd, fadeIn, fadeOut);
        if (myGen !== aGen) break;
        aBuf.push({ startT: chunkStart, endT: chunkEnd, buffer, clipIdx: ci });
        aCursorT = chunkEnd;
        // Evict chunks far behind playhead.
        while (aBuf.length && aBuf[0].endT < T - 1.0) aBuf.shift();
        if (playing && rate > 0 && rate <= 4) scheduleAudio();
      }
    } catch (e) {
      diag(`audio pump: ${e?.message || e}`);
    } finally {
      aPumping = false;
      if (aPumpAgain) {
        aPumpAgain = false;
        if (ready) pumpAudio();
      }
    }
  }

  function scheduleAudio() {
    if (!playing || rate <= 0 || rate > 4 || awaitingPrime) return;
    const ctx = ac;
    if (!ctx || ctx.state !== 'running') return;
    const nowCtx = ctx.currentTime;
    const curT = anchorT + (nowCtx - anchorCtxT) * rate;
    const horizonT = curT + AUDIO_SCHEDULE_S * rate;
    const myAudioGen = audioGeneration;

    for (const chunk of aBuf) {
      if (chunk.endT <= curT + 0.002) continue;
      if (chunk.endT <= scheduledThroughT + 0.001) continue;
      if (chunk.startT > horizonT) break;

      const offsetInChunk = Math.max(0, Math.max(curT, scheduledThroughT) - chunk.startT);
      const durInChunk = chunk.buffer.duration - offsetInChunk;
      if (durInChunk <= 0.002) {
        scheduledThroughT = Math.max(scheduledThroughT, chunk.endT);
        continue;
      }
      const startTimelineT = chunk.startT + offsetInChunk;
      const when = Math.max(nowCtx, anchorCtxT + (startTimelineT - anchorT) / rate);

      const src = ctx.createBufferSource();
      src.buffer = chunk.buffer;
      src.playbackRate.value = rate;
      const g = ctx.createGain();
      const db = clips[chunk.clipIdx]?.gain || 0;
      g.gain.value = clamp(10 ** (db / 20), 0, 4);
      src.connect(g);
      g.connect(playGain);

      const rec = { src, gain: g, clipIdx: chunk.clipIdx, startT: startTimelineT, endT: chunk.endT };
      scheduled.add(rec);
      src.onended = () => {
        if (myAudioGen === audioGeneration) scheduled.delete(rec);
        try { src.disconnect(); g.disconnect(); } catch {}
      };
      src.start(when, offsetInChunk, durInChunk);
      scheduledThroughT = Math.max(scheduledThroughT, chunk.endT);
    }
  }

  function beginAudioClock(now) {
    const ctx = ac;
    anchorT = T;
    anchorPerfT = now;
    anchorCtxT = ctx ? ctx.currentTime : 0;
    smoothCtxT = anchorCtxT;
    lastWallClock = now;
    lastCtxClock = anchorCtxT;
    scheduledThroughT = T;
    if (ctx && playGain && rate > 0 && rate <= 4) {
      const cNow = ctx.currentTime;
      playGain.gain.cancelScheduledValues(cNow);
      playGain.gain.setValueAtTime(0, cNow);
      playGain.gain.linearRampToValueAtTime(1, cNow + PLAY_FADE_S);
      scheduleAudio();
      sounds?.start({ ctx, out: playGain, T: anchorT, ctxT: anchorCtxT, rate });
    }
  }

  function hasBufferedAt(t) {
    return vBuf.length > 0 && vBuf[0].outT <= t + 0.06 && vBuf[vBuf.length - 1].outT >= t - 0.02;
  }

  function hasAudioAt(t) {
    return aBuf.some((c) => c.startT <= t + 0.05 && c.endT > t + 0.02);
  }

  function presentBest(now) {
    if (!vBuf.length) return false;
    // Pick latest decoded frame whose presentation time is within half a 120 Hz vsync ahead of T.
    const lead = playing ? 0.004 * Math.max(1, rate) : 0.5 / fps;
    let bestIdx = -1;
    for (let i = 0; i < vBuf.length; i++) {
      if (vBuf[i].outT <= T + lead) bestIdx = i;
      else break;
    }
    if (bestIdx < 0) {
      // Never draw a future frame early during playback; only use vBuf[0] when paused or for the initial frame.
      if (playing && lastDrawnOutT >= 0) return false;
      bestIdx = 0;
    }
    const best = vBuf[bestIdx];
    let changed = false;
    if (best.outT !== lastDrawnOutT || best.clipIdx !== lastDrawnClip) {
      drawEntry(best, now);
      changed = true;
    }
    // Release frames more than VIDEO_KEEP_BEHIND behind the presented frame.
    const trim = bestIdx - VIDEO_KEEP_BEHIND;
    if (trim > 0) {
      const dropped = vBuf.splice(0, trim);
      for (const d of dropped) d.frame.close();
    }
    return changed;
  }

  // ---------- public interface ----------

  async function setTimeline(lay, urlForSrc, timelineFps = 30) {
    fps = timelineFps || 30;
    duration = lay?.duration || 0;
    const nextClips = (lay?.clips || []).map((c) => ({
      start: c.start,
      end: c.end,
      in: c.in,
      out: c.out,
      dur: c.end - c.start,
      url: urlForSrc(c.src),
      gain: c.gain || 0,
    }));
    const nextKey = nextClips.map((c) => `${c.url}@${c.in}:${c.out}`).join('|');

    // Gain-only change: update live GainNodes without touching decoded buffers.
    if (ready && nextKey === topoKey && clips.length === nextClips.length) {
      clips = nextClips;
      for (const s of scheduled) {
        const db = clips[s.clipIdx]?.gain || 0;
        if (ac) s.gain.gain.setTargetAtTime(clamp(10 ** (db / 20), 0, 4), ac.currentTime, 0.01);
      }
      return ready;
    }

    const generation = ++timelineGeneration;
    topoKey = nextKey;
    clips = nextClips;
    T = clamp(T, 0, Math.max(0, duration - 0.001));
    ready = false;
    if (!clips.length || clips.some((c) => !c.url)) return false;

    try {
      const uniqueUrls = [...new Set(clips.map((c) => c.url))];
      await Promise.all(uniqueUrls.map(openSource));
      // Bail out if another setTimeline superseded us while loading.
      if (generation !== timelineGeneration) return ready;
      if (uniqueUrls.some((u) => !loaded.get(u)?.video)) {
        broken = true;
        return false;
      }
      broken = false;
      ready = true;
      if (playing) {
        stopScheduledAudio(true);
        startVideoFrom(T);
        startAudioFrom(T);
        beginAudioClock(performance.now());
      } else {
        startVideoFrom(T);
        startAudioFrom(T);
      }
      return true;
    } catch (e) {
      if (generation !== timelineGeneration) return ready;
      diag(`WebCodecs init failed: ${e?.message || e}`);
      broken = true;
      ready = false;
      return false;
    }
  }

  function seek(t) {
    T = clamp(t, 0, Math.max(0, duration - 0.001));
    if (!ready) return;
    if (seeking) { pendingSeekT = T; return; }
    seeking = true;
    try {
      const inVideo = hasBufferedAt(T);
      const inAudio = hasAudioAt(T);
      if (playing) {
        stopScheduledAudio(true);
        if (!inVideo) startVideoFrom(T);
        else presentBest(performance.now());
        if (!inAudio) startAudioFrom(T);
        const now = performance.now();
        const audioReady = rate > 4 || inAudio;
        if (inVideo && audioReady && ac && ac.state === 'running') {
          awaitingPrime = false;
          beginAudioClock(now);
        } else {
          awaitingPrime = true;
          awaitingPrimeAt = now;
          anchorT = T;
          anchorPerfT = now;
        }
      } else {
        if (inVideo) {
          wantDrawFirst = false;
          presentBest(performance.now());
          pumpVideo();
        } else {
          startVideoFrom(T);
        }
        if (!inAudio) startAudioFrom(T);
        else pumpAudio();
      }
    } finally {
      seeking = false;
      if (pendingSeekT != null) {
        const next = pendingSeekT;
        pendingSeekT = null;
        if (Math.abs(next - T) > 1e-4) seek(next);
      }
    }
  }

  function play(r = 1) {
    if (!ready || !clips.length) return;
    const now = performance.now();
    if (playing && rate === r) return;
    if (r < 0) closeOutput();
    const ctx = r > 0 ? ensureAudio() : null;
    stalledSince = 0;
    recoveryTried = false;
    stopScheduledAudio(true);
    rate = r;
    playing = true;
    revLastT = -1;

    if (r < 0) {
      anchorT = T;
      anchorPerfT = now;
      awaitingPrime = false;
      return;
    }

    // If buffers aren't primed at T yet (e.g. seek(t); play() on the same tick), start decoding now and wait
    // briefly (<= 80 ms) for the first frame + audio chunk before releasing the master clock.
    if (!hasBufferedAt(T)) startVideoFrom(T);
    if (!hasAudioAt(T)) startAudioFrom(T);
    const audioReady = r > 4 || hasAudioAt(T);
    if (hasBufferedAt(T) && audioReady && ctx && ctx.state === 'running') {
      awaitingPrime = false;
      beginAudioClock(now);
      presentBest(now);
    } else {
      awaitingPrime = true;
      awaitingPrimeAt = now;
      anchorT = T;
      anchorPerfT = now;
    }
    pumpVideo();
    pumpAudio();
  }

  function pause() {
    if (!playing) return;
    // Capture exact T at the moment of pause before stopping audio.
    if (rate > 0 && !awaitingPrime && ac && ac.state === 'running') {
      T = clamp(anchorT + (ac.currentTime - anchorCtxT) * rate, 0, Math.max(0, duration - 0.001));
    }
    playing = false;
    awaitingPrime = false;
    rate = 1;
    stopScheduledAudio(false);
    clearTimeout(routeTimer);
    idleTimer = setTimeout(() => { if (!playing) closeOutput(); }, 2000);
    // Keep vBuf and aBuf hot around T so the next Space starts on the very next frame!
    if (ready) {
      if (!hasBufferedAt(T)) startVideoFrom(T);
      else {
        presentBest(performance.now());
        pumpVideo();
      }
      if (!hasAudioAt(T)) startAudioFrom(T);
      else pumpAudio();
    }
  }

  function step(now) {
    if (!playing || !ready) return { T, clipIdx: clipIndexAt(T), ended: false, frameChanged: false };

    if (rate < 0) {
      T = anchorT + ((now - anchorPerfT) / 1000) * rate;
      if (T <= 0.001) {
        T = 0;
        pause();
        return { T, clipIdx: 0, ended: true, frameChanged: false };
      }
      decodeReverseFrame(T);
      return { T, clipIdx: clipIndexAt(T), ended: false, frameChanged: false };
    }

    // A disconnected device can leave WebKit reporting a running but frozen clock.
    // Retry once per interruption. Hold the picture until the new clock is ready.
    if (!ac || ac.state !== 'running' || (!awaitingPrime && ac.currentTime === lastCtxClock)) {
      stalledSince ||= now;
      if (now - stalledSince > 1200) {
        if (!recoveryTried) {
          recoveryTried = true;
          restartOutput('interrupted or stalled clock');
        } else {
          diag('audio unavailable after retry');
          awaitingPrime = true;
          pause();
          return { T, clipIdx: clipIndexAt(T), ended: true, audioError: true, frameChanged: false };
        }
      }
      if (awaitingPrime || ac?.state !== 'running') {
        if (!awaitingPrime) {
          stopScheduledAudio(true);
          awaitingPrimeAt = now;
        }
        awaitingPrime = true;
        return { T, clipIdx: clipIndexAt(T), ended: false, frameChanged: false };
      }
    } else if (!awaitingPrime) {
      stalledSince = 0;
      recoveryTried = false;
    }

    if (awaitingPrime) {
      const ctxRunning = ac && ac.state === 'running';
      const audioOk = rate > 4 || hasAudioAt(T);
      const videoOk = hasBufferedAt(T);
      if ((videoOk && audioOk && ctxRunning) || now - awaitingPrimeAt > 450) {
        awaitingPrime = false;
        beginAudioClock(now);
      } else {
        pumpVideo();
        pumpAudio();
        return { T, clipIdx: clipIndexAt(T), ended: false, frameChanged: false };
      }
    }

    // If buffers run completely dry mid-playback while decoders are actively fetching from remote cache,
    // pause the master clock briefly instead of advancing silently over a frozen frame.
    if (rate > 0 && T < duration - 0.15 && !hasBufferedAt(T) && (rate > 4 || !hasAudioAt(T)) && (vPumping || aPumping)) {
      stopScheduledAudio(true);
      awaitingPrime = true;
      awaitingPrimeAt = now;
      anchorT = T;
      anchorPerfT = now;
      pumpVideo();
      pumpAudio();
      return { T, clipIdx: clipIndexAt(T), ended: false, frameChanged: false };
    }

    if (ac && ac.state === 'running') {
      const ctxNow = ac.currentTime;
      const dWall = lastWallClock > 0 ? Math.min(0.1, Math.max(0, (now - lastWallClock) / 1000)) : 0;
      const dCtx = lastWallClock > 0 ? (ctxNow - lastCtxClock) * 1000 : 0;
      if (lastWallClock > 0 && dWall > 0.004) {
        const drift = Math.abs(dCtx - dWall * 1000);
        if (drift > maxClockDriftMs) maxClockDriftMs = drift;
        if (dWall > 0.05 && dCtx < 1) clockStalls++;
      }
      lastWallClock = now;
      lastCtxClock = ctxNow;
      // Advance smoothly on the display link and phase-lock gently to AudioContext.currentTime so CoreAudio's
      // discrete I/O buffer steps never cause video cadence jitter while staying locked to speaker time.
      smoothCtxT += dWall;
      const err = ctxNow - smoothCtxT;
      if (Math.abs(err) > 0.05) smoothCtxT = ctxNow;
      else smoothCtxT += err * 0.04;
      T = anchorT + (smoothCtxT - anchorCtxT) * rate;
    } else {
      T = anchorT + ((now - anchorPerfT) / 1000) * rate;
    }

    if (T >= duration - 0.5 / fps) {
      T = Math.max(0, duration - 0.001);
      pause();
      return { T, clipIdx: Math.max(0, clips.length - 1), ended: true, frameChanged: false };
    }

    const frameChanged = presentBest(now);
    pumpVideo();
    pumpAudio();
    scheduleAudio();
    return { T, clipIdx: clipIndexAt(T), ended: false, frameChanged };
  }

  function release() {
    timelineGeneration++;
    broken = false;
    playing = false;
    awaitingPrime = false;
    ready = false;
    topoKey = '';
    clips = [];
    vGen++;
    aGen++;
    stopScheduledAudio(true);
    clearVideoBuffer();
    resetVideoDecoders();
    clearAudioBuffer();
    for (const src of loaded.values()) src.clearCache();
    loaded.clear();
    sources.clear();
    closeOutput();
  }

  return {
    get ready() { return ready; },
    get broken() { return broken; },
    get playing() { return playing; },
    get T() { return T; },
    get width() { return canvasW; },
    get height() { return canvasH; },
    setTimeline,
    seek,
    play,
    pause,
    step,
    release,
    outputChanged,
    frameSource: () => canvas,
    onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn); },
    audioStats() {
      const aSec = aBuf.length ? Math.max(0, aBuf[aBuf.length - 1].endT - T) : 0;
      return {
        state: ac?.state || 'none',
        currentTime: ac ? +ac.currentTime.toFixed(3) : 0,
        clockStalls,
        maxClockDriftMs: +maxClockDriftMs.toFixed(2),
        scheduledNodes: scheduled.size,
        vBufLen: vBuf.length,
        aBufSec: +aSec.toFixed(2),
      };
    },
  };
}
