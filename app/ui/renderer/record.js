// Step 2, Record: the iPhone (TetherCam over USB) as the camera, your mic on this Mac, takes and the live
// transcript. The engine is recorder/ (Swift), run by recorder.rs; this file only draws it and sends commands.
// It does exactly what the standalone Tether app did: same controls, same take folders, same sync.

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
const LABEL = {
  codec: { hevc: 'HEVC', h264: 'H.264', proRes422: 'ProRes 422', proRes422HQ: 'ProRes 422 HQ' },
  color: { sdr: 'SDR', hlg: 'HDR · HLG', appleLog: 'Apple Log' },
  colorLong: { sdr: 'SDR (Rec.709)', hlg: 'HDR (HLG)', appleLog: 'Apple Log' },
  stab: { off: 'Stab off', standard: 'Stab std', cinematic: 'Cinematic', cinematicExtended: 'Cinematic+' },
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
  sel.addEventListener('change', () => { const o = options.find(([v]) => String(v) === sel.value); if (o) onPick(o[0]); });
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
  return { el: s, set(v) { for (const [k, b] of btns) b.classList.toggle('on', k === v); } };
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
      bmp.close?.();
      if (!hasFrame) { hasFrame = true; renderStage(); }
    } catch {
      await new Promise((res) => setTimeout(res, 400));
    }
  }
  pumping = false;
}
function clearFrame() {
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
  if (sig.bar !== k) {
    sig.bar = k;
    el.formats.innerHTML = '';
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
  }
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
  const showConnect = !hasFrame || !connected();
  el.view.classList.toggle('no-frame', showConnect);
  if (showConnect) {
    const c = connectContent();
    const k = JSON.stringify(c);
    if (sig.connect !== k) {
      sig.connect = k;
      el.connect.innerHTML = '';
      const badge = h('div', `rv-connect-badge ${c.tint || ''}`);
      if (c.spin) badge.append(h('span', 'rv-spin')); else badge.append(svg(ICON[c.icon] || ICON.phone));
      el.connect.append(badge, h('h3', '', c.title));
      if (c.sub) el.connect.append(h('p', '', c.sub));
      if (c.actions) {
        const row = h('div', 'rv-row center');
        const open = h('button', 'rv-btn primary', c.trust ? 'I’ve trusted it · open TetherCam' : 'Open TetherCam');
        open.addEventListener('click', () => cmd('openOnPhone'));
        const re = h('button', 'rv-btn', 'Reinstall');
        re.addEventListener('click', () => cmd('reinstall'));
        row.append(open, re);
        el.connect.append(row);
      }
    }
  }
  const p = P();
  el.grid.classList.toggle('show', showGrid && hasFrame);
  el.locked.hidden = !(hasFrame && p?.autoLockedForTake);
  el.recBadge.hidden = !(hasFrame && p?.isRecording);
  if (p?.isRecording) el.recTc.textContent = timecode(p.recordingSeconds);
  renderLevel();
  const msg = S?.link?.message;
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
    case 'iso': setExposure('manual', clamp(p.iso * 2 ** (dir / 3), c.minISO, c.maxISO), p.shutter, null); break;
    case 'shutter': {
      const o = shutterOptions(c);
      if (!o.length) return;
      const j = clamp(closestIndex(p.shutter, o) - dir, 0, o.length - 1); // scroll up = longer = brighter
      setExposure('manual', p.iso, o[j], null);
      break;
    }
    case 'ev':
      if (p.exposureMode !== 'auto') return;
      setExposure('auto', null, null, Math.round(clamp(p.bias + 0.1 * dir, c.minBias, c.maxBias) * 10) / 10);
      break;
    case 'wb': setWB('manual', clamp(p.temperature + 100 * dir, 2000, 10000), p.tint); break;
    case 'tint': setWB('manual', p.temperature, clamp(p.tint + 2 * dir, -150, 150)); break;
    case 'focus': setFocus('manual', clamp(p.lensPosition + 0.01 * dir, 0, 1)); break;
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
    lk.innerHTML = `<span class="rv-param-top"><span class="rv-param-label">On record</span></span><span class="rv-param-value small">${on ? 'AE/AWB lock' : 'Free'}</span>`;
    if (openParam) updatePop();
  } else if (openParam) {
    closePop();
  }
  // Lenses
  const lk = JSON.stringify([p?.capabilities?.lenses, p?.settings?.lens, p?.isRecording]);
  if (sig.lenses !== lk) {
    sig.lenses = lk;
    el.lenses.innerHTML = '';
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
  }
  // Transport
  const r = recording();
  el.recBtn.classList.toggle('on', r);
  el.recBtn.disabled = !connected() && !r;
  el.recBtn.setAttribute('aria-label', r ? 'Stop' : 'Record');
  el.tc.textContent = timecode(p?.recordingSeconds || 0);
  el.tc.classList.toggle('live', r);
  el.recHint.textContent = r ? 'Stop · ⌘R' : '⌘R';
  el.mark.hidden = !r;
  // Meter
  const a = S?.audio;
  const lv = a?.running && a.levels?.length ? a.levels.slice(0, 2) : [];
  el.meterBars.forEach((bar, i) => {
    const db = lv.length ? (lv[i] ?? lv[0]) : -90;
    const f = clamp((Number(db) + 60) / 60, 0, 1);
    bar.style.transform = `scaleX(${f})`;
  });
  const dev = a?.devices?.find((d) => d.id === a.selectedID);
  el.meterName.textContent = a?.running ? (dev?.isDJI ? 'DJI · Mac' : dev?.name || 'Mac input') : a?.permissionDenied ? 'Mic blocked' : 'No mic';
  el.meterName.classList.toggle('warn', !a?.running);
}

// ---------- Param popover ----------
let openParam = null;
let popParts = null;
function closePop() {
  openParam = null;
  popParts = null;
  el.pop.hidden = true;
  el.pop.innerHTML = '';
  Object.values(tiles).forEach((t) => t.b.classList.remove('active'));
}
function placePop(anchor) {
  const a = anchor.getBoundingClientRect(), v = el.view.getBoundingClientRect();
  const w = el.pop.offsetWidth, hh = el.pop.offsetHeight;
  const left = clamp(a.left + a.width / 2 - w / 2 - v.left, 10, v.width - w - 10);
  el.pop.style.left = `${left}px`;
  el.pop.style.top = `${a.top - v.top - hh - 10}px`;
}
function openPop(k, anchor) {
  const p = P();
  if (!p) return;
  closePop();
  openParam = k;
  anchor.classList.add('active');
  el.pop.innerHTML = '';
  el.pop.hidden = false;
  popParts = buildPop(k, p);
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
function buildPop(k, p) {
  const c = p.capabilities;
  const title = (t) => h('div', 'rv-pop-title', t);
  const MODES = [['auto', 'Auto'], ['locked', 'Lock'], ['manual', 'Manual']];
  if (k === 'iso' || k === 'shutter' || k === 'ev') {
    const body = h('div', 'rv-pop-body');
    const m = seg(MODES, p.exposureMode, (mode) => { const q = P(); if (!q) return; setExposure(mode, q.iso, q.shutter, mode === 'auto' ? q.bias : null); });
    const ev = evMeter();
    let mode = null, parts = {};
    const build = (q) => {
      mode = q.exposureMode;
      body.innerHTML = '';
      parts = {};
      if (mode === 'auto') {
        parts.bias = slider({ label: 'Compensation', min: c.minBias, max: c.maxBias, value: q.bias, fmt: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} EV`, onInput: (v) => setExposure('auto', null, null, Math.round(v * 10) / 10) });
        body.append(parts.bias.el);
      } else if (mode === 'manual') {
        parts.iso = slider({ label: 'ISO', min: c.minISO, max: c.maxISO, value: q.iso, log: true, fmt: (v) => String(Math.round(v)), onInput: (v) => { const z = P(); if (!z) return; setExposure('manual', v, z.shutter, null); } });
        const opts = shutterOptions(c);
        const row = h('div', 'rv-shutter');
        const sel = h('select');
        opts.forEach((o) => { const op = h('option', '', shutterLabel(o)); op.value = String(o); sel.append(op); });
        const send = (i) => { if (!opts.length) return; const z = P(); if (!z) return; setExposure('manual', z.iso, opts[clamp(i, 0, opts.length - 1)], null); };
        sel.addEventListener('change', () => send(opts.indexOf(+sel.value)));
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
    };
    build(p);
    return {
      nodes: [title('Exposure'), m.el, body, ev.el],
      update(q) {
        m.set(q.exposureMode);
        if (q.exposureMode !== mode) build(q);
        parts.bias?.set(q.bias);
        parts.iso?.set(q.iso);
        parts.shutter?.set(q.shutter);
        if (parts.held) parts.held.textContent = `Held at ISO ${Math.round(q.iso)}, ${shutterLabel(q.shutter)}.`;
        ev.set(q.exposureOffset);
      },
    };
  }
  if (k === 'wb' || k === 'tint') {
    let manual = false;
    const shown = (q) => (q.wbMode === 'locked' && manual ? 'manual' : q.wbMode);
    const m = seg(MODES, shown(p), (mode) => { manual = mode === 'manual'; const q = P(); if (!q) return; setWB(mode, q.temperature, q.tint); });
    const temp = slider({ label: 'Temperature', min: 2000, max: 10000, value: p.temperature, fmt: (v) => `${Math.round(v)} K`, trackClass: 'track-temp', onInput: (v) => { manual = true; const q = P(); if (!q) return; setWB('manual', v, q.tint); } });
    const tint = slider({ label: 'Tint', min: -150, max: 150, value: p.tint, fmt: (v) => `${v >= 0 ? '+' : ''}${Math.round(v)}`, trackClass: 'track-tint', onInput: (v) => { manual = true; const q = P(); if (!q) return; setWB('manual', q.temperature, v); } });
    const presets = h('div', 'rv-presets');
    const PRE = [['Tungsten', 3200], ['Fluoresc.', 4300], ['Daylight', 5600], ['Cloudy', 6500]];
    const pbtn = PRE.map(([name, k2]) => {
      const b = h('button', 'rv-preset');
      b.append(h('b', '', `${k2}`), h('span', '', name));
      b.addEventListener('click', () => { manual = true; setWB('manual', k2, 0); });
      presets.append(b);
      return [k2, b];
    });
    return {
      nodes: [title('White balance'), m.el, temp.el, tint.el, presets],
      update(q) {
        m.set(shown(q)); temp.set(q.temperature); tint.set(q.tint);
        for (const [k2, b] of pbtn) b.classList.toggle('on', Math.abs(Math.round(q.temperature) - k2) < 30 && q.wbMode !== 'auto');
      },
    };
  }
  if (k === 'focus') {
    let manual = false;
    const shown = (q) => (q.focusMode === 'locked' && manual ? 'manual' : q.focusMode);
    const m = seg(MODES, shown(p), (mode) => { manual = mode === 'manual'; const q = P(); if (!q) return; setFocus(mode, q.lensPosition); });
    const d = slider({ label: 'Distance', min: 0, max: 1, value: p.lensPosition, fmt: (v) => (v < 0.02 ? 'Near' : v > 0.98 ? 'Far' : v.toFixed(2)), onInput: (v) => { manual = true; setFocus('manual', v); } });
    return { nodes: [title('Focus'), m.el, d.el, h('p', 'rv-note', 'Click the image to focus and meter on a point.')], update(q) { m.set(shown(q)); d.set(q.lensPosition); } };
  }
  if (k === 'zoom') {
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
  const k = JSON.stringify([takes, dl && [dl.name, Math.round((dl.received / Math.max(1, dl.total)) * 200)], files, folder, TR?.takeID, connected()]);
  if (sig.takes === k) return;
  // Don't rebuild under an open confirmation.
  if (el.paneTakes.querySelector('.confirming')) return;
  sig.takes = k;
  const pane = el.paneTakes;
  const scroll = pane.scrollTop;
  pane.innerHTML = '';

  const head = h('div', 'rv-sec-head');
  head.append(h('h4', '', 'Takes in this project'));
  const reveal = h('button', 'rv-icbtn');
  reveal.title = 'Show the project folder in Finder';
  reveal.append(svg(ICON.folder));
  reveal.addEventListener('click', () => projectId && desk.revealProject(projectId));
  head.append(reveal);
  pane.append(head);
  if (folder) { const p = h('p', 'rv-path', `\u200E${folder.replace(/^\/Users\/[^/]+/, '~')}/Recordings\u200E`); p.title = `${folder}/Recordings`; pane.append(p); }
  if (!takes.length) pane.append(h('p', 'rv-empty', 'Press record (⌘R). Each take gets its own folder in the project, with the synced video, its transcript and all the originals.'));
  const list = h('ul', 'rv-takes');
  for (const t of takes) {
    const li = h('li', `rv-take ${STATUS_TINT[t.status] || ''}${t.id === TR?.takeID ? ' shown' : ''}`);
    const top = h('div', 'rv-take-top');
    top.append(h('i', 'rv-dot'), h('b', '', takeName(t)), h('span', 'rv-take-status', t.label));
    li.append(top);
    if (!t.inProject) li.append(h('p', 'rv-take-detail', 'Recorded into another project.'));
    if (t.status === 'downloading' && dl) {
      const bar = h('div', 'rv-progress');
      const fill = h('i');
      fill.style.transform = `scaleX(${clamp(dl.received / Math.max(1, dl.total), 0, 1)})`;
      bar.append(fill);
      li.append(bar, h('p', 'rv-take-detail mono', `${bytes(dl.received)} of ${bytes(dl.total)}`));
    }
    if (t.failure) li.append(h('p', 'rv-take-fail', t.failure));
    if (t.detail) li.append(h('p', 'rv-take-detail', t.detail));
    if (t.status === 'done' || t.status === 'failed') {
      const row = h('div', 'rv-row');
      const fin = h('button', 'rv-btn small'); fin.append(svg(ICON.folder), h('span', '', 'Show'));
      fin.addEventListener('click', () => cmd('reveal', { id: t.id }));
      const rs = h('button', 'rv-btn small'); rs.append(svg(ICON.resync), h('span', '', 'Re-sync'));
      rs.addEventListener('click', () => cmd('resync', { id: t.id }));
      row.append(fin, rs);
      if (t.status === 'done' && t.id.startsWith('TAKE_')) {
        const tr = h('button', 'rv-btn small'); tr.append(svg(ICON.text), h('span', '', 'Transcript'));
        tr.addEventListener('click', () => { cmd('showTranscript', { id: t.id }); tab = 'transcript'; store.set('recTab', tab); render(); renderTranscript(true); });
        row.append(tr);
      }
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
    imp.title = 'Copy into this project (iPhone audio only)';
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
  pane.scrollTop = scroll;
}

function section(title) { const s = h('section', 'rv-sec'); s.append(h('h4', '', title)); return s; }
function field(label, control) { const r = h('div', 'rv-field'); r.append(h('span', 'rv-label', label), control); return r; }
function nativeSelect(options, value, onPick, disabled) {
  const sel = h('select', 'rv-select');
  for (const [v, l] of options) { const o = h('option', '', l); o.value = v == null ? '' : String(v); if ((v ?? '') === (value ?? '')) o.selected = true; sel.append(o); }
  sel.disabled = !!disabled;
  sel.addEventListener('change', () => onPick(sel.value === '' ? null : sel.value));
  return sel;
}
let setupMeters = [];
function renderSetup() {
  const a = S?.audio, st = S?.settings, p = P(), inst = S?.installer, link = S?.link;
  const k = JSON.stringify([a && { ...a, levels: null }, st, p && [p.settings.orientation, p.isRecording, p.activeFormat, p.micName], inst, link && [link.attached, link.status, link.clockRTT && Math.round(link.clockRTT * 1e5)], running]);
  if (sig.setup !== k) {
    const active = document.activeElement;
    if (!(active && el.paneSetup.contains(active) && active.type === 'range')) {
      sig.setup = k;
      const scroll = el.paneSetup.scrollTop;
      el.paneSetup.innerHTML = '';
      buildSetup(a, st, p, inst, link);
      el.paneSetup.scrollTop = scroll;
    }
  }
  const lv = a?.levels || [];
  setupMeters.forEach(({ bar, num }, i) => {
    const db = Number(lv[i] ?? -90);
    bar.style.transform = `scaleX(${clamp((db + 60) / 60, 0, 1)})`;
    num.textContent = db > -59 ? Math.round(db) : '−∞';
  });
}
function buildSetup(a, st, p, inst, link) {
  const pane = el.paneSetup;
  setupMeters = [];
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
      if (st.modelStatus) tr.append(h('p', 'rv-note', st.modelStatus));
    }
    tr.append(slider({ label: 'Split at pauses longer than', min: 0.4, max: 3, value: st.minPause, fmt: (v) => `${v.toFixed(1)} s`, onInput: () => {}, onCommit: (v) => cmd('setting', { key: 'minPause', value: Math.round(v * 10) / 10 }) }).el);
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
    if (link?.clockRTT) o.append(h('p', 'rv-note mono', `USB clock sync ±${(link.clockRTT * 500).toFixed(2)} ms`));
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
let trTakeID = null;
let trRows = [];      // [{ key, gapEl, rowEl, txtEl, volEl }]
let trEmptyEl = null;
let trEmptyKey = '';
let trVolOnlyEl = null;
let trErrEl = null;

function renderTranscriptHeader(t) {
  el.trHead.innerHTML = '';
  if (t?.live) {
    const speaking = t.silence <= 0.3;
    const s = h('span', `rv-live ${speaking ? 'speaking' : ''}`);
    s.append(h('i'), h('span', '', t.silence >= 0.5 ? `pause ${t.silence.toFixed(1)} s` : 'speaking'));
    if (t.silence >= t.minPause) s.classList.add('split');
    el.trHead.append(s);
  } else if (t?.takeID) {
    el.trHead.append(h('span', 'rv-tr-take', takeName({ id: t.takeID })));
  } else el.trHead.append(h('span', 'rv-tr-take', 'Transcript'));
  const right = h('span', 'rv-tr-stats');
  if (t?.snaps) right.append(h('span', 'red', `✂ ${t.snaps}`));
  const retakes = (t?.segments || []).filter((s) => s.retakeOf).length;
  if (retakes) right.append(h('span', 'amber', `↺ ${retakes}`));
  right.append(h('span', '', `${(t?.segments || []).length} segments`));
  el.trHead.append(right);
}

function buildTranscriptRow(s, nextStart, last, live, volatileText) {
  let gapEl = null;
  if (s.id > 1 && s.pauseBefore >= 1) {
    gapEl = h('div', 'rv-gap');
    gapEl.append(h('i'), h('span', '', `${s.pauseBefore.toFixed(1)} s`), h('i'));
  }
  const rowEl = h('div', `rv-seg-row${last ? ' last' : ''}${s.snap != null ? ' snapped' : ''}`);
  if (s.snap != null) rowEl.title = 'Marked as a mistake: the editor cuts it';
  rowEl.append(h('span', 'rv-seg-tc', timecode(s.start)));
  const body = h('div', 'rv-seg-body');
  const txtEl = h('p', 'rv-seg-text', s.text || (last && volatileText ? '' : '…'));
  let volEl = null;
  if (last && volatileText) {
    volEl = h('span', 'volatile', `${s.text ? ' ' : ''}${volatileText}`);
    txtEl.append(volEl);
  }
  body.append(txtEl);
  if (s.retakeOf || s.snap != null) {
    const tags = h('div', 'rv-tags');
    if (s.retakeOf) tags.append(h('span', 'rv-tag amber', `↺ retake of #${s.retakeOf}`));
    if (s.snap != null) {
      const tag = h('button', 'rv-tag red', `✂ mistake · ${s.manual ? 'marked' : `snap ${timecode(s.snap)}`}`);
      tag.title = 'Not a mistake? Click to remove the mark';
      tag.addEventListener('click', () => cmd('mark', { t: s.snap }));
      tags.append(tag);
    }
    body.append(tags);
  }
  const side = h('span', 'rv-seg-side');
  side.append(h('span', 'rv-seg-id', `#${s.id}`));
  if (s.snap == null && !(last && live)) {
    const mk = h('button', 'rv-seg-mark', '✂');
    mk.title = 'Mark as a mistake (the editor cuts it)';
    mk.addEventListener('click', () => cmd('mark', { t: Math.min(s.end + 0.05, nextStart != null ? nextStart - 0.05 : s.end + 0.05) }));
    side.append(mk);
  }
  rowEl.append(body, side);
  return { gapEl, rowEl, txtEl, volEl };
}

function syncTranscriptTail(t, segs) {
  const list = el.trList;
  const emptyText = (!segs.length && !t?.volatile)
    ? (t?.live ? 'Listening…' : t?.enabled === false ? 'Live transcript is off (Setup).' : 'What you say appears here while you record, split at pauses and finger snaps.')
    : '';
  let changed = false;
  if (emptyText) {
    if (!trEmptyEl) { trEmptyEl = h('p', 'rv-empty big', emptyText); list.append(trEmptyEl); changed = true; }
    else if (trEmptyKey !== emptyText) { trEmptyEl.textContent = emptyText; changed = true; }
    trEmptyKey = emptyText;
  } else if (trEmptyEl) {
    trEmptyEl.remove(); trEmptyEl = null; trEmptyKey = ''; changed = true;
  }
  const volOnly = (!segs.length && t?.volatile) ? t.volatile : '';
  if (volOnly) {
    if (!trVolOnlyEl) { trVolOnlyEl = h('p', 'rv-seg-text volatile', volOnly); list.append(trVolOnlyEl); changed = true; }
    else if (trVolOnlyEl.textContent !== volOnly) { trVolOnlyEl.textContent = volOnly; changed = true; }
  } else if (trVolOnlyEl) {
    trVolOnlyEl.remove(); trVolOnlyEl = null; changed = true;
  }
  const errText = t?.error ? `Transcription: ${t.error}` : '';
  if (errText) {
    if (!trErrEl) { trErrEl = h('p', 'rv-note warn', errText); list.append(trErrEl); changed = true; }
    else if (trErrEl.textContent !== errText) { trErrEl.textContent = errText; changed = true; }
  } else if (trErrEl) {
    trErrEl.remove(); trErrEl = null; changed = true;
  }
  return changed;
}

function setRowVolatile(entry, segText, vol) {
  entry.vol = vol;
  if (!segText) {
    if (vol) {
      if (entry.txtEl.firstChild?.nodeType === 3) entry.txtEl.firstChild.nodeValue = '';
    } else {
      if (entry.volEl) { entry.volEl.remove(); entry.volEl = null; }
      entry.txtEl.textContent = '…';
      return;
    }
  }
  if (vol) {
    const text = `${segText ? ' ' : ''}${vol}`;
    if (!entry.volEl || entry.volEl.parentNode !== entry.txtEl) {
      entry.volEl = h('span', 'volatile', text);
      entry.txtEl.append(entry.volEl);
    } else {
      entry.volEl.textContent = text;
    }
  } else if (entry.volEl) {
    entry.volEl.remove();
    entry.volEl = null;
  }
}

function updateTranscriptVolatile() {
  if (!visible || tab !== 'transcript') return;
  const t = TR;
  renderTranscriptHeader(t);
  const list = el.trList;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const segs = t?.segments || [];
  let changed = false;
  if (segs.length && trRows.length === segs.length) {
    const lastSeg = segs[segs.length - 1];
    const entry = trRows[trRows.length - 1];
    const vol = t?.volatile || '';
    if (vol !== entry.vol) {
      setRowVolatile(entry, lastSeg.text, vol);
      changed = true;
    }
  }
  if (syncTranscriptTail(t, segs)) changed = true;
  if (changed && (atBottom || t?.live)) list.scrollTop = list.scrollHeight;
}

function renderTranscript(force = false) {
  if (!visible || tab !== 'transcript') return;
  const t = TR;
  renderTranscriptHeader(t);
  const list = el.trList;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  const segs = t?.segments || [];
  const takeID = t?.takeID ?? null;
  if (force || takeID !== trTakeID) {
    trTakeID = takeID;
    trRows = [];
    trEmptyEl = null; trEmptyKey = '';
    trVolOnlyEl = null;
    trErrEl = null;
    list.innerHTML = '';
  }

  let changed = false;
  // Remove trailing rows if segment count shrank (e.g. a snap was dismissed and merged two segments).
  while (trRows.length > segs.length) {
    const old = trRows.pop();
    old.gapEl?.remove();
    old.rowEl.remove();
    changed = true;
  }

  const tailAnchor = () => trEmptyEl || trVolOnlyEl || trErrEl || null;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const last = i === segs.length - 1;
    const nextStart = segs[i + 1] ? segs[i + 1].start : null;
    const vol = (last && t?.volatile) ? t.volatile : '';
    const showMark = s.snap == null && !(last && t?.live);
    const key = `${s.id}|${s.start}|${s.end}|${s.text}|${s.retakeOf ?? ''}|${s.snap ?? ''}|${s.manual ? 1 : 0}|${s.pauseBefore}|${last ? 1 : 0}|${showMark ? 1 : 0}|${nextStart ?? ''}`;
    const existing = trRows[i];
    if (existing && existing.key === key) {
      if (existing.vol !== vol) {
        setRowVolatile(existing, s.text, vol);
        changed = true;
      }
      continue;
    }
    const built = buildTranscriptRow(s, nextStart, last, !!t?.live, vol);
    const entry = { key, vol, ...built };
    if (existing) {
      const anchor = existing.rowEl.nextSibling;
      existing.gapEl?.remove();
      existing.rowEl.remove();
      if (entry.gapEl) list.insertBefore(entry.gapEl, anchor);
      list.insertBefore(entry.rowEl, anchor);
      trRows[i] = entry;
    } else {
      const anchor = tailAnchor();
      if (entry.gapEl) list.insertBefore(entry.gapEl, anchor);
      list.insertBefore(entry.rowEl, anchor);
      trRows.push(entry);
    }
    changed = true;
  }

  if (syncTranscriptTail(t, segs)) changed = true;
  if ((changed || force) && (atBottom || t?.live)) list.scrollTop = list.scrollHeight;
}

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
