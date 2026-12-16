// Real-WKWebView Edit-step playback benchmark (run via WD_PLAYBACK=<out.json>).
// Measures video frame cadence (rVFC or custom engine frames), cut vs mid-clip freezes,
// stop/play latency, seek-then-play latency, rAF jank, playhead jumps, and <video> stalls.
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = (obj) => {
    const json = JSON.stringify(obj, null, 2);
    if (window.__TAURI__) window.__TAURI__.core.invoke('harness_report', { json });
    else console.log('PLAYBACK:' + json);
  };
  const stats = (xs) => {
    if (!xs.length) return { n: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    const s = [...xs].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return {
      n: s.length,
      mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2),
      p50: +q(0.5).toFixed(2),
      p95: +q(0.95).toFixed(2),
      p99: +q(0.99).toFixed(2),
      max: +s[s.length - 1].toFixed(2),
    };
  };

  try {
    // Wait for the app to finish booting.
    for (let i = 0; i < 100 && !window.__desk?.editStep; i++) await sleep(50);
    const d = window.__desk;
    if (!d?.editStep) throw new Error('window.__desk.editStep not available');

    const capabilities = {
      rvfc: typeof HTMLVideoElement !== 'undefined' && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function',
      videoDecoder: typeof VideoDecoder === 'function',
      audioDecoder: typeof AudioDecoder === 'function',
      audioContext: typeof AudioContext === 'function' || typeof webkitAudioContext === 'function',
      mediaSource: typeof MediaSource === 'function',
      managedMediaSource: typeof ManagedMediaSource === 'function',
      offscreenCanvas: typeof OffscreenCanvas === 'function',
      dpr: window.devicePixelRatio || 1,
    };

    // Open the Edit step on the fixture project.
    const pieceId = d.snap?.state?.articles?.[0]?.id || d.currentId;
    if (pieceId && d.switchTo) d.switchTo(pieceId);
    await d.setStep('edit');

    const tEnter = performance.now();
    for (let i = 0; i < 200; i++) {
      if (d.editStep.state.view === 'editor' && d.editStep.state.lay?.clips?.length) break;
      await sleep(50);
    }
    const ed = d.editStep;
    if (ed.state.view !== 'editor') throw new Error(`edit view is ${ed.state.view}, expected editor`);

    // Wait for flat preview file (or custom engine) to be ready (up to 15 s).
    const videos = () => [...document.querySelectorAll('#edit-view .ev-aroll video')];
    const activeVideo = () => document.querySelector('#edit-view .ev-aroll video.on') || videos()[0];
    const isFlatLoaded = () => {
      if (ed.state.engine === 'webcodecs') return !!ed.state.engineReady;
      return videos().some((v) => (v.dataset.src || v.src || '').includes('/flat/flat-') && v.readyState >= 2);
    };
    for (let i = 0; i < 300; i++) {
      if (isFlatLoaded()) break;
      await sleep(50);
    }
    const readyMs = Math.round(performance.now() - tEnter);
    await sleep(400);

    const lay = ed.state.lay;
    const fps = ed.state.edit?.fps || 30;
    const frameMs = 1000 / fps;
    const cuts = lay.clips.slice(1).map((c) => c.start);
    const nearCut = (t) => cuts.some((c) => Math.abs(t - c) <= 0.18);

    // Track <video> waiting/stalled events across the run.
    const videoEvents = [];
    const waitStart = new WeakMap();
    for (const v of videos()) {
      v.addEventListener('waiting', () => {
        waitStart.set(v, performance.now());
        videoEvents.push({ type: 'waiting', at: performance.now(), T: +ed.state.T.toFixed(3), ct: +v.currentTime.toFixed(3), rs: v.readyState });
      });
      v.addEventListener('playing', () => {
        const w = waitStart.get(v);
        if (w) {
          videoEvents.push({ type: 'waitOver', durMs: +(performance.now() - w).toFixed(1), T: +ed.state.T.toFixed(3) });
          waitStart.delete(v);
        }
      });
      v.addEventListener('stalled', () => {
        videoEvents.push({ type: 'stalled', at: performance.now(), T: +ed.state.T.toFixed(3) });
      });
    }

    // Unified frame/rAF/playhead collector for a single playback window.
    function startCapture(label) {
      let active = true;
      const frameGaps = [];       // wall ms between consecutive presented video frames
      const freezes = [];         // { label, atT, cut, gapMs, mediaDeltaMs, kind }
      const rafGaps = [];         // wall ms between consecutive rAFs
      const playheadJumps = [];   // { atT, prevT, dT, wallMs }
      let prevFrameNow = 0;
      let prevMediaT = null;
      let firstFrameAt = 0;
      let firstAdvancingFrameAt = 0;
      let startMediaT = null;
      let framesCount = 0;
      let duplicateMediaFrames = 0;
      const tStart = performance.now();

      // Snapshot starting media time so play-latency detects actual advancement.
      const v0 = activeVideo();
      if (ed.state.engine === 'webcodecs') {
        startMediaT = ed.state.T;
      } else if (v0) {
        startMediaT = v0.currentTime;
      }

      const onPresent = (now, mediaT, kind = 'video') => {
        if (!active) return;
        framesCount++;
        if (!firstFrameAt) firstFrameAt = now;
        if (!firstAdvancingFrameAt) {
          if (startMediaT == null || Math.abs(mediaT - startMediaT) > 0.002 || framesCount >= 2) {
            firstAdvancingFrameAt = now;
          }
        }
        if (prevFrameNow > 0) {
          const gap = now - prevFrameNow;
          const dm = prevMediaT != null ? (mediaT - prevMediaT) * 1000 : null;
          frameGaps.push(gap);
          if (dm != null && Math.abs(dm) < 1) duplicateMediaFrames++;
          if (gap > 50) {
            const atT = ed.state.T;
            freezes.push({
              label,
              atT: +atT.toFixed(3),
              cut: nearCut(atT),
              gapMs: +gap.toFixed(1),
              mediaDeltaMs: dm != null ? +dm.toFixed(1) : null,
              kind,
            });
          }
        }
        prevFrameNow = now;
        prevMediaT = mediaT;
      };

      // Subscribe to custom engine frame hook if present, else rVFC on active video(s).
      let unsubEngine = null;
      if (typeof ed.onFrame === 'function' && ed.state.engine === 'webcodecs') {
        unsubEngine = ed.onFrame((now, mediaT) => onPresent(now, mediaT, 'canvas'));
      } else if (capabilities.rvfc) {
        for (const v of videos()) {
          const hook = (now, meta) => {
            if (!active) return;
            if (v.classList.contains('on')) onPresent(now, meta.mediaTime, 'rvfc');
            v.requestVideoFrameCallback(hook);
          };
          v.requestVideoFrameCallback(hook);
        }
      }

      // rAF & playhead sampler
      let prevRaf = 0;
      let prevT = null;
      let stallTStart = 0;
      let playheadStalls = 0;
      let maxPlayheadStallMs = 0;
      const rafLoop = (now) => {
        if (!active) return;
        if (prevRaf > 0) rafGaps.push(now - prevRaf);
        const curT = ed.state.T;
        if (prevT != null && firstAdvancingFrameAt > 0 && ed.state.playing) {
          const dT = curT - prevT;
          const dtWall = now - prevRaf;
          if (dT < -0.015 || dT > Math.max(0.08, (dtWall / 1000) * 3)) {
            playheadJumps.push({ atT: +curT.toFixed(3), prevT: +prevT.toFixed(3), dT: +dT.toFixed(4), wallMs: +dtWall.toFixed(1) });
          }
          if (Math.abs(dT) < 1e-5) {
            if (!stallTStart) stallTStart = prevRaf;
            const sd = now - stallTStart;
            if (sd > maxPlayheadStallMs) maxPlayheadStallMs = sd;
          } else {
            if (stallTStart && now - stallTStart > 50) playheadStalls++;
            stallTStart = 0;
          }
        }
        prevRaf = now;
        prevT = curT;
        requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);

      return {
        stop() {
          active = false;
          if (unsubEngine) unsubEngine();
          if (stallTStart && performance.now() - stallTStart > 50) playheadStalls++;
          const audioStats = typeof ed.audioStats === 'function' ? ed.audioStats() : null;
          return {
            label,
            framesCount,
            duplicateMediaFrames,
            firstFrameMs: firstFrameAt ? +(firstFrameAt - tStart).toFixed(1) : null,
            playLatencyMs: firstAdvancingFrameAt ? +(firstAdvancingFrameAt - tStart).toFixed(1) : null,
            frameGaps: stats(frameGaps),
            over36ms: frameGaps.filter((g) => g > 36).length,
            over50ms: frameGaps.filter((g) => g > 50).length,
            over100ms: frameGaps.filter((g) => g > 100).length,
            freezes,
            cutFreezes: freezes.filter((f) => f.cut).length,
            midClipFreezes: freezes.filter((f) => !f.cut).length,
            raf: { ...stats(rafGaps), over20ms: rafGaps.filter((g) => g > 20).length, over33ms: rafGaps.filter((g) => g > 33.4).length, over50ms: rafGaps.filter((g) => g > 50).length },
            playheadJumps,
            playheadStalls,
            maxPlayheadStallMs: +maxPlayheadStallMs.toFixed(1),
            audioStats,
          };
        },
      };
    }

    // ---- Phase 1: Continuous playback 0 -> ~27 s (5 cuts + 16 s mid-clip + 8 MB boundary) ----
    ed.pause();
    ed.seek(0);
    await sleep(300);
    const cap1 = startCapture('continuous-0-27s');
    ed.play();
    await sleep(27000);
    ed.pause();
    const phase1 = cap1.stop();

    // ---- Phase 2: Continuous playback 63 -> ~84 s (7 cuts including A3->A4 take switch) ----
    ed.seek(63);
    await sleep(350);
    const cap2 = startCapture('continuous-63-84s');
    ed.play();
    await sleep(21000);
    ed.pause();
    const phase2 = cap2.stop();

    // ---- Phase 3: 20 Stop/Play toggles (Space) ----
    const toggleLatencies = [];
    const toggleFreezes = [];
    const pauseDurs = [250, 400, 150, 600, 300, 500, 200, 450, 350, 550, 180, 420, 280, 620, 240, 480, 320, 520, 210, 380];
    const playDurs =  [700, 850, 650, 900, 750, 800, 700, 950, 650, 850, 750, 800, 700, 900, 650, 850, 750, 800, 700, 800];
    ed.seek(10);
    await sleep(300);
    for (let i = 0; i < 20; i++) {
      await sleep(pauseDurs[i]);
      const cap = startCapture(`toggle-${i}`);
      ed.key(' ');
      await sleep(playDurs[i]);
      ed.key(' ');
      const res = cap.stop();
      if (res.playLatencyMs != null) toggleLatencies.push(res.playLatencyMs);
      toggleFreezes.push(...res.freezes);
    }

    // ---- Phase 4: 10 Seeks across the timeline, then Play ----
    const seekTargets = [5.0, 52.3, 12.7, 91.4, 31.0, 77.2, 2.1, 101.5, 44.8, 19.5];
    const seekLatencies = [];
    const seekFreezes = [];
    for (let i = 0; i < seekTargets.length; i++) {
      ed.pause();
      ed.seek(seekTargets[i]);
      await sleep(250);
      const cap = startCapture(`seek-${i}@${seekTargets[i]}`);
      ed.key(' ');
      await sleep(950);
      ed.key(' ');
      const res = cap.stop();
      if (res.playLatencyMs != null) seekLatencies.push(res.playLatencyMs);
      seekFreezes.push(...res.freezes);
    }

    // Aggregate summary
    const allContFreezes = [...phase1.freezes, ...phase2.freezes];
    const allFreezes = [...allContFreezes, ...toggleFreezes, ...seekFreezes];
    const longestFreezeMs = allFreezes.reduce((m, f) => Math.max(m, f.gapMs), 0);

    report({
      capabilities,
      engine: ed.state.engine || (isFlatLoaded() ? 'video-flat' : 'video-ab'),
      flatLoaded: isFlatLoaded(),
      activeSrc: activeVideo()?.dataset?.src?.split('/').pop() || null,
      readyMs,
      fps: +fps.toFixed(3),
      frameMs: +frameMs.toFixed(2),
      duration: +lay.duration.toFixed(2),
      clips: lay.clips.length,
      summary: {
        continuousFreezesOver50ms: allContFreezes.length,
        continuousCutFreezes: allContFreezes.filter((f) => f.cut).length,
        continuousMidClipFreezes: allContFreezes.filter((f) => !f.cut).length,
        totalFreezesOver50ms: allFreezes.length,
        longestFreezeMs: +longestFreezeMs.toFixed(1),
        togglePlayLatency: stats(toggleLatencies),
        seekPlayLatency: stats(seekLatencies),
        waitingEvents: videoEvents.filter((e) => e.type === 'waiting').length,
        stalledEvents: videoEvents.filter((e) => e.type === 'stalled').length,
      },
      phase1,
      phase2,
      toggles: { latencies: toggleLatencies, stats: stats(toggleLatencies), freezes: toggleFreezes },
      seeks: { targets: seekTargets, latencies: seekLatencies, stats: stats(seekLatencies), freezes: seekFreezes },
      videoEvents,
    });
  } catch (e) {
    report({ error: String((e && e.stack) || e) });
  }
})();
