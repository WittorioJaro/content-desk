// Runs in the signed app's WKWebView with a disposable project. Only the UI can start/stop.
(async () => {
  const d = window.__desk, rec = window.desk.rec;
  const [duration, mode] = '__WD_T0__'.split(':');
  const seconds = Number(duration);
  let faceAt = -Infinity, focusAt = -Infinity;
  if (mode === 'speaker') rec.onEvent(e => {
    if (e.t !== 'subjects') return;
    const faces = e.s.filter(x => x.kind === 'face');
    if (faces.length) faceAt = performance.now();
    if (faces.some(x => ['strong', 'weak'].includes(x.focus))) focusAt = performance.now();
  });
  const $ = s => document.querySelector(s);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const emit = (obj, snapshot, progress = true) => window.__TAURI__.core.invoke('harness_report',
    { json: JSON.stringify({ at: Date.now(), ...obj }), progress, snapshot });
  const result = { seconds, mode, errors: [] };
  let s, transcript, original, started = false, drawing = false, paints = 0, last = 0, worst = 0;
  const fail = msg => { if (!result.errors.includes(msg)) result.errors.push(msg); };
  const sample = async () => {
    ({state: s, transcript} = await rec.snapshot());
    return s?.phone;
  };
  const until = async (test, timeout, reason) => {
    const end = Date.now() + timeout;
    do {
      if (test(await sample())) return;
      await wait(250);
    } while (Date.now() < end);
    throw Error(reason);
  };
  const info = phase => ({ phase, paints, worst,
    face: performance.now() - faceAt < 1000, faceFocus: performance.now() - focusAt < 1000,
    pause: $('.rv-live-label')?.textContent, lastSpeech: transcript?.segments?.at(-1)?.end,
    tc: $('#rv-rec-tc').textContent,
    transport: s?.phone?.previewTransport, pressure: s?.phone?.cameraPressure,
    thermal: s?.phone?.thermal, elapsed: s?.phone?.recordingSeconds, drops: s?.phone?.previewDrops,
    audio: s?.audio?.levels, mic: s?.audio?.recording, noSignal: s?.audio?.noSignal,
    status: s?.takes[0]?.status, copied: s?.link?.download?.received, notice: $('#rv-alert-text').textContent,
    errors: result.errors });
  const change = value => rec.send({ c: 'setting', key: 'deleteFromPhone', value });
  try {
    const id = 'P0000000-0000-4000-8000-000000000001';
    if (!d.snap.state.articles.some(a => a.id === id && a.title === 'USB Monitor Test')) throw Error('Wrong project');
    const ctx = $('#rv-canvas').getContext('2d'), draw = ctx.drawImage.bind(ctx);
    ctx.drawImage = (...args) => {
      draw(...args);
      const now = performance.now();
      if (drawing) worst = Math.max(worst, now - last);
      last = now;
      paints++;
    };
    await d.switchTo(id);
    $('#steps [data-step="record"]').click();
    await until(p => p?.sessionRunning && paints >= 10 && !$('#rv-rec').disabled, 60000, 'Camera did not become ready');
    await wait(1800);
    let p = await sample();
    await emit({ ...info('ready'), format: p.activeFormat, device: $('#rv-meter-name')?.textContent,
      free: p.freeBytes, setup: s.settings.transcribe, audio: s.audio.format }, 0);
    if (!seconds) { await wait(4000); return; }
    if (mode === 'speaker') {
      if (!$('#rv-meter-name').textContent.startsWith('DJI')) throw Error('Select the DJI microphone');
      await until(() => performance.now() - faceAt < 1000, 15000, 'No face detected on the monitor. Check framing and clip.');
    }
    p = await sample();
    if (s.busy || p.isRecording || s.takes.length || d.currentId !== id ||
        !p.settings.cinematic || p.settings.fps !== 30 || !p.activeFormat.includes('3840') ||
        !s.audio.running || s.audio.noSignal || !s.settings.transcribe || p.freeBytes < 18e9 ||
        p.previewTransport !== 'NV12' || !['nominal','fair'].includes(p.thermal)) throw Error('Preflight failed');
    $('#rv-tabs [data-tab="transcript"]').click();
    original = s.settings.deleteFromPhone;
    await change(false);
    await until(() => !s.settings.deleteFromPhone, 5000, 'Could not retain original');
    $('#rv-rec').click();
    started = true;
    await until(p => p?.isRecording && s.recording && $('#rv-rec').getAttribute('aria-label') === 'Stop', 15000, 'Start failed');
    const t0 = Date.now(), base = paints;
    last = performance.now();
    drawing = true;
    let next = 0, marked = false;
    while (true) {
      await wait(250);
      const p = await sample();
      if (p?.isRecording && p.recordingSeconds >= seconds + 1 && Date.now() - t0 >= seconds * 1000) break;
      if (Date.now() - t0 > (seconds + 20) * 1000 || s?.takes[0]?.status === 'failed') throw Error('Recording clock failed');
      if (!p?.isRecording || p.previewPaused || p.previewTransport !== 'NV12' ||
          $('#record-view').classList.contains('no-frame') || $('#rv-recbadge').hidden) fail('Live USB preview unavailable');
      if (!s?.audio?.recording || s.audio.noSignal) fail('Missing external audio');
      if (!marked && p?.recordingSeconds > 12) { $('#rv-mark').click(); marked = true; }
      if (Date.now() - t0 >= next) {
        const n = Math.round(next / 1000);
        const row = info('recording');
        const pause = Number(row.pause?.match(/pause ([0-9.]+)/)?.[1]);
        if (row.lastSpeech && pause > row.elapsed - row.lastSpeech + 2) fail('Pause timer includes recognized speech');
        await emit(row, n % 300 === 0 ? 1 + n / 300 : n === 40 ? 6 : undefined);
        next += 10000;
      }
    }
    drawing = false;
    result.paints = paints - base;
    result.maxGapMs = Math.max(worst, performance.now() - last);
    if (result.maxGapMs > 2000 || result.paints < seconds * 2) fail('Preview stalled or too slow');
    $('#rv-rec').click();
    started = false;
    $('#rv-tabs [data-tab="takes"]').click();
    await emit(info('stopped'), 10);
    for (let n = 0; n < 3600; n++) {
      await wait(1000);
      await sample();
      if (n % 15 === 0) await emit(info('processing'));
      const take = s?.takes[0];
      if (take?.status === 'failed') throw Error(take.failure || 'Processing failed');
      if (take?.status === 'done') {
        result.take = take;
        await wait(1200);
        await emit(info('done'), 11);
        await wait(2500);
        return;
      }
    }
    throw Error('Processing timeout');
  } catch (e) {
    fail(String(e));
    await emit({ ...info('error'), message: String(e), installer: s?.installer?.phase }, 99);
    await wait(2000);
  } finally {
    if (started && $('#rv-rec').getAttribute('aria-label') === 'Stop') $('#rv-rec').click();
    if (original !== undefined) {
      await change(original);
      await until(() => s?.settings.deleteFromPhone === original, 5000, 'Restore settings');
    }
    if (!s?.busy && !s?.phone?.isRecording) {
      $('#steps [data-step="write"]').click();
      await wait(800);
    }
    await emit(result, undefined, false);
  }
})();
