// Edit & export. The editing is done by an agent (editjob.rs uses the content-desk-edit
// skill and the cdedit toolkit); this step is where you brief it, watch it work, nudge what it made and export.
//
// Views:  empty (no takes yet) · brief (what you want) · job (the first edit in progress) · editor.
// The editor is deliberately small: a live preview (the graded proxies with the overlays composited on top,
// zooms as transforms, so what you see is what exports) and a timeline where you move and resize overlays and
// zooms and trim or drop A-roll clips. Everything goes through ../shared/timeline.mjs, the same code the toolkit
// uses, and lands in Edit/edit.json.
import { watchOverlay } from './overlay-recovery.mjs';
import { store, h, icon, ICON, button } from './dom.js';
import { addFiles, hasFiles, showProjectFolder, fileSize, FILE_ICON } from './files.js';
import * as TL from '../shared/timeline.mjs';
import * as HS from '../shared/house-style.mjs';
import * as CAP from '../shared/captions.mjs';
import { createCaptions, captionStyleName } from './captions-panel.js';
import { DEFAULT_THEME, lighter } from '../shared/theme.mjs';
import { footageTheme } from '../shared/restyle.mjs';
import { createShorts } from './shorts-panel.js';
import { isVertical, clipWindow, windowPosition } from '../shared/frame.mjs';
import * as Host from './scenehost.js';
import { copyAttached } from '../shared/sounds.mjs';
import { interacting, onSettle } from './stable.js';
import { exportPart, nth } from './videos.js';
import * as Brands from './brands.js';
import { createPlayer, webCodecsSupported } from './player.js';
import { createSoundUI, soundLines } from './soundui.js';

const desk = window.desk;
const $ = (s, r = document) => r.querySelector(s);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const r3 = (x) => Math.round(x * 1000) / 1000;
function tc(t, frac = true) {
  t = Math.max(0, t || 0);
  t = frac ? Math.round(t * 10) / 10 : Math.floor(t + 1e-6);
  const m = Math.floor(t / 60), s = t - m * 60;
  return frac ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
}
function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}
const KIND_NAME = { graphic: 'Graphic', title: 'Title', 'lower-third': 'Lower third', broll: 'B-roll', screen: 'Screen recording', image: 'Image' };
const STYLES = {
  raw: { name: 'Raw', blurb: 'Only clear mistakes cut, natural pauses. Little or nothing on top.', zooms: false, graphics: false, broll: false, screens: false, music: false, sfx: false },
  standard: { name: 'Standard', blurb: 'Natural pauses, sparse subtle zooms and a visual beat every ~12–18 s: floating and full-frame motion graphics, B-roll, screen demos.', zooms: true, graphics: true, broll: true, screens: true, music: false, sfx: true },
  full: { name: 'Full', blurb: 'Fast and visual: frequent zooms, graphics, B-roll and screen recordings.', zooms: true, graphics: true, broll: true, screens: true, music: true, sfx: true },
};
const EXTRAS = [['zooms', 'Zooms'], ['graphics', 'Graphics & titles'], ['broll', 'B-roll'], ['screens', 'Screen recordings'], ['captions', 'Captions'], ['music', 'Music'], ['sfx', 'Sound effects']];

// ---------- state ----------
let projectId = null;
let visible = false;
let S = null;              // state from editjob.rs
let edit = null;           // working copy of Edit/edit.json
let lay = null, ovs = [], zms = [], fullPlan = { order: [], rank: new Map(), suppressFadeOut: new Set() };
let undoStack = [], redoStack = [];
let sel = null;            // { type: 'overlay' | 'zoom' | 'clip' | 'caption', id }
let T = 0;
let playing = false;
let raf = 0;
let pps = null;            // timeline pixels per second (null = fit)
let forceBrief = false;
let words = [];            // [{ w, t }] kept words on the output clock (for snapping and the A-roll row)
let wordsKey = '';
// Renders and exports go on when you move to another video, so what's running is kept per video; these are the
// ones of the video you're on.
const renderingOf = new Map(); // project id -> ids of the graphics being rendered
const ofProject = (map, pid, make) => { if (!map.has(pid)) map.set(pid, make()); return map.get(pid); };
let rendering = new Set();
const renderQueue = [];
let exportState = null;    // { message, progress, file?, error? }
const exportsOf = new Map(); // project id -> its last export's state
const setExport = (pid, st) => { if (st) exportsOf.set(pid, st); else exportsOf.delete(pid); if (pid === projectId) exportState = st; };
let codec = store.get('editCodec', 'hevc');
let toastTimer = 0;

const el = { view: $('#edit-view') };
el.view.innerHTML = '';
const panes = {
  empty: h('div', 'ev-center ev-empty'),
  brief: h('div', 'ev-center ev-brief'),
  job: h('div', 'ev-jobview'),
  editor: h('div', 'ev-editor'),
};
for (const p of Object.values(panes)) el.view.append(p);
const toastEl = h('div', 'ev-toast');
el.view.append(toastEl);

function toast(text, kind = 'info') {
  toastEl.textContent = text;
  toastEl.className = `ev-toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), kind === 'error' ? 6000 : 2600);
}

const media = (p, v) => {
  if (!p || !S) return '';
  const abs = p.startsWith('/') ? p : `${S.folder}/${p}`;
  // Prefer the loopback HTTP media server (no main-thread round trips); fall back to cdmedia://.
  const base = S.mediaBase || 'cdmedia://localhost';
  return `${base}${abs.split('/').map(encodeURIComponent).join('/')}${v ? `?v=${encodeURIComponent(v)}` : ''}`;
};
const hasClips = () => !!edit?.clips?.length;
const hasPreviews = () => hasClips() && Object.values(edit.sources || {}).every((s) => s.proxy);
const locked = () => !!S?.running;
const fps = () => edit?.fps || 30;

function derive({ preview = false } = {}) {
  lay = TL.layout(edit);
  ovs = TL.resolveOverlays(edit, lay);
  zms = TL.resolveZooms(edit, lay);
  fullPlan = TL.fullTransitionPlan(ovs, fps());
  T = clamp(T, 0, Math.max(0, lay.duration - 0.001));
  SU.derive(!preview);
  if (!preview) syncEngine();
}

// What the window does for this step: say something wherever you are, name a video, open one in another area.
let host = { toast: null, title: () => '', go() {} };
const goTo = (area) => host.go(area, projectId);
// ---------- the video's brand ----------
// `edit.brand` (an id from the Brand page; none: this Mac's kit). Its look draws the live graphics; its key tells which
// rendered ones are in another brand's colors. Until it's known (undefined) nothing is called stale.
let look = null, brandKey, brandLoaded = null, brandSeq = 0;
const captionTheme = () => (look ? footageTheme(look.theme) : DEFAULT_THEME);
let brandList = null;       // [{ id, name, isDefault, ready }] for the pickers; null until asked (or on an older host)
async function syncBrand({ force = false } = {}) {
  if (!edit || !S?.toolkit?.ok) return;
  const want = `${S.mediaBase}|${edit.brand || 'kit'}`;
  if (brandLoaded === want && !force) return;
  brandLoaded = want;
  const seq = ++brandSeq; // a newer look asked for meanwhile wins
  let r = await Brands.run('show', edit.brand || 'kit');
  // A style that was removed: the export falls back to this Mac's kit, so the window does too.
  if (!r.ok && !r.unsupported && edit?.brand) r = await Brands.run('show', 'kit');
  if (seq !== brandSeq || brandLoaded !== want || !edit) return;
  if (!r.ok) { brandLoaded = null; if (!r.unsupported) console.warn('brand', r.error); return; }
  const next = await Brands.lookOf(r.data.theme, media).catch((e) => { console.warn('brand', e); return null; });
  if (seq !== brandSeq || brandLoaded !== want || !edit) return;
  if (brandKey === r.data.key && (look?.key || '') === (next?.key || '')) return;
  look = next; brandKey = r.data.key;
  Host.setBrand(look);
  if (!built) return;
  E.pip.style.borderColor = look ? `color-mix(in srgb, ${lighter(look.theme)} 92%, transparent)` : '';
  buildOverlayEls(); renderTimeline(); gfxDirty = true; frame(true); renderSide(); renderExport();
  queueRerenders();
}
async function loadBrandList(then) {
  const r = await Brands.run('list');
  brandList = r.ok ? r.data.filter((b) => b.ready) : [];
  then?.();
}
/** A menu of brands. `value` null means the default; `onPick(brand)`. */
function brandSelect(value, onPick) {
  const s = h('select', 'ev-select');
  for (const b of brandList || []) { const o = h('option', '', b.name); o.value = b.id; s.append(o); }
  s.value = value || brandList?.find((b) => b.isDefault)?.id || '';
  s.addEventListener('change', () => onPick(brandList.find((b) => b.id === s.value)));
  return s;
}

// Music and effects: the row, the inspector, the library section and what plays them (soundui.js).
const SU = createSoundUI({
  desk, store, media, tc, toast, change: (...a) => change(...a), select: (...a) => select(...a), field, slider, block, libPress, locked,
  play: () => play(), pause: () => pause(), seek: (t) => seek(t), removeSel: () => removeSel(), diag: (m) => diag(m),
  run: (args, tag, pid) => desk.edit.run(pid, args, tag), saved: () => saving,
  openLibrary: () => caps.openTab('library'),
  get projectId() { return projectId; }, get edit() { return edit; }, get lay() { return lay; }, get ovs() { return ovs; }, get T() { return T; },
  get pps() { return curPps(); }, get scroll() { return E.scroll; }, get transcripts() { return loadWords.cache || {}; }, get toolkitOk() { return !!S?.toolkit?.ok; },
});

// ---------- loading ----------
let lastAssetMtimes = '';
let lastMediaBase = '';
let lastRemoteStatus = null;
let remoteCache = null;
let loadedRemoteKey = '';
let lastOpenError = null;
function remoteHostKey(st) {
  const c = st?.client;
  return c?.enabled ? `${c.url || ''}` : '';
}
function expectedRemoteForState() {
  return S?.remote?.url || '';
}
function isMatchingEventSource(ev) {
  return Boolean(ev?._remote) === Boolean(S?.remote);
}
function fmtMb(bytes) {
  return `${Math.round((bytes || 0) / (1024 * 1024))} MB`;
}
function updateRemoteBadge() {
  if (!E.remoteBadge) return;
  const rem = S?.remote;
  if (!rem) {
    E.remoteBadge.hidden = true;
    return;
  }
  const live = lastRemoteStatus?.client;
  const cls = live?.status === 'error' ? 'error' : live?.status === 'syncing' ? 'syncing' : 'ok';
  E.remoteBadge.className = `ev-remote-pill ${cls}`;
  E.remoteBadge.hidden = false;
  const host = live?.hostName || rem.host;
  let suffix = '';
  let cacheTip = '';
  if (remoteCache && remoteCache.folder && remoteCache.folder === S?.folder) {
    if (remoteCache.done) {
      const missing = remoteCache.overlaysTotal - remoteCache.overlaysReady;
      suffix = missing > 0 ? ` · ${missing} uncached overlays` : ' · Cached';
      cacheTip = ` (${fmtMb(remoteCache.cachedBytes)} cached on SSD; clears on disconnect/quit)`;
    } else if (remoteCache.active) {
      if (remoteCache.totalBytes > 0) {
        const pct = Math.min(99, Math.round((remoteCache.cachedBytes / remoteCache.totalBytes) * 100));
        suffix = ` · Caching ${pct}%`;
        cacheTip = ` (${fmtMb(remoteCache.cachedBytes)} / ${fmtMb(remoteCache.totalBytes)} cached; overlays ${remoteCache.overlaysReady || 0}/${remoteCache.overlaysTotal || 0})`;
      } else {
        suffix = ' · Caching…';
        cacheTip = ` (overlays ${remoteCache.overlaysReady || 0}/${remoteCache.overlaysTotal || 0})`;
      }
    }
  }
  E.remoteBadge.querySelector('span').textContent = `Remote · ${host}${suffix}`;
  E.remoteBadge.title = `${live?.message || `Editing remotely on ${rem.host} (${rem.url})`}${cacheTip}`;
}
function assetStamp(o) {
  if (!o) return '';
  const mt = S?.assetMtimes || {};
  const sceneCfg = o.scene ? o.scene.replace(/\/[^/]+$/, '/scene.json') : '';
  return [
    o.renderedAt || '',
    o.rendered ?? '',
    o.scene ? (mt[o.scene] || '') : '',
    sceneCfg ? (mt[sceneCfg] || '') : '',
    o.preview ? (mt[o.preview] || '') : '',
    o.file ? (mt[o.file] || '') : '',
  ].join('|');
}
async function load(fresh) {
  const nextBase = fresh?.mediaBase || '';
  if (lastMediaBase && nextBase && nextBase !== lastMediaBase) {
    Host.reset();
    wordsKey = '';
  }
  lastMediaBase = nextBase;
  S = fresh;
  updateRemoteBadge();
  followExport(fresh);
  // The agent is changing the timeline: what you could undo no longer applies.
  if (fresh.running) { undoStack = []; redoStack = []; }
  const e = fresh.edit && fresh.edit.version ? fresh.edit : null;
  const mtimeKey = JSON.stringify(fresh.assetMtimes || null);
  const assetsChanged = mtimeKey !== lastAssetMtimes;
  lastAssetMtimes = mtimeKey;
  // Follow changes made elsewhere (the agent, a graphic re-render), never while our own save is in flight.
  if (e && !pendingSaves && (!edit || e.rev !== edit.rev)) { savedRev = e.rev; savedContent = contentKey(e); adopt(e); }
  else if (e && assetsChanged && built && !pendingSaves) {
    // Re-rendered graphic or edited scene.mjs on disk (even at the same duration/rev): reload immediately.
    Host.prune(edit?.overlays || [], assetStamp);
    buildOverlayEls();
    gfxDirty = true;
    syncOverlays(true);
    frame(true);
  }
  else if (!e) { pause(); edit = null; }
  render();
}

/** An export this window didn't start (it was reloaded, or started from another Mac): shown while it runs. */
function followExport(fresh) {
  const now = fresh.exporting, st = exportState;
  if (now && (!st || st.done)) {
    let last = now.last;
    try { if (typeof last === 'string') last = JSON.parse(last); } catch { last = null; }
    setExport(projectId, { followed: true, folder: fresh.folder, remote: !!fresh.remote, progress: exportPart(last), message: now.waiting ? 'Waiting for another export to finish' : last?.message || 'Exporting…' });
  } else if (!now && st?.followed && !st.done) setExport(projectId, null);
}

function adopt(e) {
  edit = e;
  derive();
  syncBrand();
  if (sel && !findSel()) sel = null;
  loadWords();
  if (built) {
    E.mapLayout = null;
    Host.prune(edit.overlays, assetStamp);
    buildOverlayEls();
    renderTimeline();
    gfxDirty = true;
    seek(T);
    renderSide();
    renderExport();
    queueRerenders();
  }
}

// A state read answers for the project and the moment it was asked: one for a project you've left, one overtaken
// by a newer read, or one taken before a save of yours landed (it would put the timeline back) is dropped.
let refreshSeq = 0;
let saveEpoch = 0;
async function refresh({ reopen = false } = {}) {
  if (!projectId) return;
  const pid = projectId, seq = ++refreshSeq, epoch = saveEpoch;
  let r;
  try { r = reopen ? await desk.edit.open(pid) : await desk.edit.state(pid); } catch { return; }
  if (projectId !== pid || seq !== refreshSeq) return;
  if (epoch !== saveEpoch) return refresh({ reopen });
  if (r.ok && visible) {
    lastOpenError = null;
    await load(r.state);
  }
}

async function loadWords() {
  if (!edit) return;
  const key = Object.keys(edit.sources).join(',') + ':' + S.folder;
  if (key !== wordsKey) {
    wordsKey = key;
    // Filled first, then swapped in whole: whatever caches what it's made from (captions) sees a new object.
    const cache = {}, folder = S.folder;
    // The addresses are worked out now: by the time the first one is here you may be on another video.
    for (const [src, url] of Object.keys(edit.sources).map((src) => [src, media(`Edit/transcripts/${src}.json`)])) {
      try {
        const r = await fetch(url);
        if (r.ok) cache[src] = (await r.json()).words || [];
      } catch {}
    }
    if (wordsKey !== key || S?.folder !== folder || !edit) return;
    loadWords.cache = cache;
    gfxDirty = true;
    if (built && visible && !playing) frame(false);
    caps.refresh();
    if (sel?.type !== 'overlay' && caps.tab === 'captions' && visible) renderSide();
  }
  const cache = loadWords.cache || {};
  words = [];
  for (const c of lay.clips) {
    for (const w of cache[c.src] || []) if (w.s >= c.in - 0.02 && w.s < c.out) words.push({ w: w.w, t: c.start + Math.max(0, w.s - c.in), src: c.src, s: w.s });
  }
  SU.derive();
  if (built && (curPps() >= 18 || SU.list.length)) renderTimeline();
}

// ---------- view ----------
function decideView() {
  if (!S) return 'empty';
  if (forceBrief && !S.running && !S.queued) return 'brief';
  if (hasPreviews() && !(S.running && !S.job?.revision && !S.job?.ready)) return 'editor';
  if (S.running || S.queued) return 'job';
  const st = S.job?.state;
  if (S.job && !hasPreviews() && (st === 'failed' || st === 'cancelled' || st === 'running')) return 'job';
  if (!S.takes.length) return 'empty';
  return 'brief';
}
let current = '';
function render() {
  if (!visible) return;
  const v = decideView();
  if (v !== current) {
    if (current === 'editor') pause();
    current = v;
    for (const [k, p] of Object.entries(panes)) p.classList.toggle('on', k === v);
  }
  if (v === 'empty') renderEmpty();
  if (v === 'brief') renderBrief();
  if (v === 'job') renderJob();
  if (v === 'editor') renderEditor();
}

// Panes rebuilt from job/file/export events are never rebuilt under your pointer or while you type in them
// (stable.js); they catch up when you let go.
let paneDirty = false;
function held(container) { if (container && interacting(container)) { paneDirty = true; return true; } return false; }
onSettle(() => { if (!paneDirty || !visible) return; paneDirty = false; render(); renderExport(); });

function renderEmpty() {
  const p = panes.empty;
  if (held(p)) return;
  p.innerHTML = '';
  const card = h('div', 'ev-card');
  const rem = S?.remote;
  const remoteOn = !!lastRemoteStatus?.client?.enabled;
  if (!S && remoteOn && lastOpenError) {
    const hostName = lastRemoteStatus?.client?.hostName || lastRemoteStatus?.client?.url || 'remote Mac';
    card.append(h('span', 'ev-kicker', `Edit · Remote (${hostName})`), h('h2', '', 'Remote Mac unreachable'),
      h('p', '', lastOpenError));
    const row = h('div', 'ev-row');
    row.append(
      button('ev-btn', 'Retry', () => projectId && editStep.enter(projectId, { forceReset: true })),
      button('ev-btn ghost', 'Remote Edit settings', () => window.__desk?.openOverlay?.('sync')),
    );
    card.append(row);
    p.append(card);
    return;
  }
  if (S?.archived?.offloaded) {
    card.append(h('span', 'ev-kicker', 'Edit'), h('h2', '', 'This project is archived'),
      h('p', '', `Its recordings and edit are in ${S.archived.destination}. Restore them to edit or export again.`));
    const back = h('div', 'ev-row');
    back.append(button('ev-btn', 'Go to Publish to restore', () => goTo('publish')));
    card.append(back);
    p.append(card);
    return;
  }
  card.append(h('span', 'ev-kicker', rem ? `Edit · Remote (${rem.host})` : 'Edit'), h('h2', '', 'Edit & export'),
    h('p', '', rem
      ? `Connected to ${rem.host}, but this project has no takes on that Mac yet. Record takes on ${rem.host} or switch back to local editing.`
      : 'Record some takes first. Once they’re in, an editor cuts the pauses and bad takes, adds zooms, graphics, B-roll and screen recordings, grades the picture and levels the sound. You nudge what it made, then export.'));
  const row = h('div', 'ev-row');
  if (rem) {
    row.append(button('ev-btn', 'Remote Edit settings', () => window.__desk?.openOverlay?.('sync')),
      button('ev-btn ghost', 'Show project files', () => showProjectFolder(projectId), { ic: 'folder' }));
  } else {
    row.append(button('ev-btn', 'Record this', () => goTo('record')),
      button('ev-btn ghost', 'Edit on another Mac…', () => window.__desk?.openOverlay?.('sync')),
      button('ev-btn ghost', 'Show project folder', () => showProjectFolder(projectId), { ic: 'folder' }));
  }
  card.append(row);
  p.append(card);
}

// ---------- brief ----------
function parseBrief(md) {
  const m = (md || '').match(/## Instructions\n([\s\S]*)$/);
  return m ? m[1].split(/\n+Attached media \(/)[0].trim() : '';
}
function composeBrief(b) {
  const st = STYLES[b.style];
  const yes = (k) => (b[k] ? 'yes' : 'no');
  return `# Edit brief\n\nStyle: **${b.style}** (${st.blurb})${b.brand ? `\nBrand: **${b.brand.name}** (${b.brand.id})` : ''}\n\n- Zooms: ${yes('zooms')}\n- Graphics, titles and lower thirds: ${yes('graphics')}\n- B-roll: ${yes('broll')}\n- Screen recordings: ${yes('screens')}\n- Captions: ${yes('captions')}\n- Music: ${yes('music')}\n- Sound effects: ${yes('sfx')}\n\n## Instructions\n${b.text.trim() || '(none)'}\n`;
}
let briefDraft = null;
let resumeDraft = '';
const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_META = {
  low: { label: 'Low', short: 'Low', blurb: 'Fast tweaks & simple passes', bars: 1 },
  medium: { label: 'Medium', short: 'Med', blurb: 'Balanced speed & depth', bars: 2 },
  high: { label: 'High', short: 'High', blurb: 'Thorough reasoning', bars: 3 },
  xhigh: { label: 'Extra High', short: 'XHigh', blurb: 'Deep multi-step planning', bars: 4 },
  max: { label: 'Max', short: 'Max', blurb: 'Maximum reasoning depth', bars: 4, peak: true },
  ultra: { label: 'Ultra', short: 'Ultra', blurb: 'Extended frontier deliberation', bars: 4, peak: true },
};
const MODEL_FALLBACKS = {
  claude: [
    { id: 'opus', label: 'Opus 5.5', blurb: 'Flagship reasoning & complex edits', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
    { id: 'fable', label: 'Fable 5.2', blurb: 'Creative pacing & narrative edits', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
  ],
  codex: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', blurb: 'Frontier editing & motion scripting', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', blurb: 'Strong all-around editing', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'high' },
  ],
  antigravity: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', blurb: 'Flagship Gemini reasoning', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', blurb: 'Deep long-horizon reasoning', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  ],
};
function canonicalModelId(providerId, modelId) {
  if (!modelId) return modelId;
  if (providerId === 'antigravity') {
    for (const base of ['gemini-4-neon', 'gemini-4-carbon']) {
      if (modelId === base || modelId.startsWith(base + '-')) return base;
    }
  }
  return modelId;
}
function providerModels(agent) {
  if (!agent) return [];
  if (Array.isArray(agent.models) && agent.models.length) return agent.models;
  const list = (MODEL_FALLBACKS[agent.id] || []).slice();
  const base = canonicalModelId(agent.id, agent.model);
  if (base && !list.some((m) => m.id === base)) {
    list.unshift({ id: base, label: base, blurb: '', efforts: list[0]?.efforts || ['low', 'medium', 'high'], defaultEffort: 'high' });
  }
  return list;
}
function modelEntry(agent, modelId) {
  if (!agent) return null;
  const list = providerModels(agent);
  const canon = canonicalModelId(agent.id, modelId);
  return list.find((m) => m.id === canon) || list[0] || null;
}
function modelDisplayName(providerId, modelId) {
  if (!modelId) return '';
  const canon = canonicalModelId(providerId, modelId);
  const agent = (S?.toolkit?.providers || []).find((p) => p.id === providerId);
  const found = providerModels(agent || { id: providerId }).find((m) => m.id === canon);
  return found?.label || canon;
}
function effortLabel(level, short = false) {
  const m = EFFORT_META[level];
  if (!m) return level || '';
  return short ? m.short : m.label;
}
function editingAgent(st = S, pid = projectId) {
  const providers = st?.toolkit?.providers || [];
  const sameProject = st?.session?.folder === st?.folder ? st?.session?.provider : null;
  const preferred = store.get('editProvider:' + pid, sameProject || st?.job?.provider || store.get('editProvider', null));
  return providers.find((agent) => agent.id === preferred && agent.installed) || providers.find((agent) => agent.installed) || providers[0];
}
function editingModel(agent = editingAgent(), quick = false, st = S, pid = projectId) {
  if (!agent) return null;
  const list = providerModels(agent);
  const saved = store.get(`editModel:${pid}:${agent.id}`, store.get(`editModel:${agent.id}`, null));
  const fromJob = st?.job?.provider === agent.id ? st?.job?.model : null;
  const want = canonicalModelId(agent.id, saved || fromJob || (quick ? agent.quickModel : agent.model) || list[0]?.id || null);
  return list.some((m) => m.id === want) ? want : (list[0]?.id || want);
}
function modelEfforts(agent = editingAgent(), modelId = editingModel(agent)) {
  const entry = modelEntry(agent, modelId);
  return Array.isArray(entry?.efforts) && entry.efforts.length ? entry.efforts : ['low', 'medium', 'high'];
}
function clampEffort(want, allowed, fallback = 'high') {
  if (want && allowed.includes(want)) return want;
  if (want) {
    const rank = EFFORT_ORDER.indexOf(want);
    if (rank >= 0) {
      let best = null;
      for (const lv of allowed) {
        const r = EFFORT_ORDER.indexOf(lv);
        if (r >= 0 && r <= rank) best = lv;
      }
      if (best) return best;
    }
  }
  return allowed.includes(fallback) ? fallback : (allowed[0] || 'high');
}
/** The agent, model and effort picked for a project, for the other steps. Null when none is installed. */
export function agentFor(st, pid) {
  const agent = editingAgent(st, pid);
  if (!agent?.installed) return null;
  const model = editingModel(agent, false, st, pid);
  return { id: agent.id, model, effort: editingEffort(agent, model, st, pid), name: modelDisplayName(agent.id, model) };
}
function editingEffort(agent = editingAgent(), modelId = editingModel(agent), st = S, pid = projectId) {
  if (!agent) return 'high';
  const entry = modelEntry(agent, modelId);
  const allowed = modelEfforts(agent, modelId);
  const saved = store.get(`editEffort:${pid}`, store.get('editEffort', null));
  const fromJob = st?.job?.provider === agent.id ? st?.job?.effort : null;
  return clampEffort(saved || fromJob, allowed, entry?.defaultEffort || 'high');
}
function syncAllPickers() {
  E.providerKey = '';
  for (const picker of document.querySelectorAll('.ev-mpick, .ev-rpick')) picker._sync?.();
  if (E.chatSend) updateSend();
  renderStash();
  for (const btn of document.querySelectorAll('[data-start-btn]')) {
    btn.disabled = !editingAgent()?.installed || !!S?.busyElsewhere;
  }
}
function setModelSelection(providerId, modelId, pid = projectId) {
  store.set('editProvider', providerId);
  store.set('editProvider:' + pid, providerId);
  if (modelId) {
    store.set(`editModel:${providerId}`, modelId);
    store.set(`editModel:${pid}:${providerId}`, modelId);
  }
  syncAllPickers();
}
function setEffortSelection(level, pid = projectId) {
  if (!level) return;
  store.set('editEffort', level);
  store.set('editEffort:' + pid, level);
  syncAllPickers();
}
// Whose agent a picker picks: the video you're on, or the ones a shared brief is for.
const onScreen = { get st() { return S; }, get pid() { return projectId; } };
function effortBars(level) {
  const meta = EFFORT_META[level] || EFFORT_META.high;
  const el = h('span', `ev-bars${meta.peak ? ' peak' : ''}`);
  el.setAttribute('aria-hidden', 'true');
  for (let i = 1; i <= 4; i++) el.append(h('i', i <= meta.bars ? 'on' : ''));
  return el;
}
let openPickerMenu = null;
function closePickerMenus() {
  if (!openPickerMenu) return;
  openPickerMenu.classList.remove('open');
  openPickerMenu.querySelector('.ev-mpick-btn')?.setAttribute('aria-expanded', 'false');
  openPickerMenu = null;
}
addEventListener('pointerdown', (e) => { if (openPickerMenu && !openPickerMenu.contains(e.target)) closePickerMenus(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && openPickerMenu) { const btn = openPickerMenu.querySelector('.ev-mpick-btn'); closePickerMenus(); btn?.focus(); } });

function wirePopover(wrap, btn, menu, renderMenu, menuWidth, menuHeight) {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = !wrap.classList.contains('open');
    closePickerMenus();
    if (!opening) return;
    renderMenu();
    const r = btn.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    wrap.classList.toggle('up', spaceBelow < menuHeight && r.top > spaceBelow);
    wrap.classList.toggle('right', r.left + menuWidth > window.innerWidth);
    wrap.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    openPickerMenu = wrap;
    const activeOpt = menu.querySelector('.ev-mpick-opt.on') || menu.querySelector('.ev-mpick-opt:not(:disabled)');
    activeOpt?.focus();
  });
  menu.addEventListener('keydown', (e) => {
    const opts = [...menu.querySelectorAll('.ev-mpick-opt:not(:disabled)')];
    if (!opts.length) return;
    const idx = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); opts[(idx + 1) % opts.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); opts[(idx - 1 + opts.length) % opts.length].focus(); }
  });
}

function modelPickerControl(quick = false, who = onScreen) {
  const wrap = h('div', 'ev-mpick');
  const btn = h('button', 'ev-mpick-btn');
  btn.type = 'button';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', 'Choose editing model');

  const menu = h('div', 'ev-mpick-menu');
  menu.setAttribute('role', 'listbox');

  const renderTrigger = () => {
    const agent = editingAgent(who.st, who.pid);
    const mid = editingModel(agent, quick, who.st, who.pid);
    const label = agent ? modelDisplayName(agent.id, mid) : 'No agent';
    const glyph = agent && ICON[agent.id] ? agent.id : 'spark';
    btn.replaceChildren(
      icon(glyph, `mp-glyph p-${agent?.id || 'none'}`),
      h('span', 'mp-name', label),
      icon('chevron', 'mp-chev'),
    );
    btn.title = agent ? `${AGENT_NAMES[agent.id] || agent.id} · ${label}` : 'No editing agent installed';
  };

  const renderMenu = () => {
    menu.replaceChildren();
    const curAgent = editingAgent(who.st, who.pid);
    const curModel = editingModel(curAgent, quick, who.st, who.pid);
    for (const agent of who.st?.toolkit?.providers || []) {
      const group = h('div', `ev-mpick-group${agent.installed ? '' : ' off'}`);
      const gh = h('div', 'ev-mpick-gh');
      gh.append(icon(ICON[agent.id] ? agent.id : 'spark', `mp-glyph p-${agent.id}`), h('span', '', AGENT_NAMES[agent.id] || agent.id));
      if (!agent.installed) gh.append(h('em', '', `Install ${agent.exe}`));
      group.append(gh);
      for (const m of providerModels(agent)) {
        const active = curAgent?.id === agent.id && curModel === m.id;
        const opt = h('button', `ev-mpick-opt${active ? ' on' : ''}`);
        opt.type = 'button';
        opt.setAttribute('role', 'option');
        opt.setAttribute('aria-selected', String(active));
        opt.disabled = !agent.installed;
        const top = h('div', 'mp-opt-top');
        top.append(h('span', 'mp-opt-label', m.label));
        if (active) top.append(icon('check', 'mp-check'));
        opt.append(top);
        if (m.blurb) opt.append(h('span', 'mp-opt-blurb', m.blurb));
        opt.addEventListener('click', (e) => {
          e.stopPropagation();
          setModelSelection(agent.id, m.id, who.pid);
          closePickerMenus();
          btn.focus();
        });
        group.append(opt);
      }
      menu.append(group);
    }
  };

  wrap._sync = () => { renderTrigger(); if (wrap.classList.contains('open')) renderMenu(); };
  renderTrigger();
  wirePopover(wrap, btn, menu, renderMenu, 286, 360);
  wrap.append(btn, menu);
  return wrap;
}

function reasoningPickerControl(quick = false, who = onScreen) {
  const wrap = h('div', 'ev-rpick');
  const btn = h('button', 'ev-mpick-btn ev-rpick-btn');
  btn.type = 'button';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', 'Choose reasoning level');

  const menu = h('div', 'ev-mpick-menu ev-rpick-menu');
  menu.setAttribute('role', 'listbox');

  const renderTrigger = () => {
    const agent = editingAgent(who.st, who.pid);
    const mid = editingModel(agent, quick, who.st, who.pid);
    const level = editingEffort(agent, mid, who.st, who.pid);
    btn.disabled = !agent?.installed;
    btn.replaceChildren(
      effortBars(level),
      h('span', 'mp-name', effortLabel(level, true)),
      icon('chevron', 'mp-chev'),
    );
    btn.title = `Reasoning effort: ${effortLabel(level)}`;
  };

  const renderMenu = () => {
    menu.replaceChildren();
    const agent = editingAgent(who.st, who.pid);
    const mid = editingModel(agent, quick, who.st, who.pid);
    const allowed = modelEfforts(agent, mid);
    const current = editingEffort(agent, mid, who.st, who.pid);
    const gh = h('div', 'ev-mpick-gh');
    gh.append(h('span', '', 'Reasoning effort'));
    menu.append(gh);
    for (const lv of allowed) {
      const meta = EFFORT_META[lv] || { label: lv, blurb: '', bars: 2 };
      const active = current === lv;
      const opt = h('button', `ev-mpick-opt${active ? ' on' : ''}`);
      opt.type = 'button';
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', String(active));
      const top = h('div', 'mp-opt-top');
      top.append(effortBars(lv), h('span', 'mp-opt-label', meta.label));
      if (active) top.append(icon('check', 'mp-check'));
      opt.append(top);
      if (meta.blurb) opt.append(h('span', 'mp-opt-blurb', meta.blurb));
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        setEffortSelection(lv, who.pid);
        closePickerMenus();
        btn.focus();
      });
      menu.append(opt);
    }
  };

  wrap._sync = () => { renderTrigger(); if (wrap.classList.contains('open')) renderMenu(); };
  renderTrigger();
  wirePopover(wrap, btn, menu, renderMenu, 240, 310);
  wrap.append(btn, menu);
  return wrap;
}

function agentPicker(quick = false, who = onScreen) {
  const row = h('div', 'ev-pickers');
  row.append(modelPickerControl(quick, who), reasoningPickerControl(quick, who));
  return row;
}
function resumableSession() {
  if (!S || S.job?.quick) return null;
  const s = S.session;
  if (!s || typeof s.sessionId !== 'string' || !s.sessionId || s.sessionId.startsWith('-')) return null;
  if (s.folder !== S.folder) return null;
  const provider = s.provider || 'claude';
  const agent = (S.toolkit?.providers || []).find((p) => p.id === provider);
  return { provider, sessionId: s.sessionId, installed: !!agent?.installed, exe: agent?.exe || provider };
}
async function resumeJob(btn) {
  if (btn) btn.disabled = true;
  const pid = projectId;
  const note = resumeDraft.trim() || null;
  const r = await desk.edit.resume(pid, note, editingModel(), editingEffort());
  if (btn) btn.disabled = false;
  if (projectId !== pid) return;
  if (!r.ok) toast(r.error, 'error');
  else { resumeDraft = ''; await load(r.state); }
}
function resumeNoteInput(onSubmit, compact = false) {
  const ta = h('textarea', 'ev-text sm ev-resume-note');
  ta.rows = 2;
  ta.value = resumeDraft;
  ta.placeholder = compact
    ? 'Optional note to correct or steer before resuming… (⌘Enter)'
    : 'Optional note to correct or steer the agent before resuming… e.g. “Screen recording permissions are on now”, “skip the pricing page” (⌘Enter to resume)';
  ta.addEventListener('input', () => { resumeDraft = ta.value; });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      onSubmit();
    }
  });
  return ta;
}

const savedBrief = () => {
  const saved = store.get('editBrief', { style: 'standard', ...STYLES.standard });
  return { style: saved.style || 'standard', zooms: saved.zooms ?? true, graphics: saved.graphics ?? true, broll: saved.broll ?? true, screens: saved.screens ?? true, captions: saved.captions ?? false, music: saved.music ?? !!STYLES[saved.style]?.music, sfx: saved.sfx ?? !!STYLES[saved.style || 'standard']?.sfx, text: '' };
};
const keepBrief = (b) => store.set('editBrief', { style: b.style, zooms: b.zooms, graphics: b.graphics, broll: b.broll, screens: b.screens, captions: b.captions, music: b.music, sfx: b.sfx });
/** The choices of a brief: a style, and what goes on top. They change `b` in place. `own`: the brand the video has. */
function briefChoices(b, own = null) {
  const styles = h('div', 'ev-styles');
  for (const [k, st] of Object.entries(STYLES)) {
    const c = h('button', `ev-style${b.style === k ? ' on' : ''}`);
    c.append(h('b', '', st.name), h('span', '', st.blurb));
    c.addEventListener('click', () => { b.style = k; Object.assign(b, { zooms: st.zooms, graphics: st.graphics, broll: st.broll, screens: st.screens, music: st.music, sfx: st.sfx }); paint(); });
    styles.append(c);
  }
  const extras = h('div', 'ev-extras');
  for (const [k, label] of EXTRAS) {
    const t = h('button', `ev-chip${b[k] ? ' on' : ''}`);
    t.append(icon(b[k] ? 'check' : 'x'), h('span', '', label));
    t.addEventListener('click', () => { b[k] = !b[k]; paint(); });
    extras.append(t);
  }
  const brandRow = h('div', 'ev-row ev-brandrow');
  const paintBrands = () => {
    if (!(brandList?.length > 1)) return;
    b.brand = brandList.find((x) => x.id === (b.brand?.id || own)) || brandList.find((x) => x.isDefault) || null;
    brandRow.replaceChildren(h('span', 'ev-hint', 'Brand'), brandSelect(b.brand?.id, (x) => { b.brand = x; }));
  };
  paintBrands();
  loadBrandList(paintBrands);
  // Your own picks update the buttons in place (a rebuild waits while the text box has focus).
  function paint() {
    [...styles.children].forEach((c, i) => c.classList.toggle('on', Object.keys(STYLES)[i] === b.style));
    [...extras.children].forEach((t, i) => { const on = !!b[EXTRAS[i][0]]; if (t.classList.contains('on') !== on) { t.classList.toggle('on', on); t.firstChild.replaceWith(icon(on ? 'check' : 'x')); } });
  }
  return [styles, extras, brandRow];
}
/** One brief for several videos (overview.js): the same choices, words and agent for each. */
export function sharedBrief(toolkit) {
  const who = { st: { toolkit }, pid: 'several' }, b = savedBrief();
  const node = h('div', 'ev-shared');
  const ta = h('textarea', 'ev-text');
  ta.rows = 3;
  ta.placeholder = 'Anything else, for all of them? e.g. “keep the intro long”, “no B-roll in the first minute”';
  ta.setAttribute('aria-label', 'Instructions for all of them');
  ta.addEventListener('input', () => { b.text = ta.value; });
  const pickers = agentPicker(false, who);
  node.append(...briefChoices(b), ta);
  return {
    node, pickers,
    get ready() { return !!editingAgent(who.st, who.pid)?.installed; },
    take() {
      keepBrief(b);
      const agent = editingAgent(who.st, who.pid), model = editingModel(agent, false, who.st, who.pid);
      return { brief: composeBrief(b), provider: agent.id, model, effort: editingEffort(agent, model, who.st, who.pid) };
    },
  };
}
function renderBrief() {
  const p = panes.brief;
  if (!briefDraft) briefDraft = { ...savedBrief(), text: parseBrief(S.brief) };
  const b = briefDraft;
  if (held(p)) return;
  p.innerHTML = '';
  const card = h('div', 'ev-card wide ev-drop');
  card.append(h('span', 'ev-kicker', `${S.takes.length} take${S.takes.length === 1 ? '' : 's'}`), h('h2', '', hasClips() ? 'Edit again' : 'How should it be edited?'));
  card.append(...briefChoices(b, edit?.brand));
  const mediaRow = h('div', 'ev-row');
  mediaRow.append(button('ev-btn ghost sm', 'Open project folder', () => showProjectFolder(projectId), { ic: 'folder' }),
    h('span', 'ev-hint', 'Add B-roll and screen recordings here before starting, or paste them below. The editor will check them against the transcript.'));
  card.append(mediaRow);
  const ta = h('textarea', 'ev-text');
  ta.placeholder = 'Anything else? e.g. “keep the intro long”, “show the Notion pricing page when I mention it”, “a graphic for the 3 steps”, “cut the part about school”';
  ta.value = b.text;
  ta.rows = 4;
  ta.addEventListener('input', () => { b.text = ta.value; });
  takePastes(ta, attach);
  takeDrops(card, attach);
  card.append(ta, briefAttached = h('div', 'ev-attached'));
  renderAttached();
  const row = h('div', 'ev-row end');
  if (S.toolkit && !S.toolkit.ok) row.append(h('span', 'ev-warn', S.toolkit.error));
  else if (S.busyElsewhere) row.append(h('span', 'ev-warn', 'Another project is being edited right now.'));
  if (S.toolkit?.ok) row.append(agentPicker());
  if (hasClips()) row.append(button('ev-btn ghost', 'Back to the edit', () => { forceBrief = false; render(); }));
  const go = button('ev-btn primary', hasClips() ? 'Start a new edit' : 'Start editing', start, { ic: 'spark', disabled: !editingAgent()?.installed || S.busyElsewhere });
  go.dataset.startBtn = '1';
  row.append(go);
  card.append(row);
  card.append(h('p', 'ev-fine', hasClips() ? 'A new edit replaces the current timeline. To change a few things, use “Ask for changes” in the editor instead.' : 'Takes about 10–25 minutes for a 10-minute take. You can work on other videos meanwhile.'));
  p.append(card);
  async function start() {
    keepBrief(b);
    go.disabled = true;
    const pid = projectId;
    const files = attached();
    const brief = composeBrief(b).trimEnd() + (files.length ? `\n\n${attachedBrief(files)}` : '') + '\n';
    const r = await desk.edit.start(pid, brief, false, editingModel(), false, editingAgent().id, editingEffort());
    if (r.ok) store.set(attachKey(pid), []);
    go.disabled = false;
    if (projectId !== pid) return;
    if (!r.ok) { toast(r.error, 'error'); return; }
    forceBrief = false;
    await load(r.state);
  }
}

// ---------- job ----------
const PHASE_ICON = { done: 'check', failed: 'x' };
function phaseList(job) {
  const list = h('ol', 'ev-phases');
  for (const ph of job?.phases || []) {
    const li = h('li', `ph ${ph.state}`);
    const dot = h('i', 'ph-dot');
    if (PHASE_ICON[ph.state]) dot.append(icon(PHASE_ICON[ph.state]));
    li.append(dot, h('span', '', ph.label));
    list.append(li);
  }
  return list;
}
function logEntry(e) {
  const n = h('div', `lg ${e.kind}`);
  if (e.kind === 'tool') { n.append(h('span', 'lg-mark', '›'), h('span', 'lg-text', e.text)); if (e.detail) n.title = e.detail; }
  else n.append(h('span', 'lg-text', e.text));
  return n;
}
/** The edit you asked for that hasn't started: it's in line, or the app quit before its turn came. */
const queuedText = (q) => (q.state === 'queued'
  ? { kicker: 'In line', head: q.position > 1 ? `Starts after ${q.position - 1} other${q.position > 2 ? 's' : ''}` : 'Starts next', text: 'Other videos are being edited. This one starts by itself when it’s its turn.' }
  : { kicker: 'Not started', head: 'This edit hasn’t started', text: q.error || 'Content Desk quit before its turn came, or you took it out of the line. The project is as it was.' });
async function queuedAct(op) {
  const pid = projectId;
  const r = op === 'cancel' ? await desk.edit.cancel(pid) : await desk.edit.line(op, pid);
  if (r?.ok === false && r.error) (projectId === pid ? toast : host.toast || toast)(r.error, 'error');
  if (projectId === pid) await refresh();
}
function queuedButtons(cls = 'ev-btn') {
  return S.queued.state === 'queued'
    ? [button(`${cls} ghost`, 'Take it out of the line', () => queuedAct('cancel'), { ic: 'x' })]
    : [button(`${cls} primary`, 'Start now', () => queuedAct('start'), { ic: 'play' }), button(`${cls} ghost`, 'Forget it', () => queuedAct('discard'), { title: 'Drops this request. The project stays as it is.' })];
}
function renderQueued(p) {
  const key = JSON.stringify([projectId, S.queued]);
  if (key === jobKey && p.querySelector('.ev-queued')) return;
  if (held(p)) return;
  jobKey = key; logBox = null;
  p.innerHTML = '';
  const t = queuedText(S.queued), left = h('div', 'ev-job-main ev-queued');
  const row = h('div', 'ev-row');
  row.append(...queuedButtons());
  left.append(h('span', 'ev-kicker', t.kicker), h('h2', 'ev-job-msg', t.head), h('p', 'ev-hint', t.text), row);
  p.append(left);
}
let logBox = null, logShown = 0, jobKey = '';
function renderJob() {
  const p = panes.job;
  const job = S.job || {};
  // The log grows while the editor works: new lines are appended (and followed only if you're at the bottom),
  // the rest is rebuilt only when it changes. It used to be rebuilt per file event, losing your scroll.
  if (S.queued && !S.running) { renderQueued(p); return; }
  const key = JSON.stringify([S.running, S.busyElsewhere, job.state, job.message, job.phases, job.startedAt, job.revision, job.quick, S.session?.sessionId, S.session?.provider, S.session?.folder, projectId, S.toolkit?.ok]);
  if (key === jobKey && logBox?.isConnected) {
    const log = S.log || [];
    if (log.length < logShown) { jobKey = ''; return renderJob(); }
    const atEnd = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 24;
    for (const e of log.slice(logShown)) logBox.append(logEntry(e));
    logShown = log.length;
    if (atEnd) logBox.scrollTop = logBox.scrollHeight;
    return;
  }
  if (held(p)) return;
  jobKey = key;
  p.innerHTML = '';
  const left = h('div', 'ev-job-main');
  const running = S.running;
  const st = running ? 'running' : job.state === 'running' ? 'interrupted' : job.state;
  left.append(h('span', 'ev-kicker', running ? (job.revision ? 'Revising the edit' : 'Editing') : st === 'cancelled' ? 'Stopped' : 'Didn’t finish'));
  left.append(h('h2', 'ev-job-msg', running ? job.message || 'Working' : st === 'interrupted' ? 'The last edit was interrupted (the app quit while it ran).' : job.message || 'The edit stopped.'));
  if (running && job.startedAt) {
    const t = h('p', 'ev-elapsed', `Running for ${ago(job.startedAt)}`);
    left.append(t);
    clearInterval(renderJob.timer);
    renderJob.timer = setInterval(() => { if (!S?.running || current !== 'job') { clearInterval(renderJob.timer); return; } t.textContent = `Running for ${ago(job.startedAt)}`; }, 1000);
  }
  left.append(phaseList(job));
  const row = h('div', 'ev-row');
  const res = running ? null : resumableSession();
  let resumeBtn = null;
  if (running) row.append(button('ev-btn ghost', 'Stop', async () => { await desk.edit.cancel(projectId); }, { ic: 'x' }));
  else {
    const restart = async () => {
      const pid = projectId;
      const r = await desk.edit.start(pid, S.brief || composeBrief({ style: 'standard', ...STYLES.standard, text: '' }), !!job.revision, editingModel(editingAgent(), !!job.quick), !!job.quick, editingAgent()?.id, editingEffort());
      if (projectId !== pid) return;
      if (!r.ok) toast(r.error, 'error'); else load(r.state);
    };
    if (res) {
      const name = AGENT_NAMES[res.provider] || res.provider;
      resumeBtn = button('ev-btn primary', 'Resume', () => resumeJob(resumeBtn), {
        ic: 'play',
        disabled: !res.installed || S.busyElsewhere,
        title: res.installed ? `Continue the stopped ${name} session from where it left off` : `Install ${res.exe} to resume this session`,
      });
      left.append(resumeNoteInput(() => { if (!resumeBtn.disabled) resumeJob(resumeBtn); }));
      row.append(resumeBtn);
    }
    if (S.toolkit?.ok) row.append(agentPicker(!!job.quick));
    const again = button(res ? 'ev-btn ghost' : 'ev-btn primary', res && !job.revision ? 'Start over' : 'Try again', restart, {
      ic: 'spark',
      disabled: !editingAgent()?.installed || S.busyElsewhere,
      title: res && !job.revision ? 'Discard this run and start a fresh edit (archives the current timeline to Edit/history/)' : '',
    });
    again.dataset.startBtn = '1';
    row.append(again);
    row.append(button('ev-btn ghost', 'Change the brief', () => { forceBrief = true; render(); }));
  }
  if (!S?.remote) row.append(button('ev-btn ghost', 'Project folder', () => showProjectFolder(projectId), { ic: 'folder' }));
  left.append(row);
  if (res) {
    const name = AGENT_NAMES[res.provider] || res.provider;
    left.append(h('p', 'ev-fine', job.revision
      ? `Resume continues the ${name} session where it stopped.`
      : `Resume continues the ${name} session and keeps your timeline. Start over archives it to Edit/history/ and starts fresh.`));
  }
  const right = h('div', 'ev-job-log');
  right.append(h('h4', '', 'What the editor is doing'));
  logBox = h('div', 'ev-log');
  for (const e of S.log || []) logBox.append(logEntry(e));
  logShown = (S.log || []).length;
  right.append(logBox);
  p.append(left, right);
  requestAnimationFrame(() => { logBox.scrollTop = logBox.scrollHeight; });
}

// ---------- editor: layout ----------
// The viewer (A-roll, overlays, graphics drawn live, your elements with handles), the transport (play, notes for
// the agent, export), the side panel (library, or the inspector of what's selected) and the timeline.
let built = false;
const E = {};
let mode = 'select';                          // timeline tool: 'select' (A) | 'blade' (B)
let snapping = store.get('editSnap', true);   // N
let marks = { in: null, out: null };          // I / O on the output clock
let rate = 1;                                 // J / K / L shuttle speed (negative: backwards)
const keysDown = new Set();

// Review and Timeline share the same player, notes and edit. Only Timeline needs
// the filmstrips, tracks, selection handles and inspector.
let review = true;
const sending = new Set(); // project ids whose message is on its way to the agent
function setReview(value) {
  if (value && built) caps.finish();
  review = value;
  panes.editor.classList.toggle('review', value);
  for (const [btn, active] of [[E.reviewBtn,value],[E.timelineBtn,!value]]) {
    btn.classList.toggle('on',active);
    btn.setAttribute('aria-pressed',String(active));
  }
  if (!built || !lay) return;
  E.notesPop.classList.remove('on');
  if (value) {
    toggleKeys(false);
    E.side.replaceChildren();
    renderConversation();
  } else {
    loadStrips();
    renderTimeline();
    renderSide();
    E.scroll.scrollLeft = Math.max(0, xOf(T) - E.scroll.clientWidth / 2);
  }
  placeSelBox();
  renderStash();
  playhead();
}

function reviewControls() {
  const modes = h('div','ev-modes');
  modes.setAttribute('role','group');
  modes.setAttribute('aria-label','Editing workspace');
  E.reviewBtn = button('', 'Review', () => setReview(true));
  E.timelineBtn = button('', 'Timeline', () => setReview(false), {title:'Show tracks, titles and details'});
  modes.append(E.reviewBtn,E.timelineBtn);
  $('#motion-gallery').before(modes);
}

function stepVisual(dir) {
  const starts = [...ovs, ...zms].filter(o => o.end > o.start).sort((a,b) => a.start-b.start);
  const target = dir > 0 ? starts.find(o => o.start > T + .01) : starts.reverse().find(o => o.start < T - .01);
  if (!target) { toast(dir > 0 ? 'No later visuals' : 'No earlier visuals'); return; }
  pause(); seek(target.start);
}

// Only the clock moves during playback. Rebuild the overview on a new edit layout.
function renderOverview() {
  if (E.mapLayout === lay || !lay.duration) return;
  E.mapLayout = lay;
  const rows = [], ends = [];
  const row = () => h('div','ev-map-row');
  const clips = row();
  const segment = (track, kind, start, end, label) => {
    const title = tc(start) + ' – ' + tc(end) + '  ·  ' + label;
    const b = button('ev-segment '+kind,'',()=>{ pause(); seek(start); });
    b.setAttribute('aria-label',title);
    b.style.left = 100*start/lay.duration+'%';
    b.style.width = 100*(end-start)/lay.duration+'%';
    b.onpointerenter = b.onfocus = () => { E.mapHint.textContent = title; };
    b.onpointerleave = b.onblur = () => { E.mapHint.textContent = ''; };
    track.append(b);
  };
  lay.clips.forEach((c,i) => segment(clips,'clip',c.start,c.end,'Clip '+(i+1)));
  for (const o of ovs) {
    if (o.end <= o.start) continue;
    let lane = ends.findIndex(end => end <= o.start);
    if (lane < 0) { lane = rows.length; rows.push(row()); }
    ends[lane] = o.end;
    const footage = ['broll','screen','image'].includes(o.kind);
    segment(rows[lane],footage ? 'footage' : 'motion',o.start,o.end,o.label || KIND_NAME[o.kind] || 'Graphic');
  }
  const zooms = row();
  for (const z of zms) {
    if (z.end <= z.start) continue;
    const style = z.style === 'punch' ? 'Punch-in' : 'Push-in';
    const scale = Math.round((z.to || 1.12) * 1000) / 10;
    segment(zooms,'zoom',z.start,z.end,style+' to '+scale+'%');
  }
  if (zooms.childElementCount) rows.push(zooms);
  E.mapHint.textContent = '';
  E.map.replaceChildren(...rows,clips);
  E.visualSteps.hidden = !rows.length;
}

function reviewRail() {
  const rail = h('div','ev-rail');
  E.scrub = h('input');
  E.scrub.type = 'range';
  E.scrub.min = '0'; E.scrub.step = 'any';
  E.scrub.setAttribute('aria-label','Video position');
  E.scrub.onpointerdown = () => pause();
  E.scrub.oninput = () => { pause(); seek(Number(E.scrub.value)); };
  E.scrub.onkeydown = e => {
    if (e.key === ' ') { e.preventDefault(); toggle(); }
    if (['ArrowLeft','ArrowRight'].includes(e.key)) {
      e.preventDefault(); pause(); seek(T + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 1/fps()));
    }
  };
  E.pins = h('div','ev-pins');
  E.rail = rail;
  E.map = h('div','ev-map');
  const legend = h('div','ev-map-legend');
  E.mapHint = h('span','ev-map-hint');
  legend.append(E.mapHint, h('span','clip','Clips'), h('span','motion','Graphics'), h('span','footage','B-roll & screens'), h('span','zoom','Zooms'));
  E.visualSteps = h('div','ev-visual-steps');
  for (const dir of [-1,1]) {
    const title = (dir < 0 ? 'Previous' : 'Next')+' graphic, B-roll or zoom';
    const b = button('ev-icon sm','',()=>stepVisual(dir),{ic:'start',title});
    b.setAttribute('aria-label',title);
    E.visualSteps.append(b);
  }
  const header = h('div','ev-map-header');
  header.append(legend,E.visualSteps);
  const track = h('div','ev-map-track');
  track.append(E.scrub,E.pins,E.map);
  rail.append(header,track);
  return rail;
}

// Media pasted, dropped or picked for the next message. It's in the project's Media folder already (on the Mac
// that has the project); the message only names it.
const MEDIA_DIR = 'Media';
const attachKey = (pid = projectId) => 'editAttach:' + pid;
const attached = () => store.get(attachKey(), []);
let attaching = null; // { pid, text } while files are being added
/** Adds what was pasted, dropped or picked ('clipboard' | 'drop' | 'pick'). Returns the new files. */
async function attach(from, data) {
  if (attaching) { toast('Still adding the last files.', 'error'); return []; }
  const pid = projectId;
  attaching = { pid, text: 'Adding…' };
  renderAttached();
  let r;
  try { r = await addFiles(pid, MEDIA_DIR, from, data); }
  catch (e) { r = { files: [], error: e?.message || String(e) }; }
  attaching = null;
  if (r.files.length) {
    store.set(attachKey(pid), [...store.get(attachKey(pid), []), ...r.files.map(({ rel, name, size }) => ({ rel, name, size }))]);
    if (projectId === pid) { library = null; if (built && !sel && visible) renderSide(); }
  }
  if (r.error) toast(r.error, 'error');
  if (projectId === pid) renderAttached();
  return r.files;
}
desk.files?.onProgress?.((p) => {
  if (!attaching || p.id !== attaching.pid) return;
  attaching.text = `Sending ${p.name} · ${Math.round(100 * p.done / Math.max(1, p.total))}%`;
  for (const line of el.view.querySelectorAll('.ev-attach.busy span')) line.textContent = attaching.text;
});
/** Pasted files go to `add`; pasted text goes in as text, as always. */
function takePastes(input, add) {
  input.addEventListener('paste', (e) => {
    const data = e.clipboardData;
    if (!hasFiles(data)) return;
    e.preventDefault();
    e.stopPropagation();
    // Some apps put a picture of the text next to the text. A copied file never comes with rich text.
    const text = data.getData('text/html') && data.getData('text/plain');
    if (text) { document.execCommand('insertText', false, text); return; }
    add('clipboard', data);
  });
}
function takeDrops(zone, add) {
  let depth = 0;
  const hover = (on) => zone.classList.toggle('dropping', on);
  zone.addEventListener('dragenter', (e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); depth++; hover(true); } });
  zone.addEventListener('dragover', (e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  zone.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) hover(false); });
  zone.addEventListener('drop', (e) => { depth = 0; hover(false); if (hasFiles(e.dataTransfer)) { e.preventDefault(); add('drop', e.dataTransfer); } });
}
let briefAttached = null; // the same list under the first brief
function renderAttached() {
  const mine = attaching?.pid === projectId ? attaching : null;
  for (const box of [E.attached, briefAttached]) {
    if (!box) continue;
    box.replaceChildren();
    for (const f of attached()) {
      const chip = h('div', 'ev-attach');
      chip.title = f.rel;
      chip.append(icon(FILE_ICON(f.name)), h('span', '', f.name), h('i', '', fileSize(f.size)),
        button('ev-icon sm', '', () => { store.set(attachKey(), attached().filter((x) => x.rel !== f.rel)); renderAttached(); }, { ic: 'x', title: 'Leave out of this message (the file stays in the project)' }));
      box.append(chip);
    }
    if (mine) {
      const chip = h('div', 'ev-attach busy');
      chip.append(h('span', '', mine.text), button('ev-icon sm', '', () => desk.files.stop(), { ic: 'x', title: 'Stop' }));
      box.append(chip);
    }
  }
  if (!E.message) return;
  E.message.placeholder = attached().length ? 'What should the editor do with this?' : 'Ask for an edit or describe a change…';
  updateSend();
}
const attachedBrief = (files) => `Attached media (already in the project folder, use it for this change):\n${files.map((f) => `- ${f.rel}`).join('\n')}`;

function threadPanel() {
  const panel = h('aside', 'ev-chat');
  const scrollWrap = h('div', 'ev-history-wrap');
  E.history = h('div', 'ev-history');
  E.history.setAttribute('role', 'log');
  E.jumpBottom = button('ev-jump-bottom', '', () => {
    E.history.scrollTo({ top: E.history.scrollHeight, behavior: 'smooth' });
  }, { ic: 'arrowDown', title: 'Jump to latest' });
  E.jumpBottom.setAttribute('aria-label', 'Jump to latest');
  E.jumpBottom.hidden = true;
  const syncScrollHint = () => {
    const gap = E.history.scrollHeight - E.history.scrollTop - E.history.clientHeight;
    E.jumpBottom.hidden = gap < 96;
  };
  E.history.addEventListener('scroll', syncScrollHint, { passive: true });
  E.syncScrollHint = syncScrollHint;
  scrollWrap.append(E.history, E.jumpBottom);

  E.statusBar = h('div', 'ev-status-bar');
  E.statusBar.hidden = true;
  E.statusDot = h('span', 'ev-status-dot');
  E.activity = h('span', 'ev-activity');
  E.activity.setAttribute('role', 'status');
  E.resume = button('ev-btn sm ev-resume-pill', 'Resume', () => resumeJob(E.resume), { ic: 'play', title: 'Continue the stopped session from where it left off' });
  E.resume.hidden = true;
  E.queue = h('span', 'ev-queue');
  E.statusBar.append(E.statusDot, E.activity, E.queue, E.resume);

  const form = h('div', 'ev-compose');
  E.pendingNotes = h('div', 'ev-pending');
  E.attached = h('div', 'ev-attached');
  E.message = h('textarea');
  takePastes(E.message, attach);
  takeDrops(panel, attach);
  E.message.placeholder = 'Ask for an edit or describe a change…';
  E.message.setAttribute('aria-label', 'Message your editor');
  E.message.rows = 1;
  E.message.oninput = () => {
    store.set('editDraft:' + projectId, E.message.value);
    updateSend();
  };
  E.message.onkeydown = (e) => {
    if (e.key === 'Escape') E.message.blur();
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!E.chatSend.disabled && !locked()) sendRevision();
    }
  };

  const actions = h('div', 'ev-compose-actions');
  E.agentSlot = h('div', 'ev-provider');
  const right = h('div', 'ev-compose-right');
  E.pinMoment = button('ev-pin-trigger', '', () => {
    pause();
    E.noteIn?.focus();
  }, { ic: 'pin', title: 'Pin a note at the current playhead (M)' });
  E.pinMoment.setAttribute('aria-label', 'Pin current moment');
  E.stop = button('ev-stop-btn', '', () => desk.edit.cancel(projectId), { ic: 'stop', title: 'Stop the editor' });
  E.stop.setAttribute('aria-label', 'Stop editing');
  E.stop.hidden = true;
  E.chatSend = button('ev-send-btn', '', () => sendRevision(), { ic: 'arrowUp', title: 'Send message and pinned notes (Enter). Shift+Enter for a new line.' });
  E.chatSend.setAttribute('aria-label', 'Send message');
  E.attach = button('ev-pin-trigger', '', () => attach('pick'), { ic: 'clip', title: 'Add media to the project and this message. You can also paste or drop it here.' });
  E.attach.setAttribute('aria-label', 'Add media');
  right.append(E.attach, E.pinMoment, E.stop, E.chatSend);
  actions.append(E.agentSlot, right);
  form.append(E.pendingNotes, E.attached, E.message, actions);

  panel.append(scrollWrap, E.statusBar, form);
  return panel;
}
function updateSend() {
  const running = locked();
  const ready = !sending.has(projectId) && attaching?.pid !== projectId && !running && !S?.queued && !S?.busyElsewhere && !!editingAgent()?.installed && (notes.length > 0 || !!E.message.value.trim());
  E.chatSend.disabled = !ready;
  E.chatSend.hidden = running;
  E.chatSend.classList.toggle('ready', ready);
  E.stop.hidden = !running;
}
function jumpNote(n) { pause(); seek(noteT(n)); }
function renderPending() {
  if (!E.pendingNotes || !lay) return;
  updateSend();
  if (!review) return;
  renderOverview();
  const key = JSON.stringify([projectId, notes, notes.map(noteT), lay.duration]);
  if (key === E.pendingKey) return;
  E.pendingKey = key;
  E.scrub.max = String(lay.duration);
  playhead();
  E.pendingNotes.replaceChildren();
  E.pins.replaceChildren();
  for (const n of notes) {
    const t = noteT(n);
    const pin = button('ev-pin', '', () => jumpNote(n), { title: tc(t) + ' · ' + n.text });
    pin.setAttribute('aria-label', pin.title);
    pin.style.left = (100 * t / lay.duration) + '%';
    E.pins.append(pin);
    const row = h('div', 'ev-note-row');
    row.append(
      button('ev-note-t', tc(t), () => jumpNote(n), { title: 'Jump to this moment' }),
      button('ev-note-text', n.text, () => jumpNote(n)),
      button('ev-icon sm', '', () => removeNote(n.id), { ic: 'x', title: 'Remove note' }),
    );
    E.pendingNotes.append(row);
  }
  E.pendingNotes.lastElementChild?.scrollIntoView({ block: 'nearest' });
}

/** Appends inline markdown (code, bold, italic, clickable video timestamps) to `parent`. */
function appendInline(parent, text) {
  const tokenRe = /(`[^`]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\b\d{1,2}:[0-5]\d(?:\.\d)?\b)/g;
  let last = 0, m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('`')) {
      parent.append(h('code', 'ev-code', tok.slice(1, -1)));
    } else if (tok.startsWith('**')) {
      const b = h('strong', '');
      appendInline(b, tok.slice(2, -2));
      parent.append(b);
    } else if (tok.startsWith('*')) {
      const em = h('em', '');
      appendInline(em, tok.slice(1, -1));
      parent.append(em);
    } else {
      const [mm, ss] = tok.split(':');
      const sec = Number(mm) * 60 + Number(ss);
      const validTs = lay && Number.isFinite(sec) && sec <= lay.duration + 0.5 && !(m.index > 0 && text[m.index - 1] === ':');
      if (validTs) {
        parent.append(button('ev-ts-pill', tok, () => { pause(); seek(clamp(sec, 0, Math.max(0, lay.duration - 0.01))); }, { title: `Jump to ${tok}` }));
      } else {
        parent.append(document.createTextNode(tok));
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

/** Renders structured markdown (paragraphs, bullet/numbered lists, headings, code blocks, inline formatting) cleanly. */
function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Fenced code block
    if (/^```/.test(line.trim())) {
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) codeLines.push(lines[i++]);
      if (i < lines.length) i++;
      const pre = h('pre', 'ev-pre');
      pre.append(h('code', '', codeLines.join('\n')));
      frag.append(pre);
      continue;
    }
    // Heading
    const hm = line.match(/^(#{1,3})\s+(.+)$/);
    if (hm) {
      const hd = h('div', `ev-md-h h${hm[1].length}`);
      appendInline(hd, hm[2].trim());
      frag.append(hd);
      i++;
      continue;
    }
    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = h('ul', 'ev-md-list');
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = h('li', '');
        appendInline(li, lines[i].replace(/^\s*[-*•]\s+/, ''));
        ul.append(li);
        i++;
      }
      frag.append(ul);
      continue;
    }
    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = h('ol', 'ev-md-list ordered');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = h('li', '');
        appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
        ol.append(li);
        i++;
      }
      frag.append(ol);
      continue;
    }
    // Paragraph (consecutive non-block lines)
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^```/.test(lines[i].trim()) && !/^(#{1,3})\s+/.test(lines[i]) && !/^\s*(?:[-*•]|\d+\.)\s+/.test(lines[i])) {
      para.push(lines[i++]);
    }
    const p = h('p', 'ev-md-p');
    para.forEach((ln, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendInline(p, ln);
    });
    frag.append(p);
  }
  return frag;
}

function appendSentFiles(request, brief) {
  const list = brief.match(/(?:^|\n)Attached media \([^\n]*\n((?:- .+(?:\n|$))+)/)?.[1];
  if (!list) return;
  const row = h('div', 'ev-attached');
  for (const line of list.trim().split('\n')) {
    const rel = line.slice(2), chip = h('div', 'ev-attach');
    chip.title = rel;
    chip.append(icon(FILE_ICON(rel)), h('span', '', rel.split('/').pop()));
    row.append(chip);
  }
  request.append(row);
}
function appendTurn(job, animate = false) {
  const brief = (job.brief || '').split('\n---\nThe original brief:\n\n')[0];
  const request = h('div', `ev-request${animate ? ' in' : ''}`);
  if (brief.startsWith('**Revision**')) {
    const general = brief.match(/\nMessage:\n([\s\S]*?)(?=\n\n(?:Attached media \(|Notes on moments in the video|Current playhead:)|$)/)?.[1];
    if (general) request.append(h('div', 'ev-req-text', general));
    appendSentFiles(request, brief);
    for (const match of brief.matchAll(/^\d+\. At (\d+:\d+(?:\.\d+)?) \(([^@]+)@([\d.]+)(?:, around .*?)?\): (.*)$/gm)) {
      const [, stamp, src, t, text] = match;
      const row = h('div', 'ev-sent-pin');
      row.append(button('ev-note-t', stamp, () => jumpNote({ at: { src, t: Number(t) } }), { title: 'Jump to the original source moment' }), h('span', '', text));
      request.append(row);
    }
  } else {
    const instructions = parseBrief(brief);
    const style = brief.match(/Style: \*\*(.*?)\*\*/)?.[1];
    if (style) request.append(h('div', 'ev-req-tag', style[0].toUpperCase() + style.slice(1) + ' edit'));
    if (instructions && instructions !== '(none)') request.append(h('div', 'ev-req-text', instructions.split('\n\nAttached media (')[0]));
    appendSentFiles(request, brief);
  }
  for (const msg of job.steering || []) request.append(h('div', 'ev-req-text', msg));
  if (request.childElementCount) E.history.append(request);
  const failed = job.state === 'failed' || job.state === 'cancelled';
  const reply = job.state === 'done' ? job.result || job.summary || job.message : failed ? job.message : '';
  if (reply) {
    const answer = h('div', `ev-reply${failed ? ' fail' : ''}${animate ? ' in' : ''}`);
    const meta = h('div', 'ev-reply-meta');
    const provId = job.provider || 'claude';
    meta.append(
      icon(ICON[provId] ? provId : 'spark', `mp-glyph p-${provId}`),
      h('span', 'ev-reply-who', AGENT_NAMES[provId] || 'Editor'),
    );
    if (job.model) {
      const tag = job.effort ? `${modelDisplayName(provId, job.model)} · ${effortLabel(job.effort, true)}` : modelDisplayName(provId, job.model);
      meta.append(h('span', 'ev-reply-model', tag));
    }
    const copyBtn = button('ev-copy-btn', '', () => {
      navigator.clipboard?.writeText(reply).then(() => {
        copyBtn.classList.add('copied');
        copyBtn.replaceChildren(icon('check'));
        setTimeout(() => { copyBtn.classList.remove('copied'); copyBtn.replaceChildren(icon('copy')); }, 1400);
      }).catch(() => {});
    }, { ic: 'copy', title: 'Copy reply' });
    copyBtn.setAttribute('aria-label', 'Copy reply');
    meta.append(copyBtn);
    answer.append(meta);

    const compact = job.quick && job.summary && reply.length > 750 && job.summary.length < reply.length;
    if (compact) {
      const lead = h('div', 'ev-reply-body');
      lead.append(renderMarkdown(job.summary));
      const det = h('details', 'ev-long');
      det.append(h('summary', '', 'Show full response'), renderMarkdown(reply));
      answer.append(lead, det);
    } else {
      const body = h('div', 'ev-reply-body');
      body.append(renderMarkdown(reply));
      answer.append(body);
    }
    E.history.append(answer);
  }
}

const STARTER_PROMPTS = [
  'Tighten the pacing around pauses',
  'Make the B-roll clips 0.5× slow motion',
  'Review cuts and transitions for smoothness',
];

function emptyChatState() {
  const wrap = h('div', 'ev-empty-chat');
  wrap.append(
    icon('spark', 'ev-empty-ic'),
    h('p', 'ev-empty-title', 'Ready to refine the cut'),
    h('p', 'ev-empty-sub', 'Describe a change below, or press M while watching to pin a moment.'),
  );
  const chips = h('div', 'ev-starters');
  for (const text of STARTER_PROMPTS) {
    chips.append(button('ev-starter', text, () => {
      E.message.value = text;
      E.message.oninput();
      E.message.focus();
    }));
  }
  wrap.append(chips);
  return wrap;
}

function renderConversation() {
  if (!built || !review || !S || !lay) return;
  const changed = E.chatProject !== projectId;
  E.chatProject = projectId;
  if (changed) {
    renderAttached();
  }
  const curAgent = editingAgent();
  const providerKey = JSON.stringify([projectId, S.toolkit?.providers, curAgent?.id, editingModel(curAgent), editingEffort(curAgent)]);
  if (E.providerKey !== providerKey) {
    E.providerKey = providerKey;
    E.agentSlot.replaceChildren(agentPicker());
    E.stashBtn.nextElementSibling.replaceWith(agentPicker());
  }
  const job = S.job || {};
  const convSig = (S.conversation || []).map((c) => [c.id, c.state, (c.result || c.summary || c.message || '').length, c.steering?.length || 0]);
  const historyKey = JSON.stringify([projectId, convSig, job.id, job.state, job.result, job.summary, job.steering, job.message && !locked() ? job.message : '']);
  if (historyKey !== E.historyKey) {
    const box = E.history;
    const stick = changed || E.lastJob !== job.id || box.scrollTop + box.clientHeight >= box.scrollHeight - 48;
    const top = box.scrollTop;
    E.historyKey = historyKey; E.lastJob = job.id;
    box.replaceChildren();
    const turns = [];
    for (const turn of S.conversation || []) if (turn.id !== job.id) turns.push(turn);
    turns.push(job);
    turns.forEach((t) => appendTurn(t, false));
    if (!box.childElementCount && !locked()) box.append(emptyChatState());
    // Force layout flush before scrolling so WKWebView always paints newly appended messages immediately.
    void box.offsetHeight;
    box.scrollTop = stick ? box.scrollHeight : top;
    if (stick) requestAnimationFrame(() => { if (E.historyKey === historyKey) { box.scrollTop = box.scrollHeight; E.syncScrollHint?.(); } });
    else E.syncScrollHint?.();
  }
  const canResume = !locked() && !S.queued && ['failed', 'cancelled', 'running'].includes(job.state) && !!resumableSession()?.installed;
  E.resume.disabled = false;
  E.resume.hidden = !canResume;
  const statusText = S.queued && !locked() ? `${queuedText(S.queued).kicker}. ${queuedText(S.queued).head}.` : locked() ? lastActivity() || job.message || 'Editing…'
    : S.busyElsewhere ? 'Another project is being edited.'
    : !editingAgent()?.installed ? 'Choose an installed model to edit.'
    : canResume ? 'Previous edit stopped early.' : '';
  const queueKey = S.queued && !locked() ? JSON.stringify(S.queued) : '';
  if (E.queue.dataset.key !== queueKey) { E.queue.dataset.key = queueKey; E.queue.replaceChildren(...(queueKey ? queuedButtons('ev-btn sm') : [])); }
  E.activity.textContent = statusText;
  E.statusBar.classList.toggle('working', locked());
  E.statusBar.hidden = !statusText && !canResume;
  renderPending();
}

function buildEditor() {
  const p = panes.editor;
  p.innerHTML = '';
  const main = h('div', 'ev-main');
  const wrap = h('div', 'ev-stage-wrap');
  E.stage = h('div', 'ev-stage');
  E.aroll = h('div', 'ev-aroll');
  E.stageCanvas = h('canvas', 'ev-aroll-cv');
  E.va = h('video', 'on'); E.vb = h('video');
  for (const v of [E.va, E.vb]) { v.playsInline = true; v.preload = 'auto'; v.disablePictureInPicture = true; }
  E.aroll.append(E.stageCanvas, E.va, E.vb);
  wc = webCodecsSupported() ? createPlayer(E.stageCanvas, { onFrame: () => { if (!playing) drawPip(true); }, onDiag: diag, sounds: SU.player }) : null;
  // Rebind only an active player when macOS reports a change of audio route.
  navigator.mediaDevices?.addEventListener('devicechange', () => { wc?.outputChanged(); SU.player.rest(true); });
  E.ovs = h('div', 'ev-ovs');
  E.gfxFull = h('canvas', 'ev-gfx full');
  E.gfxOver = h('canvas', 'ev-gfx over');
  E.pip = h('div', 'ev-pip');
  E.pipCanvas = h('canvas');
  E.pip.append(E.pipCanvas);
  E.guideX = h('i', 'ev-guide x'); E.guideY = h('i', 'ev-guide y');
  E.selbox = h('div', 'ev-selbox');
  for (const c of ['tl', 'tr', 'bl', 'br']) { const k = h('b', `hd ${c}`); k.dataset.h = c; E.selbox.append(k); }
  E.stage.append(E.aroll, E.ovs, E.gfxFull, E.pip, E.gfxOver, E.guideX, E.guideY, E.selbox);
  E.stage.addEventListener('pointerdown', onStageDown);
  E.stage.addEventListener('dblclick', (e) => { if (e.target.closest('.ev-selbox')) focusField('text'); else caps.stageDouble(e); });
  wrap.append(E.stage);
  const tr = h('div', 'ev-transport');
  E.tcNow = h('span', 'ev-tc now', '0:00.0');
  E.tcDur = h('span', 'ev-tc dur', '/ 0:00');
  E.playBtn = button('ev-play', '', () => toggle(), { ic: 'play', title: 'Play / pause (Space)' });
  E.undoBtn = button('ev-icon', '', () => undo(), { ic: 'undo', title: 'Undo (⌘Z)' });
  E.redoBtn = button('ev-icon', '', () => redo(), { ic: 'redo', title: 'Redo (⇧⌘Z)' });
  const l = h('div', 'ev-tr-l'); l.append(button('ev-icon', '', () => seek(0), { ic: 'start', title: 'To the start (Home)' }), E.playBtn, E.tcNow, E.tcDur);
  E.exportBtn = button('ev-btn sm export-btn', 'Export', (e) => { e.stopPropagation(); toggleExport(); }, { ic: 'export', title: 'Export settings and progress' });
  E.exportPop = h('div', 'ev-pop export');
  E.exportPop.addEventListener('pointerdown', (e) => e.stopPropagation());
  const ex = h('div', 'ev-export-wrap'); ex.append(E.exportBtn, E.exportPop);
  E.remoteBadge = h('button', 'ev-remote-pill');
  E.remoteBadge.hidden = true;
  E.remoteBadge.append(h('i', 'ev-rdot'), h('span', '', 'Remote'));
  E.remoteBadge.addEventListener('click', () => window.__desk?.openOverlay?.('sync'));
  const r = h('div', 'ev-tr-r'); r.append(E.remoteBadge, E.undoBtn, E.redoBtn, shorts.wrap(), ex);
  tr.append(l, noteBar(), r);
  updateRemoteBadge();
  reviewControls();
  main.append(wrap, reviewRail(), tr);
  E.side = h('aside', 'ev-side');
  E.side.addEventListener('focusout', () => setTimeout(() => { if (sideDirty && !sideFocused()) renderSide(); }, 0));
  // While you hold a slider (or anything) in the panel, nothing rebuilds it under your pointer.
  E.side.addEventListener('pointerdown', () => { sideHeld = true; });
  const letGo = () => { if (!sideHeld) return; sideHeld = false; setTimeout(() => { if (sideDirty && !sideFocused()) renderSide(); }, 0); };
  addEventListener('pointerup', letGo); addEventListener('pointercancel', letGo); addEventListener('blur', letGo);
  E.tl = h('div', 'ev-tl');
  E.keys = h('div', 'ev-keys');
  E.keys.addEventListener('pointerdown', (e) => { if (e.target === E.keys) toggleKeys(false); });
  p.append(main, E.side, E.tl, E.keys, threadPanel());
  setReview(review);
  buildTimelineShell();
  for (const v of [E.va, E.vb]) {
    v.addEventListener('loadedmetadata', () => { if (v._want != null) { v.currentTime = v._want; v._want = null; } });
    v.addEventListener('seeked', () => { if (!playing) drawPip(); });
    // Playback diagnostics, in the app log: when the picture and sound stop, why.
    v.addEventListener('waiting', () => { if (playing && v === A.el) { v._waitAt = performance.now(); diag(`stall: waiting for data at ${v.currentTime.toFixed(2)} s (readyState ${v.readyState}, buffered ${bufferedAround(v)})`); } });
    v.addEventListener('playing', () => { if (v._waitAt) { diag(`stall over after ${Math.round(performance.now() - v._waitAt)} ms`); v._waitAt = 0; } });
    v.addEventListener('error', () => diag(`media error ${v.error?.code} ${v.error?.message || ''} (${v.dataset.src?.split('/').pop()})`));
  }
  new ResizeObserver(() => { tlLayoutDirty = true; if (pps == null) renderTimeline(); else drawAroll(); if (!playing) frame(true); }).observe(E.tl);
  new ResizeObserver(() => { stageLayoutDirty = true; if (!playing) frame(true); }).observe(E.stage);
  document.addEventListener('pointerdown', (e) => {
    if (E.exportPop.classList.contains('on') && !e.target.closest('.ev-export-wrap')) toggleExport(false);
    if (E.notesPop?.classList.contains('on') && !e.target.closest('.ev-stash')) E.notesPop.classList.remove('on');
  });
  built = true;
}

let mediaReleased = false;
function releaseMedia() {
  if (!built) return;
  SU.reset();
  wc?.release();
  E.stageCanvas?.classList.remove('on');
  for (const v of [E.va, E.vb]) {
    if (!v) continue;
    v.pause();
    v.removeAttribute('src');
    v.dataset.src = '';
    v._want = null;
    try { v.load(); } catch {}
  }
  A = { el: E.va, clip: -1 };
  B = { el: E.vb, clip: -1 };
  for (const r of ovEls.values()) {
    if (r.el.tagName === 'VIDEO') {
      r.el.pause();
      r.el.removeAttribute('src');
      r.el._want = null;
      try { r.el.load(); } catch {}
    }
    r.el.remove();
  }
  ovEls.clear();
  Host.prune([]);
  for (const v of panes.editor.querySelectorAll('video')) {
    if (v === E.va || v === E.vb) continue;
    v.pause();
    v.removeAttribute('src');
    try { v.load(); } catch {}
  }
  if (E.aroll) E.aroll.style.visibility = '';
  fullVideoOpaque = false;
  liveFullOpaque = false;
  mediaReleased = true;
}

let hostRetryTimer = 0;
function ensureLiveHost() {
  if (!S?.toolkit?.ok || Host.ready() || Host.error()) return;
  clearTimeout(hostRetryTimer);
  Host.init(media, S.toolkit)
    .then(() => {
      if (!visible || !edit) return;
      buildOverlayEls();
      syncOverlays(true);
      frame(true);
      renderSide();
      caps.refresh();
    })
    .catch((e) => {
      console.warn('live graphics unavailable', e);
      hostRetryTimer = setTimeout(() => {
        if (visible && S?.toolkit?.ok && !Host.ready()) ensureLiveHost();
      }, 2200);
    });
}

function renderEditor() {
  if (!built) buildEditor();
  if (!E.loaded || E.loaded !== S.folder) {
    E.loaded = S.folder;
    E.message.value = store.get('editDraft:' + projectId, '');
    renderAttached();
    setReview(review);
    mediaReleased = false;
    SU.derive();
    E.va.removeAttribute('src'); E.vb.removeAttribute('src');
    E.va.dataset.src = E.vb.dataset.src = '';
    A = { el: E.va, clip: -1 }; B = { el: E.vb, clip: -1 };
    strips = {}; loadStrips.asked = false; library = null;
    buildOverlayEls();
    syncEngine();
    seek(T);
  } else if (mediaReleased) {
    mediaReleased = false;
    SU.derive();
    buildOverlayEls();
    syncEngine();
    seek(T);
  }
  ensureLiveHost();
  E.stage.style.setProperty('--ar', `${edit.width} / ${edit.height}`);
  E.stage.style.setProperty('--arn', String(edit.width / edit.height));
  E.stage.classList.toggle('vertical', isVertical(edit));
  if (!review) loadStrips();
  renderTimeline();
  renderSide();
  renderTransport();
  renderExport();
  shorts.loaded();
}

// ---------- player ----------
let A = { el: null, clip: -1 }, B = { el: null, clip: -1 };
let wc = null;
const wcEnabled = () => !!(wc && !wc.broken);
const wcOn = () => !!(wc && wc.ready && !wc.broken);
function showCanvas() {
  E.stageCanvas?.classList.add('on');
  E.va?.classList.remove('on'); E.vb?.classList.remove('on');
  E.va?.pause(); E.vb?.pause();
}
function syncEngine() {
  if (!built || !edit || !lay?.clips?.length || !S?.folder) return;
  if (wcEnabled()) {
    const gen = ++syncEngine.gen;
    wc.setTimeline(lay, srcUrl, fps()).then((ok) => {
      if (syncEngine.gen !== gen || !visible) return;
      if (ok) {
        showCanvas();
        if (!playing) wc.seek(T);
        frame(true);
      } else {
        // WebCodecs couldn't open a source: fall back seamlessly to the <video> player.
        E.stageCanvas?.classList.remove('on');
        wantFlat();
        seek(T);
      }
    });
    return;
  }
  wantFlat();
}
syncEngine.gen = 0;
let diagCount = 0, diagWindow = 0;
/** A playback event for the app log, at most 30 a minute (a stuck player must not flood it). */
function diag(msg) {
  const now = Date.now();
  if (now - diagWindow > 60000) { diagWindow = now; diagCount = 0; }
  if (++diagCount > 30) return;
  desk.edit.log?.(`edit playback @${tc(T)}: ${msg}`);
}
function bufferedAround(v) {
  const out = [];
  for (let i = 0; i < v.buffered.length; i++) out.push(`${v.buffered.start(i).toFixed(1)}-${v.buffered.end(i).toFixed(1)}`);
  return out.join(',') || 'nothing';
}
function srcUrl(src) { return media(edit.sources[src]?.proxy); }
function setTime(v, t) {
  if (v.readyState >= 1) { try { v.currentTime = t; } catch {} } else v._want = t;
}
/** What a player is cued to: the clip's place and its source, so an edit that changes clip i is noticed
 *  (an index alone survives splits, trims and undo, and the cut then played the old material). */
const cueOf = (i) => { const c = lay.clips[i]; return c ? `${i}|${c.src}|${c.in}` : ''; };
const cued = (p, i) => p.clip === i && p.cue === cueOf(i);
function point(p, i, t) {
  const c = lay.clips[i];
  if (!c) { p.clip = -1; p.cue = ''; return; }
  const url = srcUrl(c.src);
  p.clip = i; p.cue = cueOf(i);
  if (p.el.dataset.src !== url) {
    // A new file: seek once its metadata is in (the old file's readyState must not take the seek).
    p.el.src = url; p.el.dataset.src = url; p.el._want = t ?? c.in;
    return;
  }
  setTime(p.el, t ?? c.in);
}
/** Cue the standby player on the clip after `i`, a moment after the cut, so its read doesn't compete with the
 *  one that just started playing. */
let cueTimer = 0;
function cueNext(i, delay = 0) {
  clearTimeout(cueTimer);
  const go = () => { if (!cued(B, i + 1) && A.clip === i) point(B, i + 1); };
  if (delay) cueTimer = setTimeout(go, delay); else go();
}
// ---------- the cut as one file ----------
// Playing from the sources switches between two <video>s at every cut, and WebKit doesn't buffer a paused,
// seeked video: each cut waited for data (sound and picture stopped, then jumped). So the cut is also rendered
// as one preview file in the background (cdedit flat, ~1 s after an edit: only changed clips re-render), and
// plays from that when it matches the timeline. Right after an edit, until it's ready, the two players play.
let flat = null;                 // { key, url, segs: [{ start, dur }] } (segs[i]: clip i's place in the file)
const flatting = new Set();       // project ids whose file is being made
let flatAgain = false, flatTimer = 0, flatTried = '';
let flatMemo = { lay: null, key: '', clips: null };
function flatSpec() {
  if (flatMemo.lay !== lay) {
    const clips = (lay?.clips || []).map((c) => [edit.sources[c.src]?.proxy || '', c.in, c.out]);
    flatMemo = { lay, clips, key: JSON.stringify([clips, fps()]) };
  }
  return flatMemo;
}
const flatOn = () => !!(flat && lay?.clips.length && flat.segs.length === lay.clips.length && flat.key === flatSpec().key);
const onFlat = (p) => !!p.cue?.startsWith('flat|');
function wantFlat() {
  if (!edit || !lay?.clips.length || !projectId || !S?.folder) return;
  const { key, clips } = flatSpec();
  if (flat?.key === key || flatTried === key || clips.some((c) => !c[0])) return;
  clearTimeout(flatTimer);
  flatTimer = setTimeout(buildFlat, 700);
}
async function buildFlat() {
  if (flatting.has(projectId)) { flatAgain = true; return; }
  if (!edit || !lay?.clips.length) return;
  const { key, clips } = flatSpec(), pid = projectId;
  flatting.add(pid); flatTried = key;
  const t0 = performance.now();
  try {
    const r = await desk.edit.run(pid, ['flat', '--clips', JSON.stringify(clips), '--fps', String(fps()), '--json', 'compact'], 'flat');
    if (projectId !== pid) return;
    if (!r.ok) { diag(`preview file failed: ${(r.error || '').trim().split('\n').pop()}`); return; }
    const o = JSON.parse(r.out.trim().split('\n').pop());
    flat = { key, url: media(o.file), segs: o.segs };
    diag(`preview file ready in ${Math.round(performance.now() - t0)} ms (${clips.length} clips)`);
    // Paused: move onto it now (nothing to see). Playing: at the next cut (a switch there costs nothing extra).
    if (flatOn() && !playing) seek(T);
  } catch (e) {
    diag(`preview file failed: ${e?.message || e}`);
  } finally {
    flatting.delete(pid);
    if (flatAgain && projectId === pid) { flatAgain = false; wantFlat(); }
  }
}
/** Timeline time -> time in the flat file, and back. */
function toFlat(t) {
  const i = clipAt(t), c = lay.clips[i], g = flat.segs[i];
  return g.start + clamp(t - c.start, 0, Math.max(0, g.dur - 0.001));
}
function fromFlat(ft) {
  const segs = flat.segs;
  let lo = 0, hi = segs.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (segs[m].start <= ft) lo = m; else hi = m - 1; }
  const c = lay.clips[lo];
  return { i: lo, t: clamp(c.start + (ft - segs[lo].start), c.start, c.end) };
}
function pointFlat(p, t) {
  const ft = toFlat(t);
  p.clip = clipAt(t); p.cue = `flat|${flat.key}`;
  if (p.el.dataset.src !== flat.url) { p.el.src = flat.url; p.el.dataset.src = flat.url; p.el._want = ft; return; }
  setTime(p.el, ft);
}

function clipAt(t) {
  const cs = lay.clips;
  let lo = 0, hi = cs.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cs[m].start <= t) lo = m; else hi = m - 1; }
  return lo;
}
function show(p) { E.stageCanvas?.classList.remove('on'); p.el.classList.add('on'); (p === A ? B : A).el.classList.remove('on'); }
function seek(t) {
  if (!built || !lay?.clips.length) return;
  if (playing && rate > 0 && Math.abs(t - T) > 0.05) diag(`seek while playing ${tc(T)} → ${tc(t)}: ${(new Error().stack || '').split('\n').slice(2, 4).map((l) => l.trim()).join(' < ')}`);
  T = clamp(t, 0, Math.max(0, lay.duration - 0.001));
  if (wcEnabled()) {
    showCanvas();
    A.clip = clipAt(T);
    wc.seek(T);
    syncOverlays(true);
    frame(true);
    return;
  }
  if (flatOn()) {
    clearTimeout(cueTimer);
    pointFlat(A, T);
    show(A);
    B.el.pause();
    clockAt = 0;
    if (playing && rate > 0) A.el.play().catch(() => {});
    syncOverlays(true);
    frame();
    return;
  }
  const i = clipAt(T), c = lay.clips[i];
  if (cued(B, i) && !cued(A, i)) { const o = A; A = B; B = o; }
  point(A, i, c.in + (T - c.start));
  show(A);
  cueNext(i);
  B.el.pause();
  clockAt = 0;
  if (playing && rate > 0) A.el.play().catch(() => {});
  syncOverlays(true);
  frame();
}
function setRate(v) {
  rate = v;
  for (const x of [E.va, E.vb]) x.playbackRate = Math.abs(v) || 1;
  for (const r of ovEls.values()) if (r.el.tagName === 'VIDEO') r.el.playbackRate = Math.abs(v) || 1;
}
function play(r = 1) {
  if (!lay?.clips.length) return;
  if (playing && r === rate) return;
  if (r > 0 && T >= lay.duration - 0.05) seek(0);
  setRate(r);
  SU.hush();
  playing = true;
  clockAt = 0;
  if (wcOn()) {
    showCanvas();
    wc.play(r);
  } else if (!wcEnabled()) {
    if (r > 0) A.el.play().catch(() => {}); else A.el.pause();
  }
  syncOverlays(true);
  cancelAnimationFrame(raf);
  last = performance.now();
  raf = requestAnimationFrame(tick);
  renderTransport();
}
function pause() {
  if (!playing) return;
  playing = false;
  setRate(1);
  cancelAnimationFrame(raf);
  if (wc) {
    wc.pause();
    if (wcOn()) T = wc.T;
  }
  A.el?.pause(); B.el?.pause();
  SU.player.rest();
  for (const r of ovEls.values()) if (r.el.tagName === 'VIDEO') r.el.pause();
  renderTransport();
  frame(true);
}
function toggle() { playing ? pause() : play(); }
let last = 0, clockAt = 0;
/** The video's clock arrives in steps; the playhead runs on its own clock and eases toward the video's, so it
 *  glides. While the video waits for data (or seeks) it simply follows the video. */
function glide(mediaT, dt, now, lo, hi) {
  const before = T;
  const flowing = !A.el.paused && !A.el.seeking && A.el.readyState >= 3;
  if (flowing && clockAt) {
    const guess = T + dt * Math.abs(rate || 1);
    const err = mediaT - guess;
    T = Math.abs(err) > 0.15 ? mediaT : clamp(guess + err * 0.15, lo, hi);
  } else T = mediaT;
  clockAt = flowing ? now : 0;
  // The playhead should only move forward, by about a frame per frame.
  if (T < before - 0.05 || T > before + 0.5) diag(`playhead jumped ${tc(before)} → ${tc(T)} (clip ${A.clip}, element at ${A.el.currentTime.toFixed(2)} s)`);
}
function tick(now) {
  try { advanceFrame(now); if (playing && !wcEnabled()) SU.player.follow(T, A.el?.paused || A.el?.seeking ? 0 : rate); }
  catch(e) {
    diag('Playback paused: '+String(e));
    playing=false;
    wc?.pause(); A.el?.pause(); B.el?.pause(); SU.player.rest();
    for (const {el} of ovEls.values()) el.pause?.();
    renderTransport();
    toast('Playback paused. Press play to resume. '+String(e), 'error');
  }
}
function advanceFrame(now) {
  if (!playing) return;
  if (wcOn()) {
    if (!wc.playing) wc.play(rate);
    const st = wc.step(now);
    T = st.T;
    A.clip = st.clipIdx;
    if (st.ended) {
      if (st.audioError) toast('Audio output unavailable. Check your speakers and press Play to retry.', 'error');
      playing = false;
      rate = 1;
      for (const r of ovEls.values()) if (r.el.tagName === 'VIDEO') r.el.pause();
      renderTransport();
      frame(true);
      return;
    }
    syncOverlays(false);
    frame(st.frameChanged);
    raf = requestAnimationFrame(tick);
    return;
  }
  if (wcEnabled()) {
    // WebCodecs sources are still opening (first few ms); wait briefly without touching <video>.
    raf = requestAnimationFrame(tick);
    return;
  }
  if (rate < 0) {
    // Backwards (J): browsers can't play video in reverse, so step the playhead and let the frames follow.
    const dt = Math.min(0.1, (now - last) / 1000) * -rate;
    last = now;
    if (T <= 0.001) { pause(); return; }
    seek(T - dt);
    raf = requestAnimationFrame(tick);
    return;
  }
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (onFlat(A)) {
    // The timeline changed under it (an edit while playing): back to the two players until the new file is in.
    if (!flatOn()) { seek(T); raf = requestAnimationFrame(tick); return; }
    const end = flat.segs.at(-1);
    if (A.el.ended || A.el.currentTime >= end.start + end.dur - 0.5 / fps()) { pause(); T = lay.duration - 0.001; frame(); return; }
    if (A.el._want == null) {   // still loading the file: hold the playhead
      const m = fromFlat(A.el.currentTime);
      A.clip = m.i;
      glide(m.t, dt, now, 0, lay.duration);
    }
    syncOverlays(false);
    frame();
    raf = requestAnimationFrame(tick);
    return;
  }
  let c = lay.clips[A.clip];
  if (!c) { pause(); return; }
  const half = 0.5 / fps();
  // A proxy can end a frame or two before the clip's out point; without `ended` playback stopped there.
  if (A.el.currentTime >= c.out - half || A.el.ended) {
    const n = A.clip + 1;
    if (n >= lay.clips.length) { pause(); T = lay.duration - 0.001; frame(); return; }
    // The preview file is ready: carry on from it (this cut would switch players anyway).
    if (flatOn()) { seek(lay.clips[n].start); raf = requestAnimationFrame(tick); return; }
    const nc = lay.clips[n];
    if (nc.src === c.src && Math.abs(nc.in - c.out) < 0.02 && !A.el.ended) {
      // The same take carries on: keep playing, and cue the standby on the clip after (it was parked on this one,
      // so the next real cut would have started with a cold seek, sound and picture stopping for it).
      A.clip = n; A.cue = cueOf(n);
      cueNext(n, 250);
    } else {
      const old = A; A = B; B = old;
      if (!cued(A, n)) { diag(`cut to clip ${n} without a cued player (cold seek)`); point(A, n); }
      A.el.playbackRate = Math.abs(rate) || 1;
      A.el.play().catch((e) => diag(`play() refused at the cut: ${e?.name || e}`));
      show(A);
      B.el.pause();
      cueNext(n, 250);
    }
    c = lay.clips[A.clip];
  }
  // A player still loading its file (src just set) has no time yet: hold the playhead rather than snap it back.
  if (A.el._want == null) glide(clamp(c.start + Math.max(0, A.el.currentTime - c.in), c.start, c.end), dt, now, c.start, c.end);
  syncOverlays(false);
  frame();
  raf = requestAnimationFrame(tick);
}

/** Every JS scene (.mjs) draws live on the viewer canvas (0ms startup, 60fps Retina, instant reload on edit).
 *  HTML scenes (.html) and B-roll/screen recordings play from their rendered preview videos. */
function isLive(o) {
  if (!o.scene || o.scene.endsWith('.html') || !Host.ready() || Host.sceneError(o, assetStamp(o))) return false;
  return true;
}
const liveScene = (o) => (isLive(o) ? Host.scene(o, S.folder, media, onSceneLoaded, assetStamp(o)) : null);
const liveReady = (o) => {
  const sc = liveScene(o);
  return !!(sc && (!sc.mod.setup || sc.setupDone));
};
function onSceneLoaded() { gfxDirty = true; syncOverlays(true); frame(true); if (sel?.type === 'overlay') renderSide(); }

const ovEls = new Map();
let fullVideoOpaque = false;
let liveFullOpaque = false;
function syncArollVisibility() {
  if (!E.aroll) return;
  const hide = fullVideoOpaque || liveFullOpaque;
  const want = hide ? 'hidden' : '';
  if (E.aroll.style.visibility !== want) E.aroll.style.visibility = want;
}
function dropPlayer(entry) {
  entry.recovery?.dispose();
  const v=entry.el;
  if (v.tagName === 'VIDEO') {
    v.pause(); v.removeAttribute('src'); v.load();
  }
  v.remove();
}
function buildOverlayEls() {
  if (!built) return;
  const keep = new Set();
  for (const o of edit.overlays || []) {
    // Pre-warm JS scenes so full-frame and overlay graphics draw live with zero startup delay.
    if (isLive(o)) Host.scene(o, S.folder, media, onSceneLoaded, assetStamp(o));
    const f = o.preview || o.file;
    if (!f) continue;
    const src = media(f, assetStamp(o) || o.preview);
    keep.add(o.id);
    const cur = ovEls.get(o.id);
    if (cur && cur.src === src) {
      cur.el.classList.toggle('full-layer', o.layer === 'full');
      continue;
    }
    if (cur) dropPlayer(cur);
    const isImg = /\.(jpe?g|png|webp|heic)(\?|$)/i.test(f);
    const cls = o.layer === 'full' ? 'ov full-layer' : 'ov';
    const n = isImg ? h('img', cls) : h('video', cls);
    const entry = { el: n, src, on: false, preseeked: null, playStart: 0, recovery: null };
    if (!isImg) {
      n.muted = !(o.volume > 0);
      n.playsInline = true;
      n.preload = 'none';
      n.addEventListener('loadedmetadata', () => { if (n._want != null) { n.currentTime = n._want; n._want = null; } });
      const onReady = () => { if (ovEls.get(o.id)?.el === n) { syncOverlays(false); } };
      n.addEventListener('loadeddata', onReady);
      n.addEventListener('canplay', onReady);
      n.addEventListener('seeked', onReady);
      entry.recovery = watchOverlay(n, {
        current: () => ovEls.get(o.id) === entry,
        remote: () => !!S?.remote,
        source: src,
        failed: () => {
          if (entry.on && playing) pause();
          toast(`Could not load ${o.label || o.id}. Reopen the edit to retry.`, 'error');
        },
      });
    } else {
      n.addEventListener('load', () => { if (ovEls.get(o.id)?.el === n) syncOverlays(false); });
      n.src = src;
    }
    E.ovs.append(n);
    ovEls.set(o.id, entry);
  }
  for (const [id, r] of ovEls) if (!keep.has(id)) { dropPlayer(r); ovEls.delete(id); }
}
/** True when resolved overlay `o` is active on export frame `curF` (1:1 with render.mjs). */
function overlayOnAtFrame(o, curF, curFps) {
  if (o.sync) {
    const pieces = TL.syncPieces(o, lay);
    for (const p of pieces) {
      const a = Math.round(p.start * curFps), b = Math.round(p.end * curFps);
      if (curF >= a && curF < b) return { on: true, syncT: Math.max(0, p.media + (curF / curFps - p.start)) };
    }
    return { on: false, syncT: null };
  }
  const r = TL.overlayFrameRange(o, curFps);
  return { on: curF >= r.startF && curF < r.endF, syncT: null };
}
function syncOverlays(hard) {
  const curFps = fps();
  const curF = Math.floor(T * curFps + 1e-6);
  // First pass: evaluate exact export-aligned frame membership and video pre-roll / pre-seek.
  const states = [];
  const activeFull = [];
  let incomingNotReady = null;
  for (const o of ovs) {
    const r = ovEls.get(o.id);
    if (!r) continue;
    const live = liveReady(o);
    const { on: frameOn, syncT } = overlayOnAtFrame(o, curF, curFps);
    const on = frameOn && !live;
    const oR = TL.overlayFrameRange(o, curFps);
    const inPreroll = !live && T >= oR.startT - (S?.remote && o.kind === 'graphic' ? 9 : 4) && T < oR.endT + 2.0;
    if (r.el.tagName === 'VIDEO') {
      if (inPreroll) {
        if (!r.el.hasAttribute('src')) { r.el.preload = 'auto'; r.el.src = r.src; r.preseeked = null; }
        // Pre-seek and lay out during pre-roll (opacity:0) so WebKit decodes the entry frame before o.start.
        if (!on && curF < oR.startF) {
          const entryWant = o.sync ? (TL.syncTime(o, lay, o.start) ?? 0) : (o.trim || 0);
          if (r.preseeked !== entryWant) { r.preseeked = entryWant; setTime(r.el, entryWant); }
          r.el.classList.add('preroll');
          r.el.style.opacity = '';
          r.el.style.zIndex = '';
        }
      } else if (r.el.hasAttribute('src')) {
        r.recovery?.reset(); r.el.pause(); r.el.removeAttribute('src'); r.el._want = null; r.el.load(); r.preseeked = null;
        r.el.classList.remove('preroll');
      }
    }
    if (on && o.layer === 'full') {
      activeFull.push(o);
      if (r.el.tagName === 'VIDEO' && (r.el.readyState < 2 || r.el.seeking)) incomingNotReady = { o, oR };
    }
    states.push({ o, r, oR, on, syncT, inPreroll });
  }
  // Rank active full-frame overlays bottom-to-top using the exact same transition plan as export (render.mjs).
  activeFull.sort((a, b) => (fullPlan.rank.get(a.id) ?? 0) - (fullPlan.rank.get(b.id) ?? 0));
  const fullZ = new Map(activeFull.map((o, idx) => [o.id, 2 + Math.min(idx, 2)]));
  // If an incoming full video is still decoding its first frame right after an adjacent full overlay ended,
  // hold the outgoing full overlay underneath at z=2 for that 1-frame decode window so A-roll never flashes.
  let holdPrevId = null;
  if (incomingNotReady) {
    for (const s of states) {
      if (!s.on && s.r.on && s.o.layer === 'full' && s.o.id !== incomingNotReady.o.id) {
        if (s.oR.endF >= incomingNotReady.oR.startF - 1 && s.oR.startF <= incomingNotReady.oR.startF) {
          holdPrevId = s.o.id;
          break;
        }
      }
    }
  }
  let nextFullOpaque = false;
  for (const { o, r, oR, on, syncT, inPreroll } of states) {
    const v = r.el;
    if (!on) {
      r.waitSince = null;
      if (o.id === holdPrevId) {
        v.style.opacity = '1';
        v.style.zIndex = '2';
        if (v.tagName === 'VIDEO' && !v.paused) v.pause();
        if (o.fit !== 'contain') nextFullOpaque = true;
        continue;
      }
      if (r.on) {
        r.on = false;
        v.classList.remove('on');
        if (v.tagName === 'VIDEO') {
          v.pause();
          r.playStart = 0;
        }
      }
      v.style.opacity = '';
      v.style.zIndex = '';
      if (v.tagName === 'VIDEO') {
        if (inPreroll && curF < oR.startF) v.classList.add('preroll');
        else v.classList.remove('preroll');
      }
      continue;
    }
    const ovDur = Math.max(1 / curFps, (oR.endF - oR.startF) / curFps);
    const local = Math.max(0, (curF - oR.startF) / curFps);
    if (v.tagName === 'VIDEO') {
      v.classList.remove('preroll');
      r.preseeked = null;
      const sp = o.sync ? 1 : TL.overlaySpeed(o);
      const want = o.sync ? syncT : (o.trim || 0) + Math.max(0, T - oR.startT) * sp;
      // During forward playback, smoothly phase-lock small drift via playbackRate instead of periodic hard seeks
      // (which cause visible micro-stutters or ~0.6-1s frozen starts while AVFoundation restarts decoding).
      const drift = want - v.currentTime;
      const absDrift = Math.abs(drift);
      const baseRate = clamp((Math.abs(rate) || 1) * sp, 0.1, 8);
      const startingUp = r.playStart > 0 && performance.now() - r.playStart < 550;
      const entryThresh = playing && rate > 0 ? 0.12 : 0.02;
      const hardThresh = (startingUp ? 0.75 : (o.sync ? 0.24 : 0.34)) * Math.max(0.5, baseRate);
      if ((!r.on && absDrift > entryThresh) || hard || (!playing && absDrift > 0.02) || (absDrift > hardThresh && !v.seeking)) {
        setTime(v, want);
        if (v.playbackRate !== baseRate) v.playbackRate = baseRate;
      } else if (playing && rate > 0 && !v.seeking) {
        const targetRate = absDrift > 0.025 * Math.min(1, sp) ? clamp(baseRate * (1 + (drift / Math.max(0.25, sp)) * 1.6), baseRate * 0.9, baseRate * 1.12) : baseRate;
        if (Math.abs(v.playbackRate - targetRate) > 0.005) v.playbackRate = targetRate;
      }
      // Don't let a short remote graphic pass entirely behind a stalled decoder.
      if (S?.remote && o.kind === 'graphic' && playing && rate > 0 && v.readyState < 2) {
        r.waitSince ??= performance.now();
        if (performance.now() - r.waitSince > 500) {
          pause();
          toast(`Waiting for ${o.label || o.id}. Press play when it appears.`);
        }
      } else r.waitSince = null;
      if (playing && rate > 0 && v.paused) {
        r.playStart = performance.now();
        v.play().catch(err => {
          if (err.name === 'AbortError' || !playing || !r.on || ovEls.get(o.id) !== r || !S?.remote) return;
          pause();
          toast(`Could not play ${o.label || o.id} (${err.message})`, 'error');
        });
      }
      if ((!playing || rate < 0) && !v.paused) { v.pause(); r.playStart = 0; }
      v.volume = o.sync ? 0 : clamp(o.volume || 0, 0, 1);
    }
    const fadeIn = o.fadeIn ? Math.min(o.fadeIn, ovDur) : 0;
    const fadeOut = o.fadeOut && !fullPlan.suppressFadeOut.has(o.id) ? Math.min(o.fadeOut, ovDur) : 0;
    let a = 1;
    if (fadeIn > 0) a = Math.min(a, local / fadeIn);
    if (fadeOut > 0) a = Math.min(a, Math.max(0, ovDur - local) / fadeOut);
    const op = clamp(a, 0, 1);
    v.style.opacity = String(op);
    v.style.zIndex = o.layer === 'over' ? '6' : String(holdPrevId && incomingNotReady?.o.id === o.id ? 3 : (fullZ.get(o.id) ?? 2));
    v.style.objectFit = o.fit === 'contain' ? 'contain' : 'cover';
    if (o.layer === 'full' && o.fit !== 'contain' && op >= 0.999) {
      const ready = v.tagName === 'VIDEO' ? v.readyState >= 2 : (v.complete && v.naturalWidth > 0);
      if (ready) nextFullOpaque = true;
    }
    if (o.motion === 'push') v.style.transform = crop(1 + 0.06 * clamp(local / Math.max(0.5, o.dur), 0, 1), o.focus || [0.5, 0.5]);
    else v.style.transform = '';
    if (!r.on) { r.on = true; v.classList.add('on'); }
  }
  fullVideoOpaque = nextFullOpaque;
  syncArollVisibility();
}
/** The export's crop toward a focus point as a CSS transform (origin top left). */
function crop(z, [fx, fy]) {
  if (z <= 1.0001) return '';
  const l = clamp(fx - 1 / (2 * z), 0, 1 - 1 / z), t = clamp(fy - 1 / (2 * z), 0, 1 - 1 / z);
  return `scale(${z}) translate(${(-l * 100).toFixed(3)}%, ${(-t * 100).toFixed(3)}%)`;
}
let lastWindow = '', lastCropStr = '', lastTcNow = '', lastNoteAt = '';
let gfxDirty = true;
let stageLayoutDirty = true, stageW = 0, stageH = 0;
let tlLayoutDirty = true, tlVw = 0, tlSw = 0, lastPhX = -1;

function frame(videoChanged = true) {
  if (!built || !lay) return;
  const f = TL.framingAt(edit, lay, zms, T);
  const cStr = crop(f.scale, f.focus);
  // A vertical video shows a window of the recording, the same one the export cuts out.
  const wStr = isVertical(edit) ? windowPosition(clipWindow(edit, lay.clips.find((c) => T >= c.start && T < c.end) || lay.clips.at(-1))) : '';
  if (wStr !== lastWindow) { lastWindow = wStr; for (const v of E.aroll.children) v.style.objectPosition = wStr; }
  if (cStr !== lastCropStr) { lastCropStr = cStr; E.aroll.style.transform = cStr; }
  if (!wcOn()) {
    const g = lay.clips[A.clip]?.gain || 0;
    const vol = clamp(10 ** (g / 20), 0, 1);
    if (A.el && Math.abs(A.el.volume - vol) > 1e-4) A.el.volume = vol;
  }
  const nowStr = tc(T);
  if (nowStr !== lastTcNow) { lastTcNow = nowStr; E.tcNow.textContent = nowStr; }
  if (E.noteAt && document.activeElement !== E.noteIn) {
    const nStr = tc(T, false);
    if (nStr !== lastNoteAt) { lastNoteAt = nStr; E.noteAt.textContent = nStr; }
  }
  drawGfx();
  drawPip(videoChanged);
  playhead();
}
/** Scene graphics drawn live: "full" ones under the speaker's circle, "over" ones on top of everything; captions last. */
function drawGfx() {
  // Fast path: skip layout reads and clearing two full-Retina canvases when no live graphics are active.
  const curFps = fps();
  const curF = Math.floor(T * curFps + 1e-6);
  let active = null;
  if (Host.ready() && ovs.length) {
    for (const o of ovs) {
      const oR = TL.overlayFrameRange(o, curFps);
      if (curF < oR.startF || curF >= oR.endF) continue;
      const sc = liveScene(o);
      if (sc) (active ||= []).push([o, sc, oR]);
    }
  }
  const cues = caps.cues;
  const capOn = CAP.cueAt(cues, T) >= 0;
  if (!active && !capOn && !gfxDirty) {
    if (liveFullOpaque) { liveFullOpaque = false; syncArollVisibility(); }
    if (!playing) placeSelBox();
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  if (stageLayoutDirty || !stageW) {
    stageW = E.stage.clientWidth;
    stageH = E.stage.clientHeight;
    stageLayoutDirty = false;
  }
  // Keep the backing buffer an exact 16:9 multiple so 1080 * (w / 1920) === hh with zero bottom-edge gap.
  const [sw, sh] = isVertical(edit) ? [9, 16] : [16, 9];
  const u = stageW > 0 ? Math.max(1, Math.round((stageW * dpr) / sw)) : 0;
  const w = u * sw, hh = u * sh;
  const ctxs = {};
  for (const [layer, cv] of [['full', E.gfxFull], ['over', E.gfxOver]]) {
    if (cv.width !== w || cv.height !== hh) { cv.width = w; cv.height = hh; }
    const c = cv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, w, hh);
    if (active || capOn) {
      c.globalAlpha = 1; c.filter = 'none'; c.letterSpacing = '0px'; c.shadowColor = 'transparent';
    }
    ctxs[layer] = c;
  }
  let nextLiveFullOpaque = false;
  if (active && w > 0) {
    const scale = w / 1920;
    active.sort((a, b) => (a[0].layer === 'full' && b[0].layer === 'full'
      ? (fullPlan.rank.get(a[0].id) ?? 0) - (fullPlan.rank.get(b[0].id) ?? 0)
      : 0));
    for (const [o, sc, oR] of active) {
      const drew = Host.draw(ctxs[o.layer === 'over' ? 'over' : 'full'], o, sc, Math.max(0, (curF - oR.startF) / curFps), scale, media, curFps, () => { if (!playing) frame(true); }, TL.sceneContext(edit, o, lay));
      if (drew && o.layer === 'full' && !Host.propsOf(o, sc)?.single) nextLiveFullOpaque = true;
    }
    // Position live full-layer canvas above or below overlapping full videos to match export rank.
    const liveFull = active.find(([o]) => o.layer === 'full')?.[0];
    if (liveFull) {
      const otherFull = ovs.find((o) => o.layer === 'full' && o.id !== liveFull.id && !liveReady(o) && overlayOnAtFrame(o, curF, curFps).on);
      E.gfxFull.style.zIndex = otherFull && (fullPlan.rank.get(liveFull.id) ?? 0) > (fullPlan.rank.get(otherFull.id) ?? 0) ? '4' : '2';
    }
    gfxDirty = true;
  } else {
    gfxDirty = false;
  }
  liveFullOpaque = nextLiveFullOpaque;
  syncArollVisibility();
  if (capOn && w > 0) {
    const o = caps.drawOptions();
    CAP.drawCaptions(ctxs.over, T, cues, { ...o, theme: captionTheme(), scale: w / o.frame.w });
    gfxDirty = true;
  }
  placeSelBox();
}
/** The speaker overlaid on top of a "pip" overlay (circle or rounded card, any corner): matches export 1:1. */
function drawPip(videoChanged = true) {
  if (!E.pip) return;
  const curFps = fps();
  const curF = Math.floor(T * curFps + 1e-6);
  const o = ovs.length ? ovs.find((x) => x.style === 'pip' && overlayOnAtFrame(x, curF, curFps).on) : null;
  const on = !!o;
  if (E.pip.classList.contains('on') !== on) E.pip.classList.toggle('on', on);
  if (!on) return;
  const l = TL.pipLayout(1920, 1080, o);
  const styleKey = `${l.x}:${l.y}:${l.w}:${l.h}:${l.shape}`;
  if (E.pip._layoutKey !== styleKey) {
    E.pip._layoutKey = styleKey;
    E.pip.style.left = `${(l.x / 1920) * 100}%`;
    E.pip.style.top = `${(l.y / 1080) * 100}%`;
    E.pip.style.right = 'auto';
    E.pip.style.bottom = 'auto';
    E.pip.style.width = `${(l.w / 1920) * 100}%`;
    E.pip.style.height = `${(l.h / 1080) * 100}%`;
    E.pip.style.aspectRatio = 'auto';
    E.pip.style.borderRadius = l.shape === 'circle' ? '50%' : `${(l.radius / l.w) * 100}% / ${(l.radius / l.h) * 100}%`;
  }
  if (playing && !videoChanged) return;
  const c = lay.clips[A.clip];
  let src, vw, vh;
  if (wcOn()) {
    src = wc.frameSource();
    vw = src.width; vh = src.height;
  } else {
    const v = A.el;
    if (!v || v.readyState < 2 || !v.videoWidth) return;
    src = v; vw = v.videoWidth; vh = v.videoHeight;
  }
  if (!vw || !vh) return;
  const cv = E.pipCanvas, dpr = window.devicePixelRatio || 1;
  const pw = Math.max(2, Math.round(E.pip.clientWidth * dpr));
  const ph = Math.max(2, Math.round(E.pip.clientHeight * dpr));
  if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
  const k = TL.pipCrop(edit, o, c?.src);
  const qh = Math.min(vh, k.q * vh), qw = Math.min(vw, qh * (l.w / l.h));
  const sx = clamp(k.x * vw - qw / 2, 0, vw - qw), sy = clamp(k.y * vh - qh / 2, 0, vh - qh);
  cv.getContext('2d').drawImage(src, sx, sy, qw, qh, 0, 0, pw, ph);
}
function renderTransport() {
  if (!built) return;
  // Only on a change: replacing the icon under the pointer could swallow the click on Play.
  if (E.playBtn.dataset.playing !== String(playing)) { E.playBtn.dataset.playing = String(playing); E.playBtn.replaceChildren(icon(playing ? 'pause' : 'play')); }
  E.tcDur.textContent = `/ ${tc(lay?.duration || 0, false)}`;
  E.undoBtn.disabled = !undoStack.length || locked();
  E.redoBtn.disabled = !redoStack.length || locked();
  renderStash();
  shorts.draw();
}

// ---------- your elements on the picture: select, move, resize from a corner ----------
/** The selected overlay when it's an element you can move on the picture (a live "over" graphic). */
function stageElement() {
  if (review) return null;
  if (sel?.type !== 'overlay') return null;
  const o = ovs.find((x) => x.id === sel.id);
  return o && o.layer === 'over' && liveScene(o) ? o : null;
}
/** Where an element is on the picture (logical px, after its transform), or null. */
function elemRect(o) {
  const sc = liveScene(o);
  if (!sc) return null;
  const b = Host.box(o, sc, media, fps(), TL.sceneContext(edit, o, lay));
  if (!b) return null;
  const tr = { x: 0, y: 0, scale: 1, ...(o.transform || {}) };
  return { x: b.x * tr.scale + tr.x, y: b.y * tr.scale + tr.y, w: b.w * tr.scale, h: b.h * tr.scale, box: b, tr };
}
function placeSelBox() {
  const o = stageElement();
  const r = o && T >= o.start && T < o.end ? elemRect(o) : null;
  E.selbox.classList.toggle('on', !!r && !playing);
  if (!r) return;
  const k = E.stage.clientWidth / 1920;
  Object.assign(E.selbox.style, { left: `${r.x * k}px`, top: `${r.y * k}px`, width: `${r.w * k}px`, height: `${r.h * k}px` });
}
/** The topmost element under a point of the stage (logical px). */
function elementAt(x, y) {
  for (const o of [...ovs].reverse()) {
    if (o.layer !== 'over' || T < o.start || T >= o.end) continue;
    const r = elemRect(o);
    if (r && x >= r.x - 6 && x <= r.x + r.w + 6 && y >= r.y - 6 && y <= r.y + r.h + 6) return o;
  }
  return null;
}
function onStageDown(e) {
  if (review) { if (e.button === 0) toggle(); return; }
  if (e.button !== 0) return;
  const rect = E.stage.getBoundingClientRect(), k = 1920 / rect.width;
  const x = (e.clientX - rect.left) * k, y = (e.clientY - rect.top) * k;
  const handle = e.target.dataset?.h;
  const cur = stageElement();
  if (handle && cur) return dragElement(e, cur, handle);
  if (cur && e.target.closest('.ev-selbox')) return dragElement(e, cur, 'move');
  if (caps.stageDown(e)) return;
  if (!playing) {
    const o = elementAt(x, y);
    if (o) { select({ type: 'overlay', id: o.id }); placeSelBox(); return dragElement(e, o, 'move'); }
  }
  if (cur) { select(null); placeSelBox(); return; }
  if (shorts.stageDown(e, toggle)) return;
  toggle();
}
function dragElement(e, o, handle) {
  e.preventDefault(); e.stopPropagation();
  pause();
  const r0 = elemRect(o);
  if (!r0 || locked()) return;
  const base = JSON.stringify(edit);
  const k = 1920 / E.stage.clientWidth, x0 = e.clientX, y0 = e.clientY;
  let draft = null, moved = false;
  const onMove = (ev) => {
    if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 3) return;
    moved = true;
    const dx = (ev.clientX - x0) * k, dy = (ev.clientY - y0) * k;
    draft = JSON.parse(base);
    const d = draft.overlays.find((q) => q.id === o.id);
    let tr = { ...r0.tr };
    let gx = false, gy = false;
    if (handle === 'move') {
      tr.x = r0.tr.x + dx; tr.y = r0.tr.y + dy;
      if (snapping !== ev.altKey) {
        // The element's center snaps to the middle of the frame.
        const cx = r0.x + r0.w / 2 + dx, cy = r0.y + r0.h / 2 + dy, tol = 10 * k;
        if (Math.abs(cx - 960) < tol) { tr.x += 960 - cx; gx = true; }
        if (Math.abs(cy - 540) < tol) { tr.y += 540 - cy; gy = true; }
      }
    } else {
      // A corner: scale about the opposite one, keeping the proportions.
      const left = handle.includes('l'), top = handle.includes('t');
      const ax = left ? r0.x + r0.w : r0.x, ay = top ? r0.y + r0.h : r0.y;
      const px = (left ? r0.x : r0.x + r0.w) + dx, py = (top ? r0.y : r0.y + r0.h) + dy;
      const w = Math.max(0, left ? ax - px : px - ax), hgt = Math.max(0, top ? ay - py : py - ay);
      const ratio = (w * r0.w + hgt * r0.h) / (r0.w * r0.w + r0.h * r0.h);
      const s = clamp(r0.tr.scale * ratio, 0.1, 8);
      const ux = left ? r0.box.x + r0.box.w : r0.box.x, uy = top ? r0.box.y + r0.box.h : r0.box.y;
      tr = { x: ax - ux * s, y: ay - uy * s, scale: s };
    }
    d.transform = { x: Math.round(tr.x), y: Math.round(tr.y), scale: Math.round(tr.scale * 1000) / 1000 };
    E.guideX.classList.toggle('on', gx); E.guideY.classList.toggle('on', gy);
    stagePreview(draft);
  };
  const onUp = () => {
    removeEventListener('pointermove', onMove); removeEventListener('pointerup', onUp); removeEventListener('pointercancel', onUp); removeEventListener('blur', onUp);
    E.guideX.classList.remove('on'); E.guideY.classList.remove('on');
    if (moved && draft) commit(draft, { base });
  };
  addEventListener('pointermove', onMove); addEventListener('pointerup', onUp); addEventListener('pointercancel', onUp); addEventListener('blur', onUp);
}
/** Shows a draft on the picture only (while dragging on it or typing in the inspector). */
function stagePreview(draft) {
  const keep = edit;
  edit = draft; derive({ preview: true });
  drawGfx();
  edit = keep; derive({ preview: true });
}
function focusField(key) {
  const n = E.side.querySelector(`[data-field="${key}"]`);
  if (n) { n.focus(); n.select?.(); }
}

// ---------- notes for the agent: pinned to a moment, stashed, sent together ----------
let notes = []; // [{ id, at: { src, t }, text }] (anchored to the source, like everything else on the timeline)
const notesKey = () => `editNotes:${projectId}`;
function loadNotes() { notes = store.get(notesKey(), []) || []; }
function saveNotes() { store.set(notesKey(), notes); }
const noteT = (n) => (lay ? TL.srcToOut(lay, n.at).t : 0);
function addNote(text, t) {
  const at = TL.outToSrc(lay, t);
  if (!at) return;
  notes.push({ id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, at: { src: at.src, t: at.t }, text });
  notes.sort((a, b) => noteT(a) - noteT(b));
  saveNotes();
  renderTimeline(); renderStash();
}
function removeNote(id) { notes = notes.filter((n) => n.id !== id); saveNotes(); renderTimeline(); renderStash(); }
/** Short snippet right around output time t (kept compact for the marker headline). */
function wordsAround(t) {
  return words.filter((w) => w.t >= t - 2 && w.t <= t + 3).map((w) => w.w).join(' ');
}
/** Full surrounding spoken passage (~±8s) with `▸` marking the exact moment t, so the agent sees the complete sentence/thought. */
function contextAround(t, pre = 8, post = 9) {
  const slice = words.filter((w) => w.t >= t - pre && w.t <= t + post);
  if (!slice.length) return '';
  let marked = false;
  const out = [];
  for (const w of slice) {
    if (!marked && w.t >= t - 0.05) { out.push('▸'); marked = true; }
    out.push(w.w);
  }
  if (!marked) out.push('▸');
  return out.join(' ');
}
// ---------- what the agent gets with a revision, so it can act without asking the toolkit first ----------
const CONTEXT_LINES = 60;
/** Output time as m:ss.cc: free room rounded to tenths could overlap its neighbour by a frame or more. */
function stamp(t) {
  const cs = Math.round(Math.max(0, t || 0) * 100), m = Math.floor(cs / 6000);
  return `${m}:${((cs - m * 6000) / 100).toFixed(2).padStart(5, '0')}`;
}
const span = (x) => `${stamp(x.start)}–${stamp(x.end)}`;
/** One line per element: a label with line breaks must not pass for another part of the brief. */
function overlayLine(o) {
  const label = String(o.label || '').replace(/\s+/g, ' ').trim();
  return [o.id, o.kind || 'overlay', o.layer || 'over', span(o), label && `“${label}”`, o.scene && `[${o.scene}]`,
    o.user && '(made by hand)', o.anchorCut && '(its anchor was cut)'].filter(Boolean).join(' ');
}
const zoomLine = (z) => `${z.id} ${z.style || 'push'} ${span(z)} to ${z.to}`;
/** Everything around output time t, as lines: what `cdedit at` tells about a moment (the words are added apart). */
function momentLines({ lay, ovs, zms }, at, where) {
  const t = clamp(at, 0, Math.max(0, lay.duration - 0.01));
  // Paused right at an element's edge still means that element.
  const active = ovs.filter((o) => t >= o.start - 0.15 && t <= o.end + 0.15);
  const near = ovs.filter((o) => !active.includes(o) && o.end > t - 10 && o.start < t + 10);
  const zooms = zms.filter((z) => z.end > t - 6 && z.start < t + 6);
  const covers = (o) => t >= o.start && t < o.end;
  const room = (layer) => {
    const busy = ovs.filter((o) => o.layer === layer);
    if (busy.some(covers)) return 'none (taken)';
    const start = Math.max(0, ...busy.filter((o) => o.end <= t).map((o) => o.end));
    const end = Math.min(lay.duration, ...busy.filter((o) => o.start > t).map((o) => o.start));
    return span({ start, end });
  };
  const cover = ovs.find((o) => o.layer === 'full' && covers(o));
  return [
    `On screen ${where}: ${active.map(overlayLine).join('; ') || 'just the A-roll'}`,
    cover && `A-roll covered by ${cover.id} until ${stamp(cover.end)}: a zoom won’t show`,
    near.length && `Nearby (±10 s): ${near.map(overlayLine).join('; ')}`,
    `Zooms (±6 s): ${zooms.map(zoomLine).join('; ') || 'none'}`,
    `Free room: full ${room('full')}, over ${room('over')}`,
  ].filter(Boolean);
}
/** The placed elements, one per line and at most `max` of them (zooms keep a quarter when there are too many). */
function timelineText({ edit, lay, ovs, zms }, max = CONTEXT_LINES) {
  const nZooms = Math.min(zms.length, Math.max(max - ovs.length, Math.floor(max / 4)));
  const nOvs = Math.min(ovs.length, max - nZooms);
  const left = [[ovs.length - nOvs, 'overlay'], [zms.length - nZooms, 'zoom']].filter(([n]) => n > 0).map(([n, name]) => `${n} more ${name}${n === 1 ? '' : 's'}`);
  return [
    `Current timeline (${tc(lay.duration, false)}, ${lay.clips.length} clips, ${ovs.length} overlays):`,
    `  (edit.json rev ${edit.rev || 0}, output times)`,
    ...ovs.slice(0, nOvs).map((o) => `  ${overlayLine(o)}`),
    ...(nZooms ? ['  zooms:', ...zms.slice(0, nZooms).map((z) => `  ${zoomLine(z)}`)] : []),
    ...(left.length ? [`  … ${left.join(' and ')} not listed: cdedit timeline`] : []),
    ...soundLines(edit, lay, ovs, stamp),
  ].join('\n');
}
/**
 * The timeline context of a revision: `notes` (the lines for each note, in order), `playhead` (its lines, the
 * first naming the moment and the selection) and `timeline` (every placed element). Pure.
 */
export function revisionContext({ edit, lay, ovs, zms, notes, T, sel }) {
  const tl = { edit, lay, ovs, zms };
  const src = TL.outToSrc(lay, T);
  return {
    notes: notes.map((n) => momentLines(tl, TL.srcToOut(lay, n.at).t, 'here')),
    playhead: [
      `Current playhead: ${tc(T)}${sel ? `, selected: ${sel.type} ${sel.id}` : ''}.`,
      ...(src ? [`Source moment at playhead: ${src.src}@${src.t}`] : []),
      ...momentLines(tl, T, 'at playhead'),
    ],
    timeline: timelineText(tl),
  };
}
function noteBar() {
  const bar = h('div', 'ev-notebar');
  const wrap = h('label', 'ev-note');
  E.noteAt = h('span', 'ev-note-at', '0:00');
  E.noteIn = h('input');
  E.noteIn.placeholder = 'Pin a note here  ·  M to focus, Enter to add';
  E.noteIn.title = 'Pinned to this moment of the video. Enter adds it to your notes; move elsewhere and add more, then Send them all.';
  let at = 0;
  E.noteIn.addEventListener('focus', () => { pause(); at = T; E.noteAt.textContent = tc(at, false); wrap.classList.add('on'); });
  E.noteIn.addEventListener('blur', () => { wrap.classList.remove('on'); E.noteAt.textContent = tc(T, false); });
  E.noteIn.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { E.noteIn.blur(); return; }
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    const text = E.noteIn.value.trim();
    if (!text) return;
    addNote(text, at);
    E.noteIn.value = '';
    if (e.metaKey || e.ctrlKey) { E.noteIn.blur(); sendRevision(); return; }
    E.noteIn.blur();
    if (!review) flash(E.stashBtn);
  });
  wrap.append(icon('note'), E.noteAt, E.noteIn);
  const stash = h('div', 'ev-stash');
  E.stashBtn = button('ev-stash-n', '', (e) => { e.stopPropagation(); E.notesPop.classList.toggle('on'); renderNotesPop(); }, { title: 'Your notes' });
  E.sendBtn = button('ev-btn sm primary', 'Send', async () => { E.sendBtn.disabled = true; await sendRevision(); E.sendBtn.disabled = false; }, { ic: 'spark', title: 'Send all your notes to the editor (⌘Enter in the box)' });
  E.notesPop = h('div', 'ev-pop notes');
  stash.append(E.stashBtn, agentPicker(), E.sendBtn, E.notesPop);
  bar.append(wrap, stash);
  return bar;
}
function flash(n) { n.classList.remove('flash'); void n.offsetWidth; n.classList.add('flash'); }
function renderStash() {
  if (!E.stashBtn) return;
  renderPending();
  const n = notes.length;
  E.stashBtn.parentElement.classList.toggle('on', n > 0);
  E.stashBtn.textContent = `${n} note${n === 1 ? '' : 's'}`;
  E.sendBtn.disabled = !n || locked() || !!S?.queued || !editingAgent()?.installed || !!S?.busyElsewhere;
  E.sendBtn.title = locked() ? 'The editor is working on the video: send when it’s done' : 'Send all your notes to the editor (⌘Enter in the box)';
  if (E.notesPop.classList.contains('on')) renderNotesPop();
}
function renderNotesPop() {
  const p = E.notesPop;
  if (held(p) || notesPopKey === JSON.stringify(notes)) return;
  notesPopKey = JSON.stringify(notes);
  p.innerHTML = '';
  p.append(h('h4', '', 'Your notes'));
  if (!notes.length) { p.append(h('p', 'ev-hint', 'Nothing yet. Pause where you want a change, type it in the box and press Enter.')); return; }
  const list = h('div', 'ev-notes-list');
  for (const n of notes) {
    const row = h('div', 'ev-note-row');
    row.append(button('ev-note-t', tc(noteT(n), false), () => { pause(); seek(noteT(n)); }, { title: 'Go there' }), h('span', 'ev-note-text', n.text),
      button('ev-icon sm', '', () => removeNote(n.id), { ic: 'x', title: 'Remove this note' }));
    list.append(row);
  }
  p.append(list, h('p', 'ev-hint', 'The editor gets each note with its moment and the words said there. ⌘Enter in the box sends at once.'));
}
let notesPopKey = '';
/** Sends every note as a revision to the same editing session. */
async function sendRevision() {
  if (sending.has(projectId) || attaching?.pid === projectId || S?.busyElsewhere) return false;
  const message = review ? E.message.value.trim() : '';
  if (!notes.length && !message) return false;
  if (!editingAgent()?.installed) { toast('Select an installed editing agent first.', 'error'); return false; }
  if (locked()) { toast('The editor is working on the video. Send your notes when it’s done.', 'error'); return false; }
  if (S?.queued) { toast('Your last request is still waiting to start. Take it out of the line to send another.', 'error'); return false; }
  pause();
  const pid = projectId;
  await saving;
  // The notes are this project's: a switch meanwhile sends nothing (they stay for when you come back).
  // Nor is there anything to revise when that save found the timeline gone from disk.
  if (projectId !== pid || sending.has(pid) || locked() || !edit) return false;
  if (saveError) { toast(`Not sent: your last change isn’t saved (${saveError})`, 'error'); return false; }
  const batch = notes.slice();
  const files = review ? attached() : [];
  const context = revisionContext({ edit, lay, ovs, zms, notes: batch, T, sel: review ? null : sel });
  const lines = batch.map((n, i) => {
    const t = noteT(n), said = wordsAround(t), full = contextAround(t);
    const sub = [];
    if (full && full !== said) sub.push(`   Spoken context (±8s, ▸ = pin): “${full}”`);
    sub.push(...context.notes[i].map((line) => `   ${line}`));
    return `${i + 1}. At ${tc(t)} (${n.at.src}@${n.at.t}${said ? `, around “${said}”` : ''}): ${n.text}\n${sub.join('\n')}`;
  });
  const parts = ['**Revision** of the existing edit (keep everything else as it is, and keep my own cuts and the elements I made or changed by hand).'];
  if (message) parts.push(`Message:\n${message}`);
  if (files.length) parts.push(attachedBrief(files));
  if (lines.length) parts.push(`Notes on moments in the video (time on the current cut, then the source moment, which stays right if cuts change):\n${lines.join('\n')}`);
  const phContext = context.playhead;
  const phSpoken = contextAround(T);
  if (phSpoken) phContext.push(`Spoken at playhead (±8s, ▸ = playhead): “${phSpoken}”`);
  if (isVertical(edit)) parts.splice(1, 0, `This is a vertical short, ${edit.width}×${edit.height}: follow the Vertical shorts section of your instructions.`);
  parts.push(phContext.join('\n'), context.timeline);
  const original = (S.job?.brief || S.brief || '').replace(/^\*\*Revision\*\*[\s\S]*?---\nThe original brief:\n\n/, '');
  const brief = `${parts.join('\n\n')}\n\n---\nThe original brief:\n\n${original}`;
  // Continue the full editing session, keeping new drafts and pins added during launch.
  sending.add(pid);
  updateSend();
  try {
    const r = await desk.edit.start(pid, brief, true, editingModel(), false, editingAgent()?.id, editingEffort());
    if (!r.ok) { if (projectId === pid) toast(r.error, 'error'); return false; }
    const remaining = store.get('editNotes:'+pid, []).filter(n => !batch.some(sent => sent.id === n.id));
    store.set('editNotes:'+pid,remaining);
    store.set(attachKey(pid), store.get(attachKey(pid), []).filter((f) => !files.some((sent) => sent.rel === f.rel)));
    if (message && store.get('editDraft:'+pid,'').trim() === message) store.set('editDraft:'+pid,'');
    if (projectId !== pid) return true;
    if (message && E.message.value.trim() === message) E.message.value = '';
    notes = remaining;
    renderAttached();
    E.notesPop.classList.remove('on');
    await load(r.state);
    toast(r.state?.queued ? 'Sent. It starts when another edit finishes.' : 'Sent. The editor is on it.');
    return true;
  } catch (e) { toast(String(e),'error'); return false; }
  finally { sending.delete(pid); if (S) updateSend(); }
}

// ---------- timeline ----------
// Top to bottom: [key, name, tooltip, height in px, share of the extra height you drag open]. `over` is per lane.
const ROWS = [
  ['over', 'Titles & text', 'On top of the picture: titles, text, lower thirds, your logos', null, 0.15],
  ['full', 'B-roll & graphics', 'Full-frame: B-roll, animations, screen recordings', 34, 0.25],
  ['zoom', 'Zooms', 'Push-ins and punch-ins on the A-roll', 22, 0],
  ['captions', 'Captions', 'What you say, on the picture. Double-click one to edit it; C edits or adds one at the playhead', 28, 0],
  ['aroll', 'A-roll', 'Your takes, cut. Drag a clip’s edge to trim it; B for the blade', 64, 0.55],
  ['sound', 'Music & sound', 'Music on top, sound effects under it', () => SU.rowHeight(), 0.05],
];
const LANE = 28;
// ---------- the timeline's height: drag its top edge (double-click: default / tall) ----------
// The extra height goes mostly to the A-roll (bigger frames and waveform), then the B-roll and title rows.
const TL_KEY = 'editTimelineExtra';
let tlExtra = clamp(Number(store.get(TL_KEY, 0)) || 0, 0, 2000);
/** Row heights for `nLanes` title lanes: { rows (grid template), lane (one title lane's height) }. */
function tlRows(nLanes) {
  const n = Math.max(1, nLanes), e = tlExtra;
  const px = Object.fromEntries(ROWS.map(([k, , , base, share]) => [k, ((typeof base === 'function' ? base() : base) ?? n * LANE + 6) + Math.round(e * share)]));
  return { rows: `24px ${ROWS.map(([k]) => `${px[k]}px`).join(' ')}`, lane: (px.over - 6) / n };
}
/** The most the timeline can grow and still leave room for the picture. */
function tlMaxExtra() {
  const total = panes.editor.clientHeight, tl = E.tl.offsetHeight - tlExtra;
  return Math.max(0, total - tl - 260);
}
function setTlExtra(v, save) {
  tlExtra = clamp(Math.round(v), 0, tlMaxExtra());
  renderTimeline();
  if (save) store.set(TL_KEY, tlExtra);
}
function timelineGrip() {
  const g = h('div', 'tl-grip');
  g.title = 'Drag to make the timeline taller or shorter (double-click: switch between the default and tall)';
  g.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y0 = e.clientY, x0 = tlExtra;
    g.classList.add('on');
    document.body.classList.add('ev-resizing');
    const move = (ev) => setTlExtra(x0 + (y0 - ev.clientY), false);
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); removeEventListener('blur', up); g.classList.remove('on'); document.body.classList.remove('ev-resizing'); store.set(TL_KEY, tlExtra); };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up); addEventListener('blur', up);
  });
  g.addEventListener('dblclick', () => setTlExtra(tlExtra > 40 ? 0 : 260, true));
  return g;
}
function buildTimelineShell() {
  E.tl.innerHTML = '';
  E.tl.append(timelineGrip());
  E.heads = h('div', 'tl-heads');
  E.heads.append(h('div', 'tl-head ruler-head'));
  for (const [k, name, tip] of ROWS) { const d = h('div', `tl-head ${k}`, name); d.title = tip; E.heads.append(d); if (k === 'sound') SU.buildHead(d); }
  E.scroll = h('div', 'tl-scroll');
  E.inner = h('div', 'tl-inner');
  E.ruler = h('div', 'tl-ruler');
  E.rows = {};
  E.inner.append(E.ruler);
  for (const [k] of ROWS) { E.rows[k] = h('div', `tl-row ${k}`); E.inner.append(E.rows[k]); }
  E.arollCv = h('canvas', 'tl-aroll-cv');
  E.rows.aroll.append(E.arollCv);
  SU.buildRow(E.rows.sound);
  E.range = h('div', 'tl-range');
  E.playhead = h('div', 'tl-playhead');
  E.snapline = h('div', 'tl-snap');
  E.inner.append(E.range, E.playhead, E.snapline);
  E.scroll.append(E.inner);
  const tools = h('div', 'tl-tools');
  E.modeSel = button('ev-icon sm wide', 'Select', () => setMode('select'), { title: 'Select and trim (A)' });
  E.modeBlade = button('ev-icon sm wide', 'Blade', () => setMode('blade'), { title: 'Blade: click a clip to cut it there (B)' });
  E.snapBtn = button('ev-icon sm wide', 'Snap', () => setSnapping(!snapping), { title: 'Snapping (N)' });
  E.marksInfo = h('span', 'tl-marks');
  const l = h('div', 'tl-tools-l'); l.append(E.modeSel, E.modeBlade, h('i', 'sep'), E.snapBtn, E.marksInfo);
  E.zoomIn = button('ev-icon sm', '+', () => setPps((curPps() || 10) * 1.5), { title: 'Zoom in (⌘=)' });
  E.zoomOut = button('ev-icon sm', '−', () => setPps(curPps() / 1.5), { title: 'Zoom out (⌘−)' });
  E.zoomFit = button('ev-icon sm wide', 'Fit', () => { pps = null; renderTimeline(); }, { title: 'Whole video (⇧Z)' });
  const rr = h('div', 'tl-tools-r'); rr.append(button('ev-icon sm wide', 'Shortcuts', () => toggleKeys(), { title: 'Keyboard shortcuts (?)' }), h('i', 'sep'), E.zoomOut, E.zoomFit, E.zoomIn);
  tools.append(l, rr);
  E.tl.append(E.heads, E.scroll, tools);
  E.scroll.addEventListener('pointerdown', onTimelineDown);
  E.scroll.addEventListener('dblclick', (e) => caps.rowDouble(e));
  E.scroll.addEventListener('scroll', () => { cancelAnimationFrame(E.arollRaf); E.arollRaf = requestAnimationFrame(() => { drawAroll(); SU.drawWave(); caps.drawRow(); }); });
  E.scroll.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const rect = E.scroll.getBoundingClientRect(), x = e.clientX - rect.left + E.scroll.scrollLeft, t = x / curPps();
    setPps(curPps() * Math.exp(-e.deltaY * 0.01), { anchor: t, x: e.clientX - rect.left });
  }, { passive: false });
  renderTools();
}
function setMode(m) { mode = m; renderTools(); }
function setSnapping(v) { snapping = v; store.set('editSnap', v); renderTools(); toast(v ? 'Snapping on' : 'Snapping off'); }
function renderTools() {
  if (!E.modeSel) return;
  E.modeSel.classList.toggle('on', mode === 'select');
  E.modeBlade.classList.toggle('on', mode === 'blade');
  E.snapBtn.classList.toggle('on', snapping);
  E.tl.classList.toggle('blade', mode === 'blade');
  const { in: a, out: b } = marks;
  shorts.draw();
  E.marksInfo.textContent = a != null || b != null ? `In ${a != null ? tc(a) : '–'} · Out ${b != null ? tc(b) : '–'}${a != null && b != null ? ` · ${(b - a).toFixed(1)} s · Backspace removes it` : ''}` : '';
}
function fitPps() { return Math.max(0.5, ((E.scroll?.clientWidth || 800) - 24) / Math.max(1, lay?.duration || 1)); }
function curPps() { return pps ?? fitPps(); }
function setPps(v, { anchor, x } = {}) {
  const fit = fitPps();
  const a = anchor ?? T, px = x ?? (a * curPps() - E.scroll.scrollLeft);
  pps = clamp(v, fit, 400);
  if (pps <= fit * 1.001) pps = null;
  renderTimeline();
  E.scroll.scrollLeft = a * curPps() - px;
  drawAroll();
  SU.drawWave();
  caps.drawRow();
}
const xOf = (t) => t * curPps();

function renderTimeline() {
  if (review) return;
  if (!built || !lay) return;
  if (panes.editor.clientHeight > 0) tlExtra = Math.min(tlExtra, tlMaxExtra()); // a smaller window: keep the picture
  const k = curPps(), W = Math.max(E.scroll.clientWidth, lay.duration * k + 24);
  E.inner.style.width = `${W}px`;
  // Your elements can stack on the top layer: give each its lane.
  const lanes = [];
  const laneOf = new Map();
  for (const o of ovs.filter((x) => x.layer === 'over').sort((a, b) => a.start - b.start)) {
    let i = lanes.findIndex((end) => end <= o.start + 0.001);
    if (i < 0) { i = lanes.length; lanes.push(0); }
    lanes[i] = o.end;
    laneOf.set(o.id, i);
  }
  const { rows, lane: laneH } = tlRows(lanes.length);
  E.inner.style.gridTemplateRows = rows; E.heads.style.gridTemplateRows = rows;
  // ruler: the ticks are kept while the scale is (at high zoom a long video has thousands, too many for every drag)
  const ticks = `${k}|${lay.duration}`, keep = E.ticks?.dataset.for === ticks;
  for (const n of [...E.ruler.children]) if (!keep || n !== E.ticks) n.remove();
  if (!keep) { E.ticks = h('div', 'tl-ticks'); E.ticks.dataset.for = ticks; E.ruler.append(E.ticks); }
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find((s) => s * k >= 64) || 600;
  for (let t = 0; !keep && t <= lay.duration + 1e-6; t += step / 2) {
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    const m = h('i', major ? 'major' : 'minor');
    m.style.left = `${xOf(t)}px`;
    if (major) m.append(h('span', '', step < 1 ? tc(t) : tc(t, false)));
    E.ticks.append(m);
  }
  for (const n of notes) {
    const b = h('b', 'tl-note');
    b.style.left = `${xOf(noteT(n))}px`;
    const card = h('span', 'tl-note-card');
    card.append(h('em', '', tc(noteT(n), false)), h('span', '', n.text));
    const x = button('ev-icon sm', '', (e) => { e.stopPropagation(); removeNote(n.id); }, { ic: 'x', title: 'Remove this note' });
    x.addEventListener('pointerdown', (e) => e.stopPropagation());
    card.append(x);
    b.append(card);
    b.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) return; e.stopPropagation(); pause(); seek(noteT(n)); });
    E.ruler.append(b);
  }
  for (const [key, t] of [['in', marks.in], ['out', marks.out]]) {
    if (t == null) continue;
    const m = h('b', `tl-mark ${key}`); m.style.left = `${xOf(t)}px`; m.title = `${key === 'in' ? 'In' : 'Out'} ${tc(t)}`;
    E.ruler.append(m);
  }
  const a = marks.in ?? 0, b = marks.out ?? lay.duration;
  const showRange = (marks.in != null || marks.out != null) && b > a;
  E.range.style.display = showRange ? 'block' : 'none';
  if (showRange) { E.range.style.left = `${xOf(a)}px`; E.range.style.width = `${xOf(b) - xOf(a)}px`; }
  // overlays
  E.rows.over.innerHTML = ''; E.rows.full.innerHTML = '';
  for (const o of ovs) {
    const bl = block(o, 'overlay');
    bl.classList.add(`k-${o.kind}`);
    if (o.user) bl.classList.add('mine');
    if (o.anchorCut) bl.classList.add('moved');
    if (rendering.has(o.id) || TL.needsRender(o, brandKey)) bl.classList.add('rendering');
    bl.title = `${o.label || o.id} · ${KIND_NAME[o.kind] || o.kind} · ${tc(o.start)}–${tc(o.end)}${o.note ? `\n${o.note}` : ''}`;
    if (o.layer === 'over') { bl.style.top = `${3 + laneOf.get(o.id) * laneH}px`; bl.style.height = `${laneH - 4}px`; bl.style.bottom = 'auto'; }
    (o.layer === 'over' ? E.rows.over : E.rows.full).append(bl);
  }
  E.rows.zoom.innerHTML = '';
  for (const z of zms) E.rows.zoom.append(block({ ...z, label: `${z.style === 'punch' ? 'Punch' : 'Push'} ${Math.round(((z.to || 1.12) - 1) * 100)}%` }, 'zoom'));
  // A-roll: the clips are frames over a canvas with the filmstrip and the waveform (drawAroll).
  for (const n of [...E.rows.aroll.children]) if (n !== E.arollCv) n.remove();
  lay.clips.forEach((c) => {
    const bl = h('div', `tl-clip${c.zoom > 1.001 ? ' punched' : ''}`);
    bl.dataset.type = 'clip'; bl.dataset.id = c.id;
    bl.style.left = `${xOf(c.start)}px`;
    bl.style.width = `${Math.max(1, xOf(c.end) - xOf(c.start))}px`;
    bl.title = `${c.text ? `“${c.text}”\n` : ''}${tc(c.start)}–${tc(c.end)} · from ${c.src} ${tc(c.in)}–${tc(c.out)}`;
    if (sel?.type === 'clip' && sel.id === c.id) bl.classList.add('sel');
    if (k * (c.end - c.start) > 14) bl.append(h('i', 'grip l'), h('i', 'grip r'));
    E.rows.aroll.append(bl);
  });
  caps.refresh();
  tlLayoutDirty = true;
  playhead();
  drawAroll();
  SU.renderRow();
  E.zoomFit.classList.toggle('on', pps == null);
  renderTools();
}
function block(it, type) {
  const b = h('div', `tl-block ${type === 'overlay' ? 'ovl' : type}`); // not .overlay: that's the app's modal sheets
  b.dataset.type = type; b.dataset.id = it.id;
  const w = Math.max(3, xOf(it.end) - xOf(it.start));
  b.style.left = `${xOf(it.start)}px`;
  b.style.width = `${w}px`;
  if (w > 22) b.append(h('span', 'lbl', it.label || it.id));
  if (w > 10 && !locked()) b.append(h('i', 'grip l'), h('i', 'grip r'));
  if (sel?.type === type && sel.id === it.id) b.classList.add('sel');
  return b;
}
function playhead() {
  if (review) {
    if (E.scrub && lay) {
      E.scrub.value = String(T);
      E.rail.style.setProperty('--pos', (100*T/lay.duration)+'%');
    }
    return;
  }
  if (!E.playhead) return;
  caps.tick();
  const x = xOf(T);
  if (Math.abs(x - lastPhX) >= 0.2 || !playing) {
    lastPhX = x;
    E.playhead.style.transform = `translateX(${x}px)`;
  }
  if (playing) {
    // Follow smoothly: the view glides with the playhead (held at 60% of the width) instead of flipping a page
    // whenever it reaches the edge, which made the playhead jump back and forth when zoomed in.
    const s = E.scroll;
    if (tlLayoutDirty || !tlVw) { tlVw = s.clientWidth; tlSw = s.scrollWidth; tlLayoutDirty = false; }
    const vw = tlVw, max = tlSw - vw;
    if (max > 0) {
      if (x < s.scrollLeft || x > s.scrollLeft + vw) s.scrollLeft = clamp(x - vw * 0.2, 0, max);
      else if (x > s.scrollLeft + vw * 0.6 && s.scrollLeft < max) s.scrollLeft = clamp(x - vw * 0.6, 0, max);
    }
  }
}

// ---------- the A-roll track: filmstrip + waveform ----------
let strips = {}; // src -> { proxy, meta, img, peaks, rate }
async function loadStrips() {
  // Every video has an A1: these go into the set of the one they were asked for, never the one you're on by then.
  const mine = strips, pid = projectId;
  if (!edit || loadStrips.busy === mine) return;
  loadStrips.busy = mine;
  let missing = false;
  try {
    for (const [src, s, at] of Object.entries(edit.sources).map(([src, s]) => [src, s, ['strip.json', 'peaks.json', 'strip.jpg'].map((f) => media(`Edit/proxies/${src}-${f}`, f.endsWith('jpg') ? s.proxy : undefined))])) {
      if (!s.proxy || mine[src]?.proxy === s.proxy) continue;
      try {
        const meta = await (await fetch(at[0], { cache: 'no-store' })).json();
        const pk = await (await fetch(at[1], { cache: 'no-store' })).json();
        if (meta.proxy !== s.proxy || pk.proxy !== s.proxy) throw new Error('old');
        const img = new Image();
        img.src = at[2];
        await img.decode();
        if (strips !== mine) return;
        mine[src] = { proxy: s.proxy, meta, img, peaks: Uint8Array.from(pk.peaks), rate: pk.rate };
      } catch { missing = true; }
    }
  } finally { if (loadStrips.busy === mine) loadStrips.busy = null; }
  if (strips !== mine) return;
  drawAroll();
  if (missing && !loadStrips.asked && !locked() && S?.toolkit?.ok) {
    loadStrips.asked = true;
    const r = await desk.edit.run(pid, ['strip'], 'strip');
    if (r.ok && strips === mine) loadStrips();
  }
}
function drawAroll() {
  if (review) return;
  if (!built || !lay || !E.arollCv) return;
  const cv = E.arollCv, sc = E.scroll, row = E.rows.aroll;
  const dpr = window.devicePixelRatio || 1, vw = sc.clientWidth, hh = row.clientHeight;
  if (!vw || !hh) return;
  cv.style.left = `${sc.scrollLeft}px`; cv.style.width = `${vw}px`; cv.style.height = `${hh}px`;
  if (cv.width !== Math.round(vw * dpr) || cv.height !== Math.round(hh * dpr)) { cv.width = Math.round(vw * dpr); cv.height = Math.round(hh * dpr); }
  const c = cv.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, vw, hh);
  // Frames take a bit over half the row (bigger when the timeline is taller), the waveform the rest.
  const k = curPps(), x0 = sc.scrollLeft, top = 3, th = clamp(Math.round((hh - 8) * 0.55), 34, 110), wTop = top + th + 2, wH = hh - wTop - 3, mid = wTop + wH / 2;
  const tall = isVertical(edit), tw = tall ? th * edit.width / edit.height : th * 16 / 9;
  for (const cl of lay.clips) {
    const a = xOf(cl.start) - x0, b = xOf(cl.end) - x0;
    if (b < 0 || a > vw) continue;
    c.save();
    c.beginPath(); c.rect(a, top, b - a, hh - top - 3); c.clip();
    c.fillStyle = cl.zoom > 1.001 ? '#2a2723' : '#1f1f23';
    c.fillRect(a, top, b - a, hh - top - 3);
    const st = strips[cl.src];
    if (st) {
      const { step, cols, n, tw: w0, th: h0 } = st.meta;
      const part = tall ? clipWindow(edit, cl) : { x: 0, y: 0, w: 1, h: 1 };
      // Frames: one every `tw` px, each showing the source moment at its middle.
      const first = a + Math.max(0, Math.floor(-a / tw)) * tw;
      for (let x = first; x < Math.min(b, vw); x += tw) {
        const tSrc = cl.in + (x - a + tw / 2) / k;
        const i = clamp(Math.floor(tSrc / step), 0, n - 1);
        c.drawImage(st.img, ((i % cols) + part.x) * w0, (Math.floor(i / cols) + part.y) * h0, part.w * w0, part.h * h0, x, top, tw, th);
      }
      // The waveform under it.
      c.fillStyle = 'rgba(120,200,170,.85)';
      const pk = st.peaks, r = st.rate;
      for (let x = Math.max(a, 0); x < Math.min(b, vw); x++) {
        const tA = cl.in + (x - a) / k, i0 = Math.floor(tA * r), i1 = Math.max(i0 + 1, Math.ceil((tA + 1 / k) * r));
        let m = 0;
        for (let i = i0; i < i1 && i < pk.length; i++) if (pk[i] > m) m = pk[i];
        const y = Math.max(0.5, (m / 255) * (wH / 2));
        c.fillRect(x, mid - y, 1, y * 2);
      }
    } else {
      c.fillStyle = 'rgba(255,255,255,.06)';
      c.fillRect(a, wTop + wH / 2 - 0.5, b - a, 1);
    }
    c.restore();
  }
  // Words over the waveform when zoomed in far enough to read them.
  if (k >= 40 && words.length) {
    c.font = '10px -apple-system, system-ui, sans-serif';
    c.textBaseline = 'middle';
    let lastX = -1e9;
    for (const w of words) {
      const x = xOf(w.t) - x0;
      if (x < -60 || x > vw + 10 || x - lastX < 4) continue;
      c.fillStyle = 'rgba(0,0,0,.55)';
      const tw2 = c.measureText(w.w).width;
      c.fillRect(x, mid - 6, tw2 + 4, 12);
      c.fillStyle = '#e9e6df';
      c.fillText(w.w, x + 2, mid);
      lastX = x + tw2 + 6;
    }
  }
}

// ---------- timeline: pointer ----------
function snapPoints(excludeId) {
  const pts = [T, 0, lay.duration];
  for (const c of lay.clips) pts.push(c.start);
  for (const o of ovs) if (o.id !== excludeId) {
    pts.push(o.start, o.end);
    if (o.layer === 'full') {
      const ex = TL.exitAnimDur(o), en = TL.enterAnimDur(o);
      if (ex > 0) pts.push(o.end - ex);
      if (en > 0) pts.push(o.start + en);
    }
  }
  for (const z of zms) if (z.id !== excludeId) pts.push(z.start, z.end);
  for (const s of SU.list) if (s.id !== excludeId && s.kind === 'music') pts.push(s.start, s.end);
  for (const w of words) pts.push(w.t);
  if (marks.in != null) pts.push(marks.in);
  if (marks.out != null) pts.push(marks.out);
  return pts;
}
function snap(t, pts, on) {
  if (!on) return { t, hit: null };
  const tol = 7 / curPps();
  let best = null;
  for (const p of pts) { const d = Math.abs(p - t); if (d <= tol && (best == null || d < Math.abs(best - t))) best = p; }
  return best == null ? { t, hit: null } : { t: best, hit: best };
}
function showSnap(t) {
  if (t == null) { E.snapline.style.display = 'none'; return; }
  E.snapline.style.display = 'block';
  E.snapline.style.transform = `translateX(${xOf(t)}px)`;
}
function timeAt(e) { const r = E.scroll.getBoundingClientRect(); return (e.clientX - r.left + E.scroll.scrollLeft) / curPps(); }
const toFrame = (t) => Math.round(t * fps()) / fps();

function onTimelineDown(e) {
  if (e.button !== 0) return;
  const target = e.target.closest('.tl-block, .tl-clip');
  const t0 = timeAt(e);
  if (mode === 'blade' && target?.dataset.type === 'clip' && !locked()) {
    // The blade: cut the clip here (snapped to a word or the playhead when they're close).
    const s = snap(t0, [T, ...words.map((w) => w.t)], snapping !== e.altKey);
    change((d) => (TL.splitClip(d, toFrame(s.t)) ? undefined : false));
    return;
  }
  if (!target) {
    // Scrub.
    select(null);
    const wasPlaying = playing; pause();
    seek(t0);
    const move = (ev) => seek(timeAt(ev));
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); removeEventListener('blur', up); if (wasPlaying) play(); };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up); addEventListener('blur', up);
    return;
  }
  if (target.dataset.type === 'caption') { caps.rowDown(e, target); return; }
  const type = target.dataset.type, id = target.dataset.id;
  select({ type, id }, { reveal: false });
  if (locked()) { if (type === 'clip') seek(t0); return; }
  const fade = e.target.classList.contains('fade') && (e.target.classList.contains('in') ? 'fadeIn' : 'fadeOut');
  const grip = fade || (e.target.classList.contains('grip') ? (e.target.classList.contains('l') ? 'start' : 'end') : 'move');
  if (type === 'clip' && grip === 'move') { seek(t0); return; }
  e.preventDefault();
  const base = JSON.stringify(edit);
  const x0 = e.clientX;
  const item = type === 'clip' ? lay.clips.find((c) => c.id === id) : (type === 'overlay' ? ovs : type === 'sound' ? SU.list : zms).find((o) => o.id === id);
  const pts = type === 'clip' ? [] : snapPoints(id);
  let draft = null, moved = false;
  const maxDur = type === 'overlay' ? mediaDuration(item) : null;
  const onMove = (ev) => {
    const dt = (ev.clientX - x0) / curPps();
    if (!moved && Math.abs(ev.clientX - x0) < 3) return;
    moved = true;
    const useSnap = snapping !== ev.altKey;
    draft = JSON.parse(base);
    let hit = null;
    if (type === 'clip') {
      if (grip === 'start') TL.trimClip(draft, id, { in: item.in + dt });
      else TL.trimClip(draft, id, { out: item.out + dt });
    } else if (type === 'sound') {
      hit = SU.drag(draft, item, grip, dt, (t) => snap(t, pts, useSnap));
    } else if (grip === 'move') {
      const len = item.end - item.start;
      const a = snap(item.start + dt, pts, useSnap), b = snap(item.end + dt, pts, useSnap);
      let s = item.start + dt;
      if (a.hit != null && (b.hit == null || Math.abs(a.t - (item.start + dt)) <= Math.abs(b.t - (item.end + dt)))) { s = a.t; hit = a.hit; }
      else if (b.hit != null) { s = b.t - len; hit = b.hit; }
      TL.moveItem(draft, id, clamp(s, 0, lay.duration - 0.3));
    } else if (grip === 'end') {
      const a = snap(item.end + dt, pts, useSnap);
      hit = a.hit;
      TL.setDuration(draft, id, a.t - item.start, { maxDur });
    } else {
      const a = snap(item.start + dt, pts, useSnap);
      hit = a.hit;
      setStart(draft, item, a.t);
    }
    showSnap(hit);
    preview(draft);
  };
  const onUp = () => {
    removeEventListener('pointermove', onMove); removeEventListener('pointerup', onUp); removeEventListener('pointercancel', onUp); removeEventListener('blur', onUp);
    showSnap(null);
    if (moved && draft) commit(draft, { base });
  };
  addEventListener('pointermove', onMove); addEventListener('pointerup', onUp); addEventListener('pointercancel', onUp); addEventListener('blur', onUp);
}
/** Moves an overlay's start to output time s keeping its end (a left-edge trim). */
function setStart(draft, item, s0) {
  const it = (draft.overlays || []).find((o) => o.id === item.id);
  let s = Math.min(s0, item.end - Math.max(0.3, it?.minDur || 0));
  const isMedia = it && !it.scene && !it.sync && it.kind !== 'image';
  const sp = TL.overlaySpeed(it);
  if (isMedia) s = Math.max(s, item.start - (item.trim || 0) / sp);
  s = Math.max(0, s);
  TL.moveItem(draft, item.id, s);
  TL.setDuration(draft, item.id, item.end - s);
  if (isMedia) it.trim = r3(Math.max(0, (item.trim || 0) + (s - item.start) * sp));
}
function mediaDuration(o) {
  if (!o || o.scene || o.sync) return null;
  const r = ovEls.get(o.id);
  const d = r?.el?.duration;
  return Number.isFinite(d) && d > 0 ? d : null;
}

/** Shows a draft on the timeline and in the player without committing it. */
function preview(draft) {
  const keep = edit;
  edit = draft; derive({ preview: true });
  renderTimeline();
  if (!playing) { syncOverlays(true); frame(); }
  renderSide();
  edit = keep; derive({ preview: true });
}

// ---------- committing changes ----------
let lastMerge = { key: null, at: 0 };
/**
 * Applies a change made in the window: checked (no new errors), undoable, saved. `merge`: consecutive changes with
 * the same key within a few seconds are one undo step (typing, a slider). `side: false` keeps the side panel as
 * it is (its own control made the change).
 */
function commit(next, { base, merge, side = true } = {}) {
  const before = base ? JSON.parse(base) : edit;
  const errsBefore = new Set(TL.check(before).errors);
  const fresh = TL.check(next).errors.filter((m) => !errsBefore.has(m));
  if (fresh.length) {
    toast(`${humanize(fresh[0])}. Not changed.`, 'error');
    edit = before; derive(); renderTimeline(); syncOverlays(true); frame(); renderSide();
    return false;
  }
  const now = Date.now();
  if (!(merge && lastMerge.key === merge && now - lastMerge.at < 4000)) {
    undoStack.push(JSON.stringify(before));
    if (undoStack.length > 200) undoStack.shift();
  }
  lastMerge = { key: merge || null, at: now };
  redoStack = [];
  apply(next, { side });
  return true;
}
/** A check message with labels instead of ids, without the fix-it hint meant for the agent. */
function humanize(msg) {
  let m = msg.replace(/^overlays? /, '').replace(/: (move|re-render|merge|add|run).*$/, '');
  for (const o of edit.overlays || []) m = m.replace(new RegExp(`\\b${o.id}\\b`, 'g'), `“${o.label || o.id}”`);
  m = m.replace(/ \([\d.–\s]+and [\d.–\s]+\)/, '');
  return m.charAt(0).toUpperCase() + m.slice(1);
}
function apply(next, { side = true } = {}) {
  edit = next;
  derive();
  syncBrand();
  loadWords();
  Host.prune(edit.overlays, assetStamp);
  buildOverlayEls();
  renderTimeline();
  seek(T);
  if (side) renderSide();
  renderTransport();
  save();
  queueRerenders();
}
/** A snapshot from the undo history, with what's rendered on disk now (so a changed graphic re-renders). */
function restore(snap) {
  const x = JSON.parse(snap);
  for (const o of x.overlays || []) {
    const cur = (edit.overlays || []).find((c) => c.id === o.id);
    if (cur && o.scene) for (const k of ['file', 'preview', 'rendered', 'renderedAt', 'renderKey', 'previewOnly', 'masterRenderKey', 'brandKey', 'masterBrandKey']) { if (cur[k] === undefined) delete o[k]; else o[k] = cur[k]; }
  }
  x.rev = edit.rev + 1;
  return x;
}
function undo() {
  if (locked() || !undoStack.length) return;
  redoStack.push(JSON.stringify(edit));
  lastMerge = { key: null, at: 0 };
  apply(restore(undoStack.pop()));
}
function redo() {
  if (locked() || !redoStack.length) return;
  undoStack.push(JSON.stringify(edit));
  lastMerge = { key: null, at: 0 };
  apply(restore(redoStack.pop()));
}
// Saves run one after another (each builds on the rev the one before wrote). The chain never rejects: one failed
// call must not silently skip every later save. Each save writes to the project it was made in.
let saving = Promise.resolve();
let savedRev = 0;
let savedContent = null;
let conflictGeneration = 0;
let pendingSaves = 0;
const unsaved = new Map(); // project id -> why its last change isn't on disk
let saveError = null;     // why the last save didn't land (null: everything you did is on disk)
const RENDER_FIELDS = ['file', 'preview', 'rendered', 'renderedAt', 'renderKey', 'minDur', 'previewOnly', 'masterRenderKey', 'brandKey', 'masterBrandKey'];
// Only merge background scene renders. A finished agent may have also changed cuts or timing.
function contentKey(e) {
  const { rev, updatedAt, ...content } = e;
  if (e.overlays) content.overlays = e.overlays.map(o => {
    if (!o.scene) return o;
    const copy = { ...o };
    for (const k of RENDER_FIELDS) delete copy[k];
    return copy;
  });
  return JSON.stringify(content);
}
/** The same, whatever order the fields are in (a save and a read put them in another one). */
const contentOf = (e) => JSON.stringify(JSON.parse(contentKey(e)), (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
function save() {
  if (!edit || !projectId) return saving;
  const snapshot = JSON.parse(JSON.stringify(edit));
  const pid = projectId;
  const targetRemote = expectedRemoteForState();
  const generation = conflictGeneration;
  pendingSaves++;
  saving = saving.then(() => generation === conflictGeneration && saveNow(pid, snapshot, targetRemote, generation)).catch((e) => {
    saveError = e?.message || String(e);
    if (projectId === pid && generation === conflictGeneration) toast(`Not saved: ${saveError}`, 'error');
    unsaved.set(pid, saveError);
  }).finally(() => { pendingSaves--; });
  return saving;
}
async function saveNow(pid, snapshot, targetRemote, generation) {
  const here = () => projectId === pid && generation === conflictGeneration && expectedRemoteForState() === targetRemote;
  let base = savedRev || S?.edit?.rev || 0;
  let r = await desk.edit.save(pid, snapshot, base, targetRemote);
  if (!here()) return;
  if (!r.ok && r.conflict && !r.edit) {
    // The timeline is gone from disk (a new edit started and archived it): nothing to save onto.
    conflictGeneration++;
    saveError = null; unsaved.delete(pid);
    toast('The edit was replaced on disk (a new edit started), so your change wasn’t saved.', 'error');
    edit = null; saveEpoch++;
    if (S) S.edit = null;
    render();
    return;
  }
  if (!r.ok && r.conflict && !S?.running && contentKey(r.edit) === savedContent) {
    // A graphic finished rendering meanwhile (it writes edit.json): keep what you did, take what it rendered.
    for (const o of snapshot.overlays || []) {
      const disk = (r.edit.overlays || []).find((d) => d.id === o.id);
      if (disk && o.scene) for (const k of RENDER_FIELDS) { if (disk[k] === undefined) delete o[k]; else o[k] = disk[k]; }
    }
    snapshot.rev = r.edit.rev + 1;
    base = r.edit.rev;
    r = await desk.edit.save(pid, snapshot, base, targetRemote);
    if (!here()) return;
    if (r.ok && edit) for (const o of edit.overlays || []) {
      const m = snapshot.overlays.find((d) => d.id === o.id);
      if (m && o.scene) for (const k of RENDER_FIELDS) { if (m[k] === undefined) delete o[k]; else o[k] = m[k]; }
    }
  }
  if (r.ok) {
    saveError = null; saveEpoch++; unsaved.delete(pid);
    savedRev = r.edit.rev; savedContent = contentKey(r.edit);
    if (edit && edit.rev <= r.edit.rev) edit.rev = r.edit.rev;
    if (S) S.edit = r.edit;
  } else if (r.conflict && r.edit) {
    conflictGeneration++;
    undoStack = []; redoStack = [];
    saveError = 'Another edit changed the timeline. Reapply your change.';
    saveEpoch++;
    toast('The edit changed on disk (the editor was working on it), so it was reloaded.', 'error');
    savedRev = r.edit.rev; savedContent = contentKey(r.edit);
    if (S) S.edit = r.edit;
    edit = null;
    adopt(r.edit);
  } else { saveError = r.error || 'unknown error'; unsaved.set(pid, saveError); toast(`Not saved: ${saveError}`, 'error'); }
}

// ---------- graphics re-render in the background ----------
// What you see is drawn live; the preview files catch up a moment after you stop changing an element. Only the
// preview is rendered here (seconds, not a 4K master on every drag): the export makes the masters it needs.
const renderTimers = new Map();
const failedRenders = new Map();
const failKey = o => TL.renderKey(o) + (brandKey || '');
const renderFailed = o => failedRenders.get(o.id)?.key === failKey(o);
const failedScene = () => edit?.overlays?.find(o => TL.needsRender(o, brandKey) && renderFailed(o));
function queueRerenders() {
  if (!edit || locked()) return;
  for (const o of edit.overlays || []) {
    if (!TL.needsRender(o, brandKey) || renderFailed(o) || rendering.has(o.id) || renderQueue.includes(o.id)) continue;
    clearTimeout(renderTimers.get(o.id));
    renderTimers.set(o.id, setTimeout(() => { renderTimers.delete(o.id); if (!renderQueue.includes(o.id)) renderQueue.push(o.id); pumpRenders(); }, 1200));
  }
}
const pumping = new Set(); // project ids whose graphics are being rendered, one after another
const rendersPending = () => !!(rendering.size || renderQueue.length || renderTimers.size || (edit?.overlays || []).some((o) => TL.needsRender(o, brandKey)));
async function pumpRenders() {
  if (pumping.has(projectId) || !renderQueue.length) return;
  const pid = projectId, rendering = ofProject(renderingOf, pid, () => new Set());
  pumping.add(pid);
  try {
    while (renderQueue.length && projectId === pid && edit) {
      const id = renderQueue.shift();
      const o = (edit.overlays || []).find((x) => x.id === id);
      if (!o || !TL.needsRender(o, brandKey)) continue;
      rendering.add(id); renderTimeline();
      try {
        await saving;
        if (projectId !== pid) break;
        const r = await desk.edit.run(pid, ['graphic', 'render', id, '--preview', '--dur', String(o.dur)], `g:${id}`);
        if (!r.ok) throw Error((r.error || 'Render failed').trim().split('\n').pop());
        if (projectId === pid) failedRenders.delete(id);
      } catch (e) {
        if (projectId === pid) {
          failedRenders.set(id, {key:failKey(o), message:String(e?.message || e)});
          toast(`Couldn’t render ${o.label || id}: ${e?.message || e}`, 'error');
        }
      } finally {
        rendering.delete(id);
      }
      if (projectId === pid) await refresh();
    }
  } finally {
    // Always let go: a stuck flag stopped every later render (and an export waited on them for 10 minutes).
    pumping.delete(pid);
  }
  if (!edit) return;
  renderTimeline(); renderExport();
  queueRerenders();
}

// ---------- selection ----------
function findSel() {
  if (!sel || !edit) return null;
  if (sel.type === 'clip') return lay.clips.find((c) => c.id === sel.id);
  if (sel.type === 'zoom') return zms.find((z) => z.id === sel.id);
  if (sel.type === 'sound') return SU.list.find((s) => s.id === sel.id);
  if (sel.type === 'caption') return caps.find(sel.id);
  return ovs.find((o) => o.id === sel.id);
}
/**
 * Selects a clip, overlay or zoom (null: nothing). `reveal` scrolls the timeline to it when it's entirely out of
 * view; never when you clicked it on the timeline (that would move what's under your pointer).
 */
function select(s, { reveal = true } = {}) {
  sel = s;
  E.inner?.querySelectorAll('.sel').forEach((n) => n.classList.remove('sel'));
  caps.selected(reveal);
  const n = s && E.inner?.querySelector(`[data-type="${s.type}"][data-id="${CSS.escape(s.id)}"]`);
  if (n) {
    n.classList.add('sel');
    const x = parseFloat(n.style.left), w = parseFloat(n.style.width), sc = E.scroll;
    if (reveal && (x + w < sc.scrollLeft || x > sc.scrollLeft + sc.clientWidth)) sc.scrollLeft = Math.max(0, x - 80);
  }
  placeSelBox();
  renderSide();
}
function change(fn, opts) {
  if (locked()) return false;
  const next = JSON.parse(JSON.stringify(edit));
  if (fn(next) === false) return false;
  return commit(next, opts);
}
/** Changes one overlay (bumping the revision). */
function editOverlay(id, fn, opts) {
  return change((d) => { const o = (d.overlays || []).find((q) => q.id === id); if (!o) return false; if (fn(o, d) === false) return false; d.rev = (d.rev || 0) + 1; }, opts);
}
function nudge(dt) {
  const it = findSel();
  if (!it || sel.type === 'clip') return;
  if (sel.type === 'caption') { caps.nudge(dt); return; }
  change((d) => TL.moveItem(d, it.id, clamp(it.start + dt, 0, lay.duration - 0.1)), { merge: `nudge:${it.id}` });
}
function removeSel() {
  const it = findSel();
  if (!it || locked()) return;
  if (sel.type === 'caption') { caps.hide(it); return; }
  change((d) => (sel.type === 'clip' ? TL.removeClip(d, it.id) : TL.removeItem(d, it.id)));
  sel = null;
  renderSide(); placeSelBox();
}
function duplicateSel() {
  const it = findSel();
  if (it && sel.type === 'sound' && !locked()) return SU.duplicate(it.id);
  if (!it || sel.type !== 'overlay' || locked()) return;
  const o = (edit.overlays || []).find((q) => q.id === it.id);
  if (o.scene) return addElement('copy', { from: o, at: it.end });
  const id = freshId(o.kind === 'screen' ? 'r' : 'b');
  const at = TL.outToSrc(lay, Math.min(it.end, lay.duration - 0.5));
  if (change((d) => { d.overlays.push({ ...JSON.parse(JSON.stringify(o)), id, at: { src: at.src, t: at.t }, user: true }); copyAttached(d, o.id, id); })) select({ type: 'overlay', id });
}

/** The caption fonts are made with the first graphic: on a Mac that has none yet, captions ask for them. */
async function captionFonts() {
  if (look || captionFonts.asked === loadedRemoteKey || !Host.ready() || [...document.fonts].some((f) => /^"?Rubik 800/.test(f.family))) return;
  captionFonts.asked = loadedRemoteKey;
  const pid = projectId, r = await desk.edit.run(pid, ['captions', 'fonts'], 'fonts');
  if (!r.ok || projectId !== pid || !visible) return;
  Host.reset();
  ensureLiveHost();
}

// ---------- captions: the row, typing in place, the panel (captions-panel.js) ----------
const caps = createCaptions({
  E, get theme() { return captionTheme(); },
  get edit() { return edit; }, get lay() { return lay; }, get T() { return T; }, get words() { return loadWords.cache; },
  get sel() { return sel; }, set sel(v) { sel = v; },
  get locked() { return locked(); }, get playing() { return playing; }, get review() { return review; }, get mode() { return mode; }, get snapping() { return snapping; },
  pps: () => curPps(), timeAt, snapPoints, snap, showSnap, select, change, commit, preview, stagePreview, seek, play: () => play(), pause, toast, renderSide,
  slider, field, stepper, fonts: captionFonts,
  redraw() { renderTimeline(); syncOverlays(true); gfxDirty = true; frame(); renderSide(); },
  redrawStage() { gfxDirty = true; if (!playing) frame(false); },
});

const shorts = createShorts({
  E, get edit() { return edit; }, get lay() { return lay; }, get T() { return T; }, get S() { return S; }, get sel() { return sel; }, get marks() { return marks; },
  get projectId() { return projectId; }, get locked() { return locked(); },
  go: (id) => host.go('edit', id), run: (...a) => desk.edit.run(...a), cancel: (id) => desk.edit.cancel(id),
  settled: async () => { await saving; return saveError; },
  agent: () => ({ id: editingAgent()?.id, ready: !!editingAgent()?.installed, model: editingModel(), effort: editingEffort() }),
  start: (id, brief, a) => desk.edit.start(id, brief, true, a.model, true, a.id, a.effort),
  picker: () => agentPicker(), load: (st) => load(st), scale: () => TL.framingAt(edit, lay, zms, T).scale,
  previewFrame(draft) { const keep = edit; edit = draft; derive({ preview: true }); frame(false); edit = keep; derive({ preview: true }); },
  change, commit, slider, field, seek, play: () => play(), pause, toast,
});

// ---------- side panel: the library, or the inspector of what's selected ----------
let sideDirty = false, sideHeld = false;
const quickSeen = new Set(); // quick-change summaries you dismissed
/** What the agent is doing right now, from its log (its last step, in words). */
const STEP_WORDS = [
  [/brief\.md/, 'Reading your notes'], [/cdedit at\b/, 'Looking at that moment'], [/cdedit (timeline|script|find)\b/, 'Looking at the timeline'],
  [/cdedit zoom\b/, 'Adding the zoom'], [/cdedit broll search/, 'Finding B-roll'], [/cdedit (place|assets)\b/, 'Placing it'],
  [/cdedit graphic (new|copy)/, 'Making the graphic'], [/cdedit graphic render/, 'Rendering the graphic'], [/cdedit clip\b/, 'Cutting'],
  [/cdedit remove\b/, 'Removing it'], [/cdedit frame\b/, 'Checking the picture'], [/cdedit finish\b/, 'Handing it back'],
];
function lastActivity() {
  const e = [...(S?.log || [])].reverse().find((x) => x.kind === 'tool' || x.kind === 'text');
  if (!e) return '';
  const raw = `${e.detail || ''} ${e.text || ''}`;
  if (e.kind === 'tool') { for (const [re, words] of STEP_WORDS) if (re.test(raw)) return words; return 'Working…'; }
  return String(e.text).split('\n')[0].slice(0, 140);
}
const sideFocused = () => sideHeld || interacting(E.side) || (!!E.side?.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName));
function field(label, ...ctl) { const r = h('div', 'ev-field'); r.append(h('span', 'ev-label', label)); const c = h('div', 'ev-ctl'); c.append(...ctl); r.append(c); return r; }
function stepper(value, fmt, onStep, steps = [[-1, '−'], [1, '+']]) {
  const wrap = h('div', 'ev-stepper');
  const [minus, plus] = steps;
  wrap.append(button('ev-icon sm', minus[1], (e) => onStep(minus[0] * (e.shiftKey ? 10 : 1))), h('b', '', fmt(value)), button('ev-icon sm', plus[1], (e) => onStep(plus[0] * (e.shiftKey ? 10 : 1))));
  return wrap;
}
let resettingStyle = false;
async function resetProjectStyle() {
  if (resettingStyle || locked() || !edit) return;
  resettingStyle = true;
  const pid = projectId;
  const next = JSON.parse(JSON.stringify(edit));
  HS.resetToHouseStyle(next);
  if (!commit(next)) { resettingStyle = false; return; }
  renderExport();
  toast('Reset to house style. Updating previews…');
  try {
    await saving;
    const r = await desk.edit.run(pid, ['proxy'], 'proxy');
    if (projectId !== pid) return;
    if (r.ok) { await refresh(); toast('Previews updated to house style.'); }
    else toast('House style saved; preview update failed.', 'error');
  } finally {
    resettingStyle = false;
    renderSide();
    renderExport();
  }
}
function styleDeviationCard(st, compact = false) {
  if (!st || (!st.deviations.length && !st.invalid.length)) return null;
  const drift = !st.conforms;
  const box = h(compact ? 'div' : 'section', `${compact ? '' : 'ev-sec '}ev-style-dev ${drift ? 'drift' : 'override'}${compact ? ' compact' : ''}`);
  box.append(h(compact ? 'h5' : 'h4', '', drift ? 'House style drift (blocks export)' : 'House style override'));
  const list = h('ul', 'ev-style-list');
  for (const d of st.deviations) {
    const li = h('li', '');
    li.append(h('code', '', d.path), document.createTextNode(` ${JSON.stringify(d.actual)} `), h('span', 'ev-style-house', `(house ${JSON.stringify(d.house)})`));
    if (d.reason) li.append(h('span', 'ev-style-reason', ` — ${d.reason}`));
    else li.append(h('span', 'ev-style-reason drift', ' — unrecorded'));
    list.append(li);
  }
  for (const err of st.invalid) list.append(h('li', 'ev-style-reason drift', err));
  box.append(list);
  box.append(button('ev-btn ghost sm', 'Reset to house style', resetProjectStyle, { disabled: locked() || resettingStyle }));
  return box;
}
function renderSide() {
  if (!built || current !== 'editor') return;
  if (review) { renderConversation(); return; }
  // Don't rebuild under the cursor while you're typing in it; catch up when you leave the field.
  if (sideFocused()) { sideDirty = true; return; }
  sideDirty = false;
  const s = E.side;
  const keepScroll = s.scrollTop;
  s.innerHTML = '';
  E.jobLine = null;
  if (S.running && S.job?.quick) {
    // Your notes, being done: one line of what it's doing right now, no phases.
    const j = h('section', 'ev-sec job quick');
    const head = h('div', 'ev-job-head');
    head.append(h('i', 'ev-spin'), h('h4', '', shorts.looking() ? 'Looking for moments' : 'Working on your notes'));
    E.jobLine = h('p', 'ev-job-line', lastActivity() || S.job?.message || '');
    j.append(head, E.jobLine, button('ev-btn ghost sm', 'Stop', () => desk.edit.cancel(projectId), { ic: 'x' }));
    s.append(j);
  } else if (S.running) {
    const j = h('section', 'ev-sec job');
    j.append(h('h4', '', S.job?.revision ? 'Revising…' : 'Editing…'), h('p', 'ev-job-line', S.job?.message || ''), phaseList(S.job));
    j.append(button('ev-btn ghost sm', 'Stop', () => desk.edit.cancel(projectId), { ic: 'x' }));
    s.append(j);
  } else if (S.job?.quick && S.job?.state === 'done' && S.job?.summary && !quickSeen.has(S.job.id)) {
    const j = h('section', 'ev-sec job done');
    const head = h('div', 'ev-job-head');
    head.append(h('h4', '', 'Done'), button('ev-icon sm', '', () => { quickSeen.add(S.job.id); renderSide(); }, { ic: 'x', title: 'Dismiss' }));
    j.append(head, h('p', 'ev-job-line', S.job.summary));
    s.append(j);
  } else if (!S.running && S.job && !S.job.ready && (S.job.state === 'cancelled' || S.job.state === 'failed' || S.job.state === 'running') && resumableSession()) {
    const res = resumableSession();
    const name = AGENT_NAMES[res.provider] || res.provider;
    const j = h('section', 'ev-sec job');
    j.append(
      h('h4', '', S.job.state === 'cancelled' ? 'Stopped' : 'Didn’t finish'),
      h('p', 'ev-job-line', S.job.state === 'running' ? 'The last edit was interrupted.' : (S.job.message || 'The edit stopped.')),
    );
    const resumeBtn = button('ev-btn sm primary', 'Resume', () => resumeJob(resumeBtn), {
      ic: 'play',
      disabled: !res.installed || S.busyElsewhere,
      title: res.installed ? `Continue the stopped ${name} session from where it left off` : `Install ${res.exe} to resume this session`,
    });
    j.append(resumeNoteInput(() => { if (!resumeBtn.disabled) resumeJob(resumeBtn); }, true), resumeBtn);
    s.append(j);
  } else if (S.job?.state === 'failed' && S.job?.message) {
    const j = h('section', 'ev-sec'); j.append(h('p', 'ev-warn', S.job.message)); s.append(j);
  }
  const styleCard = edit ? styleDeviationCard(HS.inspectHouseStyle(edit), false) : null;
  if (styleCard) s.append(styleCard);
  const it = findSel();
  if (it) s.append(sel.type === 'caption' ? caps.inspector(it) : inspector(it));
  else s.append(caps.tabs(), caps.tab === 'captions' ? caps.panel() : libraryPanel());
  s.scrollTop = keepScroll;
}

// The library: templates to make your own titles and text, and the files in the project folder.
const LIB = [
  { tpl: 'text', name: 'Text', sample: 'Your <em>text</em>', blurb: 'Words anywhere on the picture' },
  { tpl: 'title', name: 'Title', sample: 'how much it <em>costs</em>', blurb: 'A line low on the left' },
  { tpl: 'lower-third', name: 'Lower third', sample: '<i class="dot"></i>Your name', blurb: 'A name or a tool on a pill' },
  { tpl: 'callout', name: 'Callout', sample: '<b>70</b> views', blurb: 'A number that pops' },
  { tpl: 'number', name: 'Big number', sample: '<b>9</b> €/mo', blurb: 'Full screen, counts up', full: true },
  { tpl: 'chapter', name: 'Chapter', sample: '<small>01</small> how it <em>started</em>', blurb: 'Full screen section card', full: true },
];
let library = null; // { busy, items: [...assets], error }
function loadLibrary() {
  if (library || !S?.toolkit?.ok) return;
  const request = library = { busy: true, items: [] };
  desk.edit.run(projectId, ['assets', '--json', 'compact', '--no-sheets'], 'assets:'+projectId).then((r) => {
    if (library !== request) return;
    try { library = { items: r.ok ? JSON.parse(r.out.trim().split('\n').pop()) : [], error: r.ok ? null : r.error }; }
    catch (e) { library = { items: [], error: String(e) }; }
    if (!sel && visible) renderSide();
  }).catch(e => {
    if (library !== request) return;
    library={items:[],error:String(e)};
    if (!sel && visible) renderSide();
  });
}
window.addEventListener?.('focus', () => {
  if (visible && !library?.busy && current==='editor') {
    library=null; SU.reload();
    if (current==='editor' && !sel) renderSide();
  }
});
function libraryPanel() {
  const wrap = h('div', 'ev-lib');
  const sec = h('section', 'ev-sec');
  sec.append(h('h4', '', 'Titles & text'));
  const grid = h('div', 'ev-lib-grid');
  for (const it of LIB) {
    const card = h('button', `ev-lib-card${it.full ? ' full' : ''}`);
    const pv = h('div', 'ev-lib-pv'); pv.innerHTML = `<span>${it.sample}</span>`;
    card.append(pv, h('b', '', it.name), h('span', '', it.blurb));
    card.title = `${it.blurb}. Click to add at the playhead, or drag it onto the picture or the timeline.`;
    card.disabled = locked();
    libPress(card, { kind: 'tpl', tpl: it.tpl, full: !!it.full, name: it.name }, () => addElement(it.tpl));
    grid.append(card);
  }
  sec.append(grid);
  // The templates are drawn for a wide frame: a short would cut their sides off.
  if (!isVertical(edit)) wrap.append(sec);
  wrap.append(SU.libraryPanel());
  const files = h('section', 'ev-sec');
  files.append(h('h4', '', 'Your files'));
  loadLibrary();
  if (!library || library.busy) files.append(h('p', 'ev-hint', 'Looking in the project folder…'));
  else {
    const items = (library.items || []).filter((a) => (isVertical(edit) ? ['screen', 'footage'] : ['image', 'screen', 'footage']).includes(a.type));
    if (!items.length) files.append(h('p', 'ev-hint', 'Put logos, screenshots, photos and screen recordings in the project folder and they show up here.'));
    if (items.length) files.append(button('ev-btn sm', 'Include project media', () => {
      addNote('Across the whole edit, run cdedit assets with sync and inspect the project B-roll and screen recordings. Place each relevant file on the matching spoken passage, preserving all cuts. Report unused files and why.', T);
      toast('Added a revision note. Send it when ready.');
    }));
    const list = h('div', 'ev-files');
    for (const a of items) {
      const row = h('button', 'ev-file');
      const th = h('div', 'ev-file-th');
      if (a.type === 'image') { const im = h('img'); im.src = media(a.file); im.loading = 'lazy'; th.append(im); }
      else { const v = h('video'); v.muted = true; v.preload = 'none'; row.addEventListener('pointerenter', () => { v.src = `${media(a.file)}#t=${Math.min(2, (a.duration || 4) / 2)}`; v.preload='metadata'; },{once:true}); th.append(v); }
      const meta = h('div', 'ev-file-meta');
      meta.append(h('b', '', a.rel.split('/').pop()));
      meta.append(h('span', '', a.type === 'image' ? `Image${a.width ? ` · ${a.width}×${a.height}` : ''}` : `${a.type === 'screen' ? 'Screen recording' : 'Video'} · ${tc(a.duration || 0, false)}${a.sync ? ' · in sync with you' : ''}`));
      row.append(th, meta);
      row.disabled = locked();
      row.title = a.type === 'image' ? 'Click to put it on the picture at the playhead, or drag it onto the picture or the timeline' : a.sync ? 'Recorded with your A-roll: added in sync with what you say, you in a circle. Click, or drag it onto the timeline' : 'Click to add it at the playhead (full screen), or drag it onto the timeline';
      const name = a.rel.split('/').pop();
      const item = a.type === 'image' ? { kind: 'img', file: a.file, name } : { kind: 'media', a, name };
      libPress(row, item, () => libAdd(item, { at: T }));
      list.append(row);
    }
    files.append(list);
    if (library.error) files.append(h('p', 'ev-warn', library.error.split('\n').pop()));
  }
  const tools = h('div', 'ev-row');
  tools.append(button('ev-btn ghost sm', 'Look again', () => { library = null; renderSide(); }, { title: 'Re-read the project folder' }));
  files.append(tools);
  wrap.append(files);
  return wrap;
}
const freshId = (prefix) => `${prefix}${Date.now().toString(36).slice(-6)}`;
/** Makes a new element from a template at output time `at` (default: the playhead) and selects it. */
async function addElement(tpl, { props, at = T, label, transform, from } = {}) {
  if (locked() || !tpl) return;
  const id = freshId('u');
  const fromId = from?.scene?.match(/graphics\/([^/]+)\//)?.[1];
  // A new scene folder: from the template, or a copy of the element's (its own renders).
  const args = from ? ['graphic', 'copy', fromId, id, '--json', 'compact'] : ['graphic', 'new', id, '--template', tpl, '--json', 'compact'];
  if (props && !from) args.push('--props',JSON.stringify(props));
  const pid = projectId;
  const r = await desk.edit.run(pid, args, `n:${id}`);
  if (projectId !== pid || !edit || !visible || locked()) return; // made in the project you left; it isn't placed in this one
  if (!r.ok) { toast((r.error || '').split('\n').pop() || 'Couldn’t make it', 'error'); return; }
  let cfg = {};
  try { cfg = JSON.parse(r.out.trim().split('\n').pop()); } catch {}
  if (from) cfg = { ...cfg, kind: from.kind, layer: from.layer, duration: from.dur };
  if (lay.duration - at < cfg.duration - .02) {
    toast('Move the playhead earlier to leave enough room for the graphic.', 'error');
    return;
  }
  const s = TL.outToSrc(lay, clamp(at, 0, lay.duration - 0.5));
  const o = {
    id, kind: cfg.kind || 'graphic', layer: cfg.layer || 'over', scene: `Edit/graphics/${id}/scene.${cfg.html ? 'html':'mjs'}`, at: { src: s.src, t: s.t },
    dur: Math.min(cfg.duration || 3, lay.duration - clamp(at, 0, lay.duration - 0.5)), label: label || from?.label || LIB.find((x) => x.tpl === tpl)?.name || cfg.label || tpl, user: true,
  };
  if (from) for (const k of ['props', 'transform', 'anim']) if (from[k]) o[k] = JSON.parse(JSON.stringify(from[k]));
  if (props && from) o.props = { ...(o.props || {}), ...props };
  if (transform) o.transform = transform;
  if (change((d) => { (d.overlays ||= []).push(o); if (from) copyAttached(d, from.id, id); d.rev = (d.rev || 0) + 1; })) {
    pause();
    // Into it, past its entrance, so you see what you added.
    const start = TL.srcToOut(lay, o.at).t;
    seek(start + Math.min(0.9, o.dur * 0.4));
    select({ type: 'overlay', id });
    if (!from && (tpl === 'text' || tpl === 'title' || tpl === 'lower-third')) setTimeout(() => focusField('text'), 60);
    return id;
  }
}
// ---------- dragging from the library onto the picture or the timeline ----------
// Pointer events, not HTML drag and drop (the web view's drag and drop is the app window's, for files from
// Finder): press, move a few px and a ghost follows you; let go over the picture or the timeline to add it there.
/** Adds a library item at output time `at`; resolves to the new overlay's id. */
function libAdd(item, { at = T } = {}) {
  if (item.kind === 'tpl') return addElement(item.tpl, { at });
  if (item.kind === 'sound') return SU.add(item.item, { at });
  if (item.kind === 'img') return addElement('image', { props: { image: item.file }, label: item.name, at });
  return addMedia(item.a, at);
}
/** Where a library drag over (x, y) would land: { where: 'stage', p } (logical px), { where: 'timeline', t } or null. */
function dropTarget(x, y) {
  const inside = (el) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom ? r : null; };
  let r = inside(E.stage);
  if (r) { const k = 1920 / r.width; return { where: 'stage', p: { x: (x - r.left) * k, y: (y - r.top) * k } }; }
  r = inside(E.scroll);
  if (r) return { where: 'timeline', t: clamp((x - r.left + E.scroll.scrollLeft) / curPps(), 0, Math.max(0, lay.duration - 0.5)), on: document.elementFromPoint(x, y)?.closest?.('.tl-block.ovl')?.dataset.id };
  return null;
}
function libPress(el, item, onClick) {
  el.addEventListener('click', (e) => { if (el._dragged) { el._dragged = false; e.preventDefault(); return; } onClick(); });
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || el.disabled || locked() || !lay) return;
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null;
    const end = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel); removeEventListener('blur', cancel);
      document.body.classList.remove('ev-dragging');
      E.stage.classList.remove('drop'); E.tl.classList.remove('drop');
      showSnap(null);
      ghost?.remove();
    };
    const move = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
        ghost = h('div', 'ev-lib-ghost');
        const th = el.querySelector('img, .ev-lib-pv');
        if (th) ghost.append(th.cloneNode(true));
        ghost.append(h('span', '', item.name));
        document.body.append(ghost);
        document.body.classList.add('ev-dragging');
        el._dragged = true;
      }
      ev.preventDefault();
      ghost.style.transform = `translate(${ev.clientX + 10}px, ${ev.clientY + 10}px)`;
      const tg = dropTarget(ev.clientX, ev.clientY);
      ghost.classList.toggle('no', !tg);
      E.stage.classList.toggle('drop', tg?.where === 'stage');
      E.tl.classList.toggle('drop', tg?.where === 'timeline');
      showSnap(tg?.where === 'timeline' ? tg.t : null);
    };
    const up = (ev) => {
      const dragged = !!ghost;
      end();
      if (!dragged) return;
      setTimeout(() => { el._dragged = false; }, 0); // the click that follows a drag isn't a click
      const tg = dropTarget(ev.clientX, ev.clientY);
      if (tg) libDrop(item, tg);
    };
    const cancel = () => { end(); el._dragged = false; };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', cancel); addEventListener('blur', cancel);
  });
}
/**
 * A library item let go over the picture (at the playhead, its middle where you let go) or the timeline (from
 * that moment; a recording made with you goes where it was recorded, nearest to it).
 */
async function libDrop(item, tg) {
  if (item.kind === 'sound') { SU.add(item.item, tg.where === 'timeline' ? { at: tg.t, on: tg.on } : {}); return; }
  if (tg.where === 'timeline') { libAdd(item, { at: tg.t }); return; }
  const id = await libAdd(item, { at: T });
  if (!id || item.kind === 'media' || item.full) return;
  const p = tg.p;
  // Once it's drawn, move it so its middle lands where it was dropped.
  const place = (tries) => {
    const o = ovs.find((x) => x.id === id);
    const r = o && elemRect(o);
    if (!r) { if (tries > 0) setTimeout(() => place(tries - 1), 120); return; }
    editOverlay(id, (q) => { const tr = { x: 0, y: 0, scale: 1, ...(q.transform || {}) }; q.transform = { ...tr, x: Math.round(tr.x + p.x - (r.x + r.w / 2)), y: Math.round(tr.y + p.y - (r.y + r.h / 2)) }; }, { merge: `add:${id}` });
  };
  place(25);
}
/**
 * The free stretch of a layer (nothing else on it, at least 1.5 s) within `ranges` of the output, nearest to
 * `prefer`: { start, dur } with dur up to `want`, or null.
 */
function freeSpot(ranges, layer, prefer, want) {
  const busy = ovs.filter((o) => o.layer === layer).map((o) => [o.start, o.end]).sort((a, b) => a[0] - b[0]);
  const gaps = [];
  for (const r of ranges) {
    let s = r.start;
    for (const [a, b] of busy) {
      if (b <= s || a >= r.end) continue;
      if (a - s >= 1.5) gaps.push([s, a]);
      s = Math.max(s, b);
    }
    if (r.end - s >= 1.5) gaps.push([s, r.end]);
  }
  if (!gaps.length) return null;
  const dist = (g) => (prefer >= g[0] && prefer < g[1] ? 0 : Math.min(Math.abs(prefer - g[0]), Math.abs(prefer - g[1])));
  gaps.sort((a, b) => dist(a) - dist(b));
  const g = gaps[0];
  const start = prefer >= g[0] && prefer <= g[1] - 1.5 ? prefer : g[0];
  return { start: r3(start), dur: r3(Math.min(want, g[1] - start)) };
}
/**
 * A screen recording or video from the folder, full screen at the playhead, or the nearest free room on the
 * B-roll track. One recorded with your A-roll goes where it was recorded, in sync, with you in a circle.
 */
function addMedia(a, prefer = T) {
  if (locked()) return null;
  const id = freshId(a.type === 'screen' ? 'r' : 'b');
  const name = a.rel.split('/').pop();
  const o = { id, kind: a.type === 'screen' ? 'screen' : 'broll', layer: 'full', file: a.rel, label: name.replace(/\.[^.]+$/, ''), user: true };
  let spot;
  if (a.sync) {
    o.sync = { src: a.sync.src, start: a.sync.start, duration: a.duration };
    if (!isVertical(edit)) o.style = 'pip'; // a short has no room for the circle
    const ps = TL.syncPieces({ start: 0, end: lay.duration, sync: o.sync }, lay);
    if (!ps.length) { toast('The part of the video this was recorded with was cut.', 'error'); return; }
    spot = freeSpot(ps, 'full', prefer, 8);
    if (!spot) { toast('Where this was recorded, the B-roll track is already full (it may be on there already).', 'error'); return; }
  } else {
    spot = freeSpot([{ start: 0, end: lay.duration }], 'full', prefer, Math.min(5, a.duration || 5));
    if (!spot) { toast('No free room on the B-roll track.', 'error'); return; }
  }
  o.at = TL.outToSrc(lay, spot.start);
  o.dur = spot.dur;
  if (change((d) => { (d.overlays ||= []).push(o); d.rev = (d.rev || 0) + 1; })) {
    select({ type: 'overlay', id });
    if (Math.abs(spot.start - prefer) > 0.5) toast(`Added at ${tc(spot.start, false)}${a.sync ? ', where it was recorded' : ', the nearest free spot'}.`);
    seek(spot.start + 0.5);
    return id;
  }
  return null;
}

const ANIM_NAME = { default: 'Built in', none: 'Cut', fade: 'Fade', rise: 'Rise', pop: 'Pop', slide: 'Slide', wipe: 'Wipe' };
function inspector(it) {
  const sec = h('section', 'ev-sec insp');
  const top = h('div', 'ev-insp-top');
  top.append(button('ev-back', 'Library', () => select(null), { title: 'Back to the library (Esc)' }));
  if (sel.type === 'clip') {
    // Like an editor's clip inspector: how it looks (zoom) and how loud it is. Trimming is on the timeline.
    top.append(h('span', 'ev-badge clip', 'A-roll clip'));
    sec.append(top);
    if (it.text) sec.append(h('p', 'ev-said', `“${it.text.length > 120 ? `${it.text.slice(0, 120)}…` : it.text}”`));
    const editClip = (fn, key) => change((x) => { const c = x.clips.find((q) => q.id === it.id); if (!c) return false; fn(c); x.rev = (x.rev || 0) + 1; }, { merge: `${key}:${it.id}`, side: false });
    const pic = h('div', 'ev-group');
    pic.append(h('h5', '', 'Picture'));
    pic.append(field('Zoom', ...slider(100, 150, 1, Math.round((it.zoom || 1) * 100), (v) => `${v}%`,
      (v) => editClip((c) => { if (v <= 100) delete c.zoom; else c.zoom = v / 100; }, 'czoom'))));
    pic.append(h('p', 'ev-hint', 'Pushes in toward your face for the whole clip.'));
    if (isVertical(edit)) pic.append(...shorts.framing(it));
    sec.append(pic);
    const snd = h('div', 'ev-group');
    snd.append(h('h5', '', 'Sound'));
    const db = (v) => (v === 0 ? '0 dB' : `${v > 0 ? '+' : '−'}${Math.abs(v)} dB`);
    snd.append(field('Volume', ...slider(-24, 12, 1, Math.round(it.gain || 0), db,
      (v) => editClip((c) => { if (v === 0) delete c.gain; else c.gain = v; }, 'cgain'))));
    sec.append(snd);
    const row = h('div', 'ev-row');
    row.append(button('ev-btn ghost sm', 'Play', () => { seek(it.start); play(); }, { ic: 'play' }),
      button('ev-btn ghost sm', 'Reset', () => change((x) => { const c = x.clips.find((q) => q.id === it.id); if (!c || (c.zoom == null && c.gain == null)) return false; delete c.zoom; delete c.gain; x.rev = (x.rev || 0) + 1; }), { disabled: locked() || (it.zoom == null && it.gain == null), title: 'No zoom, normal volume' }),
      button('ev-btn danger sm', 'Delete', removeSel, { ic: 'trash', disabled: locked(), title: 'Remove this clip and close the gap (Backspace)' }));
    sec.append(row);
    sec.append(h('p', 'ev-hint', 'Drag its edges on the timeline to trim it. ⌘B cuts at the playhead.'));
    return sec;
  }
  if (sel.type === 'sound') return SU.inspector(it, sec, top);
  const isZoom = sel.type === 'zoom';
  top.append(h('span', `ev-badge k-${isZoom ? 'zoom' : it.kind}`, isZoom ? 'Zoom' : it.user && it.scene ? 'Your element' : KIND_NAME[it.kind] || it.kind));
  if (!isZoom && (rendering.has(it.id) || TL.needsRender(it, brandKey))) top.append(h('span', 'ev-badge busy', rendering.has(it.id) ? 'Rendering…' : 'Changed'));
  sec.append(top, h('h3', 'ev-title', isZoom ? `${it.style === 'punch' ? 'Punch-in' : 'Push-in'}` : it.label || it.id));
  if (!isZoom && it.anchorCut) sec.append(h('p', 'ev-warn', 'The moment this was placed on was cut, so it moved to the next kept moment.'));
  if (!isZoom && it.scene) sec.append(...elementControls(it));
  if (!isZoom && it.layer === 'full' && !it.scene && it.kind !== 'image' && !isVertical(edit)) {
    const seg = h('div', 'ev-seg');
    for (const [k, name, tip] of [['full', 'Full screen', 'Only the recording'], ['pip', 'A-roll on top', 'The recording, with your A-roll camera overlaid on top']]) {
      seg.append(button((it.style || 'full') === k ? 'on' : '', name, () => editOverlay(it.id, (o) => { if (k === 'full') { delete o.style; delete o.pipPos; delete o.pipShape; delete o.pipSize; } else o.style = k; }), { title: tip }));
    }
    sec.append(field('Show', seg));
    if (it.style === 'pip') {
      const shSeg = h('div', 'ev-seg');
      for (const [k, name] of [['circle', 'Circle'], ['rounded', 'Card']]) {
        shSeg.append(button((it.pipShape || 'circle') === k ? 'on' : '', name, () => editOverlay(it.id, (o) => { if (k === 'circle') delete o.pipShape; else o.pipShape = k; })));
      }
      sec.append(field('Shape', shSeg));
      const posSeg = h('div', 'ev-seg');
      for (const [k, name] of [['bottom-left', 'BL'], ['bottom-right', 'BR'], ['top-left', 'TL'], ['top-right', 'TR']]) {
        posSeg.append(button((it.pipPos || 'bottom-right') === k ? 'on' : '', name, () => editOverlay(it.id, (o) => { if (k === 'bottom-right') delete o.pipPos; else o.pipPos = k; }), { title: k.replace('-', ' ') }));
      }
      sec.append(field('Corner', posSeg));
      sec.append(field('Size', ...slider(16, 42, 1, Math.round((it.pipSize || TL.PIP.d) * 100), (v) => `${v}%`,
        (v) => editOverlay(it.id, (o) => { const s = Math.round(v) / 100; if (Math.abs(s - TL.PIP.d) < 0.005) delete o.pipSize; else o.pipSize = s; }, { merge: `pipsize:${it.id}`, side: false }))));
    }
    if (!it.sync) {
      const spSeg = h('div', 'ev-seg');
      const curSp = TL.overlaySpeed(it);
      for (const [sp, label] of [[0.5, '0.5×'], [0.75, '0.75×'], [1, '1×'], [1.5, '1.5×'], [2, '2×']]) {
        spSeg.append(button(Math.abs(curSp - sp) < 0.01 ? 'on' : '', label, () => editOverlay(it.id, (o) => {
          if (sp === 1) delete o.speed; else o.speed = sp;
          const cap = mediaDuration(it);
          if (cap != null && (o.trim || 0) + o.dur * sp > cap) {
            o.dur = r3(Math.max(0.3, (cap - (o.trim || 0)) / sp));
          }
        }), { title: sp === 0.5 ? 'Half speed (60 fps → 30 fps slow-mo)' : `${sp}× playback speed` }));
      }
      sec.append(field('Speed', spSeg));
    }
  }
  if (!isZoom && it.sync) sec.append(h('p', 'ev-hint', 'Recorded with your A-roll, so it stays in sync through every cut. Move or resize it to show a different part.'));
  if (isZoom) {
    const seg = h('div', 'ev-seg');
    for (const [k, name] of [['push', 'Push'], ['punch', 'Punch']]) {
      seg.append(button(`${(it.style || 'push') === k ? 'on' : ''}`, name, () => change((x) => { const z = x.zooms.find((q) => q.id === it.id); z.style = k; x.rev++; })));
    }
    sec.append(field('Style', seg));
    sec.append(field('Amount', stepper(it.to || 1.12, (v) => `${Math.round((v - 1) * 100)}%`, (d) => change((x) => { const z = x.zooms.find((q) => q.id === it.id); z.to = r3(clamp((z.to || 1.12) + d * 0.02, 1.02, 1.5)); x.rev++; }, { merge: `amt:${it.id}` }))));
  }
  if (it.note) sec.append(h('p', 'ev-notes small', it.note));
  const row = h('div', 'ev-row');
  row.append(button('ev-btn ghost sm', 'Play it', () => { seek(Math.max(0, it.start - 1)); play(); }, { ic: 'play' }));
  if (!isZoom) row.append(button('ev-btn ghost sm', 'Duplicate', duplicateSel, { disabled: locked(), title: 'A copy right after it' }));
  row.append(button('ev-btn danger sm', 'Remove', removeSel, { ic: 'trash', disabled: locked() }));
  sec.append(row);
  sec.append(h('p', 'ev-hint', 'Drag it on the timeline to move it, its edges to make it longer or shorter.'));
  return sec;
}
/** A range slider with its value beside it; `onInput(value)` on every move. Returns [slider, value label]. */
function slider(min, max, step, value, fmt, onInput, neutral = min <= 0 && max >= 0 ? 0 : min) { // neutral: double-click goes back to it
  const sl = h('input', 'ev-range'); sl.type = 'range'; sl.min = String(min); sl.max = String(max); sl.step = String(step); sl.value = String(value);
  sl.disabled = locked();
  const val = h('b', 'ev-val', fmt(value));
  sl.addEventListener('input', () => { const v = Number(sl.value); val.textContent = fmt(v); onInput(v); });
  sl.addEventListener('change', () => renderSide());
  sl.addEventListener('dblclick', () => { sl.value = String(neutral); val.textContent = fmt(neutral); onInput(neutral); renderSide(); });
  sl.title = 'Double-click to reset';
  return [sl, val];
}
/** The controls of a scene element: its text and style (the scene's fields), size and place, animation. */
function elementControls(it) {
  const out = [];
  if (it.scene?.endsWith('.html')) return [h('p','ev-hint', TL.needsRender(it, brandKey) ? 'Preparing animation…' : 'Rendered motion graphic')];
  const st = assetStamp(it);
  const sc = Host.ready() ? Host.scene(it, S.folder, media, () => renderSide(), st) : null;
  if (!sc) {
    out.push(h('p', 'ev-hint', Host.error() ? 'Live editing isn’t available (the brand kit or toolkit wasn’t found).' : Host.sceneError(it, st) ? 'This graphic can’t be edited here.' : 'Loading…'));
    return out;
  }
  const props = Host.propsOf(it, sc);
  if (Host.setupError(it, st)) out.push(h('p', 'ev-warn', `Can’t draw it: ${String(Host.setupError(it, st).message || Host.setupError(it, st)).replace(/^Error: /, '')}`));
  const fields = sc.fields || guessFields(props);
  if (fields.length) {
    const g = h('div', 'ev-group');
    g.append(h('h5', '', 'Content & style'));
    for (const f of fields) g.append(propControl(it, f, props[f.key]));
    out.push(g);
  }
  if (it.layer === 'over') {
    const g = h('div', 'ev-group');
    g.append(h('h5', '', 'Size & place'));
    const tr = { x: 0, y: 0, scale: 1, ...(it.transform || {}) };
    const sl = h('input', 'ev-range'); sl.type = 'range'; sl.min = '10'; sl.max = '400'; sl.step = '1'; sl.value = String(Math.round(tr.scale * 100));
    const val = h('b', 'ev-val', `${Math.round(tr.scale * 100)}%`);
    const scaled = (s) => {
      // About the element's middle, so it grows in place.
      const r = elemRect(it);
      const t0 = { ...tr };
      if (!r) return { ...t0, scale: s };
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2, k = s / t0.scale;
      return { x: Math.round(cx - (cx - t0.x) * k), y: Math.round(cy - (cy - t0.y) * k), scale: Math.round(s * 1000) / 1000 };
    };
    sl.addEventListener('input', () => { val.textContent = `${sl.value}%`; editOverlay(it.id, (o) => { o.transform = scaled(Number(sl.value) / 100); }, { merge: `size:${it.id}`, side: false }); });
    sl.addEventListener('change', () => renderSide());
    g.append(field('Size', sl, val));
    const row = h('div', 'ev-row tight');
    row.append(button('ev-btn ghost sm', 'Center', () => editOverlay(it.id, (o) => {
      const r = elemRect(it); if (!r) return false;
      o.transform = { ...tr, x: Math.round(tr.x + 960 - (r.x + r.w / 2)), y: Math.round(tr.y + 540 - (r.y + r.h / 2)) };
    }), { title: 'In the middle of the picture' }));
    row.append(button('ev-btn ghost sm', 'Reset', () => editOverlay(it.id, (o) => { delete o.transform; }), { title: 'Where and how big the template puts it', disabled: !it.transform }));
    g.append(row);
    g.append(h('p', 'ev-hint', 'Drag it on the picture to move it, drag a corner to resize. ⌥ while dragging: no snapping to the middle.'));
    out.push(g);
  }
  const g = h('div', 'ev-group');
  g.append(h('h5', '', 'Animation'));
  const an = { in: 'default', out: 'default', inDur: 0.5, outDur: 0.4, ...(it.anim || {}) };
  for (const [k, label, dk] of [['in', 'In', 'inDur'], ['out', 'Out', 'outDur']]) {
    const s = h('select', 'ev-select');
    for (const a of Host.ANIMS()) { const op = h('option', '', ANIM_NAME[a] || a); op.value = a; if (an[k] === a) op.selected = true; s.append(op); }
    s.addEventListener('change', () => editOverlay(it.id, (o) => { o.anim = { ...an, ...(o.anim || {}), [k]: s.value }; cleanAnim(o); }));
    const d = h('input', 'ev-num'); d.type = 'number'; d.min = '0.1'; d.max = '3'; d.step = '0.1'; d.value = String(an[dk]); d.title = 'Seconds';
    d.disabled = an[k] === 'default' || an[k] === 'none';
    d.addEventListener('change', () => editOverlay(it.id, (o) => { o.anim = { ...an, ...(o.anim || {}), [dk]: clamp(Number(d.value) || 0.5, 0.1, 3) }; cleanAnim(o); }));
    g.append(field(label, s, d, h('span', 'ev-unit', 's')));
  }
  const pv = h('div', 'ev-row tight');
  pv.append(button('ev-btn ghost sm', 'Preview', () => { seek(Math.max(0, it.start - 0.3)); play(); }, { ic: 'play', title: 'Play it from just before it starts' }));
  g.append(pv);
  out.push(g);
  return out;
}
function cleanAnim(o) {
  const a = o.anim;
  if (!a) return;
  if ((a.in || 'default') === 'default' && (a.out || 'default') === 'default') delete o.anim;
}
/** Fields for a scene that doesn't describe its own (written by the agent): its plain text and number props. */
function guessFields(props) {
  return Object.entries(props).filter(([, v]) => typeof v === 'string' || typeof v === 'number').slice(0, 8)
    .map(([key, v]) => ({ key, type: typeof v === 'number' ? 'number' : 'text', label: key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()) }));
}
function propControl(it, f, value) {
  const set = (v, merge) => editOverlay(it.id, (o) => { o.props = { ...(o.props || {}), [f.key]: v }; }, { merge: merge ? `p:${it.id}:${f.key}` : undefined, side: !merge });
  let ctl;
  if (f.type === 'select') {
    ctl = h('select', 'ev-select');
    for (const [v, name] of f.options || []) { const op = h('option', '', name); op.value = String(v); if (String(value) === String(v)) op.selected = true; ctl.append(op); }
    ctl.addEventListener('change', () => { const opt = (f.options || []).find(([v]) => String(v) === ctl.value); set(opt ? opt[0] : ctl.value, false); });
  } else if (f.type === 'number') {
    ctl = h('input', 'ev-num wide'); ctl.type = 'number';
    if (f.min != null) ctl.min = String(f.min); if (f.max != null) ctl.max = String(f.max); ctl.step = String(f.step ?? 1);
    ctl.value = value ?? '';
    ctl.addEventListener('input', () => { const n = Number(ctl.value); if (ctl.value !== '' && Number.isFinite(n)) set(n, true); });
  } else if (f.type === 'bool') {
    ctl = h('input'); ctl.type = 'checkbox'; ctl.checked = !!value;
    ctl.addEventListener('change', () => set(ctl.checked, false));
  } else {
    ctl = h(f.multiline ? 'textarea' : 'input', `ev-input${f.multiline ? ' multi' : ''}`);
    if (f.multiline) ctl.rows = 2;
    ctl.value = value ?? '';
    ctl.placeholder = f.key === 'text' ? 'Type… *stars* make a word orange' : '';
    ctl.addEventListener('input', () => set(ctl.value, true));
    ctl.addEventListener('keydown', (e) => { if (e.key === 'Escape' || (e.key === 'Enter' && !f.multiline)) ctl.blur(); });
  }
  ctl.dataset.field = f.key;
  const r = h('div', `ev-field${f.type === 'text' ? ' stack' : ''}`);
  r.append(h('span', 'ev-label', f.label || f.key));
  const c = h('div', 'ev-ctl'); c.append(ctl); r.append(c);
  return r;
}

// ---------- export (a popover by the transport) ----------
function toggleExport(on) {
  const v = on ?? !E.exportPop.classList.contains('on');
  E.exportPop.classList.toggle('on', v);
  if (v) renderExport();
}
function renderExport() {
  if (!built) return;
  const busy = exportState && !exportState.done;
  const styleInfo = edit ? HS.inspectHouseStyle(edit) : null;
  const effStyle = edit ? HS.resolveStyle(edit) : HS.HOUSE_STYLE;
  const hasStyleDrift = !!(styleInfo && (!styleInfo.conforms));
  const hasStyleDev = !!(styleInfo && styleInfo.deviations.length > 0);
  E.exportBtn.classList.toggle('busy', !!busy);
  E.exportBtn.classList.toggle('style-warn', !busy && hasStyleDev);
  E.exportBtn.classList.toggle('style-drift', !busy && hasStyleDrift);
  E.exportBtn.querySelector('span:last-child').textContent = busy ? `Exporting ${Math.round((exportState.progress || 0) * 100)}%` : 'Export';
  const p = E.exportPop;
  if (!p.classList.contains('on')) { exportKey = ''; return; }
  // Progress lines arrive several times a second: the bar and message are updated in place, the popover is only
  // rebuilt when what it offers changes (it used to be rebuilt per line, under the pointer).
  if (busy && exportLive) {
    exportLive.fill.style.width = `${Math.round((exportState.progress || 0) * 100)}%`;
    const msg = exportState.message || 'Exporting…';
    if (exportLive.line.textContent !== msg) exportLive.line.textContent = msg;
  }
  const key = JSON.stringify([!!busy, codec, edit.brand || null, brandList?.map((b) => b.id + b.name), edit.captions || null, edit.width, edit.height, lay.duration, fps(), effStyle, styleInfo, locked(), rendersPending(), exportState?.error, exportState?.file, (S.exports || []).slice(0, 4)]);
  if (key === exportKey || held(p)) return;
  exportKey = key;
  exportLive = null;
  p.innerHTML = '';
  p.append(h('h4', '', 'Export'));
  const seg = h('div', 'ev-seg');
  for (const [k, name, tip] of [['hevc', 'HEVC', '10-bit HEVC, the best for YouTube (smaller, better)'], ['h264', 'H.264', 'Plays everywhere'], ['prores', 'ProRes', 'For further editing (big)']]) {
    seg.append(button(codec === k ? 'on' : '', name, () => { codec = k; store.set('editCodec', k); renderExport(); }, { title: tip }));
  }
  p.append(field('Format', seg));
  if (!brandList) loadBrandList(() => { exportKey = ''; renderExport(); });
  else if (brandList.length > 1) {
    const s = brandSelect(edit.brand || (brandList.some((b) => b.id === 'kit') ? 'kit' : 'house'), (b) => { change((e) => { if (b.id === 'kit') delete e.brand; else e.brand = b.id; }); });
    s.disabled = locked();
    p.append(field('Brand', s));
  }
  // Captions are made on the timeline; here you only see whether they'll be in the video.
  p.append(field('Captions', button('ev-link', caps.on ? `On · ${captionStyleName(edit.captions.style)}` : 'Off', () => { toggleExport(false); setReview(false); caps.openPanel(); }, { title: 'Open the Captions panel' })));
  p.append(h('p', 'ev-hint', `${edit.width}×${edit.height} · ${Math.round(fps() * 100) / 100} fps · ${tc(lay.duration, false)} · voice at ${effStyle.audio.lufs} LUFS`));
  p.append(h('p', 'ev-hint ev-style-summary', `House style v${HS.HOUSE_STYLE.version} · ${effStyle.grade.look} ${effStyle.grade.strength} · ${effStyle.audio.preset} · ${effStyle.audio.truePeak} dBTP`));
  const devBox = styleDeviationCard(styleInfo, true);
  if (devBox) p.append(devBox);
  if (busy) {
    const bar = h('div', 'ev-progress'); const fill = h('i'); fill.style.width = `${Math.round((exportState.progress || 0) * 100)}%`; bar.append(fill);
    const line = h('p', 'ev-job-line', exportState.message || 'Exporting…');
    exportLive = { fill, line };
    p.append(bar, line);
    p.append(button('ev-btn ghost sm', 'Stop', () => { exportState.cancelled = true; exportState.message = 'Stopping…'; renderExport(); desk.edit.cancelRun('export', projectId); }, { ic: 'x' }));
  } else {
    const row = h('div', 'ev-row');
    row.append(button(`ev-btn${exportState?.file ? '' : ' primary'}`, 'Export video', doExport, { ic: 'export', disabled: locked(), title: locked() ? 'The editor is working on the video' : '' }));
    row.append(button('ev-btn ghost', 'Save subtitles (.srt)', (e) => saveSubtitles(e.currentTarget), { disabled: locked(), title: 'The captions as a file, to upload with the video. Works with captions off too' }));
    p.append(row);
    if (rendersPending()) p.append(h('p', 'ev-hint', 'Some graphics are still rendering; the export waits for them.'));
    if (exportState?.error) p.append(h('p', 'ev-warn', exportState.error));
  }
  const next = h('div', 'ev-next');
  next.append(button(`ev-btn sm${exportState?.file ? ' primary' : ''}`, 'Next: publish', () => goTo('publish'), { ic: 'arrowRight' }),
    h('p', 'ev-hint', 'Titles and thumbnails to test, a description with timestamps, and the archive.'));
  p.append(next);
  const xs = (S.exports || []).slice(0, 4);
  if (xs.length) {
    const list = h('div', 'ev-exports');
    list.append(h('h5', '', 'Recent'));
    for (const x of xs) {
      const r = h('button', 'ev-export');
      r.append(h('b', '', x.name), h('span', '', `${(x.size / 1e9).toFixed(2)} GB · ${new Date(x.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`));
      if (S?.remote) {
        r.title = `Download from ${S.remote.host} to Downloads`;
        r.addEventListener('click', async () => {
          r.disabled = true;
          toast(`Downloading ${x.name}…`);
          try {
            const res = await desk.edit.downloadExport(x.path);
            if (res?.ok) toast(`Saved ${x.name} to Downloads`);
            else toast(res?.error || 'Download failed', 'error');
          } catch (e) {
            toast(e?.message || String(e), 'error');
          } finally { r.disabled = false; }
        });
      } else {
        r.title = 'Show in Finder';
        r.addEventListener('click', () => desk.edit.revealPath(x.path));
      }
      list.append(r);
    }
    p.append(list);
  }
}
let exportKey = '', exportLive = null;
/** Writes the captions as an .srt beside the exports (from another Mac: downloads it). */
async function saveSubtitles(btn) {
  const pid = projectId;
  btn.disabled = true;
  try {
    await saving;
    if (projectId !== pid) return;
    if (saveError) throw Error(`Your last change isn’t saved (${saveError}).`);
    const r = await desk.edit.run(pid, ['captions', 'srt', '--json', 'compact'], 'srt');
    if (!r.ok) throw Error(/not permitted/i.test(r.error || '') ? `${S?.remote?.host || 'The other Mac'} has an older Content Desk that can’t save subtitles. Update it there, then try again.` : (r.error || 'Couldn’t save the subtitles').trim().split('\n').pop());
    const { file } = JSON.parse(r.out.trim().split('\n').pop());
    const name = file.split('/').pop();
    if (S?.remote) {
      const d = await desk.edit.downloadExport(file);
      if (!d?.ok) throw Error(d?.error || 'Download failed');
      toast(`Saved ${name} to Downloads`);
    } else toast(`Saved ${name} in the project’s Exports folder`);
  } catch (e) { if (projectId === pid) toast(e?.message || String(e), 'error'); }
  finally { btn.disabled = false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function doExport() {
  // Everything below exports the project you pressed Export in. Moving to another video meanwhile doesn't stop it.
  const pid = projectId;
  if (!pid || (exportState && !exportState.done)) return;
  pause();
  const st = { message: 'Saving', progress: 0, folder: S?.folder, remote: !!S?.remote };
  const mine = () => projectId === pid && exportState === st;
  const stop = (error) => { setExport(pid, error ? { done: true, error } : null); if (projectId === pid) renderExport(); };
  setExport(pid, st);
  renderExport();
  await saving;
  // Graphics you changed render first (they're drawn live here, the export needs the files).
  if (mine() && rendersPending()) {
    failedRenders.clear(); // an explicit export retries each failed scene once
    st.message = 'Finishing graphics';
    renderExport();
    const now = () => { for (const t of [...renderTimers.keys()]) { clearTimeout(renderTimers.get(t)); renderTimers.delete(t); if (!renderQueue.includes(t)) renderQueue.push(t); } };
    now(); queueRerenders(); now();
    pumpRenders();
    const t0 = Date.now();
    while (mine() && rendersPending() && !failedScene() && Date.now() - t0 < 10 * 60 * 1000 && !st.cancelled) { await sleep(400); if (!mine()) break; if (!pumping.has(pid) && renderQueue.length) pumpRenders(); if (!pumping.has(pid) && !renderQueue.length && !renderTimers.size && rendersPending()) { queueRerenders(); now(); pumpRenders(); } }
    const bad = mine() && failedScene();
    if (bad && !st.cancelled) return stop(`${bad.label || bad.id}: ${failedRenders.get(bad.id).message}`);
    if (mine()) await saving;
  }
  if (st.cancelled) return stop();
  if (mine()) {
    if (!edit) return stop();
    const errs = TL.check(edit).errors;
    if (errs.length) return stop(humanize(errs[0]));
  }
  await runExport(pid, st);
}
/** Renders a video as it is on disk, on screen or not. The toolkit makes the graphics that are out of date first. */
async function runExport(pid, st) {
  if (exportsOf.get(pid) !== st) setExport(pid, st);
  const fresh = () => { if (projectId === pid && visible) renderExport(); };
  // The export renders what's on disk: a change that didn't save would be missing from it.
  if (unsaved.has(pid)) { setExport(pid, { done: true, error: `Your last change isn’t saved (${unsaved.get(pid)}). Make it again, then export.` }); fresh(); return; }
  while (renderingOf.get(pid)?.size && !st.cancelled) await sleep(300);
  let r;
  if (st.cancelled) r = { ok: false, cancelled: true };
  else {
    st.message = 'Starting';
    fresh();
    try { r = await desk.edit.run(pid, ['render', '--progress', 'json', '--codec', codec], 'export'); }
    catch (e) { r = { ok: false, error: e?.message || String(e) }; }
  }
  const stopped = st.cancelled || r.cancelled;
  setExport(pid, r.ok ? { done: true, file: st.file } : stopped ? null : { done: true, error: (r.error || 'Export failed').split('\n').filter(Boolean).pop() });
  if (projectId !== pid || !visible) {
    // Finished while you were elsewhere: say so, and leave what you're on alone.
    const name = host.title(pid) || 'A video';
    if (r.ok) (host.toast || toast)(`${name} is exported.`);
    else if (!stopped) (host.toast || toast)(`${name} didn’t export: ${exportsOf.get(pid)?.error}`, 'error');
    return;
  }
  await refresh();
  if (r.ok) {
    if (S?.remote) {
      toast(`Exported on ${S.remote.host}. Click it in Recent to download to this Mac.`);
    } else {
      toast('Exported. It’s in the project’s Exports folder.');
      if (st.file) desk.edit.revealPath(st.file);
    }
  }
  renderExport();
}

// ---------- keyboard: the DaVinci Resolve shortcuts you cut with ----------
const KEYS = [
  ['Playback', [['Space', 'Play / pause'], ['J  K  L', 'Shuttle back / stop / forward (press again: faster)'], ['K + J / L', 'One frame back / forward'], ['← / →', 'One frame'], ['⇧← / ⇧→', 'One second'], ['↑ / ↓', 'Previous / next edit'], ['Home / End', 'Start / end']]],
  ['Marking', [['I / O', 'Mark in / out'], ['X', 'Mark the clip under the playhead'], ['⌥I  ⌥O  ⌥X', 'Clear in / out / both']]],
  ['Cutting', [['⌘B  or  ⌘\\', 'Cut the clip at the playhead'], ['B / A', 'Blade tool / select tool'], ['Backspace / Delete', 'Ripple delete: the marked range, or what’s selected'], ['⇧[ / ⇧]', 'Trim the start / end to the playhead (ripple)'], ['⌘⇧[ / ⌘⇧]', 'Same (Resolve’s ripple trim)'], [', / .', 'Nudge the selected element a frame (⇧: 5)']]],
  ['Captions', [['C', 'Edit the caption at the playhead, or add one'], ['Return', 'Edit the selected one (Tab: the next)'], ['⇧C', 'Split at the playhead'], ['⌥C', 'Merge with the next']]],
  ['Timeline', [['N', 'Snapping on / off'], ['⌘= / ⌘−', 'Zoom in / out'], ['⇧Z', 'Fit the whole video'], ['⌘Z / ⇧⌘Z', 'Undo / redo'], ['Esc', 'Deselect, then clear marks'], ['?', 'This list']]],
];
function toggleKeys(on) {
  const v = on ?? !E.keys.classList.contains('on');
  E.keys.classList.toggle('on', v);
  if (!v || E.keys.firstChild) return;
  const card = h('div', 'ev-keys-card');
  card.append(h('h3', '', 'Keyboard shortcuts'), h('p', 'ev-hint', 'The DaVinci Resolve ones, for cutting without the mouse.'));
  const grid = h('div', 'ev-keys-grid');
  for (const [title, rows] of KEYS) {
    const col = h('div', '');
    col.append(h('h5', '', title));
    for (const [k, d] of rows) { const r = h('div', 'ev-key'); r.append(h('kbd', '', k), h('span', '', d)); col.append(r); }
    grid.append(col);
  }
  card.append(grid, button('ev-btn ghost sm', 'Close', () => toggleKeys(false)));
  E.keys.append(card);
}
/** Cut points to jump between (↑ / ↓): clip boundaries and where things on top start and end. */
function editPoints() {
  const pts = new Set([0, r3(lay.duration)]);
  for (const c of lay.clips) pts.add(r3(c.start));
  for (const o of review ? [...ovs, ...zms] : ovs) { pts.add(r3(o.start)); pts.add(r3(o.end)); }
  return [...pts].sort((a, b) => a - b);
}
function shuttle(dir) {
  // Like Resolve: each press goes faster in that direction (1x, 2x, 4x, 8x); the other way starts from 1x.
  const cur = playing ? rate : 0;
  const next = Math.sign(cur) === dir ? clamp(Math.abs(cur) * 2, 1, 8) * dir : dir;
  play(next);
}
function stepFrames(n) { pause(); seek(toFrame(T) + n / fps()); }
function setMark(k, t) {
  marks[k] = t == null ? null : toFrame(t);
  if (marks.in != null && marks.out != null && marks.out < marks.in) [marks.in, marks.out] = [marks.out, marks.in];
  renderTimeline();
}
function deleteMarked() {
  const a = marks.in ?? 0, b = marks.out ?? lay.duration;
  if (!(b - a >= 0.001)) return false;
  if (change((d) => (TL.removeRange(d, a, b) ? undefined : false))) { marks = { in: null, out: null }; seek(a); renderTimeline(); toast(`Removed ${(b - a).toFixed(1)} s`); }
  return true;
}
function trimToPlayhead(side) {
  if (locked()) return;
  const it = findSel();
  if (it && sel.type === 'overlay') {
    // A selected element: its start / end goes to the playhead.
    change((d) => { if (side === 'start') { if (T >= it.end - 0.3) return false; setStart(d, it, T); } else { if (T <= it.start + 0.3) return false; TL.setDuration(d, it.id, T - it.start, { maxDur: mediaDuration(it) }); } });
    return;
  }
  if (it && sel.type === 'caption') { caps.setTime(it, { [side]: T }); return; }
  if (it && sel.type === 'sound') { SU.trimTo(it, side, T); return; }
  const t = toFrame(T);
  if (change((d) => (TL.trimToPlayhead(d, t, side) ? undefined : false)) && side === 'start') {
    // The kept part now starts where the cut part started.
    const i = clipAt(t); seek(lay.clips[i]?.start ?? t);
  }
}

document.addEventListener('keyup', (e) => keysDown.delete(e.key.toLowerCase()));
window.addEventListener('blur', () => keysDown.clear());
document.addEventListener('keydown', (e) => {
  if (!visible || current !== 'editor') return;
  const t = e.target;
  if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const mod = e.metaKey || e.ctrlKey;
  const done = () => { e.preventDefault(); e.stopPropagation(); };
  if (!e.repeat) keysDown.add(key);
  if (!mod && key === 'm') { done(); E.noteIn.focus(); return; }
  if (review && (mod || ![' ','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','j','k','l'].includes(key))) return;
  if (E.keys.classList.contains('on') && (key === 'Escape' || key === '?')) { done(); toggleKeys(false); return; }
  if (key === '?' || (key === '/' && e.shiftKey)) { done(); toggleKeys(); return; }
  if (key === ' ' && !mod) { done(); toggle(); return; }
  if (mod && key === 'z') { done(); e.shiftKey ? redo() : undo(); return; }
  if (mod && (key === '=' || key === '+')) { done(); setPps(curPps() * 1.5); return; }
  if (mod && key === '-') { done(); setPps(curPps() / 1.5); return; }
  if (mod && key === '0') { done(); pps = null; renderTimeline(); return; }
  if ((mod && key === 'b') || ((e.metaKey || e.ctrlKey) && key === '\\')) { done(); if (!locked()) change((d) => (TL.splitClip(d, toFrame(T)) ? undefined : false)); return; }
  if (key === '[' || key === '{' || key === ']' || key === '}') {
    if (e.shiftKey) { done(); trimToPlayhead(key === '[' || key === '{' ? 'start' : 'end'); }
    return;
  }
  if (mod) return;
  const f = 1 / fps();
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    done();
    const dir = key === 'ArrowLeft' ? -1 : 1;
    if (!review && e.altKey && sel && sel.type !== 'clip') nudge(dir * (e.shiftKey ? 5 : 1) * f);
    else if (e.shiftKey) { pause(); seek(T + dir); }
    else stepFrames(dir);
    return;
  }
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    done();
    pause();
    const pts = editPoints();
    const next = key === 'ArrowDown' ? pts.find((p) => p > T + 0.01) : [...pts].reverse().find((p) => p < T - 0.01);
    if (next != null) seek(next);
    return;
  }
  if (key === 'Enter' && sel?.type === 'caption') { done(); caps.edit(findSel()); return; }
  if (key === 'Home') { done(); pause(); seek(0); return; }
  if (key === 'End') { done(); pause(); seek(lay.duration); return; }
  if (key === 'Backspace' || key === 'Delete') {
    done();
    if (locked()) return;
    if (marks.in != null || marks.out != null) { if (marks.in != null && marks.out != null) deleteMarked(); else toast('Mark both an in and an out (I and O) to remove a range', 'error'); return; }
    if (sel) removeSel();
    return;
  }
  if (key === 'Escape') { done(); if (sel) select(null); else if (marks.in != null || marks.out != null) { marks = { in: null, out: null }; renderTimeline(); } else if (mode !== 'select') setMode('select'); return; }
  if (key === 'l') { done(); if (keysDown.has('k')) stepFrames(1); else shuttle(1); return; }
  if (key === 'j') { done(); if (keysDown.has('k')) stepFrames(-1); else shuttle(-1); return; }
  if (key === 'k') { done(); pause(); return; }
  if (key === 'i') { done(); setMark('in', e.altKey ? null : T); return; }
  if (key === 'o') { done(); setMark('out', e.altKey ? null : T); return; }
  if (key === 'x') {
    done();
    if (e.altKey) { marks = { in: null, out: null }; renderTimeline(); return; }
    const c = lay.clips[clipAt(T)];
    if (c) { marks = { in: c.start, out: c.end }; renderTimeline(); }
    return;
  }
  if (key === 'b') { done(); setMode('blade'); return; }
  if (key === 'a') { done(); setMode('select'); return; }
  if (key === 'n') { done(); setSnapping(!snapping); return; }
  if (caps.shortcut(e)) { done(); return; }
  if (key === 'z' && e.shiftKey) { done(); pps = null; renderTimeline(); return; }
  if (key === ',' || key === '.' || key === '<' || key === '>') { done(); const dir = key === ',' || key === '<' ? -1 : 1; nudge(dir * (e.shiftKey ? 5 : 1) * f); return; }
});

// ---------- events ----------
desk.edit.onFile((ev) => { if (visible && S && isMatchingEventSource(ev) && ev.folder === S.folder) refresh(); });
desk.edit.onJob((ev) => { if (visible && S && isMatchingEventSource(ev) && ev.folder === S.folder) refresh(); });
desk.edit.onResync?.(() => { if (visible && projectId) refresh({ reopen: true }); });
desk.remoteEdit?.onStatus(async (st) => {
  const prevKey = remoteHostKey(lastRemoteStatus);
  const nextKey = remoteHostKey(st);
  const changed = lastRemoteStatus !== null && prevKey !== nextKey;
  lastRemoteStatus = st;
  updateRemoteBadge();
  if (changed && visible && projectId) {
    const pid = projectId;
    pause();
    conflictGeneration++;
    while (pendingSaves) await saving.catch(() => {});
    releaseMedia();
    Host.reset();
    lastMediaBase = '';
    await editStep.enter(pid, { forceReset: true });
  }
});
desk.remoteEdit?.status().then((st) => { lastRemoteStatus = st; updateRemoteBadge(); }).catch(() => {});
desk.remoteEdit?.onCache?.((c) => { remoteCache = c; updateRemoteBadge(); });
desk.edit.onLog((ev) => {
  if (!S || !isMatchingEventSource(ev) || ev.folder !== S.folder) return;
  const { entry } = ev;
  (S.log ||= []).push(entry);
  if (review && visible && current === 'editor' && locked() && E.activity) E.activity.textContent = lastActivity();
  if (E.jobLine && (entry.kind === 'tool' || entry.kind === 'text')) E.jobLine.textContent = lastActivity();
  if (current === 'job' && logBox) {
    const stick = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 30;
    logBox.append(logEntry(entry));
    if (stick) logBox.scrollTop = logBox.scrollHeight;
  }
});
desk.edit.onRun((ev) => {
  if (ev.tag !== 'export') return;
  // By the folder it says it's for: the video you left keeps counting.
  const [pid, st] = [...exportsOf].find(([, x]) => !x.done && x.folder === ev.folder && Boolean(ev._remote) === !!x.remote) || [];
  if (!st) return;
  let p; try { p = JSON.parse(ev.line); } catch { return; }
  st.progress = exportPart(p, st.progress || 0);
  if (p.phase === 'done' && p.result?.file) st.file = p.result.file;
  if (p.waiting > 0) st.message = 'Waiting for another export to finish';
  else if (p.waiting === 0) st.message = 'Starting';
  else if (p.message) st.message = p.message;
  if (pid === projectId && visible && current === 'editor') renderExport();
});

desk.brand?.onChanged((ev) => {
  brandList = null; brandLoaded = null;
  if (visible && S && isMatchingEventSource(ev)) { exportKey = ''; syncBrand({ force: true }); }
});

desk.edit.onMotion?.(async ({id,tpl,props}) => {
  let message='Open this project in Edit and load its timeline first.';
  try {
    if (visible && projectId===id && current==='editor' && hasClips() && !locked()) {
      pause();
      const placed = await addElement(tpl,{props});
      message = placed ? 'Added at the playhead. Rendering in the editor.' : 'Could not add this design. Check the editor.';
    }
  } catch(e) {message=String(e)}
  await desk.edit.motionResult(id,message);
});
// ---------- where you were in each video ----------
// For as long as the app is open, every video keeps its undo history, playhead, zoom, selection and what you were
// typing. Coming back is coming back to it as you left it.
const sessions = new Map(); // project id -> what `remember` took
let entering = 0;           // the last enter or leave, so an earlier one that was still waiting gives way
function remember() {
  if (!projectId || !S) return;
  sessions.delete(projectId);
  sessions.set(projectId, {
    folder: S.folder, content: edit && contentOf(edit), undoStack, redoStack, T, pps, sel, marks, review, forceBrief, briefDraft, resumeDraft,
    scroll: built && E.scroll ? E.scroll.scrollLeft : 0, note: built && E.noteIn ? E.noteIn.value : '',
  });
  // Undo snapshots are whole timelines. The ones you haven't been back to for longest go first.
  while (sessions.size > 12) sessions.delete(sessions.keys().next().value);
}
function recall(was) {
  ({ T, pps, sel, marks, review, forceBrief, briefDraft, resumeDraft } = was);
  if (built) E.noteIn.value = was.note;
}
/** Undo only means something on the timeline it was made on: not when an agent (or you, elsewhere) changed it. */
function recallHistory(was) {
  if (!edit || S?.running || S?.folder !== was.folder) return;
  if (contentOf(edit) === was.content) { undoStack = was.undoStack; redoStack = was.redoStack; }
  if (built && !review && E.scroll) E.scroll.scrollLeft = was.scroll;
  if (built && current === 'editor') renderTransport();
}

export const editStep = {
  async prepareUpdate() {
    if (visible) pause();
    while (pendingSaves) await saving;
    if (saveError) throw Error('Save your edit before updating. ' + saveError);
    if (renderTimers.size || renderQueue.length || rendering.size) throw Error('Wait for graphics to finish rendering.');
  },
  async openGallery() {
    if (!projectId) return;
    pause();
    try { await desk.edit.gallery(projectId); } catch(e){toast(String(e),'error')}
  },
  /** `h`: { toast, title(id), go(area, id) } from app.js. */
  setup(h) { host = { ...host, ...h }; },
  /** What you changed is on disk (or failed to get there). */
  settled: () => saving,
  /** Exports several videos (overview.js). Each has its own progress; the app renders two at a time. */
  exportMany(list) {
    for (const { id, folder, remote } of list) {
      const st = exportsOf.get(id);
      if (st && !st.done) continue;
      const next = { message: 'Starting', progress: 0, folder, remote };
      setExport(id, next);
      saving.then(() => runExport(id, next));
    }
  },
  stopExport(id) {
    const st = exportsOf.get(id);
    if (st) st.cancelled = true;
    return desk.edit.cancelRun('export', id);
  },
  async enter(id, { forceReset = false } = {}) {
    const turn = ++entering;
    const currentRemoteKey = remoteHostKey(lastRemoteStatus);
    const hostChanged = loadedRemoteKey !== currentRemoteKey;
    const needsReset = forceReset || projectId !== id || hostChanged;
    if (needsReset && projectId) {
      if (built && visible) caps.finish(); // a caption you're still typing belongs to the video you're leaving
      pause();
      // Saves still queued belong to the previous project/host and build on its savedRev: drain them
      // (or abort if host changed) before resetting state.
      if (hostChanged || forceReset) conflictGeneration++;
      while (pendingSaves) await saving.catch(() => {});
      if (turn !== entering) return { ok: false }; // you went on to another one meanwhile
      if (hostChanged || forceReset) sessions.clear(); else remember();
      for (const t of renderTimers.values()) clearTimeout(t);
      renderTimers.clear(); failedRenders.clear(); renderQueue.length = 0;
    }
    if (needsReset) {
      if (hostChanged || forceReset) { releaseMedia(); Host.reset(); lastMediaBase = ''; }
      SU.reset();
      flat = null; flatTried = ''; clearTimeout(flatTimer); edit = null; S = null; lastOpenError = null; lastAssetMtimes = ''; undoStack = []; redoStack = []; sel = null; T = 0; briefDraft = null; resumeDraft = ''; forceBrief = false; savedRev = 0; savedContent = null; saveError = null; wordsKey = ''; brandKey = undefined; brandLoaded = null; look = null; loadWords.cache = null; words = []; marks = { in: null, out: null }; library = null;
      Host.setBrand(null); if (built) E.pip.style.borderColor = '';
      flatAgain = false; pps = null; if (built) E.noteIn.value = ''; notesPopKey = ''; lastMerge = { key: null, at: 0 };
      review = true; if (built) { panes.editor.classList.add("review"); E.loaded = null; E.exportPop?.classList.remove('on'); }
      if (hostChanged) for (const [k, st] of exportsOf) if (st.done || st.followed) exportsOf.delete(k);
      exportState = exportsOf.get(id) || null;
      rendering = ofProject(renderingOf, id, () => new Set());
    }
    const was = !needsReset && edit ? contentOf(edit) : null;
    projectId = id;
    document.body.classList.toggle('on-short', id.includes('/')); // no gallery of wide graphics there
    // Also when you came back before the first opening was done: that one gives way to this.
    const back = needsReset || !S ? sessions.get(id) : null;
    if (back) recall(back);
    loadedRemoteKey = currentRemoteKey;
    loadNotes();
    visible = true;
    const r = await desk.edit.open(id);
    if (turn !== entering || !visible || projectId !== id) return r;
    if (!r.ok) { S = null; lastOpenError = r.error || 'Could not open project.'; toast(r.error, 'error'); render(); return r; }
    lastOpenError = null;
    loadedRemoteKey = r.state?.remote?.url || '';
    savedRev = r.state.edit?.rev || 0;
    await load(r.state);
    if (turn !== entering) return r;
    syncBrand(); // it may have been changed on the Brand page meanwhile
    if (back) recallHistory(back);
    // Changed by an agent while you were in another area: what you could undo was on the old timeline.
    else if (was && edit && contentOf(edit) !== was) { undoStack = []; redoStack = []; }
    return r;
  },
  leave() {
    entering++;
    if (!visible) return;
    caps.finish();
    pause();
    visible = false;
    clearTimeout(hostRetryTimer);
    // Pause background remote media prefetch and release <video> decoders while on Record/Write.
    desk.edit.leave?.().catch(() => {});
    releaseMedia();
  },
  get visible() { return visible; },
  // For tests and screenshots.
  get state() {
    return {
      S, edit, review, view: current, T, sel, playing, rate, lay, ovs, zms, pps: curPps(), words: words.length, notes, marks, mode, snapping,
      sounds: SU.list, soundState: SU.player.state, soundLibrary: SU.library, undo: undoStack.length, exporting: exportState && { ...exportState }, rendering: [...rendering], pending: rendersPending(), live: Host.ready(), strips: Object.keys(strips),
      engine: wcOn() ? 'webcodecs' : (flatOn() ? 'video-flat' : 'video-ab'),
      engineReady: wcOn(),
    };
  },
  onFrame: (fn) => (wc ? wc.onFrame(fn) : () => {}),
  audioStats: () => (wc ? wc.audioStats() : null),
  addNote: (text, t) => addNote(text, t ?? T),
  sendRevision: () => sendRevision(),
  addElement: (tpl, o) => addElement(tpl, o),
  editOverlay: (id, fn) => editOverlay(id, fn),
  elemRect: (id) => { const o = ovs.find((x) => x.id === id); return o ? elemRect(o) : null; },
  sounds: SU,
  editSound: (id, fn) => SU.editSound(id, fn),
  toggleExport: (on) => toggleExport(on),
  exportNow: () => doExport(),
  toggleKeys: (on) => toggleKeys(on),
  key: (key, o = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...o })),
  newEdit() { pause(); forceBrief = true; briefDraft = null; render(); },
  seek: (t) => seek(t),
  undo: () => undo(),
  select: (s) => select(s),
  captions: caps,
  shorts,
  setPps: (v) => setPps(v),
  play: () => play(),
  pause: () => pause(),
};
