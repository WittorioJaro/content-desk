// Same-page benchmark for both builds (Electron and Rust). Runs inside the real window against the real
// app code (window.__desk), so the numbers include IPC, the main-process work and the page's own updates.
//
// 1. Typing: 300 edits to the open piece, one at a time, each awaited the way app.js awaits them.
// 2. Animation: frame intervals while the streak celebration (canvas embers + CSS) plays.
// 3. Panels: time to open "Your writing" with every piece rendered.
// 4. Launch: process start to first contentful paint (the host substitutes the start time).
(async () => {
  const d = window.__desk;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stats = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return { n: s.length, mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(3), p50: +q(0.5).toFixed(3), p95: +q(0.95).toFixed(3), max: +s[s.length - 1].toFixed(3) };
  };
  const report = (obj) => {
    const json = JSON.stringify(obj);
    if (window.__TAURI__) window.__TAURI__.core.invoke('harness_report', { json });
    else console.log('BENCH:' + json);
  };
  try {
    const id = d.currentId;
    const st = d.snap.state;
    let text = st.articles.find((a) => a.id === id).body;
    const lat = [];
    for (let i = 0; i < 300; i++) {
      text += (i % 12 === 11 ? '\n\n' : ' ') + 'word' + i;
      const t0 = performance.now();
      await d.op('setBody', id, text);
      lat.push(performance.now() - t0);
    }
    await sleep(800);

    const frames = [];
    let last = performance.now(), running = true;
    const loop = (t) => { frames.push(t - last); last = t; if (running) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    d.celebrate(7);
    await sleep(4600);
    running = false;
    frames.shift();
    await sleep(1500);

    const t0 = performance.now();
    document.querySelector('#btn-articles').click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const libraryMs = performance.now() - t0;
    d.closeAll();

    const T0 = Number('__WD_T0__');
    const fcp = performance.getEntriesByType('paint').find((e) => e.name === 'first-contentful-paint');
    report({
      firstPaintMs: T0 > 0 && fcp ? Math.round(performance.timeOrigin + fcp.startTime - T0) : null,
      pieces: st.articles.length,
      stateKB: Math.round(JSON.stringify(st).length / 1024),
      typing: stats(lat),
      frames: { ...stats(frames), over20ms: frames.filter((f) => f > 20).length, over33ms: frames.filter((f) => f > 33.4).length },
      libraryMs: +libraryMs.toFixed(1),
    });
  } catch (e) {
    report({ error: String(e && e.stack || e) });
  }
})();
