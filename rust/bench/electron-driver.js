// Runs the Electron build the way bench/run.sh runs the Rust one: same window size and place, then either
// the page benchmark (WD_BENCH=<out.json>) or nothing (stays open for memory/CPU measurements).
//   WRITING_DESK_HOME=<home> WD_BENCH=<out> electron rust/bench/electron-driver.js
'use strict';
const fs = require('node:fs');
const path = require('node:path');
process.env.WD_E2E = '1'; // no single-instance lock or dialogs (window shown below)
const { app } = require('electron');
const { whenReady } = require(path.join(__dirname, '../../app/src/main.js'));
whenReady.then(async ({ win }) => {
  win.setSize(1280, 820);
  win.setPosition(120, 120);
  win.show();
  const out = process.env.WD_BENCH;
  if (!out) return;
  await new Promise((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', r) : r()));
  win.webContents.on('console-message', (e) => {
    const m = e.message || '';
    if (m.startsWith('BENCH:')) { fs.writeFileSync(out, m.slice(6)); app.quit(); }
  });
  await new Promise((r) => setTimeout(r, 2500));
  const js = fs.readFileSync(process.env.WD_BENCH_JS || path.join(__dirname, 'bench.js'), 'utf8').replaceAll('__WD_T0__', process.env.WD_T0 || '');
  win.webContents.executeJavaScript(js);
});
