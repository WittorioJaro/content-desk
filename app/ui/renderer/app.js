import { Field, Flame, odometer, tween } from './fx.js';
import { seedFrom, renderCover, STYLES, RATIO, YT_RATIO, EXPORT_W, YT_EXPORT_W } from './covers.js';
import * as A from './acc.js';
import { Editor } from './editor.js';
import { parseBody, plainText, clipboardForms, plainCopy, mimeOf } from '../shared/doc.mjs';
import { record } from './record.js';
import { editStep } from './edit.js';
import { publishStep } from './publish.js';
import { brandPage } from './brand.js';
import { showProjectFolder } from './files.js';
import { rebuild, invalidate, onSettle } from './stable.js';
import { areas, articleOf, shortOf } from './areas.js';
import { videos } from './videos.js';
import { listFor, shortTitle } from './lists.js';
import { rail } from './rail.js';
import { overview } from './overview.js';

const $ = (s) => document.querySelector(s);
const desk = window.desk;
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const el = {
  body: document.body, scroller: $('#scroller'), page: $('#page'), title: $('#title'), text: $('#body'),
  goal: $('#goal-line'), goalFill: $('#goal-line .fill'),
  pieceWords: $('#piece-words'), pieceRead: $('#piece-read'),
  chipRing: $('#momentum-chip .prog'), chipToday: $('#chip-today'), chipGoal: $('#chip-goal'), chipStreak: $('#chip-streak'), chipEmber: $('#chip-ember'),
  drawerA: $('#drawer-articles'), drawerP: $('#drawer-sparks'), list: $('#article-list'), filter: $('#filter'),
  sparkList: $('#spark-list'), spTabs: $('#sp-tabs'), spFoot: $('#sp-foot'), noteInput: $('#note-input'), badge: $('#sparks-badge'), pageSpark: $('#page-spark'),
  tastePane: $('#taste-pane'), tasteText: $('#taste-text'), tasteMeta: $('#taste-meta'), tasteSave: $('#taste-save'), tasteState: $('#taste-state'),
  toast: $('#toast'), syncDot: $('#sync-dot'), syncDot2: $('#sync-dot-2'), syncMsg: $('#sync-msg'), syncUrl: $('#sync-url'),
};

let snap = null;
let currentId = null;
let currentMode = store.get('mode', 'x') === 'youtube' ? 'youtube' : 'x';
let prevMet = null;
let prevProgress = 0;
let lastInput = 0;
const createdHere = new Set();
const field = new Field($('#fx'));
const flame = new Flame($('#flame-canvas'));
const seen = new Set(store.get('seenIdeas', []));

// ---------- Helpers ----------
const acc = () => snap.state.accountability;
const article = (id = currentId) => snap.state.articles.find((a) => a.id === id);
const isYT = (mode = currentMode) => mode === 'youtube';
const modeRatio = (mode = currentMode) => (isYT(mode) ? YT_RATIO : RATIO);
const modeExportW = (mode = currentMode) => (isYT(mode) ? YT_EXPORT_W : EXPORT_W);
const draftOf = (a, mode = currentMode) => (!a ? { title: '', body: '' } : isYT(mode) && a.youtube ? a.youtube : { title: a.title, body: a.body });
const displayDraft = (a) => (!a ? { title: '', body: '' } : (a.title.trim() || a.body.trim()) ? { title: a.title, body: a.body } : (a.youtube || { title: '', body: '' }));
const isEmptyPiece = (a) => !a || (!a.title.trim() && !a.body.trim() && !a.youtube?.title?.trim() && !a.youtube?.body?.trim());
const isPosted = (a, mode = currentMode) => a?.posted?.[isYT(mode) ? 'youtube' : 'x'] !== undefined;
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
function relDay(ref) {
  const d = A.refToDate(ref), today = new Date();
  const diff = Math.round((A.addDays(today, 0) - A.addDays(d, 0)) / 864e5);
  if (diff === 0) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}
let toastTimer;
function toast(text, kind = '') {
  el.toast.textContent = text;
  el.toast.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.className = kind; }, kind === 'error' ? 6000 : 3200);
}
const center = (node) => { const r = node.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };

// Ops run strictly in order (typing produces many).
let queue = Promise.resolve();
function op(name, ...args) {
  const p = queue.then(() => desk.op(name, ...args)).then((res) => {
    snap = res.snapshot;
    if (!res.ok) toast(res.error, 'error');
    afterChange();
    return res.result;
  });
  queue = p.catch(() => {});
  return p;
}

// Typing on an empty canvas creates the article once, however fast the keystrokes arrive.
let creating = null;
function ensureArticle() {
  if (currentId) return Promise.resolve(currentId);
  if (!creating) {
    creating = op('newArticle').then((id) => {
      if (id && !currentId) { currentId = id; createdHere.add(id); store.set('current', id); }
      creating = null;
      return currentId;
    });
  }
  return creating;
}

// ---------- Images placed in pieces ----------
// Loaded once from images/ and kept as a blob: URL (to show) and a data: URL (to copy out with the text).
const images = new Map(); // hash -> Promise<{ url, dataURL }>
const imageData = new Map(); // hash -> dataURL, once loaded
function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function loadImage(hash, ext) {
  if (!images.has(hash)) {
    const p = desk.readImage(hash, ext).then((buf) => {
      const bytes = new Uint8Array(buf);
      const dataURL = `data:${mimeOf(ext)};base64,${toBase64(bytes)}`;
      imageData.set(hash, dataURL);
      return { url: URL.createObjectURL(new Blob([bytes], { type: mimeOf(ext) })), dataURL, bytes };
    });
    p.catch(() => images.delete(hash));
    images.set(hash, p);
  }
  return images.get(hash);
}
async function saveImage(bytes) {
  const r = await desk.saveImage(bytes);
  if (!r.ok) { toast(r.error, 'error'); return null; }
  return r.image;
}

// ---------- Editor ----------
const editor = new Editor(el.text, {
  images: { url: (h, e) => loadImage(h, e).then((x) => x.url), dataURL: (h) => imageData.get(h) || null },
  saveImage: async (bytes) => { if (!currentId) await ensureArticle(); return saveImage(bytes); },
  mode: () => currentMode,
  onInput: (text, e) => onBodyInput(text, e),
  onSkippedImages: (n) => toast(`${plural(n, 'image')} couldn’t come along (they’re on the web). Save or drag them in instead.`),
  onDragImage: (img) => desk.startDrag({ image: img }),
  onCopyImage: async (img) => {
    const { bytes } = await loadImage(img.hash, img.ext);
    if (await desk.copyImage(bytes)) toast('Image copied'); else toast('Couldn’t copy that image', 'error');
  },
});

function applyModeUI() {
  const yt = isYT();
  el.body.classList.toggle('mode-youtube', yt);
  $('#mode-x').classList.toggle('active', !yt);
  $('#mode-x').setAttribute('aria-selected', String(!yt));
  $('#mode-youtube').classList.toggle('active', yt);
  $('#mode-youtube').setAttribute('aria-selected', String(yt));
  el.title.placeholder = yt ? 'Video title' : 'Untitled';
  el.text.dataset.placeholder = yt ? 'Script, outline, or video notes…' : 'Begin anywhere.';
  $('#btn-covers').title = yt ? 'Thumbnails (⌘K)' : 'Covers (⌘K)';
  $('#btn-covers').setAttribute('aria-label', yt ? 'Thumbnails' : 'Covers');
  $('#btn-copy').title = yt ? 'Copy description (⇧⌘C)' : 'Copy article (⇧⌘C)';
  $('#pc-change').textContent = yt ? 'Change thumbnail' : 'Change cover';
  $('#covers-title').textContent = yt ? 'Thumbnails' : 'Covers';
  $('#lb-use').textContent = yt ? 'Use as thumbnail' : 'Use as cover';
  $('#ct-cover').textContent = yt ? 'Copy thumbnail' : 'Copy cover';
}

function setMode(mode, { focus = false } = {}) {
  if (mode !== 'x' && mode !== 'youtube') return;
  if (mode === currentMode) return;
  currentMode = mode;
  store.set('mode', mode);
  applyModeUI();
  fillEditor();
  el.scroller.scrollTop = 0;
  if ($('#overlay-covers').classList.contains('open')) renderCovers(true);
  if (currentId && isYT()) desk.considerCovers(currentId, 'youtube');
  if (focus) {
    const d = draftOf(article());
    if (!d.title) el.title.focus(); else editor.focusStart();
  }
}

function fillEditor() {
  renderHero();
  renderPageSpark();
  const d = draftOf(article());
  el.title.value = d.title;
  editor.setText(d.body);
  updatePieceMeta(d.body);
}

function updatePieceMeta(text = editor.getText()) {
  const n = A.wordCount(text);
  el.pieceWords.textContent = plural(n, 'word');
  const mins = Math.round(n / 230);
  // An article reads; a script is spoken (about 150 words a minute).
  el.pieceRead.textContent = isYT() ? (videoLength(n) || 'no script yet') : mins < 1 ? 'under a minute' : `${mins} min read`;
}

// Near the end of the piece, keep the line you're writing in the upper part of the window.
function keepCaretInView(e) {
  if (e?.inputType?.startsWith('delete')) return;
  const block = editor.currentBlock();
  if (!block || el.text.lastElementChild !== block) return;
  const r = editor.caretRect();
  if (!r) return;
  const over = r.bottom - innerHeight * 0.6;
  if (over > 4) el.scroller.scrollBy({ top: over, behavior: 'smooth' });
}

el.title.addEventListener('input', async () => {
  lastInput = Date.now();
  const v = el.title.value.replace(/\n/g, ' ');
  if (v !== el.title.value) el.title.value = v;
  const mode = currentMode;
  const val = el.title.value;
  const id = await ensureArticle();
  if (id) op(isYT(mode) ? 'setYoutubeTitle' : 'setTitle', id, val);
});
el.title.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); editor.focusStart(); }
});
async function onBodyInput(text, e) {
  updatePieceMeta(text);
  keepCaretInView(e);
  lastInput = Date.now();
  const mode = currentMode;
  const id = await ensureArticle();
  if (id) op(isYT(mode) ? 'setYoutubeBody' : 'setBody', id, text);
}

// ---------- Block menu: the + beside the line you're on ----------
const handle = $('#blk-handle'), blkMenu = $('#blk-menu');
function placeHandle() {
  const block = editor.currentBlock();
  if (!block || document.activeElement !== el.text || editor.readOnly) { handle.classList.remove('on'); return; }
  // Blocks measure from the editor; the handle lives in the page, so add where the editor starts.
  const lineH = parseFloat(getComputedStyle(block).lineHeight) || 36;
  const top = el.text.offsetTop + block.offsetTop + (block.dataset.block ? 0 : lineH / 2 - 14);
  handle.style.transform = `translateY(${Math.round(top)}px)`;
  handle.classList.add('on');
  blkMenu.classList.toggle('up', block.getBoundingClientRect().top > innerHeight - 380);
  const kind = editor.currentKind();
  for (const b of blkMenu.querySelectorAll('[data-fmt]')) b.classList.toggle('current', b.dataset.fmt === kind);
}
document.addEventListener('selectionchange', () => { if (!blkMenu.classList.contains('open')) placeHandle(); });
el.text.addEventListener('blur', () => setTimeout(() => { if (!handle.matches(':hover') && !blkMenu.classList.contains('open')) handle.classList.remove('on'); }, 120));
handle.addEventListener('mousedown', (e) => e.preventDefault()); // keep the caret where it is
$('#blk-plus').addEventListener('click', () => blkMenu.classList.toggle('open'));
blkMenu.addEventListener('click', (e) => {
  const b = e.target.closest('[data-fmt]');
  if (!b) return;
  blkMenu.classList.remove('open');
  blockCommand(b.dataset.fmt);
});
addEventListener('mousedown', (e) => { if (!handle.contains(e.target)) blkMenu.classList.remove('open'); });

async function blockCommand(kind) {
  if (!snap.writable) return;
  if (document.activeElement !== el.text) { el.text.focus(); if (!editor.currentBlock()) editor.focusEnd(); }
  if (kind === 'hr') editor.insertDivider();
  else if (kind === 'img') {
    if (!currentId) await ensureArticle();
    const r = await desk.pickImages();
    if (r.error) toast(r.error, 'error');
    if (r.images?.length) { el.text.focus(); editor.insertImages(r.images); }
  } else editor.format(kind);
  placeHandle();
}

// Writing mode: everything but the words fades away once you type, and returns when you move the mouse.
let mouseAnchor = null;
for (const t of [el.title, el.text]) {
  t.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.key === 'Escape' || e.key.startsWith('Arrow')) return;
    if (!el.body.classList.contains('writing')) { el.body.classList.add('writing'); mouseAnchor = null; }
  });
}
addEventListener('mousemove', (e) => {
  if (!el.body.classList.contains('writing')) return;
  if (!mouseAnchor) { mouseAnchor = { x: e.clientX, y: e.clientY }; return; }
  if (Math.hypot(e.clientX - mouseAnchor.x, e.clientY - mouseAnchor.y) > 12) el.body.classList.remove('writing');
});

let pendingSwitch = null;
// Where you were in the Write step (caret and scroll), so coming back to it never moves the page.
let savedFocus = null;
function rememberWriting() {
  const a = document.activeElement;
  const sel = getSelection();
  if (a === el.title) savedFocus = { el: el.title, start: el.title.selectionStart, end: el.title.selectionEnd };
  else if (el.text.contains(a) && sel.rangeCount) savedFocus = { el: el.text, range: sel.getRangeAt(0).cloneRange() };
  else savedFocus = null;
  if (savedFocus) a.blur();
}
function restoreWriting() {
  const f = savedFocus;
  savedFocus = null;
  if (!f || !f.el.isConnected) return;
  const top = el.scroller.scrollTop;
  f.el.focus({ preventScroll: true });
  if (f.range && el.text.contains(f.range.startContainer)) { const s = getSelection(); s.removeAllRanges(); s.addRange(f.range); }
  else if (f.el === el.title) el.title.setSelectionRange(f.start, f.end);
  el.scroller.scrollTop = top;
}
function switchTo(id, { focus = true, mode = null, instant = true } = {}) {
  pendingSwitch = id;
  const leaving = article();
  // (Not one you're recording or editing: it's only its text that's empty.)
  if (leaving && createdHere.has(leaving.id) && isEmptyPiece(leaving) && leaving.id !== id && !areas.uses(leaving.id) && !videos.get(leaving.id)) {
    op('deleteArticle', leaving.id);
  }
  savedFocus = null;
  if (!instant) el.page.classList.add('leaving');
  const land = () => {
    pendingSwitch = null;
    currentId = id;
    store.set('current', id);
    const target = article();
    if (mode === 'x' || mode === 'youtube') {
      currentMode = mode;
      store.set('mode', mode);
      applyModeUI();
    } else if (target && !target.title.trim() && !target.body.trim() && (target.youtube?.title?.trim() || target.youtube?.body?.trim())) {
      currentMode = 'youtube';
      store.set('mode', 'youtube');
      applyModeUI();
    }
    fillEditor();
    renderProjectName();
    el.scroller.scrollTop = 0;
    el.page.classList.remove('leaving');
    if (!instant) {
      el.page.classList.add('entering');
      requestAnimationFrame(() => requestAnimationFrame(() => el.page.classList.remove('entering')));
    }
    if (focus) {
      const d = draftOf(article());
      if (!d.title) el.title.focus({ preventScroll: true }); else editor.focusStart();
    }
    renderArticles();
  };
  if (instant) land(); else setTimeout(land, 180);
}

// ---------- The video of each area ----------
const currentOf = (area = step) => (area === 'write' ? currentId : areas.get(area));
/** Opens a video in one area (null in Edit: all of them). The other areas stay on theirs. */
async function openIn(area, id, opts = {}) {
  if (area === 'record' && record.recording && id !== areas.get('record')) { toast('Stop recording first. This take belongs to the video you’re on.', 'error'); return; }
  if (area !== 'write') areas.set(area, id);
  if (home) showHome(false, { step: area });
  else if (step !== area) await setStep(area);
  else await enterArea();
  if (area === 'write' && id && id !== currentId) switchTo(id, { focus: false, ...opts });
  drawLists();
}
/** Shows the current area's video. */
async function enterArea() {
  const at = step;
  renderProjectName();
  if (home || at === 'write' || at === 'brand') return;
  if (!snap.writable && at === 'record') { toast('Editing is off, so recording is too.', 'error'); return; }
  areas.prune((id) => !!article(id));
  let id = areas.get(at);
  // The first time: Record takes the piece you're writing, Publish the first video that's ready for it.
  if (!id && at === 'record') id = currentId || await ensureArticle();
  if (!id && at === 'publish') id = railItems('publish')[0]?.id || null;
  if (home || step !== at) return;
  areas.set(at, id);
  renderProjectName();
  el.body.classList.toggle('all-videos', at === 'edit' && !id);
  if (at === 'record') { if (id) await record.enter(id); }
  else if (at === 'publish') { if (id) await publishStep.enter(id); else publishStep.none(); }
  else if (id) { overview.leave(); await editStep.enter(id); }
  else { editStep.leave(); overview.enter(); }
}
/** Pieces and videos in play in an area, for its list. */
function railItems(area, current = currentOf(area)) {
  return listFor(area, {
    articles: snap.state.articles, current, status: (id) => videos.get(id), live: videos.info.supported,
    title: projectTitle, words: scriptWords, settled: (a) => isSettled(a, 'all'), posted: (a) => isPosted(a, 'youtube'),
  });
}
/** Carrying on with the same video: what comes after an area, once there's something to carry on with. */
function nextFor(area, id) {
  const s = videos.get(id);
  if (area === 'write') return { area: 'record', label: 'Record this' };
  if (area === 'record') return s?.takes ? { area: 'edit', label: 'Edit this' } : null;
  if (area === 'edit') return s?.timeline ? { area: 'publish', label: 'Publish this' } : null;
  return null;
}
async function newVideo(title) {
  if (!snap.writable) return;
  const area = step;
  const id = await op('newArticle');
  if (!id) return;
  await op('setTitle', id, title);
  await openIn(area, id);
}
function drawLists() {
  if (!snap) return;
  rail.show(home || step === 'brand' ? null : step);
  rail.draw();
  overview.draw();
}
rail.setup({
  items: railItems, current: currentOf, next: nextFor,
  pick: (id) => { if (id !== currentOf()) openIn(step, id, { focus: true }); },
  carry: (area, id) => openIn(area, id),
  add: (title) => (step === 'write' ? newPiece() : newVideo(title)),
});
overview.setup({ toast, items: () => railItems('edit', null), open: (id) => openIn('edit', id), title: (id) => titleOf(id), record: () => setStep('record') });
editStep.setup({ toast, title: (id) => titleOf(id), go: (area, id) => openIn(area, id) });
record.setup({ toast, others: () => railItems('record').filter((v) => v.id !== areas.get('record')), title: (id) => titleOf(id), moved: () => videos.refresh() });
videos.onChange(() => drawLists());
addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !e.ctrlKey || e.metaKey || e.altKey || home || anyOpen()) return;
  e.preventDefault();
  stepVideo(e.shiftKey ? -1 : 1);
});
// The menu has the same shortcut, for when the page doesn't get the key. Once per press, whoever hears it.
let steppedAt = 0;
function stepVideo(dir) {
  if (home || performance.now() - steppedAt < 60) return;
  steppedAt = performance.now();
  rail.step(dir);
}

async function newPiece() {
  closeAll();
  const a = article();
  if (a && isEmptyPiece(a) && !areas.uses(a.id) && !videos.get(a.id)) { if (home || step !== 'write') showHome(false, { step: 'write' }); el.title.focus({ preventScroll: true }); return; }
  if (!snap.writable) return;
  const id = await op('newArticle');
  if (id) { createdHere.add(id); showHome(false, { step: 'write' }); switchTo(id); }
}

// ---------- Momentum (goal line, chip, celebration) ----------
const MILESTONES = { 3: 'Three days running', 7: 'One full week', 14: 'Two weeks strong', 21: 'Three weeks', 30: 'A whole month', 50: 'Fifty days', 75: 'Seventy-five days', 100: 'One hundred days', 150: '150 days', 200: '200 days', 365: 'A full year' };
const CHEERS = ['Goal met. Keep the fire going.', 'That’s the work. Today counts.', 'Done for today. Tomorrow, again.', 'Another day on the chain.', 'Words on the page. Well done.'];

function updateMomentum({ initial = false } = {}) {
  const a = acc();
  const today = A.wordsOn(a), goal = a.dailyGoal;
  const p = goal > 0 ? Math.min(1, today / goal) : 1;
  const met = goal > 0 && today >= goal;
  const st = A.streak(a);

  el.goalFill.style.transform = `scaleX(${initial ? 0 : p})`;
  if (initial) requestAnimationFrame(() => requestAnimationFrame(() => { el.goalFill.style.transform = `scaleX(${p})`; }));
  el.goal.classList.toggle('met', met);
  // Quarter marks get a little shimmer.
  if (!initial && Math.floor(p * 4) > Math.floor(prevProgress * 4) && p < 1) {
    el.goal.classList.remove('pulse'); void el.goal.offsetWidth; el.goal.classList.add('pulse');
  }
  prevProgress = p;

  el.chipRing.style.strokeDashoffset = String(100 - p * 100);
  tween(el.chipToday, today);
  el.chipGoal.textContent = goal.toLocaleString();
  el.chipStreak.textContent = st;
  el.chipEmber.classList.toggle('lit', met);
  el.chipEmber.classList.toggle('at-risk', !met && st > 0);
  el.chipEmber.style.setProperty('--heat', Math.min(1, st / 30));

  if (prevMet === false && met) celebrate(st);
  prevMet = met;
  if ($('#overlay-momentum').classList.contains('open')) renderMomentum(false);
}

function celebrate(st) {
  const milestone = MILESTONES[st];
  odometer($('#c-streak'), st, Math.max(0, st - 1));
  $('#c-label').textContent = st === 1 ? 'day one' : 'day streak';
  $('#c-sub').textContent = milestone || CHEERS[st % CHEERS.length];
  const c = $('#celebrate');
  c.classList.remove('go'); void c.offsetWidth; c.classList.add('go');
  el.body.classList.add('celebrating');
  // The page starts returning as the stage leaves (see the timeline in styles.css).
  setTimeout(() => { el.body.classList.add('returning'); el.body.classList.remove('celebrating'); }, 3000);
  setTimeout(() => { el.body.classList.remove('returning'); c.classList.remove('go'); }, 4400);
  // bring the chip back so the embers have somewhere to land
  setTimeout(() => el.body.classList.remove('writing'), 1300);
  const target = () => center(el.chipEmber);
  // Embers burst from the drawn ring itself (radius 194 px) and partly fly home to the streak chip.
  field.celebrate({ x: innerWidth / 2, y: innerHeight * 0.48, radius: 194, count: milestone ? 320 : 220, target, gold: !!milestone });
}
field.onArrive = () => {
  el.chipEmber.classList.remove('bump'); void el.chipEmber.offsetWidth; el.chipEmber.classList.add('bump');
};

function renderMomentum(intro) {
  const a = acc();
  const today = A.wordsOn(a), goal = a.dailyGoal, st = A.streak(a), met = goal > 0 && today >= goal;
  const t = A.totals(a);
  if (intro) {
    // show 0 while the sheet fades in, then roll up to the streak
    odometer($('#hero-streak'), 0);
    clearTimeout(renderMomentum.roll);
    renderMomentum.roll = setTimeout(() => odometer($('#hero-streak'), st, 0), 260);
  } else if ($('#hero-streak').dataset.v !== String(st)) odometer($('#hero-streak'), st);
  $('#hero-streak').dataset.v = st;
  $('#hero-label').textContent = st === 1 ? 'day streak' : 'day streak';
  flame.set(st, met);
  const left = Math.max(0, goal - today);
  $('#nudge').textContent = met
    ? (st > 1 ? `Goal met. ${st} days and counting.` : 'Goal met. That’s day one.')
    : st > 0 ? `${plural(left, 'more word')} keeps your ${st}-day streak alive.`
    : today > 0 ? `${plural(left, 'more word')} to start a streak.` : `Write ${goal.toLocaleString()} words to start a streak.`;
  const ring = $('#big-ring');
  const p = goal > 0 ? Math.min(1, today / goal) : 1;
  if (intro) { ring.style.transition = 'none'; ring.style.strokeDashoffset = '100'; void ring.getBoundingClientRect(); ring.style.transition = ''; }
  requestAnimationFrame(() => { ring.style.strokeDashoffset = String(100 - p * 100); });
  tween($('#big-today'), today);
  $('#big-goal').textContent = goal.toLocaleString();
  $('#goal-val').textContent = goal.toLocaleString();
  $('#best-streak').textContent = A.bestStreak(a);
  let week = 0;
  for (let i = 0; i < 7; i++) week += t[A.dayKey(A.addDays(new Date(), -i))] || 0;
  tween($('#week-words'), week);
  tween($('#all-words'), Object.values(t).reduce((x, y) => x + y, 0));
  if (intro) renderHeat(t, goal, st, met);
}

function renderHeat(t, goal, st, met) {
  const heat = $('#heat');
  heat.classList.remove('in');
  heat.innerHTML = '';
  const today = new Date();
  const weeks = 20;
  const dow = (today.getDay() + 6) % 7; // Monday = 0
  const start = A.addDays(today, -(7 * (weeks - 1) + dow));
  const streakStart = A.addDays(today, met ? -(st - 1) : -st);
  let col = 0, s = 0;
  for (let i = 0; i < weeks * 7; i++) {
    const d = A.addDays(start, i);
    const cell = document.createElement('i');
    const k = A.dayKey(d), w = t[k] || 0;
    if (d > today) cell.style.visibility = 'hidden';
    else {
      const r = goal > 0 ? w / goal : 0;
      if (r >= 1) cell.className = 'met';
      else if (r >= 0.6) cell.className = 'lv3';
      else if (r >= 0.3) cell.className = 'lv2';
      else if (w > 0) cell.className = 'lv1';
      if (k === A.dayKey(today)) cell.classList.add('today');
      if (st > 0 && d >= streakStart && r >= 1) { cell.classList.add('wave'); cell.style.setProperty('--s', s++); }
      cell.dataset.tip = `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ${plural(w, 'word')}`;
    }
    col = Math.floor(i / 7);
    cell.style.setProperty('--d', col * 3 + (i % 7));
    heat.append(cell);
  }
  requestAnimationFrame(() => heat.classList.add('in'));
}
$('#heat').addEventListener('mousemove', (e) => {
  const tip = $('#heat-tip');
  const c = e.target.closest('i');
  if (!c || !c.dataset.tip) { tip.style.opacity = 0; return; }
  const wr = $('.heat-wrap').getBoundingClientRect(), r = c.getBoundingClientRect();
  tip.textContent = c.dataset.tip;
  tip.style.left = `${r.left - wr.left + r.width / 2}px`;
  tip.style.top = `${r.top - wr.top}px`;
  tip.style.opacity = 1;
});
$('#heat').addEventListener('mouseleave', () => { $('#heat-tip').style.opacity = 0; });
$('#goal-minus').addEventListener('click', () => op('setGoal', Math.max(50, acc().dailyGoal - 50)));
$('#goal-plus').addEventListener('click', () => op('setGoal', acc().dailyGoal + 50));

// ---------- Your writing: what's still open, with posted pieces settled out of the way ----------
// Unposted pieces are the working list. Once a piece is posted it settles: it leaves the list and waits,
// collapsed, under "Settled" at the bottom. A piece can have an X article and a YouTube video; it settles
// when every version shown is posted (under Articles or Videos, just that one).
const lib = { kind: 'all', settledOpen: false };
{ const saved = store.get('library', {}); if (['all', 'x', 'youtube'].includes(saved.kind)) lib.kind = saved.kind; lib.settledOpen = !!saved.settledOpen; }
const saveLib = () => store.set('library', { kind: lib.kind, settledOpen: lib.settledOpen });
const hasX = (a) => !!(a.title.trim() || plainText(a.body).trim() || coversState.articles[a.id]?.selected) || !hasYT(a);
const hasYT = (a) => !!((a.youtube && (a.youtube.title.trim() || plainText(a.youtube.body).trim())) || coversState.articles[a.id]?.youtube?.selected);
const formatsOf = (a) => [hasX(a) && 'x', hasYT(a) && 'youtube'].filter(Boolean);
const shownFormats = (a, kind = lib.kind) => (kind === 'all' ? formatsOf(a) : (kind === 'x' ? hasX(a) : hasYT(a)) ? [kind] : []);
const isSettled = (a, kind = lib.kind) => { const fm = shownFormats(a, kind); return fm.length > 0 && fm.every((k) => isPosted(a, k)); };
function libSearch(a, q) {
  if (!q) return true;
  return [a.title, plainText(a.body), a.youtube?.title || '', plainText(a.youtube?.body || '')].some((t) => t.toLowerCase().includes(q));
}
const thumbs = new Map(); // mode + choice key -> canvas
function libThumb(a, mode) {
  const sel = coverEntry(a.id, mode).selected;
  const box = document.createElement('div');
  box.className = `a-thumb${isYT(mode) ? ' yt' : ''}`;
  if (!sel) { box.classList.add('none'); box.title = `No ${isYT(mode) ? 'thumbnail' : 'cover'} yet`; return box; }
  const key = `${mode}:${choiceKey(sel)}`;
  // The whole cover, uncropped, over a blurred copy of itself (cards are all one shape; covers aren't).
  const show = (c) => {
    const bg = document.createElement('canvas');
    bg.className = 'a-thumb-bg';
    bg.width = 48; bg.height = Math.max(1, Math.round((48 * c.height) / c.width));
    bg.getContext('2d').drawImage(c, 0, 0, bg.width, bg.height);
    box.prepend(bg);
    box.append(c);
  };
  const cached = thumbs.get(key);
  if (cached) show(cached);
  else renderChoice(sel, 720, mode).then((c) => { thumbs.set(key, c); if (thumbs.size > 80) thumbs.delete(thumbs.keys().next().value); show(c); }).catch(() => box.classList.add('none'));
  box.title = `Drag into ${isYT(mode) ? 'YouTube' : 'X'}, or click Copy`;
  const copy = document.createElement('button');
  copy.className = 'thumb-copy';
  copy.textContent = 'Copy';
  copy.addEventListener('click', (e) => { e.stopPropagation(); copyChoice(sel, mode); });
  box.append(copy);
  makeDraggable(box, () => sel, mode, () => a);
  return box;
}
/** Per-version posted pill, shown only when a piece has both an article and a video in view. */
function postedPill(a, mode) {
  const on = isPosted(a, mode);
  const b = document.createElement('button');
  b.className = `a-posted${on ? ' on' : ''}`;
  b.innerHTML = `<i></i>${isYT(mode) ? 'YouTube' : 'X'}${on ? ' posted' : ''}`;
  b.title = on ? `Posted on ${isYT(mode) ? 'YouTube' : 'X'}. Click to mark as not posted.` : `Click when it’s live on ${isYT(mode) ? 'YouTube' : 'X'}`;
  b.addEventListener('click', (e) => { e.stopPropagation(); togglePosted(a.id, mode); });
  return b;
}
/** Posts (or un-posts) every version in view, so the piece settles (or comes back). */
async function settle(a, on) {
  for (const m of shownFormats(a)) if (isPosted(a, m) !== on) await op('setPosted', a.id, m, on);
}
function renderLibKinds(q) {
  const live = snap.state.articles.filter((a) => libSearch(a, q));
  for (const b of $('#lib-kind').children) {
    b.classList.toggle('on', b.dataset.v === lib.kind);
    b.querySelector('i').textContent = live.filter((a) => shownFormats(a, b.dataset.v).length && !isSettled(a, b.dataset.v)).length || '';
  }
}
$('#lib-kind').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || lib.kind === b.dataset.v) return;
  lib.kind = b.dataset.v;
  saveLib();
  resetList();
  renderArticles();
});

const TRASH = '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>';
const CHECK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M8.5 12.2l2.4 2.4 4.6-4.9"/></svg>';
const REOPEN = '<svg viewBox="0 0 24 24"><path d="M5 12a7 7 0 1 0 2.1-5"/><path d="M5 4v4h4"/></svg>';

/** Spoken length of a script: about 150 words a minute. */
const SPOKEN_WPM = 150;
function videoLength(words) {
  if (!words) return '';
  const secs = (words / SPOKEN_WPM) * 60;
  if (secs < 60) return `~${Math.max(10, Math.round(secs / 10) * 10)} s video`;
  const mins = secs / 60;
  return `~${mins < 10 ? Math.round(mins * 2) / 2 : Math.round(mins)} min video`;
}
/** The words a project's video would be: its YouTube script if it has one, else the article. */
function scriptWords(a) {
  const yt = a.youtube && plainText(a.youtube.body).trim() ? a.youtube.body : '';
  return A.wordCount(yt || a.body);
}

// Selecting projects (the Select button on the Projects page): pick several, then mark posted or delete.
const selection = new Set();
let selecting = false;

function libRow(a, i, prev, settled) {
  const mode = lib.kind === 'youtube' || (lib.kind === 'all' && !hasX(a)) ? 'youtube' : 'x';
  const d = lib.kind === 'all' ? displayDraft(a) : draftOf(a, mode);
  const li = document.createElement('li');
  li.dataset.id = a.id;
  if (settled) li.classList.add('settled');
  if (a.id === currentId) li.classList.add('active');
  if (selection.has(a.id)) li.classList.add('selected');
  if (!prev.has(a.id)) { li.classList.add('enter'); li.style.animationDelay = `${Math.min(i, 12) * 28}ms`; }
  const text = document.createElement('div');
  text.className = 'a-text';
  const title = document.createElement('div');
  title.className = 'a-title' + (d.title.trim() ? '' : ' untitled');
  title.textContent = d.title.trim() || 'Untitled';
  const snip = document.createElement('div');
  snip.className = 'a-snip';
  snip.textContent = plainText(d.body).trim().slice(0, 220) || ' ';
  const meta = document.createElement('div');
  meta.className = 'a-meta';
  const postedAt = settled ? Math.max(...shownFormats(a).map((k) => a.posted[k])) : null;
  const bits = [settled ? `Posted ${relDay(postedAt)}` : relDay(a.updated), plural(A.wordCount(d.body), 'word')];
  const vid = videoLength(scriptWords(a));
  if (vid) bits.push(vid);
  for (const [k, b] of bits.entries()) {
    if (k) { const dot = document.createElement('span'); dot.className = 'dot'; dot.textContent = '·'; meta.append(dot); }
    const sp = document.createElement('span'); sp.textContent = b; meta.append(sp);
  }
  text.append(title, snip, meta);

  // One button: posted (everywhere it's in view) or not.
  const acts = document.createElement('div');
  acts.className = 'a-acts';
  const done = document.createElement('button');
  done.className = `settle${settled ? ' undo' : ''}`;
  done.innerHTML = `${settled ? REOPEN : CHECK}<span>${settled ? 'Not posted' : 'Mark posted'}</span>`;
  done.title = settled ? 'Not posted after all: back to your list' : 'It’s live: settle it';
  done.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!settled) field.puff({ ...center(done), count: 18, spread: 60 });
    li.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.97)' }], { duration: 280, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'forwards' });
    setTimeout(async () => { await settle(a, !settled); renderArticles(); }, 260);
  });
  acts.append(done);
  const check = document.createElement('span');
  check.className = 'a-check';
  check.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9"/></svg>';
  const thumb = libThumb(a, mode);
  thumb.append(check);
  li.append(thumb, text, acts);
  li.addEventListener('click', () => {
    if (selecting) {
      if (selection.has(a.id)) selection.delete(a.id); else selection.add(a.id);
      li.classList.toggle('selected', selection.has(a.id));
      renderSelectBar();
      return;
    }
    closeAll();
    const want = lib.kind === 'all' ? null : mode;
    if (step === 'brand') step = 'write';
    if (step === 'write' && a.id === currentId && want && want !== currentMode) setMode(want);
    openIn(step, a.id, { mode: want, focus: true });
  });
  return li;
}

function setSelecting(on) {
  selecting = on;
  selection.clear();
  el.body.classList.toggle('selecting', on);
  $('#home-select').textContent = on ? 'Done' : 'Select';
  el.list.querySelectorAll('li.selected').forEach((li) => li.classList.remove('selected'));
  renderSelectBar();
}
function renderSelectBar() {
  const bar = $('#select-bar');
  bar.classList.toggle('show', selecting);
  const n = selection.size;
  $('#sel-count').textContent = n ? `${plural(n, 'project')} selected` : 'Select projects';
  const del = $('#sel-delete');
  del.disabled = $('#sel-posted').disabled = !n;
  del.classList.remove('confirm');
  del.textContent = 'Delete';
}
$('#home-select').addEventListener('click', () => setSelecting(!selecting));
$('#sel-cancel').addEventListener('click', () => setSelecting(false));
$('#sel-posted').addEventListener('click', async () => {
  for (const id of [...selection]) { const a = article(id); if (a && !isSettled(a)) await settle(a, true); }
  setSelecting(false);
  renderArticles();
});
$('#sel-delete').addEventListener('click', async () => {
  const del = $('#sel-delete');
  if (!del.classList.contains('confirm')) {
    del.classList.add('confirm');
    del.textContent = `Delete ${plural(selection.size, 'project')}?`;
    setTimeout(() => { if (del.classList.contains('confirm')) renderSelectBar(); }, 4000);
    return;
  }
  const ids = [...selection];
  for (const id of ids) await op('deleteArticle', id);
  if (ids.includes(currentId)) { currentId = null; fillEditor(); }
  areas.prune((id) => !!article(id));
  toast(`Deleted ${plural(ids.length, 'project')}. Their folders on this Mac are kept.`);
  setSelecting(false);
  renderArticles();
});

/** Start the list over (its rows animate in again). */
let lastListIds = [];   // ids in the list as last drawn: rows not in it animate in
function resetList() { el.list.replaceChildren(); invalidate(el.list); lastListIds = []; }
// Long strings (bodies) go into the list's key as their length and ends: enough to see an edit, cheap to compare.
const keyOf = (v) => JSON.stringify(v, (k, x) => (typeof x === 'string' && x.length > 160 ? `${x.length}:${x.slice(0, 40)}…${x.slice(-40)}` : x));
function renderArticles() {
  if (!home) return;
  renderHomeHead();
  const q = el.filter.value.trim().toLowerCase();
  renderLibKinds(q);
  const items = [...snap.state.articles].filter((a) => libSearch(a, q) && shownFormats(a).length);
  // Rebuilt only when something it shows changed (state arrives on every save and cover update), and never
  // under the pointer (stable.js); relative times refresh once a minute.
  // The chosen covers too: they live outside the articles, and a new pick must show on the card.
  const covers = items.map((a) => ['x', 'youtube'].map((m) => choiceKey(coverEntry(a.id, m).selected)));
  const key = keyOf([items, lib, q, currentId, [...selection], covers, Math.floor(Date.now() / 60000)]);
  rebuild(el.list, key, () => buildArticles(items, q));
}
function buildArticles(items, q) {
  const open = items.filter((a) => !isSettled(a)).sort((a, b) => b.updated - a.updated);
  const settled = items.filter((a) => isSettled(a))
    .sort((a, b) => Math.max(...shownFormats(b).map((k) => b.posted[k])) - Math.max(...shownFormats(a).map((k) => a.posted[k])));
  const prev = new Set(lastListIds);
  lastListIds = items.map((a) => a.id);
  const what = { all: 'pieces', x: 'articles', youtube: 'videos' }[lib.kind];
  if (!open.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = q ? (settled.length ? 'Nothing open matches.' : 'Nothing matches.')
      : !snap.state.articles.length ? 'Nothing here yet. The page is yours.'
      : settled.length ? `All clear. Every one of your ${what} is posted.` : `No ${what} yet.`;
    el.list.append(li);
  }
  open.forEach((a, i) => el.list.append(libRow(a, i, prev, false)));
  if (!settled.length) return;
  const showSettled = lib.settledOpen || !!q;
  const head = document.createElement('li');
  head.className = `settled-head${showSettled ? ' open' : ''}`;
  head.innerHTML = `<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg><span>Settled</span><i>${settled.length}</i>`;
  head.title = showSettled ? 'Hide posted pieces' : 'Show posted pieces';
  head.addEventListener('click', () => { lib.settledOpen = !lib.settledOpen; saveLib(); renderArticles(); });
  el.list.append(head);
  if (showSettled) settled.forEach((a, i) => el.list.append(libRow(a, i, prev, true)));
}
onSettle(() => { if (home) renderArticles(); });
el.filter.addEventListener('input', renderArticles);

// ---------- Sparks drawer ----------
// Sparks are tensions to react to (delivered by an agent, or your own half-thoughts). Rate them fast
// (fire / meh / no, one line why); fire goes to the backlog, and a writing session starts from there.
const SP_TYPES = { contrarian: 'Contrarian', 'data-vs-story': 'Data vs story', disagreement: 'Disagreement', 'quietly-changed': 'Quietly changed', 'niche-take': 'Niche take', 'my-own-note': 'Your note', other: 'Spark' };
const RATE_LABEL = { fire: '🔥', meh: 'Meh', no: 'No' };
const RATE_ASK = { fire: 'What makes you want to write it?', meh: 'Near miss. What’s off?', no: 'Why not?' };
const STATUS_LABEL = { new: 'To rate', backlog: 'Backlog', written: 'Writing', published: 'Published', dropped: 'Passed' };
const SP_TABS = ['rate', 'backlog', 'log', 'taste'];
const sp = { tab: SP_TABS.includes(store.get('sparkTab', 'rate')) ? store.get('sparkTab', 'rate') : 'rate', deferred: false, tasteBase: null };
const sparkOf = (i) => i.spark || { status: i.done ? 'written' : 'backlog', sparkType: 'my-own-note' };
const byLabel = (i) => (i.source === 'added in app' ? 'You' : i.source);
const dayOf = (ref) => A.dayKey(A.refToDate(ref));
function hostOf(src) {
  try { const u = new URL(src); return /^https?:$/.test(u.protocol) && u.hostname ? u.hostname.replace(/^www\./, '') : null; } catch { return null; }
}
function h(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function sparkGroups() {
  const g = { rate: [], backlog: [], log: [] };
  for (const i of snap.state.ideas) {
    const st = sparkOf(i).status;
    (st === 'new' ? g.rate : st === 'backlog' ? g.backlog : g.log).push(i);
  }
  // Newest batch first, each batch in the order it was delivered.
  g.rate.sort((a, b) => (dayOf(a.added) === dayOf(b.added) ? a.added - b.added : b.added - a.added));
  g.backlog.sort((a, b) => (sparkOf(b).ratedAt ?? b.added) - (sparkOf(a).ratedAt ?? a.added));
  g.log.sort((a, b) => (b.updated ?? b.added) - (a.updated ?? a.added));
  return g;
}
// Fold a card away before the list re-renders (no jump).
function foldAway(li) {
  li.animate([{ height: `${li.offsetHeight}px`, opacity: 1 }, { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px', marginBottom: '0px' }],
    { duration: 340, easing: 'cubic-bezier(.32,.72,0,1)', fill: 'forwards' });
  return new Promise((r) => setTimeout(r, 340));
}
function verdict(s) {
  if (!s.rating) return null;
  const v = h('div', `sp-verdict r-${s.rating}`);
  v.append(h('b', null, RATE_LABEL[s.rating]));
  if (s.reason) v.append(h('span', null, s.reason));
  if (s.makeItFire) v.append(h('span', 'sp-fire-if', `🔥 if: ${s.makeItFire}`));
  return v;
}
function sparkCard(i, tab, fresh) {
  const s = sparkOf(i);
  const li = h('li', `sp-card s-${s.status}${s.wildcard ? ' wild' : ''}${fresh ? ' fresh' : ''}`);
  li.dataset.id = i.id;
  const top = h('div', 'sp-top');
  top.append(h('span', 'sp-type', SP_TYPES[s.sparkType] || s.sparkType || 'Spark'));
  if (s.wildcard) top.append(h('span', 'sp-tag wild', 'Wildcard'));
  if (s.theme) top.append(h('span', 'sp-tag', s.theme));
  if (s.series) top.append(h('span', 'sp-tag series', s.series));
  if (tab === 'log') top.append(h('span', `sp-tag st-${s.status}`, STATUS_LABEL[s.status]));
  top.append(h('span', 'sp-by', `${byLabel(i)} · ${relDay(i.added)}`));
  li.append(top, h('div', 'sp-tension', i.text));
  if (s.context && tab !== 'log') li.append(h('div', 'sp-context', s.context));
  if (s.question) li.append(h('div', 'sp-question', s.question));
  if (s.source && tab !== 'log') {
    const host = hostOf(s.source);
    if (host) {
      const a = h('button', 'sp-source', host);
      a.title = s.source;
      a.append(h('span', 'arrow', '↗'));
      a.addEventListener('click', () => desk.openLink(s.source));
      li.append(a);
    } else li.append(h('div', 'sp-source plain', s.source));
  }
  if (tab !== 'rate') { const v = verdict(s); if (v) li.append(v); }
  if (tab === 'rate') li.append(rateRow(i, li));
  if (tab === 'backlog') li.append(backlogRow(i, li));
  if (tab === 'log') li.append(logRow(i, s));
  return li;
}
function rateRow(i, li) {
  const wrap = h('div', 'sp-rate');
  const btns = h('div', 'sp-rate-btns');
  const why = h('div', 'sp-why');
  why.hidden = true;
  const reason = h('input', 'field small');
  reason.maxLength = 300;
  const fire = h('input', 'field small sp-fire-input');
  fire.maxLength = 300;
  fire.placeholder = 'What would make it 🔥? (optional)';
  const save = h('button', 'primary small', 'Save');
  let rating = null, done = false;
  for (const r of ['fire', 'meh', 'no']) {
    const b = h('button', `rate r-${r}`, RATE_LABEL[r]);
    b.setAttribute('aria-label', `Rate ${r === 'fire' ? 'fire' : r}`);
    b.addEventListener('click', () => {
      rating = r;
      btns.querySelectorAll('.rate').forEach((x) => x.classList.toggle('on', x === b));
      li.classList.add('rating');
      why.hidden = false;
      reason.placeholder = `${RATE_ASK[r]} One line, or skip.`;
      fire.hidden = r === 'fire';
      if (r === 'fire') field.puff({ ...center(b), count: 16, spread: 55 });
      reason.focus();
    });
    btns.append(b);
  }
  const commit = async () => {
    if (!rating || done) return;
    done = true;
    document.activeElement?.blur();
    seen.add(i.id);
    await foldAway(li);
    await op('rateSpark', i.id, rating, reason.value, fire.hidden ? null : fire.value);
    if (rating === 'fire') field.puff({ ...center(el.spTabs.querySelector('[data-v="backlog"]')), count: 12, spread: 40 });
  };
  for (const f of [reason, fire]) {
    f.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { e.stopPropagation(); f.blur(); }
    });
  }
  save.addEventListener('click', commit);
  const row = h('div', 'sp-why-row');
  row.append(reason, save);
  why.append(row, fire);
  wrap.append(btns, why);
  return wrap;
}
function backlogRow(i, li) {
  const row = h('div', 'sp-acts');
  const write = h('button', 'primary small', 'Write it');
  write.title = 'Start a new piece from this spark. You write it.';
  write.addEventListener('click', async () => {
    if (!snap.writable) return;
    const id = await op('sparkToPiece', i.id);
    if (!id) return;
    createdHere.add(id); // left empty, it's cleaned up and the spark returns to the backlog
    closeAll();
    openIn('write', id, { focus: true });
  });
  const drop = h('button', 'ghost small', 'Pass');
  drop.title = 'Not going to write this one';
  drop.addEventListener('click', async () => { await foldAway(li); op('setSparkStatus', i.id, 'dropped'); });
  row.append(write, drop);
  return row;
}
function inlineField(placeholder, value, onSave, { multi = false } = {}) {
  const f = h(multi ? 'textarea' : 'input', `field small${multi ? ' area' : ''}`);
  f.placeholder = placeholder;
  f.value = value || '';
  f.maxLength = multi ? 1000 : 300;
  let last = f.value;
  const commit = () => { if (f.value.trim() !== last.trim()) { last = f.value; onSave(f.value); } };
  f.addEventListener('change', commit);
  f.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (!multi || !e.shiftKey)) { e.preventDefault(); f.blur(); }
    if (e.key === 'Escape') { e.stopPropagation(); f.value = last; f.blur(); }
  });
  return f;
}
function logRow(i, s) {
  const row = h('div', 'sp-log');
  const piece = s.piece && article(s.piece);
  if (s.status === 'written' || s.status === 'published') {
    if (piece) {
      const open = h('button', 'sp-piece', piece.title.trim() || 'Untitled piece');
      open.title = 'Open the piece';
      open.addEventListener('click', () => { closeAll(); openIn('write', piece.id); });
      row.append(open);
    }
    row.append(inlineField('Post link, once it’s live', s.publishedLink, (v) => op('setSparkField', i.id, 'publishedLink', v)));
  }
  if (s.status === 'published') {
    if (hostOf(s.publishedLink || '')) {
      const a = h('button', 'sp-source', 'Open post');
      a.append(h('span', 'arrow', '↗'));
      a.addEventListener('click', () => desk.openLink(s.publishedLink));
      row.append(a);
    }
    row.append(inlineField('How did it do? Views, replies, your own feeling.', s.result, (v) => op('setSparkField', i.id, 'result', v), { multi: true }));
  }
  if (s.status === 'dropped') {
    const back = h('button', 'ghost small', 'Back to backlog');
    back.addEventListener('click', () => op('setSparkStatus', i.id, 'backlog'));
    row.append(back);
  }
  return row;
}
function renderTaste() {
  const t = snap.state.taste;
  const rated = snap.state.ideas.filter((i) => i.spark?.ratedAt != null);
  const since = t ? rated.filter((i) => i.spark.ratedAt > t.updated).length : rated.length;
  el.tasteMeta.textContent = t
    ? `Last edited by ${t.by === 'you' ? 'you' : t.by} · ${relDay(t.updated)} · ${plural(since, 'spark')} rated since`
    : `No rules yet · ${plural(rated.length, 'spark')} rated so far`;
  const text = t?.text ?? '';
  const dirty = sp.tasteBase !== null && el.tasteText.value !== sp.tasteBase;
  if (!dirty) { el.tasteText.value = text; sp.tasteBase = text; el.tasteState.textContent = ''; }
  else if (text !== sp.tasteBase) el.tasteState.textContent = `${t?.by === 'you' ? 'Changed' : `${t?.by || 'Your agent'} changed them`} while you were editing. Saving keeps yours.`;
  el.tasteSave.disabled = !snap.writable || el.tasteText.value === (sp.tasteBase ?? '');
}
el.tasteText.addEventListener('input', () => { el.tasteSave.disabled = !snap.writable || el.tasteText.value === (sp.tasteBase ?? ''); });
el.tasteSave.addEventListener('click', async () => {
  const text = el.tasteText.value;
  sp.tasteBase = text;
  await op('setTaste', text);
  el.tasteState.textContent = 'Saved. Your edits are final.';
  el.tasteSave.disabled = true;
});

function renderSparks() {
  const g = sparkGroups();
  const unseen = g.rate.filter((i) => !seen.has(i.id));
  el.badge.hidden = unseen.length === 0;
  for (const b of el.spTabs.querySelectorAll('button')) {
    const n = g[b.dataset.v]?.length;
    const i = b.querySelector('i');
    if (i) i.textContent = n ? String(n) : '';
    b.classList.toggle('on', b.dataset.v === sp.tab);
    b.setAttribute('aria-selected', String(b.dataset.v === sp.tab));
  }
  if (!el.drawerP.classList.contains('open')) return;
  // Never pull a half-typed reason or link out from under you: re-render when you're done.
  const a = document.activeElement;
  if (el.sparkList.contains(a) && a.matches('input, textarea')) { sp.deferred = true; return; }
  sp.deferred = false;
  const taste = sp.tab === 'taste';
  el.tastePane.hidden = !taste;
  el.sparkList.hidden = taste;
  el.spFoot.hidden = !(sp.tab === 'rate' || sp.tab === 'backlog');
  if (taste) { renderTaste(); return; }
  const list = g[sp.tab];
  const fresh = list.map((i) => sp.tab === 'rate' && !seen.has(i.id));
  // Only when the cards changed, and not under the pointer (stable.js): a rating half-done stays open.
  // "Fresh" isn't in the key: it flips 2.5 s after opening, and rebuilding for it closed a rating you'd started.
  const built = rebuild(el.sparkList, keyOf([sp.tab, list]), () => {
    if (!list.length) {
      el.sparkList.append(h('li', 'empty', {
        rate: 'Nothing to rate. New sparks from your agent land here, and your inbox notes go straight to the backlog.',
        backlog: 'The backlog is empty. Rate a spark 🔥, or add a half-thought below.',
        log: 'Sparks you write, publish or pass on end up here, with your reasons.',
      }[sp.tab]));
      return;
    }
    list.forEach((i, n) => el.sparkList.append(sparkCard(i, sp.tab, fresh[n])));
  });
  if (!built && list.length === el.sparkList.children.length) [...el.sparkList.children].forEach((li, n) => li.classList.toggle('fresh', fresh[n]));
}
onSettle(() => { if (el.drawerP.classList.contains('open')) renderSparks(); });
el.sparkList.addEventListener('focusout', () => setTimeout(() => { if (sp.deferred) renderSparks(); }, 0));
el.spTabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-v]');
  if (!b || b.dataset.v === sp.tab) return;
  sp.tab = b.dataset.v;
  store.set('sparkTab', sp.tab);
  document.activeElement?.blur();
  renderSparks();
});
function markSparksSeen() {
  if (sp.tab !== 'rate') return;
  for (const i of snap.state.ideas) seen.add(i.id);
  store.set('seenIdeas', [...seen].slice(-2000));
  el.badge.hidden = true;
}
el.noteInput.addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter' || !el.noteInput.value.trim()) return;
  const id = await op('addNote', el.noteInput.value);
  if (id) seen.add(id);
  el.noteInput.value = '';
  if (sp.tab !== 'backlog') { sp.tab = 'backlog'; store.set('sparkTab', sp.tab); }
  renderSparks();
});
$('#btn-inbox').addEventListener('click', async () => {
  const r = await desk.checkInbox();
  if (!r.added && !r.errors.length) toast('Inbox checked. Nothing new.');
});

// The spark a piece is written from, above its title.
function renderPageSpark() {
  const node = el.pageSpark;
  const i = currentId && snap.state.ideas.find((x) => x.spark?.piece === currentId);
  node.hidden = !i;
  if (!i) return;
  node.querySelector('.ps-tension').textContent = i.text;
  node.querySelector('.ps-question').textContent = i.spark.question || '';
}

// ---------- Covers & YouTube thumbnails ----------
// A "choice" is either a drawn cover {kind:'gen', style, variant, seed} (the seed is frozen when chosen,
// so it doesn't drift as you keep writing) or a Codex image {kind:'image', file, name}, stored in covers/.
let coverVariant = 0;
let coversState = { settings: { smart: true }, available: false, articles: {}, running: null };
const coverEntry = (id = currentId, mode = currentMode) => {
  const e = (id && coversState.articles[id]) || {};
  return isYT(mode) ? (e.youtube || {}) : e;
};
function coverSource(mode = currentMode) {
  const a = article();
  if (!a) return null;
  const d = draftOf(a, mode);
  return (d.title.trim() || d.body.trim()) ? { id: a.id, title: d.title, body: d.body } : null;
}
const genChoice = (a, style) => ({ kind: 'gen', style, variant: coverVariant, seed: seedFrom(a.title, a.body), name: STYLES[style] });
const choiceKey = (c) => (c ? (c.kind === 'gen' ? `gen:${c.style}:${c.variant}:${c.seed.hash}` : `img:${c.hash || c.file}`) : '');
const bitmaps = new Map();
function loadBitmap(file) {
  if (!bitmaps.has(file)) {
    const p = desk.coverImage(file)
      .then((bytes) => createImageBitmap(new Blob([bytes], { type: 'image/png' })))
      .catch((e) => { bitmaps.delete(file); throw e; });
    bitmaps.set(file, p);
    if (bitmaps.size > 30) bitmaps.delete(bitmaps.keys().next().value);
  }
  return bitmaps.get(file);
}
/** Renders a choice onto a 5:2 (X) or 16:9 (YouTube) canvas. Codex images are center-cropped to match. */
async function renderChoice(c, width, mode = currentMode) {
  const ratio = modeRatio(mode);
  if (c.kind === 'gen') return renderCover(c.seed, c.style, c.variant, width || modeExportW(mode), ratio);
  const bmp = await loadBitmap(c.file);
  const sw = Math.min(bmp.width, bmp.height * ratio), sh = sw / ratio;
  const w = Math.round(width || sw), h = Math.round(w / ratio);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, 0, 0, w, h);
  return canvas;
}

function coverCard(choice, i, mode = currentMode) {
  const card = document.createElement('div');
  card.className = 'cover';
  card.style.setProperty('--i', i);
  const holder = document.createElement('div'); holder.className = 'art';
  renderChoice(choice, 1200, mode).then((c) => holder.append(c)).catch(() => holder.classList.add('broken'));
  const label = document.createElement('span'); label.className = 'name'; label.textContent = choice.name || '';
  const actions = document.createElement('div'); actions.className = 'actions';
  const use = document.createElement('button'); use.className = 'use'; use.textContent = isYT(mode) ? 'Use as thumbnail' : 'Use as cover';
  use.addEventListener('click', (e) => { e.stopPropagation(); useCover(card._choice, mode); });
  const copy = document.createElement('button'); copy.className = 'copy'; copy.textContent = 'Copy';
  copy.title = 'Copy the image, ready to paste';
  copy.addEventListener('click', (e) => { e.stopPropagation(); copyChoice(card._choice, mode); });
  actions.append(use, copy);
  makeDraggable(card, () => card._choice, mode);
  const tick = document.createElement('span'); tick.className = 'tick';
  tick.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  card.append(holder, label, actions, tick);
  card._choice = choice;
  card.dataset.key = choiceKey(choice);
  card.classList.toggle('chosen', card.dataset.key === choiceKey(coverEntry(currentId, mode).selected));
  card.addEventListener('click', () => openLightbox(card._choice, mode));
  requestAnimationFrame(() => card.classList.add('in'));
  return card;
}

function markChosen() {
  const key = choiceKey(coverEntry().selected);
  document.querySelectorAll('#overlay-covers .cover').forEach((c) => c.classList.toggle('chosen', c.dataset.key === key));
}

function renderSmart() {
  const sec = $('#smart-section'), grid = $('#smart-grid'), status = $('#smart-status');
  const mode = currentMode, yt = isYT(mode);
  const thing = yt ? 'thumbnails' : 'covers';
  const a = coverSource(mode);
  const on = coversState.settings.smart;
  $('#smart-toggle').checked = !!on;
  $('#smart-toggle').disabled = !coversState.available;
  $('#smart-note').textContent = coversState.available
    ? (yt
      ? 'Once a video has a title and a few sentences, Codex paints three 16:9 thumbnail concepts for it in the background. Only the title and opening notes are sent, through your own Codex sign-in.'
      : 'Once a piece has a title and a few sentences, Codex paints three cover images for it in the background. Only the title and the opening are sent, through your own Codex sign-in.')
    : `Codex isn’t installed on this Mac (no codex command found), so only the ${thing} drawn here are available.`;
  const sug = a ? coverEntry(a.id, mode).suggestions : null;
  const covers = sug?.covers || [];
  sec.hidden = !a || (!covers.length && (!on || !coversState.available));
  if (sec.hidden) return;
  const running = (coversState.running?.id === a.id && coversState.running?.mode === mode) || sug?.status === 'running';
  $('#btn-suggest').hidden = running || !coversState.available;
  $('#btn-suggest').textContent = covers.length ? 'Suggest again' : 'Suggest now';
  if (running) status.textContent = covers.length ? `Codex is painting ${thing}… ${covers.length} of ${covers.length + (sug.pending || 0)} ready.` : `Codex is painting three ${yt ? '16:9 thumbnails for this video' : 'covers for this piece'}… usually under a minute.`;
  else if (covers.length) status.textContent = `Painted by Codex for “${sug.basis.title.trim()}”.` + (sug.error && covers.length < 3 ? ` (${3 - covers.length} didn’t come through: ${sug.error})` : '');
  else if (sug?.status === 'error') status.textContent = `Codex couldn’t paint ${thing}: ${sug.error}`;
  else {
    const words = A.wordCount(a.body);
    status.textContent = !a.title.trim() ? `Give the ${yt ? 'video' : 'piece'} a title and Codex will suggest ${thing}.`
      : words < 60 ? `Codex will suggest ${thing} after a few more sentences (${60 - words} more words).`
      : `Codex will suggest ${thing} when you pause writing.`;
  }
  // Reconcile the grid in place: keep cards that are already there (for the same mode), add new ones, fill the rest with placeholders.
  const sameMode = grid.dataset.mode === mode;
  grid.dataset.mode = mode;
  const want = covers.map((c) => ({ key: choiceKey(c), c }));
  const pending = running ? Math.max(0, sug?.pending ?? 3) : 0;
  const existing = sameMode ? new Map([...grid.children].filter((n) => n.dataset.key).map((n) => [n.dataset.key, n])) : new Map();
  const nodes = want.map(({ key, c }, i) => existing.get(key) || Object.assign(coverCard({ ...c }, i, mode), { title: c.idea || '' }));
  const skeletons = sameMode ? [...grid.querySelectorAll('.skeleton')] : [];
  for (let i = 0; i < pending; i++) {
    let sk = skeletons[i];
    if (!sk) { sk = document.createElement('div'); sk.className = 'cover skeleton'; sk.style.setProperty('--i', nodes.length + i); requestAnimationFrame(() => sk.classList.add('in')); }
    nodes.push(sk);
  }
  // Only when the cards changed: re-inserting the same ones drops hover and can eat a click on a card.
  if (nodes.length !== grid.children.length || nodes.some((n, i) => grid.children[i] !== n)) grid.replaceChildren(...nodes);
  markChosen();
}

function renderCovers(animate) {
  const grid = $('#cover-grid');
  const mode = currentMode, yt = isYT(mode);
  const a = coverSource(mode);
  renderSmart();
  if (!a) {
    grid.innerHTML = `<div class="covers-empty">Write a little first. ${yt ? 'Thumbnails' : 'Covers'} are drawn from your words.</div>`;
    grid.dataset.mode = '';
    $('#btn-shuffle').hidden = true;
    $('#covers-caption').textContent = yt ? 'Every thumbnail is 16:9.' : 'Every cover is 5:2, with no text.';
    return;
  }
  $('#btn-shuffle').hidden = false;
  $('#covers-caption').textContent = yt
    ? `For “${a.title.trim() || 'Untitled'}”. Every thumbnail is 16:9.`
    : `For “${a.title.trim() || 'Untitled'}”. Every cover is 5:2, with no text.`;
  if (animate || grid.dataset.mode !== mode || grid.children.length !== STYLES.length) {
    grid.innerHTML = '';
    grid.dataset.mode = mode;
    STYLES.forEach((_, i) => grid.append(coverCard(genChoice(a, i), i + 3, mode)));
  } else markChosen();
}
$('#btn-shuffle').addEventListener('click', () => {
  coverVariant++;
  const mode = currentMode;
  const a = coverSource(mode);
  if (!a) return;
  // Crossfade each card in place: the new composition blurs in over the old one.
  [...$('#cover-grid').children].forEach((card, i) => {
    setTimeout(() => {
      const choice = genChoice(a, i);
      const art = card.querySelector('.art');
      const next = renderCover(choice.seed, i, coverVariant, 1200, modeRatio(mode));
      art.querySelectorAll('canvas.incoming').forEach((c) => c.remove());
      next.className = 'incoming';
      art.append(next);
      requestAnimationFrame(() => requestAnimationFrame(() => next.classList.add('shown')));
      setTimeout(() => {
        if (!next.isConnected) return;
        [...art.querySelectorAll('canvas')].filter((c) => c !== next).forEach((c) => c.remove());
        next.className = '';
      }, 700);
      card._choice = choice;
      card.dataset.key = choiceKey(choice);
      card.classList.toggle('chosen', card.dataset.key === choiceKey(coverEntry(currentId, mode).selected));
    }, i * 50);
  });
});
$('#btn-suggest').addEventListener('click', async () => {
  const mode = currentMode;
  const a = coverSource(mode);
  if (!a) return;
  const r = await desk.suggestCovers(a.id, mode);
  if (!r.ok) toast(r.error, 'error');
});
$('#smart-toggle').addEventListener('change', async (e) => {
  coversState = await desk.coverSettings({ smart: e.target.checked });
  renderSmart();
});

async function exportChoice(choice, mode = currentMode) {
  const a = coverSource(mode);
  const canvas = await renderChoice(choice, choice.kind === 'gen' ? modeExportW(mode) : null, mode);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const suffix = isYT(mode) ? ' (16x9)' : '';
  const name = `${((a && a.title.trim()) || (isYT(mode) ? 'thumbnail' : 'cover')).slice(0, 40)} – ${choice.name || 'cover'}${suffix}`;
  const saved = await desk.exportCover(bytes, name);
  if (saved) toast(`Saved ${saved.split('/').pop()}`);
  return saved;
}
const exportCover = (style, mode = currentMode) => { const a = coverSource(mode); return a ? exportChoice(genChoice(a, style), mode) : null; };

// ---------- Covers out of the app: copy, or drag straight into X / YouTube ----------
// Nothing is saved anywhere you'd have to clean up: Copy puts the image on the clipboard; dragging hands the
// browser a file rendered into a temporary folder (overwritten each time).
async function choicePNG(choice, mode = currentMode) {
  const canvas = await renderChoice(choice, choice.kind === 'gen' ? modeExportW(mode) : null, mode);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}
const coverFileName = (a, choice, mode) => `${((a && draftOf(a, mode).title.trim()) || (isYT(mode) ? 'thumbnail' : 'cover')).slice(0, 50)} – ${isYT(mode) ? 'thumbnail' : 'cover'}`;
async function copyChoice(choice, mode = currentMode) {
  if (!choice) return false;
  try {
    const ok = await desk.copyImage(await choicePNG(choice, mode));
    if (!ok) throw new Error('empty image');
    toast(`${isYT(mode) ? 'Thumbnail' : 'Cover'} copied. Paste it, or drag it straight in.`);
    return true;
  } catch (e) { toast(`Couldn’t copy: ${e.message}`, 'error'); return false; }
}
let lastDragFile = null; // for the end-to-end test
const dragFiles = new Map(); // mode + choice key -> path of a rendered PNG, ready for a drag
async function prepareDrag(choice, mode, a = article()) {
  if (!choice) return null;
  const key = `${mode}:${choiceKey(choice)}`;
  if (!dragFiles.has(key)) {
    const p = choicePNG(choice, mode).then((bytes) => desk.prepareDrag(bytes, coverFileName(a, choice, mode)));
    p.catch(() => dragFiles.delete(key));
    dragFiles.set(key, p);
  }
  return dragFiles.get(key);
}
/**
 * Lets a cover be dragged out of the app. The file is prepared on hover, so it's ready when the drag starts.
 * `mode` and `getArticle` may be functions (read when hovered).
 */
function makeDraggable(node, getChoice, mode, getArticle = article) {
  const val = (v) => (typeof v === 'function' ? v() : v);
  node.draggable = true;
  let ready = null;
  node.addEventListener('mouseenter', async () => { ready = null; ready = lastDragFile = await prepareDrag(getChoice(), val(mode), val(getArticle)).catch(() => null); });
  node.addEventListener('dragstart', (e) => {
    e.preventDefault();
    if (ready) desk.startDrag({ file: ready });
    else toast('One moment, getting the image ready… then drag again.');
  });
}

async function useCover(choice, mode = currentMode) {
  const a = coverSource(mode);
  if (!a) return;
  const { idea, ...keep } = choice;
  heroHoldUntil = Date.now() + 600; // let the panel close first; renderHero below animates the change
  coversState = await desk.selectCover(a.id, keep, mode);
  closeOverlays();
  el.scroller.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => renderHero({ animate: true }), 260);
}

let lbChoice = null;
let lbMode = 'x';
async function openLightbox(choice, mode = currentMode) {
  lbChoice = choice;
  lbMode = mode;
  $('#lightbox').classList.toggle('yt', isYT(mode));
  $('#lb-use').textContent = isYT(mode) ? 'Use as thumbnail' : 'Use as cover';
  const src = await renderChoice(choice, isYT(mode) ? 1920 : 2400, mode);
  const c = $('#lightbox-canvas');
  c.width = src.width; c.height = src.height;
  c.getContext('2d').drawImage(src, 0, 0);
  $('#lb-name').textContent = choice.name || '';
  $('#lightbox').classList.add('open');
}
$('#lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') $('#lightbox').classList.remove('open'); });
$('#lb-export').addEventListener('click', () => lbChoice && exportChoice(lbChoice, lbMode));
$('#lb-copy').addEventListener('click', () => lbChoice && copyChoice(lbChoice, lbMode));
makeDraggable($('#lightbox-canvas'), () => lbChoice, () => lbMode);
$('#lb-use').addEventListener('click', () => lbChoice && useCover(lbChoice, lbMode));

// ---------- The chosen cover/thumbnail, at the top of the page ----------
let heroKey = '';
let heroHoldUntil = 0;
async function renderHero({ animate = false } = {}) {
  const hero = $('#page-cover');
  const mode = currentMode;
  const sel = coverEntry(currentId, mode).selected;
  const key = sel ? `${currentId}:${mode}:${choiceKey(sel)}` : '';
  if (key === heroKey) return;
  heroKey = key;
  if (!sel) { hero.classList.remove('on'); return; }
  const canvas = await renderChoice(sel, 1800, mode).catch(() => null);
  if (!canvas) { if (heroKey === key) heroKey = ''; return; }
  if (heroKey !== key) return;
  const art = $('#page-cover .pc-art');
  if (animate && hero.classList.contains('on')) {
    // swap: new art blurs in over the old one
    canvas.className = 'incoming';
    art.append(canvas);
    requestAnimationFrame(() => requestAnimationFrame(() => canvas.classList.add('shown')));
    setTimeout(() => { [...art.querySelectorAll('canvas')].filter((x) => x !== canvas).forEach((x) => x.remove()); canvas.className = ''; }, 700);
  } else {
    art.replaceChildren(canvas);
    if (animate) { hero.classList.remove('on'); void hero.offsetWidth; }
    hero.classList.add('on');
  }
}
$('#pc-change').addEventListener('click', () => openOverlay('covers'));
$('#pc-copy').addEventListener('click', () => copyChoice(coverEntry().selected, currentMode));
makeDraggable($('#page-cover .pc-art'), () => coverEntry().selected, () => currentMode);
$('#pc-remove').addEventListener('click', async () => {
  const a = article();
  if (!a) return;
  coversState = await desk.selectCover(a.id, null, currentMode);
  renderHero();
});

// ---------- "Covers suggested" notice, sliding softly from the top ----------
let noticeTimer = null;
async function showCoverNotice(id, mode = 'x') {
  const a = article(id);
  const sug = coverEntry(id, mode).suggestions;
  if (!a || !sug?.covers?.length) return;
  const d = draftOf(a, mode);
  const n = $('#cover-notice');
  n.classList.toggle('yt', isYT(mode));
  const thumbs = n.querySelector('.thumbs');
  thumbs.replaceChildren();
  for (const c of sug.covers.slice(0, 3)) {
    const t = await renderChoice(c, 240, mode).catch(() => null);
    if (t) thumbs.append(t);
  }
  n.querySelector('.what').textContent = `${sug.covers.length} ${isYT(mode) ? 'thumbnails' : 'covers'} for “${d.title.trim()}”`;
  n.dataset.id = id;
  n.dataset.mode = mode;
  n.classList.add('show');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(hideCoverNotice, 9000);
}
function hideCoverNotice() { $('#cover-notice').classList.remove('show'); }
$('#cover-notice').addEventListener('mouseenter', () => clearTimeout(noticeTimer));
$('#cover-notice').addEventListener('mouseleave', () => { noticeTimer = setTimeout(hideCoverNotice, 3000); });
$('#cover-notice').addEventListener('click', () => {
  const n = $('#cover-notice');
  const id = n.dataset.id;
  const mode = n.dataset.mode === 'youtube' ? 'youtube' : 'x';
  hideCoverNotice();
  if (id && (id !== currentId || step !== 'write' || home)) openIn('write', id, { mode });
  if (mode !== currentMode) setMode(mode);
  openOverlay('covers');
});

desk.onCovers(({ covers, id, status, mode = 'x' }) => {
  coversState = covers;
  $('#btn-covers').classList.toggle('drawing', !!covers.running);
  if ($('#overlay-covers').classList.contains('open')) { renderSmart(); markChosen(); }
  if ((id === null || (id === currentId && mode === currentMode)) && Date.now() > heroHoldUntil) renderHero({ animate: true });
  renderArticles();
  if (status === 'ready' && !($('#overlay-covers').classList.contains('open') && mode === currentMode)) showCoverNotice(id, mode);
});

// ---------- Copy: the whole piece, formatted, in one click ----------
// X mode copies the body as rich text (headings, subheadings, dividers, paragraphs and the images
// themselves), the way X's article editor and Google Docs/Notion take a paste. The title and cover go
// in their own fields on X, so they're one more click in the tray that opens under the button.
async function copyArticle() {
  const a = article();
  const body = draftOf(a).body;
  if (!a || !body.trim()) { toast(`Nothing to copy yet. ${isYT() ? 'Write the description first.' : 'Write a little first.'}`); return; }
  const blocks = parseBody(body);
  let what;
  if (isYT()) {
    await desk.copy({ text: plainCopy(body) });
    what = 'Description copied';
  } else {
    const imgs = blocks.filter((b) => b.t === 'img');
    await Promise.all(imgs.map((b) => loadImage(b.hash, b.ext).catch(() => null)));
    const forms = clipboardForms(blocks, { imageSrc: (b) => imageData.get(b.hash) || null });
    await desk.copy({ text: forms.plain, html: forms.html });
    const parts = [];
    const n = (t) => blocks.filter((b) => b.t === t && (b.t === 'hr' || b.t === 'img' || b.text.trim())).length;
    if (n('h1') + n('h2')) parts.push(plural(n('h1') + n('h2'), 'heading'));
    if (n('hr')) parts.push(plural(n('hr'), 'divider'));
    if (imgs.length) parts.push(plural(imgs.length, 'image'));
    what = 'Article copied';
    $('#copy-tray .ct-sub').textContent = `${plural(A.wordCount(body), 'word')}${parts.length ? ` · ${parts.join(' · ')}` : ''}. Paste it into the body.`;
  }
  if (isYT()) $('#copy-tray .ct-sub').textContent = 'Plain text, ready for the description box.';
  showCopyTray(what);
  return true;
}
async function copyTitle() {
  const t = draftOf(article()).title.trim();
  if (!t) { toast('This piece has no title yet.'); return; }
  await desk.copy({ text: t });
  toast('Title copied');
}
async function copyCover() {
  const sel = coverEntry().selected;
  if (!sel) { toast(`No ${isYT() ? 'thumbnail' : 'cover'} chosen yet. Pick one with ⌘K.`); return; }
  return copyChoice(sel, currentMode);
}

let trayTimer = null;
function showCopyTray(what) {
  const tray = $('#copy-tray');
  tray.querySelector('.ct-what').textContent = what;
  const sel = coverEntry().selected;
  $('#ct-cover').hidden = !sel;
  $('#ct-title').hidden = !draftOf(article()).title.trim();
  const thumb = tray.querySelector('.ct-cover-thumb');
  thumb.replaceChildren();
  thumb.hidden = !sel;
  if (sel) renderChoice(sel, 360).then((c) => thumb.append(c)).catch(() => { thumb.hidden = true; });
  tray.classList.remove('show'); void tray.offsetWidth; tray.classList.add('show');
  clearTimeout(trayTimer);
  trayTimer = setTimeout(hideCopyTray, 5000);
}
const trayOpen = () => $('#copy-tray').classList.contains('show');
function hideCopyTray() { clearTimeout(trayTimer); $('#copy-tray').classList.remove('show'); }
// It goes away on its own, and on any sign you've moved on: a click elsewhere, Escape, typing, or leaving the app.
$('#copy-tray').addEventListener('mouseenter', () => clearTimeout(trayTimer));
$('#copy-tray').addEventListener('mouseleave', () => { if (trayOpen()) trayTimer = setTimeout(hideCopyTray, 1500); });
$('#ct-close').addEventListener('click', hideCopyTray);
addEventListener('mousedown', (e) => { if (trayOpen() && !e.target.closest('#copy-tray, #btn-copy')) hideCopyTray(); }, true);
addEventListener('keydown', (e) => { if (trayOpen() && !e.metaKey) hideCopyTray(); }, true);
addEventListener('blur', () => { if (trayOpen()) hideCopyTray(); });
$('#btn-copy').addEventListener('click', copyArticle);
$('#ct-title').addEventListener('click', copyTitle);
$('#ct-cover').addEventListener('click', copyCover);
makeDraggable($('#copy-tray .ct-cover-thumb'), () => coverEntry().selected, () => currentMode);

// ---------- Posted / unposted, per version (the X article and the YouTube video are separate) ----------
// Marked from Your writing: a piece that's posted everywhere settles out of the list.
async function togglePosted(id = currentId, mode = currentMode) {
  const a = article(id);
  if (!a) return;
  const on = !isPosted(a, mode);
  await op('setPosted', id, mode, on);
  if (on) {
    const now = article(id);
    if (now && isSettled(now, 'all')) toast('Posted. It’s settled, out of your list.');
    else toast(`Posted on ${isYT(mode) ? 'YouTube' : 'X'}. It stays in your list until the ${isYT(mode) ? 'article' : 'video'} is posted too.`);
    if (isYT(mode)) publishStep.posted(id).catch((e) => toast(`Not archived: ${e?.message || e}`, 'error'));
  }
  renderArticles();
}
publishStep.setup({ toast, go: (area, id) => openIn(area, id), posted: (id) => isPosted(article(id), 'youtube'), togglePosted: (id) => togglePosted(id, 'youtube'), title: (id) => { const a = article(id); return shortOf(id) ? videos.get(id)?.title || shortTitle(shortOf(id)) : a?.youtube?.title?.trim() || a?.title?.trim() || ''; } });

// ---------- Sync ----------
function renderSync(s) {
  if (!s) return;
  snap.sync = s;
  for (const d of [el.syncDot, el.syncDot2]) d.className = `sync-dot ${s.status}`;
  el.syncMsg.textContent = s.message;
  $('#btn-sync').title = s.message;
  const on = s.config.enabled;
  $('#sync-off').hidden = !on;
  $('#sync-now').hidden = !on;
  $('#sync-on').textContent = on ? 'Save' : 'Turn on';
}
$('#sync-on').addEventListener('click', async () => {
  const r = await desk.setSync({ serverURL: el.syncUrl.value, enabled: true });
  if (!r.ok) { el.syncMsg.textContent = r.error; el.syncDot2.className = 'sync-dot error'; } else renderSync(r.sync);
});
$('#sync-off').addEventListener('click', async () => { const r = await desk.setSync({ serverURL: el.syncUrl.value, enabled: false }); if (r.ok) renderSync(r.sync); });
$('#sync-now').addEventListener('click', async () => renderSync(await desk.syncNow()));

// ---------- Remote Edit ----------
let remoteEditState = null;
function suggestedRemoteUrl() {
  const s = snap?.sync?.config?.serverURL || '';
  if (!s) return 'http://my-mac:8767';
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.hostname}:8767`;
  } catch { return 'http://my-mac:8767'; }
}
function renderRemoteEdit(st, { fillInputs = false } = {}) {
  if (!st) return;
  remoteEditState = st;
  const c = st.client || {};
  const h = st.host || {};
  const dot = $('#re-dot');
  const msg = $('#re-msg');
  if (dot) dot.className = `sync-dot ${c.status || 'off'}`;
  if (msg) msg.textContent = c.message || (c.enabled ? 'Connected' : 'Editing locally on this Mac');
  const urlEl = $('#re-url');
  const tokEl = $('#re-token');
  if (urlEl) {
    urlEl.placeholder = `${suggestedRemoteUrl()} or paste pairing link`;
    if (fillInputs || (!document.activeElement || document.activeElement !== urlEl)) {
      if (fillInputs) urlEl.value = c.url || '';
    }
  }
  if (tokEl) {
    tokEl.placeholder = c.hasToken ? 'Saved token (leave blank to keep)' : 'Access token';
    if (fillInputs) tokEl.value = '';
  }
  const offBtn = $('#re-off');
  const onBtn = $('#re-on');
  const updBtn = $('#re-update');
  if (offBtn) offBtn.hidden = !c.enabled;
  if (updBtn) updBtn.hidden = !c.enabled;
  if (onBtn) onBtn.textContent = c.enabled ? 'Save' : 'Connect';

  const hostToggle = $('#re-host-toggle');
  const hostPort = $('#re-host-port');
  const hostLan = $('#re-host-lan');
  const hostMsg = $('#re-host-msg');
  const hostPair = $('#re-host-pair');
  const pairIn = $('#re-pairing');
  if (hostToggle) hostToggle.checked = !!h.enabled;
  if (hostLan) hostLan.checked = !!h.allowLan;
  if (hostPort && (fillInputs || document.activeElement !== hostPort)) hostPort.value = String(h.port || 8767);
  if (hostMsg) {
    if (h.error) hostMsg.textContent = `Error: ${h.error}`;
    else if (h.listening) hostMsg.textContent = `Listening on ${h.url} (${h.allowLan ? 'Tailscale & LAN' : 'Tailscale only'})`;
    else hostMsg.textContent = 'Off · Tailscale only by default';
  }
  if (hostPair) hostPair.hidden = !h.enabled || !h.pairing;
  if (pairIn) pairIn.value = h.pairing || '';
}
$('#re-url')?.addEventListener('input', () => {
  const raw = $('#re-url').value;
  const hash = raw.indexOf('#');
  if (hash > 0) {
    const base = raw.slice(0, hash).trim();
    const tok = raw.slice(hash + 1).trim();
    if (tok) {
      $('#re-url').value = base;
      $('#re-token').value = tok;
    }
  }
});
$('#re-test')?.addEventListener('click', async () => {
  const btn = $('#re-test');
  btn.disabled = true;
  $('#re-dot').className = 'sync-dot syncing';
  $('#re-msg').textContent = 'Testing connection…';
  try {
    const r = await desk.remoteEdit.test({ url: $('#re-url').value, token: $('#re-token').value });
    if (r.ok) {
      $('#re-dot').className = 'sync-dot ok';
      $('#re-msg').textContent = `Reachable: ${r.host} (Content Desk ${r.version || ''})`.trim();
    } else {
      $('#re-dot').className = 'sync-dot error';
      $('#re-msg').textContent = r.error || 'Could not connect';
    }
  } finally { btn.disabled = false; }
});
$('#re-on')?.addEventListener('click', async () => {
  const btn = $('#re-on');
  btn.disabled = true;
  $('#re-dot').className = 'sync-dot syncing';
  $('#re-msg').textContent = 'Connecting…';
  try {
    const r = await desk.remoteEdit.setClient({ enabled: true, url: $('#re-url').value, token: $('#re-token').value });
    if (!r.ok) {
      $('#re-dot').className = 'sync-dot error';
      $('#re-msg').textContent = r.error || 'Could not connect';
    } else {
      renderRemoteEdit(r.remote, { fillInputs: true });
      toast(`Connected to ${r.health?.host || 'remote Mac'}`);
    }
  } finally { btn.disabled = false; }
});
$('#re-off')?.addEventListener('click', async () => {
  const r = await desk.remoteEdit.setClient({ enabled: false });
  if (r.ok) {
    renderRemoteEdit(r.remote, { fillInputs: true });
    toast('Switched back to local editing');
  }
});
$('#re-update')?.addEventListener('click', () => {
  closeOverlays();
  checkUpdates();
});
async function applyHostChange({ rotateToken = false } = {}) {
  const enabled = $('#re-host-toggle').checked;
  const allowLan = !!$('#re-host-lan')?.checked;
  const rawPort = Number($('#re-host-port').value);
  if (!Number.isInteger(rawPort) || rawPort < 1024 || rawPort > 65535) {
    toast('Choose a port between 1024 and 65535.', 'error');
    if (remoteEditState) renderRemoteEdit(remoteEditState, { fillInputs: true });
    return;
  }
  try {
    const r = await desk.remoteEdit.setHost({ enabled, port: rawPort, rotateToken, allowLan });
    if (r.remote) renderRemoteEdit(r.remote, { fillInputs: true });
    if (!r.ok) toast(r.error || 'Could not update Remote Edit host', 'error');
    else if (rotateToken) toast('Access token rotated');
  } catch (e) {
    toast(e?.message || String(e), 'error');
    desk.remoteEdit.status().then((st) => renderRemoteEdit(st, { fillInputs: true })).catch(() => {});
  }
}
$('#re-host-toggle')?.addEventListener('change', () => applyHostChange());
$('#re-host-lan')?.addEventListener('change', () => applyHostChange());
$('#re-host-port')?.addEventListener('change', () => { if ($('#re-host-toggle').checked) applyHostChange(); });
$('#re-rotate')?.addEventListener('click', () => applyHostChange({ rotateToken: true }));
$('#re-copy')?.addEventListener('click', async () => {
  const val = $('#re-pairing').value;
  if (!val) return;
  await desk.copy({ text: val });
  toast('Pairing link copied');
});

// ---------- Areas: Write, Record, Edit, Publish, and Brand ----------
// Write is the desk (article, script, covers); Record is the camera and mic (record.js); Edit & export is the
// editing agent and a small editor (edit.js), and all your videos at a glance (overview.js); Publish is what goes
// with the video on YouTube, and its archive (publish.js). Each has its own list of videos (rail.js) and its own
// current one. Brand is about all of them, so it has neither (brand.js).
const STEPS = ['write', 'record', 'edit', 'publish', 'brand'];
let step = STEPS.includes(store.get('step', 'write')) ? store.get('step', 'write') : 'write';
function projectTitle(a = article()) {
  if (!a) return '';
  return a.title.trim() || a.youtube?.title?.trim() || 'Untitled project';
}
function titleOf(id) {
  const name = projectTitle(article(articleOf(id)));
  return shortOf(id) ? `${videos.get(id)?.title || shortTitle(shortOf(id))} (short of ${name})` : name;
}
function renderProjectName() {
  const id = step === 'write' || step === 'brand' ? null : currentOf();
  $('#project-name').textContent = id ? titleOf(id) : '';
}
/** The nav shows where you are; the pill moves under it (the words are of different widths). */
function markStep() {
  const at = home ? 'home' : step;
  for (const b of document.querySelectorAll('#steps .step')) {
    const on = b.dataset.step === at;
    b.classList.toggle('active', on);
    if (on) { b.setAttribute('aria-current', 'page'); $('#steps').style.setProperty('--x', `${b.offsetLeft}px`); $('#steps').style.setProperty('--w', `${b.offsetWidth}px`); }
    else b.removeAttribute('aria-current');
  }
}
addEventListener('resize', markStep);
document.fonts?.ready.then(() => markStep());
async function setStep(next, { initial = false } = {}) {
  if (next === 'home') { if (!home) showHome(true); return; }
  if (!STEPS.includes(next)) return;
  if (home && !initial) { showHome(false, { step: next }); return; }
  if (next === step && !initial) return;
  const prev = step;
  step = next;
  store.set('step', step);
  closeAll();
  el.body.classList.remove('writing');
  if (prev === 'write' && step !== 'write') rememberWriting();
  for (const k of STEPS) el.body.classList.toggle(`step-${k}`, k === step);
  markStep();
  renderProjectName();
  if (prev === 'record' && step !== 'record') record.leave();
  if (prev === 'edit' && step !== 'edit') { editStep.leave(); overview.leave(); }
  if (prev === 'publish' && step !== 'publish') publishStep.leave();
  if (prev === 'brand' && step !== 'brand') brandPage.leave();
  if (step === 'brand' && !home) brandPage.enter();
  drawLists();
  await enterArea();
  if (step === 'write' && !home && !initial) restoreWriting();
}
document.querySelectorAll('#steps .step').forEach((b) => b.addEventListener('click', () => (b.dataset.step === 'home' ? openDrawer('articles') : setStep(b.dataset.step))));
$('#project-folder').addEventListener('click', async () => {
  const id = currentOf() || await ensureArticle();
  showProjectFolder(id);
});
$('#motion-gallery').addEventListener('click', () => editStep.openGallery());
$('#project-name').addEventListener('click', () => showProjectFolder(currentOf()));
record.onChange(() => $('#steps').classList.toggle('recording', record.recording));
desk.onProject(({ id, folder }) => { if (id === areas.get('record')) record.setFolder(folder); });

// ---------- Projects: the home page (and the page Content Desk opens on) ----------
let home = true;
function renderHomeHead() {
  const all = snap.state.articles;
  const open = all.filter((a) => !isSettled(a, 'all')).length;
  $('#home-sub').textContent = !all.length ? 'Start your first project: write it, record it, then edit and export.'
    : `${plural(open, 'project')} in progress${all.length > open ? ` · ${all.length - open} posted` : ''}`;
}
function showHome(on, { step: want } = {}) {
  if (on && !home) { record.leave(); editStep.leave(); overview.leave(); publishStep.leave(); brandPage.leave(); }
  if (!on && selecting) setSelecting(false);
  if (on && !home && step === 'write') rememberWriting();
  home = on;
  el.body.classList.toggle('home', on);
  closeOverlays();
  el.drawerP.classList.remove('open');
  el.body.classList.remove('drawer-open', 'writing');
  markStep();
  if (on) {
    if (document.activeElement && document.activeElement !== el.filter) document.activeElement.blur();
    resetList();
    renderArticles();
    drawLists();
    return;
  }
  const before = step;
  setStep(want || step, { initial: true });
  if (step === 'write' && before === 'write') restoreWriting();
}
$('#home-new').addEventListener('click', newPiece);
brandPage.setup({ toast });

// ---------- Drawers & overlays ----------
function openDrawer(which) {
  if (which === 'articles') { showHome(true); return; }
  const d = which === 'articles' ? el.drawerA : el.drawerP;
  const other = which === 'articles' ? el.drawerP : el.drawerA;
  closeOverlays();
  other.classList.remove('open');
  const opening = !d.classList.contains('open');
  d.classList.toggle('open', opening);
  el.body.classList.toggle('drawer-open', opening);
  el.body.classList.remove('writing');
  if (!opening) return;
  if (which === 'articles') { resetList(); renderArticles(); }
  else {
    // New sparks waiting: open on them.
    if (sparkGroups().rate.some((i) => !seen.has(i.id))) { sp.tab = 'rate'; store.set('sparkTab', sp.tab); }
    renderSparks();
    setTimeout(markSparksSeen, 2500);
  }
}
function closeDrawers() {
  el.drawerA.classList.remove('open'); el.drawerP.classList.remove('open');
  el.body.classList.remove('drawer-open');
}
function openOverlay(id) {
  closeDrawers();
  const o = $(`#overlay-${id}`);
  const opening = !o.classList.contains('open');
  closeOverlays();
  if (!opening) return;
  o.classList.add('open');
  el.body.classList.remove('writing');
  if (id === 'momentum') { renderMomentum(true); flame.start(); }
  if (id === 'covers') renderCovers(true);
  if (id === 'sync') {
    el.syncUrl.value = snap.sync.config.serverURL || 'http://my-mac:8765';
    renderSync(snap.sync);
    desk.remoteEdit.status().then((st) => renderRemoteEdit(st, { fillInputs: true })).catch(() => {});
    setTimeout(() => el.syncUrl.focus(), 50);
  }
}
function closeOverlays() {
  const momentumWasOpen = $('#overlay-momentum').classList.contains('open');
  document.querySelectorAll('.overlay.open').forEach((o) => o.classList.remove('open'));
  $('#lightbox').classList.remove('open');
  if (momentumWasOpen) {
    // keep the flame alive while the sheet fades, then stop it and the heat-map shimmer
    setTimeout(() => { if (!$('#overlay-momentum').classList.contains('open')) { flame.stop(); $('#heat').classList.remove('in'); } }, 500);
  }
}
function closeAll() { closeDrawers(); closeOverlays(); }
const anyOpen = () => document.querySelector('.overlay.open, .drawer.open, #lightbox.open');

document.querySelectorAll('.overlay').forEach((o) => o.addEventListener('mousedown', (e) => { if (e.target === o) closeOverlays(); }));
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeOverlays));
document.querySelectorAll('[data-reveal]').forEach((b) => b.addEventListener('click', () => desk.reveal(b.dataset.reveal)));
$('#scrim').addEventListener('click', closeDrawers);
$('#btn-sparks').addEventListener('click', () => openDrawer('sparks'));
$('#btn-covers').addEventListener('click', () => openOverlay('covers'));
$('#btn-sync').addEventListener('click', () => openOverlay('sync'));
$('#momentum-chip').addEventListener('click', () => openOverlay('momentum'));
$('#mode-x').addEventListener('click', () => setMode('x'));
$('#mode-youtube').addEventListener('click', () => setMode('youtube'));

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if ($('#lightbox').classList.contains('open')) $('#lightbox').classList.remove('open');
    else if (anyOpen()) closeAll();
    else if (selecting) setSelecting(false);
    else if (home && article() && !el.filter.value) showHome(false);
    else el.body.classList.remove('writing');
  }
});

// Peek: rest the pointer on the left edge to reveal your writing.
let edgeTimer = null;
addEventListener('mousemove', (e) => {
  // (The projects list is a page of its own now; nothing peeks in from the edge.)
  clearTimeout(edgeTimer); edgeTimer = null;
});

const updateDialog = $('#update-dialog');
const updateStatus = $('#update-status');
const updateInstall = $('#update-install');
const updateClose = $('#update-close');
const updateRemoteBox = $('#update-remote');
const updateRemoteHeading = $('#update-remote-heading');
const updateRemoteStatus = $('#update-remote-status');
const updateRemoteInstall = $('#update-remote-install');
let checking = false;
async function checkRemoteHostUpdate() {
  if (!remoteEditState && desk.remoteEdit?.status) {
    try { renderRemoteEdit(await desk.remoteEdit.status()); } catch {}
  }
  const client = remoteEditState?.client;
  if (!client?.enabled) {
    if (updateRemoteBox) updateRemoteBox.hidden = true;
    return;
  }
  const label = client.hostName || 'Remote Mac';
  updateRemoteBox.hidden = false;
  updateRemoteHeading.textContent = `Remote host · ${label}`;
  updateRemoteInstall.hidden = true;
  updateRemoteStatus.textContent = `Checking ${label} for updates…`;
  try {
    const r = await desk.remoteEdit.checkUpdate();
    const host = r?.host || label;
    updateRemoteHeading.textContent = `Remote host · ${host}`;
    if (!r?.ok) {
      updateRemoteStatus.textContent = r?.error || `Could not check ${host} for updates.`;
      return;
    }
    if (r.available) {
      updateRemoteStatus.textContent = `Version ${r.available} is available on ${host} (currently ${r.current}).`;
      updateRemoteInstall.textContent = `Update ${host}`;
      updateRemoteInstall.dataset.version = r.available;
      updateRemoteInstall.dataset.host = host;
      updateRemoteInstall.hidden = false;
    } else {
      updateRemoteStatus.textContent = `${host} is up to date (${r.current}).`;
      updateRemoteInstall.dataset.version = '';
    }
  } catch (e) {
    updateRemoteStatus.textContent = `Could not check ${label} for updates. ` + e;
  }
}
async function checkUpdates() {
  if (!updateDialog.open) updateDialog.showModal();
  if (checking || updateClose.disabled) return;
  checking = true;
  updateInstall.hidden = true;
  updateStatus.textContent = 'Checking GitHub for updates…';
  try {
    const localP = window.__TAURI__.core.invoke('app_update', { install: null })
      .then(({ current, available }) => {
        updateStatus.textContent = available
          ? `Version ${available} is available. You have ${current}. Content Desk will verify the download and restart.`
          : `Content Desk ${current} is up to date.`;
        updateInstall.hidden = !available;
        updateInstall.dataset.version = available || '';
      })
      .catch((e) => { updateStatus.textContent = 'Could not check for updates. ' + e; });
    await Promise.all([localP, checkRemoteHostUpdate()]);
  } finally { checking = false; }
}
$('#btn-update').onclick = checkUpdates;
updateClose.onclick = () => updateDialog.close();
updateDialog.oncancel = e => { if (updateClose.disabled) e.preventDefault(); };
updateDialog.onkeydown = e => e.stopPropagation();
updateRemoteInstall.onclick = async () => {
  const version = updateRemoteInstall.dataset.version;
  const host = updateRemoteInstall.dataset.host || remoteEditState?.client?.hostName || 'Remote Mac';
  if (!version) return;
  updateClose.disabled = true;
  updateInstall.disabled = true;
  updateRemoteInstall.hidden = true;
  updateRemoteStatus.textContent = `Downloading and verifying ${version} on ${host}…`;
  try {
    const r = await desk.remoteEdit.installUpdate(version);
    if (!r?.ok) {
      updateRemoteStatus.textContent = `Remote update stopped. ${r?.error || 'Unknown error'}`;
      updateRemoteInstall.hidden = false;
      return;
    }
    updateRemoteStatus.textContent = `${host} installed ${r.installed || version} and is restarting…`;
    // Wait for the host to relaunch on the new version so the user knows it's ready.
    let reconnected = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      try {
        const h = await desk.remoteEdit.hostHealth();
        if (h?.ok && h.version === (r.installed || version)) {
          reconnected = true;
          updateRemoteStatus.textContent = `${host} updated to ${h.version} and is back online.`;
          desk.remoteEdit.status?.().then((st) => renderRemoteEdit(st)).catch(() => {});
          break;
        }
      } catch {}
    }
    if (!reconnected) {
      updateRemoteStatus.textContent = `${host} is restarting into ${r.installed || version}. It will reconnect automatically once ready.`;
    }
  } catch (e) {
    updateRemoteStatus.textContent = 'Remote update stopped. ' + e;
    updateRemoteInstall.hidden = false;
  } finally {
    updateClose.disabled = false;
    updateInstall.disabled = false;
  }
};
updateInstall.onclick = async () => {
  updateClose.disabled = true;
  updateInstall.hidden = true;
  updateRemoteInstall.disabled = true;
  updateStatus.textContent = 'Downloading and verifying the update…';
  try {
    await queue;
    await editStep.prepareUpdate();
    await publishStep.settle();
    await window.__TAURI__.core.invoke('app_update', { install: updateInstall.dataset.version });
    updateStatus.textContent = 'No newer version available.';
  } catch (e) { updateStatus.textContent = 'Update stopped. ' + e; }
  finally { updateClose.disabled = false; updateRemoteInstall.disabled = false; }
};

desk.onCommand((c) => {
  if (c === 'app-update') return checkUpdates();
  if (updateDialog.open) return;
  ({ new: newPiece, articles: () => openDrawer('articles'), prompts: () => openDrawer('sparks'),
     covers: () => openOverlay('covers'), momentum: () => openOverlay('momentum'), sync: () => openOverlay('sync'),
     mode: () => setMode(isYT() ? 'x' : 'youtube'),
     'copy-article': copyArticle, 'copy-title': copyTitle, 'copy-cover': copyCover,
     'format-p': () => blockCommand('p'), 'format-h1': () => blockCommand('h1'), 'format-h2': () => blockCommand('h2'),
     'insert-hr': () => blockCommand('hr'), 'insert-image': () => blockCommand('img'),
     focus: () => { closeAll(); el.body.classList.toggle('writing'); el.text.focus(); },
     'step-write': () => setStep('write'), 'step-record': () => setStep('record'), 'step-edit': () => setStep('edit'), 'step-publish': () => setStep('publish'),
     'step-brand': () => setStep('brand'), 'next-video': () => stepVideo(1), 'previous-video': () => stepVideo(-1),
     'record-toggle': () => (step === 'record' && !home ? record.toggle() : setStep('record')),
     'mark-mistake': () => { if (step === 'record' && !home) record.markMistake(); },
     'show-project': async () => { const id = (step !== 'brand' && !home && currentOf()) || await ensureArticle(); showProjectFolder(id); } }[c] || (() => {}))();
});

// ---------- State from main (sync, inbox) ----------
function afterChange() {
  renderProjectName();
  updateMomentum();
  renderArticles();
  renderSparks();
  renderPageSpark();
  drawLists();
}

let refreshTimer = null;
function refreshEditorWhenIdle() {
  clearTimeout(refreshTimer);
  const idle = Date.now() - lastInput;
  if (idle < 1500) { refreshTimer = setTimeout(refreshEditorWhenIdle, 1600 - idle); return; }
  queue.then(async () => {
    snap = await desk.init();
    const a = article();
    if (!a && currentId) {
      const next = [...snap.state.articles].sort((x, y) => y.updated - x.updated)[0];
      currentId = null;
      if (next) switchTo(next.id, { focus: false }); else fillEditor();
      return;
    }
    if (a) {
      const d = draftOf(a);
      if (d.title !== el.title.value) el.title.value = d.title;
      if (d.body !== editor.getText()) {
        editor.setText(d.body, { keepCaret: document.activeElement === el.text });
        updatePieceMeta(d.body);
      }
        }
  });
}

desk.onState((s) => {
  snap = s;
  // Deleted on another Mac while it's open here.
  const open = step !== 'write' && step !== 'brand' && currentOf();
  areas.prune((id) => !!article(id));
  if (open && !currentOf() && !home) enterArea();
  if (s.covers) coversState = s.covers;
  afterChange();
  if (Date.now() > heroHoldUntil) renderHero();
  refreshEditorWhenIdle();
});
desk.onFocus(({ id, mode } = {}) => {
  if (!id || !article(id)) return;
  closeAll();
  // Asked for from outside (an agent, a script). Never takes you away from a recording.
  if (record.recording) { if (id !== currentId) switchTo(id, { focus: false, mode: mode || null }); }
  else openIn('write', id, { mode: mode || null });
  if (mode && mode !== currentMode) setMode(mode);
});
desk.onSync((s) => renderSync(s));
desk.remoteEdit.onStatus((st) => renderRemoteEdit(st));
desk.onToast((t) => toast(t.text, t.kind));
desk.onInbox((r) => {
  if (r.added) {
    toast(`${plural(r.added, 'note')} added to your backlog`);
    field.puff({ ...center($('#btn-sparks')), count: 30 });
    renderSparks();
  }
  if (r.errors?.length) toast(`Inbox: ${r.errors[0]}`, 'error');
});

addEventListener('blur', () => el.body.classList.add('blurred'));
addEventListener('focus', () => el.body.classList.remove('blurred'));

// Day rollover and relative times.
setInterval(() => { if (snap) updateMomentum(); }, 60000);

// ---------- Boot ----------
async function boot() {
  snap = await desk.init();
  if (!snap.writable) {
    el.body.classList.add('readonly');
    $('#readonly').hidden = false;
    $('#readonly-msg').textContent = snap.loadError;
    el.title.readOnly = true;
    editor.readOnly = true;
  }
  const saved = store.get('current', null);
  const byRecent = [...snap.state.articles].sort((a, b) => b.updated - a.updated);
  currentId = article(saved) ? saved : byRecent[0]?.id ?? null;
  applyModeUI();
  fillEditor();
  const a = A.wordsOn(acc());
  prevMet = acc().dailyGoal > 0 && a >= acc().dailyGoal;
  updateMomentum({ initial: true });
  renderSparks();
  renderSync(snap.sync);
  desk.remoteEdit.status().then((st) => renderRemoteEdit(st, { fillInputs: true })).catch(() => {});
  coversState = snap.covers;
  $('#btn-covers').classList.toggle('drawing', !!coversState.running);
  renderHero();
  for (const k of STEPS) el.body.classList.toggle(`step-${k}`, k === step);
  areas.prune((id) => !!article(id));
  videos.setup(() => [...snap.state.articles.filter((a) => !isSettled(a, 'all')).map((a) => a.id), ...['record', 'edit', 'publish'].map((k) => areas.get(k)).filter(Boolean)]);
  showHome(true);
  requestAnimationFrame(() => {
    el.body.classList.remove('booting');
    if (step === 'write' && !home) setTimeout(() => {
      const d = draftOf(article());
      if (article() && !d.title) el.title.focus(); else editor.focusEnd();
    }, 300);
  });
}
boot();

// Exposed for the end-to-end test.
// `switchTo` there takes a project to every area, as the scripts that drive one project through them expect.
const everywhere = (id, opts) => { for (const k of ['record', 'edit', 'publish']) areas.set(k, id); switchTo(id, opts); if (step !== 'write' && !home) enterArea(); };
window.__desk = { openIn, areas, videos, rail, overview, stepVideo, record, editStep, publishStep, brandPage, setStep, showHome, get home() { return home; }, get step() { return step; }, editor, copyArticle, copyCover, copyTitle, togglePosted, blockCommand, loadImage, get lib() { return lib; }, get dragReady() { return lastDragFile; }, celebrate, openOverlay, closeAll, switchTo: everywhere, setMode, useCover, genChoice, showCoverNotice, get coversState() { return coversState; }, get snap() { return snap; }, get currentId() { return currentId; }, get currentMode() { return currentMode; }, seedFrom, renderCover, exportCover, op };
