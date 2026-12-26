// Step 2, Record: the iPhone (TetherCam over USB) as the camera, your mic on this Mac, takes and the live
// transcript. The engine is recorder/ (Swift), run by recorder.rs; this file only draws it and sends commands.
// It does exactly what the standalone Tether app did: same controls, same take folders, same sync.

import { interacting, onSettle } from './stable.js';

const desk = window.desk;
const rec = desk.rec;
const $ = (s, r = document) => r.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let S = null;          // latest engine state (Bridge.swift StateSnap)
let TR = null;         // latest transcript
let running = false;   // engine process up
let engineError = '';
let visible = false;
let projectId = null;
let folder = '';
let hasFrame = false;
let lastDraw = 0;
let openedAt = 0;      // when the Record step last opened: the first moments show one calm "Connecting…"
const SETTLE_MS = 2500;
let aspect = 16 / 9;
let seq = 0;
let pumping = false;
let tab = ['transcript', 'takes', 'setup'].includes(store.get('recTab', 'transcript')) ? store.get('recTab', 'transcript') : 'transcript';
let showGrid = store.get('recGrid', true);
let showLevel = store.get('recLevel', true);
let yawRef = store.get('recYawRef', null);     // heading the user marked as straight (degrees), or null
let listeners = [];
const sig = {};        // last-rendered signatures, so heavy sections rebuild only when they change

const el = {
  view: $('#record-view'), stage: $('#rv-stage'), frame: $('#rv-frame'), canvas: $('#rv-canvas'), grid: $('#rv-grid'),
  reticle: $('#rv-reticle'), connect: $('#rv-connect'), locked: $('#rv-locked'), recBadge: $('#rv-recbadge'), recTc: $('#rv-rec-tc'),
  level: $('#rv-level'), horizon: $('#lv-horizon'), yaw: $('#lv-yaw'), yawMark: $('#lv-yaw-mark'),
  alert: $('#rv-alert'), alertText: $('#rv-alert-text'), snap: $('#rv-snap'), mark: $('#rv-mark'), formats: $('#rv-formats'), vitals: $('#rv-vitals'),
  params: $('#rv-params'), lenses: $('#rv-lenses'), recBtn: $('#rv-rec'), tc: $('#rv-tc'), recHint: $('#rv-rec-hint'),
  meterBars: [...document.querySelectorAll('#rv-meter .mb i')], meterName: $('#rv-meter-name'),
  tabs: $('#rv-tabs'), takesDot: $('#rv-takes-dot'), trHead: $('#rv-tr-head'), trList: $('#rv-tr-list'),
  paneTakes: $('#rv-pane-takes'), paneSetup: $('#rv-pane-setup'), pop: $('#rv-pop'),
};
const ctx = el.canvas.getContext('2d', { alpha: false });

// ---------- helpers ----------
const phone = (msg) => rec.send({ c: 'phone', msg });
const cmd = (c, extra = {}) => rec.send({ c, ...extra });
const P = () => S?.phone || null;
const connected = () => S?.link?.status === 'connected';
const recording = () => !!(S?.recording || S?.phone?.isRecording);
function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function svg(path, cls = '') { const s = h('span', `ic ${cls}`); s.innerHTML = `<svg viewBox="0 0 24 24">${path}</svg>`; return s; }
const ICON = {
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  move: '<path d="M4.5 12h13M13 7l5 5-5 5"/>',
  resync: '<path d="M4.5 12a7.5 7.5 0 0 1 13-5.1M19.5 12a7.5 7.5 0 0 1-13 5.1"/><path d="M17.5 3.5v3.6h-3.6M6.5 20.5v-3.6h3.6"/>',
  text: '<path d="M5 7h14M5 12h10M5 17h12"/>',
  refresh: '<path d="M19 12a7 7 0 1 1-2.05-4.95"/><path d="M19 4.5v3.2h-3.2"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 17.5h2"/>',
  cable: '<path d="M9 3v4M15 3v4M7.5 7h9v3.5a4.5 4.5 0 0 1-9 0zM12 15v6"/>',
  lock: '<rect x="6" y="11" width="12" height="9" rx="2"/><path d="M8.5 11V8.5a3.5 3.5 0 0 1 7 0V11"/>',
  shield: '<path d="M12 3l7 3v5.5c0 4.4-3 8.2-7 9.5-4-1.3-7-5.1-7-9.5V6z"/><path d="M9 12l2 2 4-4"/>',
  warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.5"/>',
  grid: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9.3 4v16M14.7 4v16M4 9.3h16M4 14.7h16"/>',
  level: '<path d="M3 12h5M16 12h5"/><circle cx="12" cy="12" r="3.2"/>',
  aperture: '<circle cx="12" cy="12" r="8.5"/><path d="M9.5 7.7h5l2.5 4.3-2.5 4.3h-5L7 12z"/>',
  flip: '<path d="M4 9a8 8 0 0 1 14.3-3M20 15a8 8 0 0 1-14.3 3"/><path d="M18.5 2.5V6H15M5.5 21.5V18H9"/>',
  battery: '<rect x="3" y="8" width="16" height="8" rx="2"/><path d="M21 11v2"/>',
  drive: '<rect x="3.5" y="6" width="17" height="12" rx="2.5"/><path d="M7 14h.01M10 14h.01"/>',
  thermo: '<path d="M10 14.5V5a2 2 0 0 1 4 0v9.5a4 4 0 1 1-4 0z"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
  download: '<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>',
};
const bytes = (n) => {
  if (!(n >= 0)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
};
const pad = (n) => String(n).padStart(2, '0');
const timecode = (t) => { t = Math.max(0, t || 0); return `${pad(Math.floor(t / 3600))}:${pad(Math.floor(t / 60) % 60)}:${pad(Math.floor(t) % 60)}`; };
const shutterLabel = (s) => (!(s > 0) ? '—' : s >= 0.5 ? `${s.toFixed(1)}s` : `1/${Math.round(1 / s)}`);
const SHUTTER_DEN = [24, 25, 30, 40, 48, 50, 60, 80, 96, 100, 120, 160, 192, 200, 240, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 3200, 4000, 8000];
const shutterOptions = (c) => SHUTTER_DEN.map((d) => 1 / d).filter((s) => s <= c.maxShutter + 1e-6 && s >= c.minShutter - 1e-9);
const closestIndex = (v, opts) => {
  let best = 0, bd = Infinity;
  opts.forEach((o, i) => { const d = Math.abs(Math.log(o) - Math.log(Math.max(v, 1e-6))); if (d < bd) { bd = d; best = i; } });
  return best;
};
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

// Level meters move like a real meter: up at once, down slowly (24 dB/s), and the number holds its peak for a
// second. The engine sends a raw 50 ms peak; drawn as is, the bar and number flicker hard.
const meters = new Map();   // bar element -> { shown, target, peak, peakAt, num }
let meterRAF = 0, meterLast = 0;
function setMeter(bar, db, num = null) {
  let m = meters.get(bar);
  if (!m) { m = { shown: -90, target: -90, peak: -90, peakAt: 0, num }; meters.set(bar, m); }
  m.target = Number.isFinite(db) ? Math.max(-90, db) : -90;
  m.num = num;
  if (!meterRAF) meterRAF = requestAnimationFrame(tickMeters);
}
function tickMeters(now) {
  meterRAF = 0;
  const dt = meterLast ? Math.min(0.1, (now - meterLast) / 1000) : 0.016;
  meterLast = now;
  let moving = false;
  for (const [bar, m] of meters) {
    if (!bar.isConnected) { meters.delete(bar); continue; }
    if (m.target > m.shown) m.shown += (m.target - m.shown) * Math.min(1, dt * 30);
    else m.shown = Math.max(m.target, m.shown - 24 * dt);
    bar.style.transform = `scaleX(${clamp((m.shown + 60) / 60, 0, 1).toFixed(4)})`;
    if (m.num) {
      if (m.target >= m.peak || now - m.peakAt > 1000) { m.peak = m.target; m.peakAt = now; }
      const txt = m.peak > -59 ? String(Math.round(m.peak)) : '−∞';
      if (m.num.textContent !== txt) m.num.textContent = txt;
    }
    if (Math.abs(m.shown - m.target) > 0.05 || (m.num && m.peak !== m.target)) moving = true;
  }
  if (moving && meters.size) meterRAF = requestAnimationFrame(tickMeters); else meterLast = 0;
}

// A pane is never rebuilt under your hand (stable.js); when an interaction ends, catch up.
onSettle(() => schedule());
/** The one way a section is rebuilt: only when its key changed, and never under your hand (it catches up on
 *  pointerup / blur). Keys hold what the section shows as controls; live numbers are updated in place. */
function rebuild(name, key, container, build) {
  if (sig[name] === key || interacting(container)) return false;
  sig[name] = key;
  const scroll = container.scrollTop;
  container.innerHTML = '';
  build();
  container.scrollTop = scroll;
  return true;
}
const LABEL = {
  codec: { hevc: 'HEVC', h264: 'H.264', proRes422: 'ProRes 422', proRes422HQ: 'ProRes 422 HQ' },
  color: { sdr: 'SDR', hlg: 'HDR · HLG', appleLog: 'Apple Log' },
  colorLong: { sdr: 'SDR (Rec.709)', hlg: 'HDR (HLG)', appleLog: 'Apple Log' },
  stab: { off: 'Stab off', standard: 'Stab std', cinematic: 'Stab cine', cinematicExtended: 'Stab cine+' },
  stabLong: { off: 'Off', standard: 'Standard', cinematic: 'Cinematic', cinematicExtended: 'Cinematic Extended' },
  orientation: { auto: 'Auto (follow phone)', landscape: 'Landscape', landscapeFlipped: 'Landscape (flipped)', portrait: 'Portrait', portraitFlipped: 'Portrait (flipped)' },
  lens: { ultraWide: '.5', wide: '1×', telephoto: 'T', front: '' },
  lensLong: { ultraWide: '0.5× Ultra Wide', wide: '1× Main', telephoto: 'Telephoto', front: 'Front camera' },
};
const apply = (change) => { const p = P(); if (!p) return; const n = { ...p.settings }; change(n); phone({ applySettings: { _0: n } }); };
const setExposure = (mode, iso = null, shutter = null, bias = null) => phone({ setExposure: { mode, iso, shutter, bias } });
const setWB = (mode, temperature, tint) => phone({ setWhiteBalance: { mode, temperature, tint } });
const setFocus = (mode, lensPosition) => phone({ setFocus: { mode, lensPosition } });
const setZoom = (factor) => phone({ setZoom: { factor } });
// Back-camera Cinematic uses a virtual multi-camera device (Dual Wide / Triple), where iOS disables
// AVCaptureExposureMode.custom, custom WB gains, and custom lens position.
const backCinematic = (p) => !!p?.settings?.cinematic && p.settings.lens !== 'front';
const canManualExposure = (p) => p?.capabilities?.supportsManualExposure ?? !backCinematic(p);
const canManualWB = (p) => p?.capabilities?.supportsManualWB ?? !backCinematic(p);
const canManualFocus = (p) => !p?.settings?.cinematic && (p?.capabilities?.supportsManualFocus ?? true);

// A native menu behind a chip: looks like the chip, opens the system menu.
function chipSelect(text, options, value, onPick, { icon, disabled, title } = {}) {
  const chip = h('label', 'rv-chipsel');
  if (title) chip.title = title;
  if (icon) chip.append(svg(icon));
  chip.append(h('span', '', text));
  const sel = h('select');
  for (const [v, label] of options) { const o = h('option', '', label); o.value = String(v); if (String(v) === String(value)) o.selected = true; sel.append(o); }
  sel.disabled = !!disabled;
  chip.classList.toggle('disabled', !!disabled);
  sel.addEventListener('change', () => { const o = options.find(([v]) => String(v) === sel.value); if (o) onPick(o[0]); sel.blur(); });
  sel.addEventListener('blur', () => schedule());   // catch up on anything that changed while it was open
  chip.append(sel);
  return chip;
}
function toggle(label, on, onChange, { hint } = {}) {
  const row = h('label', 'rv-toggle');
  const text = h('span', 'rv-toggle-text', label);
  if (hint) text.append(h('small', '', hint));
  const input = h('input');
  input.type = 'checkbox';
  input.checked = !!on;
  input.addEventListener('change', () => onChange(input.checked));
  row.append(text, input, h('span', 'rv-knob'));
  return row;
}
// A slider; `log` maps it logarithmically. Returns { el, set(v) }.
function slider({ label, min, max, value, log = false, fmt = (v) => v.toFixed(1), onInput, onCommit, trackClass = '' }) {
  const wrap = h('div', 'rv-slider');
  const head = h('div', 'rv-slider-head');
  const val = h('b', '', fmt(value));
  head.append(h('span', '', label), val);
  const input = h('input', trackClass);
  input.type = 'range'; input.min = '0'; input.max = '1000'; input.step = '1';
  const toPos = (v) => {
    v = clamp(v, min, max);
    if (log && min > 0) return (Math.log(v) - Math.log(min)) / (Math.log(max) - Math.log(min));
    return (v - min) / (max - min || 1);
  };
  const toVal = (p) => (log && min > 0 ? Math.exp(Math.log(min) + p * (Math.log(max) - Math.log(min))) : min + p * (max - min));
  input.value = String(Math.round(toPos(value) * 1000));
  let last = 0, pend = null;
  input.addEventListener('input', () => {
    const v = toVal(+input.value / 1000);
    val.textContent = fmt(v);
    pend = v;
    const now = performance.now();
    if (now - last > 60) { last = now; onInput(v); pend = null; }
  });
  input.addEventListener('change', () => { const v = toVal(+input.value / 1000); onInput(v); onCommit?.(v); pend = null; });
  wrap.append(head, input);
  return {
    el: wrap,
    set(v) { if (document.activeElement === input || pend !== null) return; input.value = String(Math.round(toPos(v) * 1000)); val.textContent = fmt(v); },
  };
}
function seg(options, value, onPick) {
  const s = h('div', 'rv-seg');
  const btns = options.map(([v, label]) => {
    const b = h('button', v === value ? 'on' : '', label);
    b.addEventListener('click', () => onPick(v));
    s.append(b);
    return [v, b];
  });
  return {
    el: s,
    set(v) { for (const [k, b] of btns) b.classList.toggle('on', k === v); },
    setMuted(v, on, title = '') {
      const pair = btns.find(([k]) => k === v);
      if (!pair) return;
      pair[1].classList.toggle('unavail', !!on);
      pair[1].title = on ? title : '';
    },
  };
}

// ---------- Preview ----------
function layoutFrame() {
  const r = el.stage.getBoundingClientRect();
  if (!r.width || !r.height) return;
  let w = r.width, hh = w / aspect;
  if (hh > r.height) { hh = r.height; w = hh * aspect; }
  el.frame.style.width = `${Math.floor(w)}px`;
  el.frame.style.height = `${Math.floor(hh)}px`;
  const dpr = devicePixelRatio || 1;
  const cw = Math.round(w * dpr), ch = Math.round(hh * dpr);
  if (el.canvas.width !== cw || el.canvas.height !== ch) { el.canvas.width = cw; el.canvas.height = ch; }
}
new ResizeObserver(() => layoutFrame()).observe(el.stage);

async function pump() {
  if (pumping) return;
  pumping = true;
  while (visible) {
    try {
      const r = await fetch(`cdcam://localhost/frame?after=${seq}`, { cache: 'no-store' });
      if (r.status !== 200) continue;
      seq = +(r.headers.get('X-Seq') || seq + 1);
      const bmp = await createImageBitmap(await r.blob());
      const a = bmp.width / Math.max(1, bmp.height);
      if (Math.abs(a - aspect) > 0.01) { aspect = a; layoutFrame(); }
      ctx.drawImage(bmp, 0, 0, el.canvas.width, el.canvas.height);
      lastDraw = performance.now();
      bmp.close?.();
      if (!hasFrame) { hasFrame = true; renderStage(); }
    } catch {
      await new Promise((res) => setTimeout(res, 400));
    }
  }
  pumping = false;
}
// ---------- Cinematic subjects, drawn like the Camera app ----------
// The phone reports each person several times (face, body, full body, "salient object"). Like Apple, show one
// square box per person (around the face), white while only detected, amber for the one subject in focus, and a
// second ring plus a label when you've locked it by clicking.
const subjectLayer = h('div', 'rv-subjects');
el.frame.append(subjectLayer);
const subjectBoxes = new Map();   // person/object key -> element
const FOCUS_RANK = { strong: 2, weak: 1, none: 0 };
const HEADS = new Set(['face', 'petHead']);
const MAX_OTHERS = 4;
function pickSubjects(list) {
  const groups = new Map();
  for (const s of list) {
    const k = s.group >= 0 ? `g${s.group}` : `o${s.id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const boxes = [];
  for (const [key, members] of groups) {
    const head = members.find((m) => HEADS.has(m.kind));
    const focus = members.reduce((a, m) => (FOCUS_RANK[m.focus] > FOCUS_RANK[a] ? m.focus : a), 'none');
    // Only people and pets get a box while merely detected; anything else only when it's what's in focus.
    if (!head && focus === 'none') continue;
    const r = head || members.find((m) => m.focus === focus) || members[0];
    boxes.push({ key, r, head: !!head, focus, fixed: members.some((m) => m.fixed && m.focus !== 'none') });
  }
  const area = (b) => b.r.w * b.r.h;
  // One subject in focus at a time: the strongest, then the biggest.
  const inFocus = boxes.filter((b) => b.focus !== 'none').sort((a, b) => FOCUS_RANK[b.focus] - FOCUS_RANK[a.focus] || area(b) - area(a))[0];
  for (const b of boxes) if (b !== inFocus) b.focus = 'none';
  const others = boxes.filter((b) => b !== inFocus).sort((a, b) => area(b) - area(a)).slice(0, MAX_OTHERS);
  return inFocus ? [inFocus, ...others] : others;
}
function renderSubjects(list) {
  const on = !!P()?.settings?.cinematic && hasFrame;
  const boxes = on ? pickSubjects(list || []) : [];
  const W = el.frame.clientWidth || 1, H = el.frame.clientHeight || 1;
  const seen = new Set();
  for (const b of boxes) {
    seen.add(b.key);
    let e = subjectBoxes.get(b.key);
    if (!e) { e = h('div', 'rv-subject'); e.append(h('span', 'rv-subject-label')); subjectLayer.append(e); subjectBoxes.set(b.key, e); }
    // A square around the head, a little larger than the face, in pixels (the frame isn't square).
    const cx = (b.r.x + b.r.w / 2) * W, cy = (b.r.y + b.r.h / 2) * H;
    let w = b.r.w * W, hh = b.r.h * H;
    if (b.head) { w = hh = Math.max(w, hh) * 1.3; }
    e.style.transform = `translate(${(cx - w / 2).toFixed(1)}px, ${(cy - hh / 2).toFixed(1)}px)`;
    e.style.width = `${w.toFixed(1)}px`;
    e.style.height = `${hh.toFixed(1)}px`;
    e.className = `rv-subject${b.focus !== 'none' ? ' focus' : ''}${b.focus === 'strong' ? ' locked' : ''}`;
    e.firstChild.textContent = b.focus === 'strong' ? (b.fixed ? 'FOCUS LOCK' : 'TRACKING LOCK') : '';
  }
  for (const [k, e] of subjectBoxes) if (!seen.has(k)) { e.remove(); subjectBoxes.delete(k); }
}

function clearFrame() {
  renderSubjects([]);
  hasFrame = false;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, el.canvas.width, el.canvas.height);
  renderStage();
}

let reticleTimer = null;
el.frame.addEventListener('mousedown', (e) => {
  if (!hasFrame || !connected() || e.button !== 0) return;
  const r = el.frame.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  phone({ pointOfInterest: { x: clamp(x, 0, 1), y: clamp(y, 0, 1) } });
  el.reticle.style.left = `${x * 100}%`;
  el.reticle.style.top = `${y * 100}%`;
  el.reticle.classList.remove('show');
  void el.reticle.offsetWidth;
  el.reticle.classList.add('show');
  clearTimeout(reticleTimer);
  reticleTimer = setTimeout(() => el.reticle.classList.remove('show'), 1500);
});
$('#rv-alert-close').addEventListener('click', () => cmd('dismissMessage'));

// ---------- Rendering ----------
let raf = 0;
function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function render() {
  if (!visible) { renderStepDot(); return; }
  renderBar();
  renderStage();
  renderDeck();
  renderTabs();
  if (tab === 'takes') renderTakes();
  if (tab === 'setup') renderSetup();
  renderStepDot();
}
function renderStepDot() { document.body.classList.toggle('is-recording', recording()); }

function renderBar() {
  const p = P();
  const k = JSON.stringify([p?.settings, p?.capabilities, p?.isRecording, showGrid, showLevel, !!S?.motion, yawRef == null]);
  rebuild('bar', k, el.formats, () => {
    if (p) {
      const c = p.capabilities, st = p.settings, locked = p.isRecording;
      el.formats.append(
        chipSelect(`4K · ${st.fps}`, c.fpsOptions.map((f) => [f, `${f} fps`]), st.fps, (v) => apply((n) => { n.fps = v; }), { disabled: locked, title: 'Frame rate' }),
        chipSelect(LABEL.codec[st.codec] || st.codec, c.codecs.map((v) => [v, LABEL.codec[v] || v]), st.codec, (v) => apply((n) => { n.codec = v; }), { disabled: locked, title: 'Codec' }),
        chipSelect(LABEL.color[st.color] || st.color, c.colors.map((v) => [v, LABEL.colorLong[v] || v]), st.color, (v) => apply((n) => { n.color = v; }), { disabled: locked, title: 'Color' }),
      );
      if (!/^proRes/.test(st.codec)) {
        el.formats.append(chipSelect(st.bitrate === 'high' ? 'High bitrate' : 'Std bitrate', [['standard', 'Standard bitrate'], ['high', 'High bitrate']], st.bitrate, (v) => apply((n) => { n.bitrate = v; }), { disabled: locked, title: 'Bitrate' }));
      }
      el.formats.append(chipSelect(LABEL.stab[st.stabilization] || st.stabilization, Object.entries(LABEL.stabLong), st.stabilization, (v) => apply((n) => { n.stabilization = v; }), { disabled: locked, title: 'Stabilization' }));
      if (c.cinematic) {
        const cb = h('button', `rv-chipbtn rv-cine${st.cinematic ? ' on' : ''}`);
        cb.title = st.cinematic
          ? 'Cinematic mode is on: background blur, rendered into each take on the Mac after it copies. Click to turn off.'
          : 'Cinematic mode: blurred background like the Camera app (1× main or front camera, up to 30 fps). The blur is rendered on the Mac after each take.';
        cb.disabled = locked;
        cb.append(svg(ICON.aperture), h('span', '', 'Cinematic'));
        cb.addEventListener('click', () => apply((n) => { n.cinematic = !n.cinematic; }));
        el.formats.append(cb);
      }
      const g = h('button', `rv-chipbtn${showGrid ? ' on' : ''}`);
      g.title = 'Rule-of-thirds grid';
      g.append(svg(ICON.grid));
      g.addEventListener('click', () => { showGrid = !showGrid; store.set('recGrid', showGrid); sig.bar = ''; renderBar(); renderStage(); });
      el.formats.append(g);
      const lv = h('button', `rv-chipbtn${showLevel ? ' on' : ''}`);
      lv.title = S?.motion ? 'Level: horizon, tilt and yaw' : 'Level (needs the updated TetherCam; it installs itself when the iPhone is plugged in)';
      lv.append(svg(ICON.level));
      lv.addEventListener('click', () => { showLevel = !showLevel; store.set('recLevel', showLevel); sig.bar = ''; renderBar(); renderLevel(); });
      el.formats.append(lv);
      if (showLevel && S?.motion) {
        const st = h('button', 'rv-chipsel set-straight', yawRef == null ? 'Set straight' : 'Reset straight');
        st.title = 'Point the camera square at your subject, then press: the level shows yaw (turning left or right) from here';
        st.addEventListener('click', () => {
          const m = S?.motion;
          if (!m || m.heading == null) return;
          yawRef = m.heading;
          store.set('recYawRef', yawRef);
          sig.bar = '';
          renderBar();
          renderLevel();
        });
        el.formats.append(st);
      }
    }
  });
  const v = [];
  if (p) {
    if (p.thermal && p.thermal !== 'nominal') v.push(['thermo', p.thermal[0].toUpperCase() + p.thermal.slice(1), p.thermal === 'fair' ? 'amber' : 'red']);
    if (p.battery >= 0) v.push(['battery', `${Math.round(p.battery * 100)}%${p.charging ? ' ⚡︎' : ''}`, p.battery < 0.15 && !p.charging ? 'red' : '']);
    v.push(['drive', bytes(p.freeBytes), '']);
  }
  const status = S?.link?.status;
  if (status === 'connected') v.push(['cable', 'USB', 'green']);
  else if (status === 'waitingForApp') v.push(['phone', 'Attached', 'amber']);
  else v.push(['cable', running ? 'No iPhone' : 'Recorder off', 'dim']);
  const vk = JSON.stringify(v);
  if (sig.vitals !== vk) {
    sig.vitals = vk;
    el.vitals.innerHTML = '';
    for (const [icon, text, tint] of v) { const s = h('span', `rv-vital ${tint}`); s.append(svg(ICON[icon]), h('span', '', text)); el.vitals.append(s); }
  }
}

function connectContent() {
  const connecting = { spin: true, title: 'Connecting to your iPhone…', sub: '', tint: 'amber' };
  if (!running) return engineError ? { icon: 'warn', title: 'The recorder couldn’t start', sub: engineError, tint: 'amber' } : connecting;
  const st = S?.link?.status, inst = S?.installer || {};
  // Right after opening, the link and the installer run through a few states in quick succession; show one
  // steady message instead of flashing each (unless the phone actually needs something from you).
  const settling = Date.now() - openedAt < SETTLE_MS;
  const needsYou = ['needsTrust', 'waitingForUnlock', 'failed'].includes(inst.phase);
  if (st === 'connected' || inst.phase === 'checking' || (settling && !needsYou)) return connecting;
  if (!S || st === 'noDevice') return { icon: 'cable', title: 'Plug in your iPhone', sub: 'Connect it with a USB-C cable. Wi-Fi is never used. Trust this Mac on the iPhone if asked.' };
  if (st === 'connected') return { spin: true, title: 'Starting camera…', sub: 'TetherCam is connected.', tint: 'amber' };
  const actions = !inst.working;
  switch (inst.phase) {
    case 'needsTrust': return { icon: 'shield', title: 'Trust the developer on your iPhone', sub: 'Settings › General › VPN & Device Management › your Apple ID › Trust. Only needed once.', tint: 'amber', actions, trust: true };
    case 'waitingForUnlock': return { icon: 'lock', title: 'Unlock your iPhone', sub: inst.message || '', tint: 'amber' };
    case 'failed': return { icon: 'warn', title: 'TetherCam needs attention', sub: inst.message || '', tint: 'amber', actions };
    case 'idle': case 'ready': case undefined: return { icon: 'phone', title: 'Open TetherCam on your iPhone', sub: 'Keep it in the foreground while recording.', tint: 'amber', actions };
    default: return { spin: inst.working, icon: 'phone', title: inst.message || 'Working…', sub: 'Leave the iPhone plugged in.', tint: 'amber', actions };
  }
}

function renderStage() {
  const paused = P()?.previewPaused || (P()?.captureWarning && !P()?.sessionRunning);
  const silence = S?.audio?.running && S.audio.noSignal ? 'No mic signal. Check the transmitter and mute switch.' : '';
  const stale = hasFrame && lastDraw && P()?.isRecording && !paused && performance.now() - lastDraw > 2000;
  const warning = [stale ? 'Live preview stalled. Check the iPhone.' : '', silence, P()?.captureWarning, S?.link?.message].filter(Boolean).join(' · ');
  const showConnect = paused || !hasFrame || !connected();
  el.view.classList.toggle('no-frame', showConnect);
  if (showConnect) {
    const c = paused ? {
      icon: 'phone', title: P().isRecording ? 'Recording on iPhone' : 'Camera paused',
      sub: P().isRecording ? 'Mac preview paused to protect the recording. It will resume after you stop.' : P().captureWarning,
      warning: P().isRecording ? warning : silence,
    } : connectContent();
    rebuild('connect', JSON.stringify(c), el.connect, () => {
      const badge = h('div', `rv-connect-badge ${c.tint || ''}`);
      if (c.spin) badge.append(h('span', 'rv-spin')); else badge.append(svg(ICON[c.icon] || ICON.phone));
      el.connect.append(badge, h('h3', '', c.title));
      if (c.sub) el.connect.append(h('p', '', c.sub));
      if (c.warning) el.connect.append(h('p', 'rv-capture-warning', c.warning));
      if (c.actions) {
        const row = h('div', 'rv-row center');
        const open = h('button', 'rv-btn primary', c.trust ? 'I’ve trusted it · open TetherCam' : 'Open TetherCam');
        open.addEventListener('click', () => cmd('openOnPhone'));
        const re = h('button', 'rv-btn', 'Reinstall');
        re.addEventListener('click', () => cmd('reinstall'));
        row.append(open, re);
        el.connect.append(row);
      }
    });
  }
  const p = P();
  el.grid.classList.toggle('show', showGrid && hasFrame);
  el.locked.hidden = !(hasFrame && p?.autoLockedForTake);
  el.recBadge.hidden = !(hasFrame && p?.isRecording);
  if (p?.isRecording) el.recTc.textContent = timecode(p.recordingSeconds);
  renderLevel();
  const msg = warning;
  $('#rv-alert-close').hidden = !S?.link?.message;
  el.alert.hidden = !msg;
  if (msg) el.alertText.textContent = msg;
}

// ---------- Level: roll (horizon), tilt (pitch) and yaw, from the iPhone's motion sensors ----------
const TOL = { roll: 0.5, pitch: 1, yaw: 1 };
const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
function yawNow() {
  const m = S?.motion;
  if (!m || m.heading == null || yawRef == null) return null;
  return -wrap180(m.heading - yawRef);   // positive = turned right of straight
}
function renderLevel() {
  const m = S?.motion;
  const on = showLevel && hasFrame && !!m;
  el.level.classList.toggle('show', on);
  if (!on) return;
  const roll = wrap180(m.roll), pitch = m.pitch, yaw = yawNow();
  // Pointing (nearly) straight up or down there is no horizon to show.
  const steep = Math.abs(pitch) > 50;
  el.level.classList.toggle('steep', steep);
  const okRoll = !steep && Math.abs(roll) < TOL.roll, okPitch = Math.abs(pitch) < TOL.pitch, okYaw = yaw != null && Math.abs(yaw) < TOL.yaw;
  // The line is the true horizon: it turns with roll and slides with tilt (about 60° of tilt per frame height).
  const hh = el.frame.clientHeight || 1;
  const dy = clamp(-pitch * (hh / 60), -hh * 0.42, hh * 0.42);
  el.horizon.style.transform = `translateY(${dy}px) rotate(${okRoll ? 0 : roll}deg)`;
  el.level.classList.toggle('level', okRoll);
  el.level.classList.toggle('square', okRoll && okPitch);
  // Yaw: a marker on a short scale at the top, 8 px a degree; centred = square to your subject.
  el.yaw.hidden = yaw == null;
  if (yaw != null) {
    el.yawMark.style.transform = `translateX(${clamp(yaw * 8, -84, 84)}px)`;
    el.yaw.classList.toggle('ok', okYaw);
  }
}

const PARAMS = ['iso', 'shutter', 'ev', 'wb', 'tint', 'focus', 'zoom'];
const tiles = {};
const LOCK_SVG = `<svg viewBox="0 0 24 24">${ICON.lock}</svg>`;
function setBadge(node, mode) {
  if (mode === 'locked') { if (!node.querySelector('svg')) node.innerHTML = LOCK_SVG; }
  else node.textContent = mode === 'manual' ? 'M' : mode === 'auto' ? 'A' : '';
}
function paramView(k, p) {
  switch (k) {
    case 'iso': return { label: 'ISO', value: String(Math.round(p.iso)), mode: p.exposureMode };
    case 'shutter': return { label: 'Shutter', value: shutterLabel(p.shutter), mode: p.exposureMode };
    case 'ev': return p.exposureMode === 'auto'
      ? { label: 'EV comp', value: `${p.bias >= 0 ? '+' : ''}${p.bias.toFixed(1)}`, meter: p.exposureOffset }
      : { label: 'Meter', value: `${p.exposureOffset >= 0 ? '+' : ''}${p.exposureOffset.toFixed(1)}`, meter: p.exposureOffset, warn: Math.abs(p.exposureOffset) > 1 };
    case 'wb': return { label: 'WB', value: `${Math.round(p.temperature)}K`, mode: p.wbMode };
    case 'tint': return { label: 'Tint', value: `${p.tint >= 0 ? '+' : ''}${Math.round(p.tint)}`, mode: p.wbMode };
    case 'focus': return { label: 'Focus', value: p.focusMode === 'auto' ? 'AF' : p.focusMode === 'locked' ? 'AF-L' : p.lensPosition.toFixed(2), mode: p.focusMode };
    case 'zoom': return { label: 'Zoom', value: `${p.zoom.toFixed(1)}×` };
  }
  return { label: k, value: '' };
}
function buildParams() {
  el.params.innerHTML = '';
  for (const k of PARAMS) {
    const b = h('button', 'rv-param');
    b.dataset.k = k;
    b.title = 'Click for controls · scroll to adjust';
    const top = h('span', 'rv-param-top');
    const lab = h('span', 'rv-param-label');
    const badge = h('span', 'rv-param-mode');
    top.append(lab, badge);
    const val = h('span', 'rv-param-value');
    const meter = h('span', 'rv-ev'); meter.append(h('i'));
    b.append(top, val, meter);
    b.addEventListener('click', () => (openParam === k ? closePop() : openPop(k, b)));
    let acc = 0;
    b.addEventListener('wheel', (e) => {
      e.preventDefault();
      acc += -e.deltaY / (e.deltaMode === 1 ? 1 : 14);
      while (acc >= 1) { step(k, 1); acc -= 1; }
      while (acc <= -1) { step(k, -1); acc += 1; }
    }, { passive: false });
    tiles[k] = { b, lab, badge, val, meter };
    el.params.append(b);
  }
  const lk = h('button', 'rv-param rv-lockrec');
  lk.title = 'Lock auto exposure & white balance when recording starts (back to auto after the take)';
  lk.addEventListener('click', () => apply((n) => { n.lockOnRecord = !n.lockOnRecord; }));
  tiles.lock = { b: lk };
  el.params.append(lk);
}
buildParams();

function step(k, dir) {
  const p = P();
  if (!p) return;
  const c = p.capabilities;
  switch (k) {
    case 'iso':
      if (!canManualExposure(p)) { openPop(k, tiles[k].b, { showManual: true }); return; }
      setExposure('manual', clamp(p.iso * 2 ** (dir / 3), c.minISO, c.maxISO), p.shutter > 0 ? p.shutter : null, null);
      break;
    case 'shutter': {
      if (!canManualExposure(p)) { openPop(k, tiles[k].b, { showManual: true }); return; }
      const o = shutterOptions(c);
      if (!o.length) return;
      const j = clamp(closestIndex(p.shutter, o) - dir, 0, o.length - 1); // scroll up = longer = brighter
      setExposure('manual', p.iso > 0 ? p.iso : null, o[j], null);
      break;
    }
    case 'ev':
      if (p.exposureMode !== 'auto') return;
      setExposure('auto', null, null, Math.round(clamp(p.bias + 0.1 * dir, c.minBias, c.maxBias) * 10) / 10);
      break;
    case 'wb':
      if (!canManualWB(p)) { openPop(k, tiles[k].b, { showManual: true }); return; }
      setWB('manual', clamp(p.temperature + 100 * dir, 2000, 10000), p.tint);
      break;
    case 'tint':
      if (!canManualWB(p)) { openPop(k, tiles[k].b, { showManual: true }); return; }
      setWB('manual', p.temperature, clamp(p.tint + 2 * dir, -150, 150));
      break;
    case 'focus':
      if (!canManualFocus(p)) { openPop(k, tiles[k].b, { showManual: true }); return; }
      setFocus('manual', clamp(p.lensPosition + 0.01 * dir, 0, 1));
      break;
    case 'zoom': setZoom(clamp(p.zoom * 1.04 ** dir, c.minZoom, Math.min(c.maxZoom, 10))); break;
  }
}

function renderDeck() {
  const p = P();
  el.view.classList.toggle('no-phone', !p);
  if (p) {
    for (const k of PARAMS) {
      const t = tiles[k], v = paramView(k, p);
      t.lab.textContent = v.label;
      setBadge(t.badge, v.mode);
      t.badge.className = `rv-param-mode ${v.mode || ''}`;
      t.val.textContent = v.value;
      t.b.classList.toggle('warn', !!v.warn);
      t.b.classList.toggle('active', openParam === k);
      t.meter.hidden = v.meter == null;
      if (v.meter != null) {
        t.meter.firstChild.style.left = `${((clamp(v.meter, -2, 2) + 2) / 4) * 100}%`;
        t.meter.classList.toggle('warn', Math.abs(v.meter) > 1);
      }
    }
    const lk = tiles.lock.b, on = p.settings.lockOnRecord;
    lk.classList.toggle('on', on);
    // In place (it used to be re-set on every update, which swallowed clicks on it).
    if (lk.dataset.on !== String(on)) {
      lk.dataset.on = String(on);
      lk.innerHTML = `<span class="rv-param-top"><span class="rv-param-label">On record</span></span><span class="rv-param-value small">${on ? 'AE/AWB lock' : 'Free'}</span>`;
    }
    if (pendingManual && !p.settings.cinematic) {
      const kind = pendingManual;
      if (kind === 'exposure' && canManualExposure(p)) {
        pendingManual = null;
        setExposure('manual', p.iso > 0 ? p.iso : null, p.shutter > 0 ? p.shutter : null, null);
      } else if (kind === 'wb' && canManualWB(p)) {
        pendingManual = null;
        setWB('manual', p.temperature, p.tint);
      } else if (kind === 'focus' && canManualFocus(p)) {
        pendingManual = null;
        setFocus('manual', p.lensPosition);
      }
    }
    if (openParam) updatePop();
  } else {
    pendingManual = null;
    if (openParam) closePop();
  }
  // Lenses
  const lk = JSON.stringify([p?.capabilities?.lenses, p?.settings?.lens, p?.isRecording]);
  rebuild('lenses', lk, el.lenses, () => {
    if (p) {
      for (const l of p.capabilities.lenses) {
        const b = h('button', `rv-lens${p.settings.lens === l ? ' on' : ''}`);
        b.title = LABEL.lensLong[l] || l;
        if (l === 'front') b.append(svg(ICON.flip)); else b.textContent = LABEL.lens[l] || l;
        b.disabled = p.isRecording;
        b.addEventListener('click', () => apply((n) => { n.lens = l; }));
        el.lenses.append(b);
      }
    }
  });
  // Transport
  const r = recording();
  el.recBtn.classList.toggle('on', r);
  el.recBtn.disabled = (!connected() || !P()?.sessionRunning) && !r;
  el.recBtn.setAttribute('aria-label', r ? 'Stop' : 'Record');
  el.tc.textContent = timecode(p?.recordingSeconds || 0);
  el.tc.classList.toggle('live', r);
  el.recHint.textContent = r ? 'Stop · ⌘R' : '⌘R';
  el.mark.hidden = !r;
  // Meter
  const a = S?.audio;
  const lv = a?.running && a.levels?.length ? a.levels.slice(0, 2) : [];
  el.meterBars.forEach((bar, i) => setMeter(bar, Number(lv.length ? (lv[i] ?? lv[0]) : -90)));
  const dev = a?.devices?.find((d) => d.id === a.selectedID);
  el.meterName.textContent = a?.running && a.noSignal ? 'No mic signal' : a?.running ? (dev?.isDJI ? 'DJI · Mac' : dev?.name || 'Mac input') : a?.permissionDenied ? 'Mic blocked' : 'No mic';
  el.meterName.classList.toggle('warn', !a?.running || !!a.noSignal);
}

// ---------- Param popover ----------
let openParam = null;
let openAnchor = null;
let popParts = null;
let pendingManual = null; // 'exposure' | 'wb' | 'focus' | null: auto-enter manual once Cinematic turns off
function exitCinematicForManual(kind) {
  const q = P();
  if (!q || q.isRecording) return;
  pendingManual = kind;
  apply((n) => { n.cinematic = false; });
}
function closePop() {
  openParam = null;
  openAnchor = null;
  popParts = null;
  el.pop.hidden = true;
  el.pop.innerHTML = '';
  Object.values(tiles).forEach((t) => t.b.classList.remove('active'));
}
function placePop(anchor) {
  if (!anchor || el.pop.hidden) return;
  const a = anchor.getBoundingClientRect(), v = el.view.getBoundingClientRect();
  const w = el.pop.offsetWidth, hh = el.pop.offsetHeight;
  const left = clamp(a.left + a.width / 2 - w / 2 - v.left, 10, v.width - w - 10);
  el.pop.style.left = `${left}px`;
  el.pop.style.top = `${a.top - v.top - hh - 10}px`;
}
function openPop(k, anchor, opts = {}) {
  const p = P();
  if (!p) return;
  closePop();
  openParam = k;
  openAnchor = anchor;
  anchor.classList.add('active');
  el.pop.innerHTML = '';
  el.pop.hidden = false;
  popParts = buildPop(k, p, opts);
  el.pop.append(...popParts.nodes);
  placePop(anchor);
}
function updatePop() { const p = P(); if (p && popParts?.update) popParts.update(p); }
document.addEventListener('mousedown', (e) => {
  if (!openParam) return;
  if (el.pop.contains(e.target) || e.target.closest?.('.rv-param')) return;
  closePop();
}, true);

function evMeter() {
  const m = h('div', 'rv-evbar');
  const marks = h('div', 'rv-evbar-marks');
  for (const t of ['−2', '−1', '0', '+1', '+2']) marks.append(h('span', '', t));
  const track = h('div', 'rv-evbar-track');
  const dot = h('i');
  track.append(dot);
  m.append(track, marks);
  return { el: m, set(ev) { dot.style.left = `${((clamp(ev, -2, 2) + 2) / 4) * 100}%`; dot.classList.toggle('warn', Math.abs(ev) > 1); } };
}
function unavailManualNote(kind, q) {
  const box = h('div', 'rv-pop-body');
  const label = kind === 'exposure' ? 'Manual ISO & shutter aren’t' : kind === 'wb' ? 'Manual white balance isn’t' : 'Manual focus isn’t';
  if (q.settings?.cinematic) {
    const why = kind === 'focus'
      ? 'Cinematic mode owns focus for subject tracking and blur.'
      : 'iOS’s multi-camera Cinematic mode only allows Auto and Lock.';
    box.append(h('p', 'rv-note', `${label} available in Cinematic mode. ${why}`));
    const btn = h('button', 'rv-btn primary small', 'Turn off Cinematic & use Manual');
    btn.disabled = !!q.isRecording;
    if (q.isRecording) btn.title = 'Stop recording first to change camera mode';
    btn.addEventListener('click', () => exitCinematicForManual(kind));
    const row = h('div', 'rv-row');
    row.append(btn);
    box.append(row);
  } else {
    box.append(h('p', 'rv-note', `${label} supported on this camera.`));
  }
  return box;
}
function buildPop(k, p, { showManual = false } = {}) {
  const title = (t) => h('div', 'rv-pop-title', t);
  const MODES = [['auto', 'Auto'], ['locked', 'Lock'], ['manual', 'Manual']];
  if (k === 'iso' || k === 'shutter' || k === 'ev') {
    const body = h('div', 'rv-pop-body');
    let wantUnavail = showManual && !canManualExposure(p);
    const shownMode = (q) => (wantUnavail && !canManualExposure(q) ? 'manual' : q.exposureMode);
    const m = seg(MODES, shownMode(p), (mode) => {
      const q = P(); if (!q) return;
      if (mode === 'manual' && !canManualExposure(q)) {
        wantUnavail = true;
        sync(q);
        return;
      }
      wantUnavail = false;
      pendingManual = null;
      setExposure(mode, mode === 'manual' && q.iso > 0 ? q.iso : null, mode === 'manual' && q.shutter > 0 ? q.shutter : null, mode === 'auto' ? q.bias : null);
    });
    const ev = evMeter();
    let builtKey = '', parts = {};
    const build = (q) => {
      const c = q.capabilities;
      const sm = shownMode(q);
      const can = canManualExposure(q);
      builtKey = JSON.stringify([sm, can, !!q.settings?.cinematic, !!q.isRecording, c.minISO, c.maxISO, c.minShutter, c.maxShutter, c.minBias, c.maxBias]);
      body.innerHTML = '';
      parts = {};
      if (sm === 'manual' && !can) {
        body.append(unavailManualNote('exposure', q));
      } else if (sm === 'auto') {
        parts.bias = slider({ label: 'Compensation', min: c.minBias, max: c.maxBias, value: q.bias, fmt: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} EV`, onInput: (v) => setExposure('auto', null, null, Math.round(v * 10) / 10) });
        body.append(parts.bias.el);
      } else if (sm === 'manual') {
        parts.iso = slider({ label: 'ISO', min: c.minISO, max: c.maxISO, value: q.iso, log: true, fmt: (v) => String(Math.round(v)), onInput: (v) => { const z = P(); if (!z) return; setExposure('manual', v, z.shutter > 0 ? z.shutter : null, null); } });
        const opts = shutterOptions(c);
        const row = h('div', 'rv-shutter');
        const sel = h('select');
        opts.forEach((o) => { const op = h('option', '', shutterLabel(o)); op.value = String(o); sel.append(op); });
        const send = (i) => { if (!opts.length) return; const z = P(); if (!z) return; setExposure('manual', z.iso > 0 ? z.iso : null, opts[clamp(i, 0, opts.length - 1)], null); };
        sel.addEventListener('change', () => { send(opts.indexOf(+sel.value)); sel.blur(); });
        const prev = h('button', 'rv-btn small', '‹'), next = h('button', 'rv-btn small', '›');
        prev.addEventListener('click', () => { const z = P(); if (!z) return; send(closestIndex(z.shutter, opts) - 1); });
        next.addEventListener('click', () => { const z = P(); if (!z) return; send(closestIndex(z.shutter, opts) + 1); });
        const d180 = h('button', 'rv-btn small accent', '180°');
        d180.title = 'Shutter = 1 / (2 × frame rate)';
        d180.addEventListener('click', () => { const z = P(); if (!z) return; send(closestIndex(1 / (2 * (z.settings?.fps || 30)), opts)); });
        row.append(h('span', 'rv-label', 'Shutter'), prev, sel, next, d180);
        parts.shutter = { set(v) { if (opts.length && document.activeElement !== sel) sel.value = String(opts[closestIndex(v, opts)]); } };
        parts.shutter.set(q.shutter);
        body.append(parts.iso.el, row);
      } else {
        parts.held = h('p', 'rv-note');
        body.append(parts.held);
      }
      placePop(openAnchor);
    };
    const sync = (q) => {
      const can = canManualExposure(q);
      if (can) wantUnavail = false;
      const c = q.capabilities;
      const sm = shownMode(q);
      m.set(sm);
      m.setMuted('manual', !can, q.settings?.cinematic ? 'Not available in Cinematic mode' : 'Not supported on this camera');
      const key = JSON.stringify([sm, can, !!q.settings?.cinematic, !!q.isRecording, c.minISO, c.maxISO, c.minShutter, c.maxShutter, c.minBias, c.maxBias]);
      if (key !== builtKey) build(q);
      parts.bias?.set(q.bias);
      parts.iso?.set(q.iso);
      parts.shutter?.set(q.shutter);
      if (parts.held) parts.held.textContent = `Held at ISO ${Math.round(q.iso)}, ${shutterLabel(q.shutter)}.`;
      ev.set(q.exposureOffset);
    };
    sync(p);
    return { nodes: [title('Exposure'), m.el, body, ev.el], update: sync };
  }
  if (k === 'wb' || k === 'tint') {
    const body = h('div', 'rv-pop-body');
    let manual = false;
    let wantUnavail = showManual && !canManualWB(p);
    const shown = (q) => {
      if (!canManualWB(q)) return wantUnavail ? 'manual' : q.wbMode;
      return q.wbMode === 'locked' && manual ? 'manual' : q.wbMode;
    };
    const m = seg(MODES, shown(p), (mode) => {
      const q = P(); if (!q) return;
      if (mode === 'manual' && !canManualWB(q)) { wantUnavail = true; sync(q); return; }
      wantUnavail = false;
      pendingManual = null;
      manual = mode === 'manual';
      setWB(mode, q.temperature, q.tint);
    });
    const temp = slider({ label: 'Temperature', min: 2000, max: 10000, value: p.temperature, fmt: (v) => `${Math.round(v)} K`, trackClass: 'track-temp', onInput: (v) => { manual = true; const q = P(); if (!q || !canManualWB(q)) return; setWB('manual', v, q.tint); } });
    const tint = slider({ label: 'Tint', min: -150, max: 150, value: p.tint, fmt: (v) => `${v >= 0 ? '+' : ''}${Math.round(v)}`, trackClass: 'track-tint', onInput: (v) => { manual = true; const q = P(); if (!q || !canManualWB(q)) return; setWB('manual', q.temperature, v); } });
    const presets = h('div', 'rv-presets');
    const PRE = [['Tungsten', 3200], ['Fluoresc.', 4300], ['Daylight', 5600], ['Cloudy', 6500]];
    const pbtn = PRE.map(([name, k2]) => {
      const b = h('button', 'rv-preset');
      b.append(h('b', '', `${k2}`), h('span', '', name));
      b.addEventListener('click', () => { const q = P(); if (!q || !canManualWB(q)) return; manual = true; setWB('manual', k2, 0); });
      presets.append(b);
      return [k2, b];
    });
    let builtKey = '', held = null;
    const sync = (q) => {
      const can = canManualWB(q);
      if (can && wantUnavail) { wantUnavail = false; manual = true; }
      const sm = shown(q);
      m.set(sm);
      m.setMuted('manual', !can, q.settings?.cinematic ? 'Not available in Cinematic mode' : 'Not supported on this camera');
      const key = JSON.stringify([can, sm === 'manual' && !can, !can && sm === 'locked', !!q.settings?.cinematic, !!q.isRecording]);
      if (key !== builtKey) {
        builtKey = key;
        body.innerHTML = '';
        held = null;
        if (can) {
          body.append(temp.el, tint.el, presets);
        } else if (sm === 'manual') {
          body.append(unavailManualNote('wb', q));
        } else {
          held = h('p', 'rv-note');
          body.append(held);
        }
        placePop(openAnchor);
      }
      if (can) {
        temp.set(q.temperature); tint.set(q.tint);
        for (const [k2, b] of pbtn) b.classList.toggle('on', Math.abs(Math.round(q.temperature) - k2) < 30 && q.wbMode !== 'auto');
      } else if (held) {
        held.textContent = q.wbMode === 'locked'
          ? `Held at ${Math.round(q.temperature)} K, tint ${q.tint >= 0 ? '+' : ''}${Math.round(q.tint)}.`
          : `Auto (${Math.round(q.temperature)} K, tint ${q.tint >= 0 ? '+' : ''}${Math.round(q.tint)}).`;
      }
    };
    sync(p);
    return { nodes: [title('White balance'), m.el, body], update: sync };
  }
  if (k === 'focus') {
    const body = h('div', 'rv-pop-body');
    let manual = false;
    let wantUnavail = showManual && !canManualFocus(p);
    const shown = (q) => {
      if (!canManualFocus(q)) return wantUnavail ? 'manual' : q.focusMode;
      return q.focusMode === 'locked' && manual ? 'manual' : q.focusMode;
    };
    const m = seg(MODES, shown(p), (mode) => {
      const q = P(); if (!q) return;
      if (mode === 'manual' && !canManualFocus(q)) { wantUnavail = true; sync(q); return; }
      wantUnavail = false;
      pendingManual = null;
      manual = mode === 'manual';
      setFocus(mode, q.lensPosition);
    });
    const d = slider({ label: 'Distance', min: 0, max: 1, value: p.lensPosition, fmt: (v) => (v < 0.02 ? 'Near' : v > 0.98 ? 'Far' : v.toFixed(2)), onInput: (v) => { manual = true; const q = P(); if (!q || !canManualFocus(q)) return; setFocus('manual', v); } });
    const tip = h('p', 'rv-note', 'Click the image to focus and meter on a point.');
    let builtKey = '';
    const sync = (q) => {
      const can = canManualFocus(q);
      if (can && wantUnavail) { wantUnavail = false; manual = true; }
      const sm = shown(q);
      m.set(sm);
      m.setMuted('manual', !can, q.settings?.cinematic ? 'Not available in Cinematic mode' : 'Not supported on this camera');
      const key = JSON.stringify([can, sm === 'manual' && !can, !!q.settings?.cinematic, !!q.isRecording]);
      if (key !== builtKey) {
        builtKey = key;
        body.innerHTML = '';
        if (can) {
          body.append(d.el, tip);
        } else if (sm === 'manual') {
          body.append(unavailManualNote('focus', q));
        } else {
          body.append(h('p', 'rv-note', q.settings?.cinematic ? 'Cinematic tracks subjects automatically. Click a subject to track it, or switch to Lock.' : 'Click the image to focus and meter on a point.'));
        }
        placePop(openAnchor);
      }
      if (can) d.set(q.lensPosition);
    };
    sync(p);
    return { nodes: [title('Focus'), m.el, body], update: sync };
  }
  if (k === 'zoom') {
    const c = p.capabilities;
    const max = Math.max(c.minZoom + 0.1, Math.min(c.maxZoom, 10));
    const z = slider({ label: 'Zoom', min: c.minZoom, max, value: p.zoom, log: true, fmt: (v) => `${v.toFixed(2)}×`, onInput: (v) => setZoom(v) });
    const presets = h('div', 'rv-presets');
    const pb = [1, 1.5, 2, 3].map((f) => { const b = h('button', 'rv-preset', `${f}×`); b.addEventListener('click', () => setZoom(f)); presets.append(b); return [f, b]; });
    return {
      nodes: [title('Zoom'), z.el, presets, h('p', 'rv-note', 'Digital zoom on the selected lens. Switch lenses next to the record button.')],
      update(q) { z.set(q.zoom); for (const [f, b] of pb) b.classList.toggle('on', Math.abs(q.zoom - f) < 0.02); },
    };
  }
  return { nodes: [] };
}

// ---------- Sidebar ----------
el.tabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  store.set('recTab', tab);
  sig.takes = sig.setup = '';
  render();
  if (tab === 'transcript') renderTranscript(true);
});
function renderTabs() {
  for (const b of el.tabs.querySelectorAll('button')) b.classList.toggle('on', b.dataset.tab === tab);
  for (const t of ['transcript', 'takes', 'setup']) $(`#rv-pane-${t}`).hidden = t !== tab;
  el.takesDot.hidden = !(S?.takes || []).some((t) => t.status === 'downloading' || t.status === 'syncing');
}

const STATUS_TINT = { starting: 'red', recording: 'red', finishing: 'red', downloading: 'amber', syncing: 'amber', done: 'green', failed: 'warn' };
function takeName(t) {
  const m = /^TAKE_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(t.id);
  if (!m) return t.id;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
}
function renderTakes() {
  const takes = (S?.takes || []).filter((t) => t.inProject || ['starting', 'recording', 'finishing', 'downloading', 'syncing'].includes(t.status));
  const dl = S?.link?.download;
  const files = S?.link?.files || [];
  // Download progress is updated in place below, not part of the key (it used to rebuild the list 200 times
  // per download, swallowing clicks on every button in it).
  // Same for a take's progress line (a Cinematic render or a sync reports every percent).
  const k = JSON.stringify([takes.map((t) => ({ ...t, detail: !!t.detail })), dl?.name, files, folder, host.title(projectId), TR?.takeID, connected()]);
  const pane = el.paneTakes;
  // Don't rebuild under an open confirmation.
  if (!pane.querySelector('.confirming')) rebuild('takes', k, pane, () => buildTakes(takes, dl, files));
  if (takesProgress && dl) {
    takesProgress.fill.style.transform = `scaleX(${clamp(dl.received / Math.max(1, dl.total), 0, 1)})`;
    const text = `${bytes(dl.received)} of ${bytes(dl.total)}`;
    if (takesProgress.text.textContent !== text) takesProgress.text.textContent = text;
  }
  for (const t of takes) {
    const p = takeDetails.get(t.id);
    if (p && t.detail && p.textContent !== t.detail) p.textContent = t.detail;
  }
}
/** A take recorded for the wrong video: pick the right one, and its files go there. */
function moveTake(t) {
  const b = h('label', 'rv-btn small rv-move');
  const pick = h('select');
  pick.setAttribute('aria-label', 'Move this take to another video');
  b.title = 'Move this take to another video';
  b.append(svg(ICON.move), h('span', '', 'Move'), pick);
  const from = projectId;
  // Filled when you open it: the list of videos changes more often than the list of takes.
  const fill = () => {
    pick.replaceChildren();
    const first = h('option', '', 'Move to…');
    first.disabled = first.selected = true;
    pick.append(first);
    for (const v of host.others()) { const o = h('option', '', v.title); o.value = v.id; pick.append(o); }
  };
  fill();
  pick.addEventListener('mousedown', fill);
  pick.addEventListener('change', async () => {
    const to = pick.value;
    pick.disabled = true;
    pick.blur();
    let r;
    try { r = await rec.moveTake(from, to, t.id); } catch (e) { r = { ok: false, error: String(e) }; }
    pick.disabled = false;
    fill();
    if (!r.ok) { host.toast(r.error, 'error'); return; }
    host.toast(`The take is in ${host.title(to)} now.`);
    host.moved();
    sig.takes = '';
    schedule();
  });
  return b;
}
let host = { others: () => [], title: () => '', toast() {}, moved() {} };
const takeDetails = new Map();
let takesProgress = null;
function buildTakes(takes, dl, files) {
  const pane = el.paneTakes;
  takesProgress = null;
  takeDetails.clear();

  const head = h('div', 'rv-sec-head');
  head.append(h('h4', '', 'Takes for'));
  const reveal = h('button', 'rv-icbtn');
  reveal.title = 'Show the project folder in Finder';
  reveal.append(svg(ICON.folder));
  reveal.addEventListener('click', () => projectId && desk.revealProject(projectId));
  head.append(reveal);
  pane.append(head);
  const name = h('p', 'rv-for', host.title(projectId) || 'This video');
  name.title = name.textContent;
  pane.append(name);
  if (folder) { const p = h('p', 'rv-path', `\u200E${folder.replace(/^\/Users\/[^/]+/, '~')}/Recordings\u200E`); p.title = `${folder}/Recordings`; pane.append(p); }
  if (!takes.length) pane.append(h('p', 'rv-empty', 'Press record (⌘R). Each take gets its own folder in the project, with the synced video, its transcript and all the originals.'));
  const list = h('ul', 'rv-takes');
  for (const t of takes) {
    const li = h('li', `rv-take ${STATUS_TINT[t.status] || ''}${t.id === TR?.takeID ? ' shown' : ''}`);
    const top = h('div', 'rv-take-top');
    top.append(h('i', 'rv-dot'), h('b', '', takeName(t)), h('span', 'rv-take-status', t.label));
    li.append(top);
    if (!t.inProject) li.append(h('p', 'rv-take-detail', 'Recorded into another project.'));
    if (t.status === 'downloading' && dl?.name === t.id + '.mov') {
      const bar = h('div', 'rv-progress');
      const fill = h('i');
      bar.append(fill);
      const text = h('p', 'rv-take-detail mono', '');
      li.append(bar, text);
      takesProgress = { fill, text };
    }
    if (t.failure) li.append(h('p', 'rv-take-fail', t.failure));
    if (t.detail) { const d = h('p', 'rv-take-detail', t.detail); takeDetails.set(t.id, d); li.append(d); }
    if (t.status === 'done' || t.status === 'failed') {
      const row = h('div', 'rv-row');
      const fin = h('button', 'rv-btn small'); fin.append(svg(ICON.folder), h('span', '', 'Show'));
      // Revealed by the app (open -R), not by the recorder engine: a background helper process can't reliably
      // bring Finder forward.
      fin.addEventListener('click', () => desk.edit.revealPath(t.output || t.folder));
      const rs = h('button', 'rv-btn small'); rs.append(svg(ICON.resync), h('span', '', 'Re-sync'));
      rs.addEventListener('click', () => cmd('resync', { id: t.id }));
      row.append(fin, rs);
      if (t.status === 'done' && t.id.startsWith('TAKE_')) {
        const tr = h('button', 'rv-btn small'); tr.append(svg(ICON.text), h('span', '', 'Transcript'));
        tr.addEventListener('click', () => { cmd('showTranscript', { id: t.id }); tab = 'transcript'; store.set('recTab', tab); render(); renderTranscript(true); });
        row.append(tr);
      }
      if (t.inProject) row.append(moveTake(t));
      li.append(row);
    }
    list.append(li);
  }
  pane.append(list);

  const ph = h('div', 'rv-sec-head');
  ph.append(h('h4', '', 'On the iPhone'));
  const refresh = h('button', 'rv-icbtn');
  refresh.title = 'Refresh';
  refresh.append(svg(ICON.refresh));
  refresh.disabled = !connected();
  refresh.addEventListener('click', () => cmd('listFiles'));
  ph.append(refresh);
  pane.append(ph);
  if (!connected()) pane.append(h('p', 'rv-empty', 'Connect the iPhone to see recordings made on it.'));
  else if (!files.length) pane.append(h('p', 'rv-empty', 'No recordings on the iPhone.'));
  const fl = h('ul', 'rv-files');
  for (const f of files) {
    const li = h('li');
    const info = h('div', 'rv-file-info');
    info.append(h('b', '', f.name), h('span', '', bytes(f.size)));
    const imp = h('button', 'rv-btn small'); imp.append(svg(ICON.download), h('span', '', 'Import'));
    imp.title = 'Copy into this project and recover any matching Mac audio';
    imp.addEventListener('click', () => cmd('import', { name: f.name }));
    const del = h('button', 'rv-icbtn danger'); del.append(svg(ICON.trash)); del.title = 'Delete from the iPhone';
    del.addEventListener('click', () => {
      li.classList.add('confirming');
      li.innerHTML = '';
      const q = h('span', 'rv-confirm', `Delete ${f.name} from the iPhone?`);
      const yes = h('button', 'rv-btn small danger', 'Delete');
      const no = h('button', 'rv-btn small', 'Cancel');
      yes.addEventListener('click', () => { cmd('deleteRemote', { name: f.name }); li.classList.remove('confirming'); sig.takes = ''; });
      no.addEventListener('click', () => { li.classList.remove('confirming'); sig.takes = ''; renderTakes(); });
      li.append(q, yes, no);
    });
    li.append(info, imp, del);
    fl.append(li);
  }
  pane.append(fl);
}

function section(title) { const s = h('section', 'rv-sec'); s.append(h('h4', '', title)); return s; }
function field(label, control) { const r = h('div', 'rv-field'); r.append(h('span', 'rv-label', label), control); return r; }
function nativeSelect(options, value, onPick, disabled) {
  const sel = h('select', 'rv-select');
  for (const [v, l] of options) { const o = h('option', '', l); o.value = v == null ? '' : String(v); if ((v ?? '') === (value ?? '')) o.selected = true; sel.append(o); }
  sel.disabled = !!disabled;
  // Let go of focus once picked, so the pane can update again (it waits while a dropdown has focus).
  sel.addEventListener('change', () => { onPick(sel.value === '' ? null : sel.value); sel.blur(); });
  sel.addEventListener('blur', () => schedule());
  return sel;
}
let setupMeters = [];
function renderSetup() {
  const a = S?.audio, st = S?.settings, p = P(), inst = S?.installer, link = S?.link;
  // Only what the pane shows as controls goes in the key: live numbers (levels, the USB clock) are updated in
  // place below. With the clock's jitter in the key the pane was rebuilt many times a second, so nothing could
  // be clicked or picked.
  // The speech model's download percentage too; the channel count does decide how many meters there are.
  const k = JSON.stringify([a && { ...a, levels: a.levels?.length || 0, recording: null }, st && { ...st, modelStatus: !!st.modelStatus }, p && [p.settings.orientation, p.isRecording, p.activeFormat, p.micName], inst, link && [link.attached, link.status, !!link.clockRTT], running]);
  rebuild('setup', k, el.paneSetup, () => buildSetup(a, st, p, inst, link));
  const lv = a?.levels || [];
  setupMeters.forEach(({ bar, num }, i) => setMeter(bar, Number(lv[i] ?? -90), num));
  if (setupModel && st?.modelStatus && setupModel.textContent !== st.modelStatus) setupModel.textContent = st.modelStatus;
  if (setupClock) {
    const text = link?.clockRTT ? `USB clock sync ±${(link.clockRTT * 500).toFixed(2)} ms` : '';
    if (setupClock.textContent !== text) setupClock.textContent = text;
  }
}
let setupClock = null, setupModel = null;
function buildSetup(a, st, p, inst, link) {
  const pane = el.paneSetup;
  setupMeters = [];
  setupClock = null;
  setupModel = null;
  // Input
  const inp = section('Microphone on this Mac');
  if (a) {
    const opts = [[null, 'None'], ...a.devices.map((d) => [d.id, d.isDJI ? `${d.name} · DJI` : d.name])];
    inp.append(nativeSelect(opts, a.selectedID, (id) => cmd('audioDevice', { id })));
    if (a.permissionDenied) inp.append(h('p', 'rv-note warn', 'Microphone access is off. Turn on Content Desk in System Settings › Privacy & Security › Microphone.'));
    if (a.running) {
      const meters = h('div', 'rv-meters');
      const n = Math.max(1, a.levels?.length || 2);
      for (let i = 0; i < n; i++) {
        const row = h('div', 'rv-meter-row');
        const bar = h('i');
        const track = h('div', 'rv-meter-track'); track.append(bar);
        const num = h('span', 'mono', '');
        row.append(h('span', 'mono dim', n === 2 ? (i ? 'R' : 'L') : String(i + 1)), track, num);
        meters.append(row);
        setupMeters.push({ bar, num });
      }
      inp.append(meters, h('p', 'rv-note mono', a.format || ''));
      inp.append(toggle('Monitor through Mac output', a.monitor, (on) => cmd('monitor', { on })));
    } else if (!a.permissionDenied && a.selectedID) {
      inp.append(h('p', 'rv-note', 'The input starts while the Record step is open.'));
    }
    const dji = a.devices.find((d) => d.id === a.selectedID)?.isDJI;
    if (!dji && /DJI/i.test(p?.micName || '')) inp.append(h('p', 'rv-note', 'The DJI receiver is plugged into the iPhone. That works too (audio goes straight into the video), but plug it into the Mac to record it here.'));
  } else inp.append(h('p', 'rv-note', running ? 'Waiting for the recorder…' : 'The recorder isn’t running.'));
  pane.append(inp);

  // Transcript
  if (st) {
    const tr = section('Transcript & markers');
    tr.append(toggle('Live transcript', st.transcribe, (v) => cmd('setting', { key: 'transcribe', value: v }), { hint: 'On this Mac, with Apple’s on-device speech models' }));
    if (st.transcribe) {
      let langs = st.languages.map((l) => [l.id, l.name]);
      if (!langs.some(([id]) => id === st.language)) langs = [[st.language, st.language], ...langs];
      tr.append(field('Language', nativeSelect(langs, st.language, (v) => cmd('setting', { key: 'language', value: v }))));
      if (st.modelStatus) { setupModel = h('p', 'rv-note', st.modelStatus); tr.append(setupModel); }
    }
    tr.append(slider({ label: 'Split at pauses longer than', min: 0.4, max: 8, log: true, value: st.minPause, fmt: (v) => `${v.toFixed(1)} s`, onInput: () => {}, onCommit: (v) => cmd('setting', { key: 'minPause', value: Math.round(v * 10) / 10 }) }).el);
    tr.append(slider({ label: 'Finger-snap sensitivity', min: 0, max: 1, value: st.snapSensitivity, fmt: (v) => (v < 0.34 ? 'Strict' : v < 0.67 ? 'Normal' : 'Sensitive'), onInput: () => {}, onCommit: (v) => cmd('setting', { key: 'snapSensitivity', value: v }) }).el);
    tr.append(h('p', 'rv-note', 'Snap your fingers after a mistake (or press ⌘E): what you just said turns red and is split off there, and the editor cuts it. Click a red mark to remove it, or ✂ on any segment to add one. Each take gets a transcript (.md, .json, .srt) timed to the final video, ready to hand to an AI editor.'));
    pane.append(tr);
  }

  // Recording
  if (p) {
    const r = section('Recording');
    r.append(field('Orientation', nativeSelect(Object.entries(LABEL.orientation), p.settings.orientation, (v) => apply((n) => { n.orientation = v; }), p.isRecording)));
    if (p.activeFormat) r.append(h('p', 'rv-note mono', p.activeFormat));
    pane.append(r);
  }

  // Output
  if (st) {
    const o = section('Output');
    o.append(toggle('Keep the iPhone mic as a muted 2nd track', st.keepScratch, (v) => cmd('setting', { key: 'keepScratch', value: v })));
    o.append(toggle('Delete from the iPhone after copying', st.deleteFromPhone, (v) => cmd('setting', { key: 'deleteFromPhone', value: v })));
    setupClock = h('p', 'rv-note mono', '');
    o.append(setupClock);
    pane.append(o);
  }

  // iPhone
  const ip = section('iPhone · TetherCam');
  if (p?.micName) ip.append(h('p', 'rv-note', `Reference mic: ${p.micName}`));
  if (inst) {
    if (!inst.sourceFound) ip.append(h('p', 'rv-note warn', 'TetherCam’s project (recorder/ in the Content Desk checkout) wasn’t found, so it can’t be renewed automatically.'));
    ip.append(h('p', 'rv-note', inst.signedUntil
      ? `Signed until ${new Date(inst.signedUntil).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} · renews automatically`
      : 'Signing: unknown'));
    if (inst.message) ip.append(h('p', `rv-note ${inst.working ? 'accent' : 'warn'}`, inst.message));
    const row = h('div', 'rv-row');
    const open = h('button', 'rv-btn small', 'Open TetherCam');
    const re = h('button', 'rv-btn small', 'Re-sign & reinstall');
    open.disabled = re.disabled = !link?.attached || inst.working;
    open.addEventListener('click', () => cmd('openOnPhone'));
    re.addEventListener('click', () => cmd('reinstall'));
    row.append(open, re);
    ip.append(row);
  }
  pane.append(ip);
}

// ---------- Transcript ----------
// The transcript is a stack that only ever moves smoothly: rows are updated in place (never torn down and rebuilt),
// new ones unfold at the bottom, removed ones fold away, the list glides to the newest line, and words still being
// heard stay on screen until their final text lands, so nothing blinks or jumps.
const TR_ANIM = { enter: 340, exit: 220 };
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let trTakeID = null;
let trRows = [];          // one entry per segment index (see makeRow)
const trTail = { empty: null, err: null };
let trFollow = true;      // keep the newest line in view; off while you scroll back through the take
let trGlide = 0, trGlideUntil = 0;
let trHeld = { text: '', base: '', until: 0 }, trHeldTimer = 0;
let trSpeaking = false;
let trHead = null;

el.trList.addEventListener('wheel', (e) => { if (e.deltaY < 0) { trFollow = false; } }, { passive: true });
el.trList.addEventListener('scroll', () => {
  const l = el.trList;
  if (l.scrollHeight - l.scrollTop - l.clientHeight < 40) trFollow = true;
}, { passive: true });

function glideToBottom(instant) {
  const l = el.trList;
  if (instant || reduceMotion()) { cancelAnimationFrame(trGlide); trGlide = 0; l.scrollTop = l.scrollHeight; return; }
  trGlideUntil = performance.now() + TR_ANIM.enter + 80;   // rows still unfolding keep growing the list
  if (trGlide) return;
  const step = () => {
    const target = l.scrollHeight - l.clientHeight;
    const d = target - l.scrollTop;
    if (!trFollow || (Math.abs(d) < 1 && performance.now() > trGlideUntil)) { trGlide = 0; return; }
    if (Math.abs(d) >= 1) l.scrollTop += Math.sign(d) * Math.max(1, Math.abs(d) * 0.2);
    trGlide = requestAnimationFrame(step);
  };
  trGlide = requestAnimationFrame(step);
}

function unfold(node) {
  if (reduceMotion()) return;
  const hgt = node.offsetHeight;
  node.style.overflow = 'hidden';
  const a = node.animate(
    [{ height: '0px', opacity: 0, transform: 'translateY(10px)' }, { height: `${hgt}px`, opacity: 1, transform: 'none' }],
    { duration: TR_ANIM.enter, easing: 'cubic-bezier(.2,.8,.2,1)' });
  a.onfinish = a.oncancel = () => { node.style.overflow = ''; };
}
function foldAway(node) {
  if (reduceMotion() || !node.isConnected) { node.remove(); return; }
  const hgt = node.offsetHeight;
  node.style.overflow = 'hidden';
  node.style.pointerEvents = 'none';
  const a = node.animate([{ height: `${hgt}px`, opacity: 1 }, { height: '0px', opacity: 0 }],
    { duration: TR_ANIM.exit, easing: 'ease-in', fill: 'forwards' });
  a.onfinish = () => node.remove();
}

function renderTranscriptHeader(t) {
  if (!trHead || !trHead.root.isConnected) {
    el.trHead.innerHTML = '';
    const live = h('span', 'rv-live'), dot = h('i'), label = h('span', 'rv-live-label');
    live.append(dot, label);
    const take = h('span', 'rv-tr-take');
    const right = h('span', 'rv-tr-stats');
    const snaps = h('span', 'red'), retakes = h('span', 'amber'), count = h('span', '');
    right.append(snaps, retakes, count);
    el.trHead.append(live, take, right);
    trHead = { root: live, live, label, take, snaps, retakes, count };
  }
  const H = trHead;
  H.live.hidden = !t?.live;
  H.take.hidden = !!t?.live;
  if (t?.live) {
    // Hysteresis: the gap between two syllables isn't a pause, so the light doesn't flicker while you talk.
    if (t.silence <= 0.25) trSpeaking = true;
    else if (t.silence >= 0.7) trSpeaking = false;
    H.live.classList.toggle('speaking', trSpeaking);
    H.live.classList.toggle('split', t.silence >= t.minPause);
    const text = trSpeaking ? 'speaking' : `pause ${(Math.floor(t.silence * 2) / 2).toFixed(1)} s`;   // half-second steps
    if (H.label.textContent !== text) H.label.textContent = text;
  } else {
    const text = t?.takeID ? takeName({ id: t.takeID }) : 'Transcript';
    if (H.take.textContent !== text) H.take.textContent = text;
  }
  const segs = t?.segments || [];
  const nRetakes = segs.filter((s) => s.retakeOf).length;
  H.snaps.hidden = !t?.snaps; H.snaps.textContent = t?.snaps ? `✂ ${t.snaps}` : '';
  H.retakes.hidden = !nRetakes; H.retakes.textContent = nRetakes ? `↺ ${nRetakes}` : '';
  const c = `${segs.length} segment${segs.length === 1 ? '' : 's'}`;
  if (H.count.textContent !== c) H.count.textContent = c;
}

function makeRow() {
  const item = h('div', 'rv-seg-item');
  const row = h('div', 'rv-seg-row');
  const tc = h('span', 'rv-seg-tc');
  const body = h('div', 'rv-seg-body');
  const txt = h('p', 'rv-seg-text');
  const fin = document.createTextNode('');
  const vol = h('span', 'volatile');
  txt.append(fin, vol);
  body.append(txt);
  const side = h('span', 'rv-seg-side');
  const id = h('span', 'rv-seg-id');
  const mk = h('button', 'rv-seg-mark', '✂');
  mk.title = 'Mark as a mistake (the editor cuts it)';
  side.append(id, mk);
  row.append(tc, body, side);
  item.append(row);
  const r = { item, row, tc, body, txt, fin, vol, newEl: null, id, mk, gap: null, gapText: null, tags: null,
    text: null, volText: null, gapKey: null, tagsKey: null, cls: null, markAt: null };
  mk.addEventListener('click', () => { if (r.markAt != null) cmd('mark', { t: r.markAt }); });
  return r;
}

function setRowText(r, text, vol) {
  if (text === r.text && vol === r.volText) return;
  if (text !== r.text) {
    // Words that just turned final fade in where they are; everything before them stays put.
    const grew = !!r.text && text.startsWith(r.text) && !reduceMotion();
    r.newEl?.remove();
    r.newEl = null;
    r.fin.nodeValue = grew ? r.text : text;
    if (grew) {
      r.newEl = h('span', 'rv-new', text.slice(r.text.length));
      r.txt.insertBefore(r.newEl, r.vol);
    }
    r.text = text;
  }
  r.volText = vol;
  const v = vol ? `${text ? ' ' : ''}${vol}` : (text ? '' : '…');
  if (r.vol.textContent !== v) r.vol.textContent = v;
}

function fillRow(r, s, i, segs, live, vol) {
  const last = i === segs.length - 1;
  const gapKey = s.id > 1 && s.pauseBefore >= 1 ? `${s.pauseBefore.toFixed(1)} s` : '';
  if (gapKey !== r.gapKey) {
    r.gapKey = gapKey;
    if (gapKey) {
      if (!r.gap) { r.gap = h('div', 'rv-gap'); r.gapText = h('span'); r.gap.append(h('i'), r.gapText, h('i')); r.item.prepend(r.gap); }
      r.gapText.textContent = gapKey;
    } else if (r.gap) { r.gap.remove(); r.gap = null; }
  }
  const cls = `rv-seg-row${last ? ' last' : ''}${s.snap != null ? ' snapped' : ''}`;
  if (cls !== r.cls) {
    r.cls = cls;
    r.row.className = cls;
    r.row.title = s.snap != null ? 'Marked as a mistake: the editor cuts it' : '';
  }
  const tc = s.virtual ? '' : timecode(s.start);
  if (r.tc.textContent !== tc) r.tc.textContent = tc;
  const idText = s.virtual ? '' : `#${s.id}`;
  if (r.id.textContent !== idText) r.id.textContent = idText;
  setRowText(r, s.text || '', last ? vol : '');
  const tagsKey = `${s.retakeOf ?? ''}|${s.snap ?? ''}|${s.manual ? 1 : 0}`;
  if (tagsKey !== r.tagsKey) {
    r.tagsKey = tagsKey;
    r.tags?.remove();
    r.tags = null;
    if (s.retakeOf || s.snap != null) {
      r.tags = h('div', 'rv-tags');
      if (s.retakeOf) r.tags.append(h('span', 'rv-tag amber', `↺ retake of #${s.retakeOf}`));
      if (s.snap != null) {
        const tag = h('button', 'rv-tag red', `✂ mistake · ${s.manual ? 'marked' : `snap ${timecode(s.snap)}`}`);
        tag.title = 'Not a mistake? Click to remove the mark';
        const at = s.snap;
        tag.addEventListener('click', () => cmd('mark', { t: at }));
        r.tags.append(tag);
      }
      r.body.append(r.tags);
    }
  }
  const nextStart = segs[i + 1] ? segs[i + 1].start : null;
  const showMark = !s.virtual && s.snap == null && !(last && live);
  r.mk.hidden = !showMark;
  r.markAt = showMark ? Math.min(s.end + 0.05, nextStart != null ? nextStart - 0.05 : s.end + 0.05) : null;
}

/** The words being heard right now. When they turn final the engine clears them a moment before the final text
 *  arrives; holding them until it does (at most 1.5 s) is what keeps the last line from blinking. */
function heardText(t, segs) {
  const v = t?.volatile || '';
  const base = segs.length ? (segs[segs.length - 1].text || '') : '';
  const now = performance.now();
  if (v) { trHeld = { text: v, base, until: now + 1500 }; return v; }
  if (t?.live && trHeld.text && now < trHeld.until && base === trHeld.base && segs.length) {
    clearTimeout(trHeldTimer);
    trHeldTimer = setTimeout(() => reconcileTranscript(false), trHeld.until - now + 20);
    return trHeld.text;
  }
  trHeld.text = '';
  return '';
}

function syncTail(t, shown) {
  const emptyText = !shown
    ? (t?.live ? 'Listening…' : t?.enabled === false ? 'Live transcript is off (Setup).' : 'What you say appears here while you record, split at pauses and finger snaps.')
    : '';
  const errText = t?.error ? `Transcription: ${t.error}` : '';
  let changed = false;
  for (const [k, text, cls] of [['empty', emptyText, 'rv-empty big'], ['err', errText, 'rv-note warn']]) {
    const cur = trTail[k];
    if (text) {
      if (!cur) { trTail[k] = h('p', `${cls} rv-fade-in`, text); el.trList.append(trTail[k]); changed = true; }
      else if (cur.textContent !== text) { cur.textContent = text; changed = true; }
    } else if (cur) { foldAway(cur); trTail[k] = null; changed = true; }
  }
  return changed;
}

function reconcileTranscript(force) {
  if (!visible || tab !== 'transcript') return;
  const t = TR;
  renderTranscriptHeader(t);
  const list = el.trList;
  const takeID = t?.takeID ?? null;
  const reset = force || takeID !== trTakeID;
  if (reset) {
    if (takeID !== trTakeID) trFollow = true;
    trTakeID = takeID;
    trRows = [];
    trTail.empty = trTail.err = null;
    trHeld.text = '';
    list.innerHTML = '';
  }
  const animate = !reset;
  let segs = t?.segments || [];
  const vol = heardText(t, segs);
  // Words heard before the first segment exists go into what becomes that segment's row, so it doesn't jump.
  if (!segs.length && vol) segs = [{ id: 1, start: 0, end: 0, text: '', pauseBefore: 0, virtual: true }];

  let changed = reset;
  while (trRows.length > segs.length) {
    const old = trRows.pop();
    if (animate) foldAway(old.item); else old.item.remove();
    changed = true;
  }
  const anchor = () => trTail.empty || trTail.err || null;
  for (let i = 0; i < segs.length; i++) {
    let r = trRows[i];
    const isNew = !r;
    if (isNew) { r = makeRow(); trRows.push(r); }
    const before = `${r.text}|${r.volText}|${r.cls}|${r.gapKey}|${r.tagsKey}`;
    fillRow(r, segs[i], i, segs, !!t?.live, vol);
    if (isNew) {
      list.insertBefore(r.item, anchor());
      if (animate) unfold(r.item);
      changed = true;
    } else if (before !== `${r.text}|${r.volText}|${r.cls}|${r.gapKey}|${r.tagsKey}`) changed = true;
  }
  if (syncTail(t, segs.length > 0)) changed = true;
  if (changed && (trFollow || t?.live && reset)) glideToBottom(reset);
}

function renderTranscript(force = false) { reconcileTranscript(force); }
function updateTranscriptVolatile() { reconcileTranscript(false); }

// ---------- Engine events ----------
rec.onState((s) => {
  const wasConnected = connected();
  S = s;
  running = true;
  engineError = '';
  if (wasConnected && !connected()) clearFrame();
  schedule();
  listeners.forEach((f) => f());
});
rec.onTranscript((t) => { TR = t; if (visible) requestAnimationFrame(() => renderTranscript()); });
rec.onEvent((e) => {
  if (e.t === 'previewClear') clearFrame();
  if (e.t === 'subjects' && visible) renderSubjects(e.s);
  if (e.t === 'transcriptLive') {
    if (TR && TR.takeID === e.takeID) {
      TR.live = e.live;
      TR.volatile = e.volatile;
      TR.silence = e.silence;
      TR.minPause = e.minPause;
      TR.snaps = e.snaps;
      TR.error = e.error;
      if (visible) requestAnimationFrame(() => updateTranscriptVolatile());
    }
  }
  if (e.t === 'snap' && visible) {
    el.snap.classList.remove('show');
    void el.snap.offsetWidth;
    el.snap.classList.add('show');
  }
});
rec.onEngine((e) => {
  running = !!e.running;
  if (!running) { S = null; clearFrame(); }
  schedule();
  listeners.forEach((f) => f());
});

// ---------- API for app.js ----------
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openParam) { closePop(); e.stopPropagation(); }
}, true);

export const record = {
  /** `h`: { others(), title(id), toast, moved() } from app.js. */
  setup(h) { host = { ...host, ...h }; },
  /** Show the Record step for a project (makes its folder, starts the recorder). */
  async enter(id) {
    projectId = id;
    if (!visible) { openedAt = Date.now(); setTimeout(() => { sig.connect = ''; renderStage(); }, SETTLE_MS + 50); }
    visible = true;
    sig.takes = sig.setup = sig.connect = '';
    layoutFrame();
    const r = await desk.rec.open(id);
    if (!visible || projectId !== id) return r;
    folder = r.folder || '';
    if (!r.ok) { running = false; engineError = r.error || 'Unknown error'; }
    else if (r.rec) {
      running = r.rec.running;
      if (r.rec.state) S = r.rec.state;
      if (r.rec.transcript) TR = r.rec.transcript;
    }
    render();
    renderTranscript(true);
    pump();
    return r;
  },
  leave() {
    if (!visible) return;
    visible = false;
    closePop();
    desk.rec.close();
  },
  get visible() { return visible; },
  get recording() { return recording(); },
  get busy() { return !!S?.busy; },
  setFolder(f) { folder = f || folder; sig.takes = ''; schedule(); },
  toggle() { if (connected() || recording()) cmd('record'); },
  /** While recording: mark what was just said as a mistake, like a finger snap. */
  markMistake() { if (recording()) cmd('mark', {}); },
  onChange(f) { listeners.push(f); },
  /** For screenshots without an iPhone: show a made-up phone state over a test image. */
  _mock(state, transcript) {
    S = { ...(S || {}), ...state };
    if (transcript) TR = transcript;
    running = true;
    hasFrame = true;
    aspect = 16 / 9;
    layoutFrame();
    const g = ctx.createLinearGradient(0, 0, el.canvas.width, el.canvas.height);
    g.addColorStop(0, '#2b3a4a'); g.addColorStop(0.6, '#5a4a3a'); g.addColorStop(1, '#1d1a18');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, el.canvas.width, el.canvas.height);
    sig.bar = sig.connect = sig.lenses = sig.setup = sig.takes = '';
    render();
    renderTranscript();   // not forced: the same reconcile path as live engine updates
  },
};
el.recBtn.addEventListener('click', () => record.toggle());
el.mark.addEventListener('click', () => record.markMistake());
