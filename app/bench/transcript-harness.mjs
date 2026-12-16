#!/usr/bin/env node
// Builds a self-contained page that replays a live take into the Record step's transcript panel (the real
// record.js and CSS, a stand-in engine) and measures how calm it is: how far rows jump between frames, how
// often rows are torn down, whether the last line blinks, how often the "speaking" light flips.
//
//   node app/bench/transcript-harness.mjs out.html            # the working tree
//   node app/bench/transcript-harness.mjs out.html --rev HEAD # record.js/record.css as committed (a baseline)
//
// Open the page (or html_preview it); the results table appears when the replay ends (about 9 s), and
// `window.__result` holds them for scripts.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = process.argv[2];
const revAt = process.argv.indexOf('--rev');
const rev = revAt > 0 ? process.argv[revAt + 1] : null;
if (!out) { console.error('usage: transcript-harness.mjs out.html [--rev <git rev>]'); process.exit(2); }

const read = (rel) => rev
  ? execFileSync('git', ['show', `${rev}:${rel}`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 })
  : readFileSync(join(root, rel), 'utf8');
const ui = 'app/ui/renderer';
const index = read(`${ui}/index.html`);
const section = index.slice(index.indexOf('<section id="record-view"'), index.indexOf('</section>', index.indexOf('<section id="record-view"')) + 10);
const css = read(`${ui}/styles.css`) + '\n' + read(`${ui}/record.css`);
// record.js imports its helpers (stable.js): inline them, as the page has no files next to it.
// Each import gets its own scope, so names the module keeps private can't clash with record.js's.
const inlineImports = (src) => src.replace(/^import \{([^}]*)\} from '\.\/([\w-]+\.js)';\n/gm, (_, names, f) =>
  `const {${names}} = (() => {\n${read(`${ui}/${f}`).replace(/^export /gm, '')}\nreturn {${names}};\n})();\n`);
const js = inlineImports(read(`${ui}/record.js`));

// A take, in seconds of audio: what is said when (each line is one recognizer result), pauses, a snap.
const SCRIPT = [
  { at: 0.6, end: 3.6, text: 'Okay, this is a test of the cinematic video recording.' },
  { at: 4.1, end: 7.4, text: 'So in this video I would like to just ramble about anything.' },
  { at: 9.0, end: 11.6, text: 'And test if the software I wrote actually works.' },        // 1.6 s pause for emphasis
  { at: 15.2, end: 17.6, text: 'Here comes a sentence with a mistake in it.' },             // 3.6 s: a new segment
  { snap: 18.3 },
  { at: 19.6, end: 22.8, text: 'Here comes the sentence again, said properly this time.' },
  { blip: 24.6 },                                                                          // a click, no words
  { at: 26.0, end: 28.4, text: 'And that is the end of the take.' },
];
const DURATION = 30;

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Transcript harness</title>
<style>${css}
body { margin: 0; background: var(--rv-0, #0b0b0c); }
#record-view { display: grid !important; grid-template-columns: 340px !important; height: 330px; }
.rv-main { display: none !important; } .rv-side { display: grid !important; }
#report { position: relative; margin-left: 380px; font: 12px/1.5 ui-monospace, Menlo, monospace; color: #ddd; padding: 10px 14px; white-space: pre; }
#report b { color: #fff; } .bad { color: #ff6a61; } .ok { color: #3dd68c; }
</style></head><body class="step-record">
${section}
<div id="report">replaying…</div>
<script>
(() => {
  const handlers = {};
  const on = (name) => (f) => { (handlers[name] ||= []).push(f); };
  window.__emit = (name, payload) => (handlers[name] || []).forEach((f) => f(payload));
  const state = { link: { status: 'connected', attached: true }, audio: { devices: [], levels: [-30, -30], running: true }, takes: [], settings: { transcribe: true, minPause: 3, snapSensitivity: 0.5, languages: [], language: 'en-US' }, recording: true, phone: null };
  window.desk = { rec: {
    open: async () => ({ ok: true, folder: '/tmp', rec: { running: true, state, transcript: { takeID: 'TAKE_20261209_150000', live: true, segments: [], volatile: '', silence: 0, minPause: 3, snaps: 0, enabled: true } } }),
    close: async () => {}, send: () => {}, snapshot: async () => ({}),
    onState: on('rec:state'), onTranscript: on('rec:transcript'), onEvent: on('rec:event'), onEngine: on('rec:engine'),
  }, edit: { revealPath: (p) => { (window.__revealed ||= []).push(p); } }, revealProject: () => {} };
  window.__state = state;
  try { localStorage.setItem('recTab', '"transcript"'); } catch {}
})();
</script>
<script type="module">
${js}
window.__record = record;
</script>
<script type="module">
const SCRIPT = ${JSON.stringify(SCRIPT)};
const DURATION = ${DURATION}, SPEED = 3.5, MIN_PAUSE = 3;
await new Promise((r) => setTimeout(r, 50));
await window.__record.enter('p1');
const list = document.getElementById('rv-tr-list');

// --- the stand-in engine: segments as the Segmenter makes them, volatile words as the recognizer sends them ---
const lines = SCRIPT.filter((l) => l.text);
const snaps = SCRIPT.filter((l) => l.snap).map((l) => l.snap);
function segmentsAt(t) {
  const regions = [];
  for (const l of lines) if (t > l.at + 0.15) regions.push({ start: l.at, end: Math.min(t, l.end), l });
  // A blip registers as a little voice for a moment, then is recognised as noise and goes away again (the hard
  // case for the panel: a row that appears and has to leave without a jump).
  for (const b of SCRIPT.filter((x) => x.blip)) if (t > b.blip + 0.05 && t < b.blip + 0.9) regions.push({ start: b.blip, end: b.blip + 0.12, blip: true });
  regions.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of regions) {
    const last = merged.at(-1);
    const snapBetween = last && snaps.some((s) => s > last.end - 0.05 && s < r.start + 0.05);
    if (last && r.start - last.end < MIN_PAUSE && !snapBetween) { last.end = Math.max(last.end, r.end); last.parts.push(r); }
    else merged.push({ start: r.start, end: r.end, parts: [r] });
  }
  return merged.map((m, i) => {
    const text = m.parts.filter((p) => p.l && t >= p.l.end + 0.8).map((p) => p.l.text).join(' ');
    const snap = snaps.find((s) => s > m.end - 0.05 && s < (merged[i + 1]?.start ?? Infinity) && t > s + 0.6);
    return { id: i + 1, start: m.start, end: m.end, text, pauseBefore: i ? m.start - merged[i - 1].end : m.start, snap: snap ?? null };
  });
}
function volatileAt(t) {
  const l = lines.find((x) => t > x.at + 0.5 && t < x.end + 0.8);
  if (!l) return '';
  const words = l.text.split(' ');
  const n = Math.max(1, Math.round(words.length * Math.min(1, (t - l.at - 0.5) / (l.end - l.at))));
  return words.slice(0, n).join(' ');
}
function silenceAt(t) {
  let lastEnd = 0;
  for (const l of lines) { if (t >= l.at && t <= l.end) { const ph = (t * 3.1) % 1; return ph < 0.15 ? 0.45 : ph < 0.3 ? 0.2 : 0; } if (l.end < t) lastEnd = Math.max(lastEnd, l.end); }
  return Math.max(0, t - lastEnd);
}

// --- measurements, every frame ---
const m = { frames: 0, maxShift: 0, jumps: 0, layoutShifts: 0, removedRows: 0, blinks: 0, lightFlips: 0, labelChanges: 0, rowsBuilt: 0 };
const seen = [];   // on-screen top of the n-th row, by position: a row rebuilt in place still counts as the same row
let lastText = '', lastLight = null, lastLabel = '', lastCount = 0;
const rowSel = '.rv-seg-item, .rv-seg-row';
new MutationObserver((recs) => {
  for (const r of recs) {
    for (const n of r.removedNodes) if (n.nodeType === 1 && n.matches(rowSel) && !n.closest?.('.rv-seg-item')) m.removedRows++;
    for (const n of r.addedNodes) if (n.nodeType === 1 && n.matches(rowSel) && !n.parentElement?.closest('.rv-seg-item')) m.rowsBuilt++;
  }
}).observe(list, { childList: true });
let sampling = true;
function sample() {
  if (!sampling) return;
  m.frames++;
  const rows = [...list.querySelectorAll('.rv-seg-row')];
  const scrollY = list.scrollTop;
  rows.forEach((row, i) => {
    const y = row.getBoundingClientRect().top;
    const prev = seen[i];
    if (prev != null) {
      const d = Math.abs(y - prev.y);
      m.maxShift = Math.max(m.maxShift, d);
      if (d > 24) m.jumps++;
      // Moved without the list scrolling: the layout itself shifted under the row.
      if (Math.abs(scrollY - prev.scroll) < 0.5 && d > 2) m.layoutShifts++;
    }
    seen[i] = { y, scroll: scrollY };
  });
  seen.length = rows.length;
  // The same last row losing its words (a new row starting out empty is not a blink).
  const last = rows.at(-1)?.querySelector('.rv-seg-text')?.textContent.trim() || '';
  if (rows.length === lastCount && lastText.length > 3 && (last === '' || last === '…')) m.blinks++;
  lastText = last;
  lastCount = rows.length;
  const live = document.querySelector('.rv-live');
  const light = live?.classList.contains('speaking') ?? null;
  if (lastLight !== null && light !== lastLight) m.lightFlips++;
  lastLight = light;
  const label = live?.textContent || '';
  if (label !== lastLabel) m.labelChanges++;
  lastLabel = label;
  requestAnimationFrame(sample);
}
requestAnimationFrame(sample);

// --- replay: live events at 10 Hz, the full transcript at most once a second (as Bridge.swift sends them) ---
const takeID = 'TAKE_20261209_150000';
let lastFull = -1;
const t0 = performance.now();
await new Promise((done) => {
  const tick = () => {
    const t = (performance.now() - t0) / 1000 * SPEED;
    if (t > DURATION) { done(); return; }
    const segs = segmentsAt(t);
    const nSnaps = snaps.filter((s) => t > s + 0.6).length;
    if (t - lastFull >= 1 || (nSnaps && lastFull < snaps[0] + 0.6 && t >= snaps[0] + 0.6)) {
      lastFull = t;
      window.__emit('rec:transcript', { takeID, live: true, segments: segs, volatile: volatileAt(t), silence: silenceAt(t), minPause: MIN_PAUSE, snaps: nSnaps, enabled: true });
    }
    window.__emit('rec:event', { t: 'transcriptLive', takeID, live: true, volatile: volatileAt(t), silence: silenceAt(t), minPause: MIN_PAUSE, snaps: nSnaps });
    setTimeout(tick, 100 / SPEED);
  };
  tick();
});
// The take ends: the engine sends the finished transcript.
window.__emit('rec:transcript', { takeID, live: false, segments: segmentsAt(DURATION + 5), volatile: '', silence: 0, minPause: MIN_PAUSE, snaps: snaps.length, enabled: true });
await new Promise((r) => setTimeout(r, 600));
sampling = false;
const secs = DURATION / SPEED;
const verdict = (ok) => ok ? '<span class="ok">ok</span>' : '<span class="bad">bad</span>';
const rows = [
  ['rows on screen at the end', list.querySelectorAll('.rv-seg-row').length, true],
  ['largest move of a row in one frame', m.maxShift.toFixed(1) + ' px', m.maxShift <= 24],
  ['frames where a row jumped (> 24 px)', m.jumps, m.jumps === 0],
  ['rows shifted by layout (not scrolling)', m.layoutShifts, m.layoutShifts <= 2],
  ['rows torn down / built', m.removedRows + ' / ' + m.rowsBuilt, m.removedRows === 0],
  ['times the last line went blank', m.blinks, m.blinks === 0],
  ['speaking light flips per take second', (m.lightFlips / DURATION).toFixed(2), m.lightFlips / DURATION < 0.5],
  ['status text changes per take second', (m.labelChanges / DURATION).toFixed(1), m.labelChanges / DURATION < 2],
];
window.__result = { ...m, secs, rows: rows.map(([k, v]) => [k, v]) };
document.getElementById('report').innerHTML = '<b>${rev ? `record.js @ ${rev}` : 'record.js (working tree)'}</b>\\n' + rows.map(([k, v, ok]) => (k.padEnd(40) + String(v).padStart(12) + '  ' + verdict(ok))).join('\\n');
</script></body></html>`;
writeFileSync(out, page);
console.log(out);
