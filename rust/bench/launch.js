// Launch timing (both builds): navigation start and first contentful paint, relative to process spawn (__WD_T0__).
(async () => {
  await new Promise((r) => setTimeout(r, 300));
  const T0 = Number('__WD_T0__');
  const fcp = performance.getEntriesByType('paint').find((e) => e.name === 'first-contentful-paint');
  const json = JSON.stringify({ navStartMs: Math.round(performance.timeOrigin - T0), firstPaintMs: fcp ? Math.round(performance.timeOrigin + fcp.startTime - T0) : null });
  if (window.__TAURI__) window.__TAURI__.core.invoke('harness_report', { json }); else console.log('BENCH:' + json);
})();
