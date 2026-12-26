// The Brand page: how everything the app draws looks. On the left the brands there are; in the middle one of them,
// alive: its background moving, its type, and the graphics videos use playing in it. Below, the box where you say
// what to change, or describe a new one, and an agent designs it (brandjob.rs).
//
// The canvases draw with the same code as the export (brands.js, scenehost.js). Only what's on screen moves, a graphic
// rests after it has played, and everything stops when the page is left, covered, or nobody has touched it for a while.
import { h, icon, button, store } from './dom.js';
import * as Brands from './brands.js';
import * as Host from './scenehost.js';
import * as CAP from '../shared/captions.mjs';
import { DEFAULT_THEME, contrast, luminance, mix } from '../shared/theme.mjs';
import { footageTheme } from '../shared/restyle.mjs';
import { GENERATORS, makeBackground } from '../shared/backgrounds.mjs';
import { PRESETS } from '../shared/brand-presets.mjs';
import { SAMPLES, LIVE, FILMED } from '../shared/brand-samples.mjs';

const view = document.querySelector('#brand-view');
const PLAY_FOR = 60e3; // ms without a touch until the board rests
const COLORS = [['ink', 'Background'], ['ink800', 'Raised'], ['cream', 'Text'], ['orange', 'Accent'], ['orangeHi', 'Accent, light'], ['orangeLo', 'Accent, deep'], ['ok', 'Good'], ['err', 'Wrong']];
const TILES = ['number', 'growth-curve', 'title', 'list', 'kinetic-title', 'lower-third', 'bar-compare', 'chapter', 'callout', 'chat-bubbles', 'system', 'gauge-ring'];

let host = { toast() {} };
let on = false;
let tk = null, base = '', media = Brands.mediaFrom(''), remote = null, problem = null;
let brands = [];
let selected = store.get('brandSelected', null); // an id, or 'new'
let shown = null;        // the brand on the board (its draft while the agent works on it)
let look = null;         // what it's drawn with
let running = null;      // the id an agent is working on
let message = '', logs = [];
let busy = '';           // a preset or change being made: what to say about it
let refs = [], logoRef = null;
let filming = null;
const E = {};
const looks = new Map(); // id -> { key, look } for the swatches

const toast = (text, kind = 'info') => host.toast?.(text, kind);
const find = (id) => brands.find((b) => b.id === id);
const colorsOf = (b) => b?.look?.colors || DEFAULT_THEME.colors;
const shortTime = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };

// ---------- the clock: one loop draws whatever is on screen ----------
const acts = new Set();  // { el, draw(ctx, t, w), rest?, start, visible, dirty, still }
let raf = 0, last = 0, touched = 0;
const seen = new IntersectionObserver((es) => {
  for (const e of es) for (const a of acts) if (a.el === e.target) { a.visible = e.isIntersecting; if (a.visible) a.dirty = true; }
  for (const e of es) if (e.target.tagName === 'VIDEO') { e.target._seen = e.isIntersecting; }
  films(); wake();
}, { root: null, rootMargin: '80px' });

const awake = () => on && !document.hidden && performance.now() - touched < PLAY_FOR;
function films() { for (const v of view.querySelectorAll('video')) { const go = awake() && v._seen; if (go && v.paused) v.play().catch(() => {}); else if (!go && !v.paused) v.pause(); } }
function wake() { if (on && !raf && !document.hidden) raf = requestAnimationFrame(tick); }
function touch() { const slept = !awake(); touched = performance.now(); if (slept) { films(); wake(); } }
function tick(now) {
  raf = 0;
  if (!on || document.hidden) return;
  const moving = awake();
  if (now - last >= 30) {
    last = now;
    for (const a of acts) {
      if (!a.visible || (!a.dirty && (!moving || a.still))) continue;
      const w = Math.min(a.max || 1920, Math.round(a.el.clientWidth * Math.min(2, devicePixelRatio || 1)));
      if (!w) continue;
      const hh = Math.round(w * (a.ratio || 9 / 16));
      if (a.el.width !== w || a.el.height !== hh) { a.el.width = w; a.el.height = hh; a.dirty = true; }
      let t = (now - a.start) / 1000;
      if (a.length) {
        // Plays, holds its last good frame for a while, and goes again.
        const round = t % (a.length + 2.2), hold = a.length - 0.75;
        const at = Math.min(round, hold);
        if (round > hold && !a.dirty && a.held) continue;
        a.held = round > hold; t = at;
      }
      const ctx = a.el.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      a.dirty = false;
      if (a.draw(ctx, t, w, hh) === false) a.dirty = true;
    }
  }
  if (moving || [...acts].some((a) => a.visible && a.dirty)) raf = requestAnimationFrame(tick); else films();
}
/** A canvas that `draw(ctx, t, width, height)` keeps alive. */
function canvas(cls, draw, o = {}) {
  const el = h('canvas', cls), a = { el, draw, start: performance.now() - (o.from || 0) * 1000, visible: false, dirty: true, ...o };
  el._act = a;
  acts.add(a); seen.observe(el);
  return el;
}
function drop(root) { for (const a of [...acts]) if (root.contains(a.el)) { acts.delete(a); seen.unobserve(a.el); } for (const v of root.querySelectorAll('video')) { v.pause(); seen.unobserve(v); v.removeAttribute('src'); v.load(); } }
const clear = (root) => { drop(root); root.replaceChildren(); };

function background(ctx, t, w, lk, opts) {
  if (!lk && !Host.ready()) return false;
  ctx.save();
  try { if (lk) { ctx.scale(w / 1920, w / 1920); lk.paint(ctx, t, opts); } else Host.houseBackground(ctx, t, w / 1920); } catch (e) { ctx.fillStyle = '#111'; ctx.fillRect(0, 0, 1920, 1080); }
  ctx.restore();
  return true;
}
/** A stand-in for a picture: a dim room with someone in it, for what's drawn over footage. */
function room(ctx, w, hh) {
  const g = ctx.createLinearGradient(0, 0, w, hh);
  g.addColorStop(0, '#5d6670'); g.addColorStop(0.55, '#3b4148'); g.addColorStop(1, '#23262b');
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, hh);
  const l = ctx.createRadialGradient(w * 0.2, hh * 0.1, 0, w * 0.2, hh * 0.1, w * 0.55);
  l.addColorStop(0, 'rgba(255,226,190,.34)'); l.addColorStop(1, 'rgba(255,226,190,0)');
  ctx.fillStyle = l; ctx.fillRect(0, 0, w, hh);
  ctx.fillStyle = '#1b1d21';
  ctx.beginPath(); ctx.ellipse(w * 0.62, hh * 0.44, w * 0.075, hh * 0.165, 0, 0, 7); ctx.fill();
  ctx.beginPath(); ctx.ellipse(w * 0.62, hh * 1.04, w * 0.2, hh * 0.42, 0, 0, 7); ctx.fill();
}

// ---------- asking ----------
async function reload({ keep = true } = {}) {
  const r = await Brands.run('list');
  if (!on) return;
  if (!r.ok) { problem = r.error; render(); return; }
  problem = null; brands = r.data; running = r.running || null;
  if (!keep || (selected !== 'new' && !find(selected))) selected = (find(selected) || brands.find((b) => b.isDefault) || brands[0])?.id || 'new';
  await show();
}
let showSeq = 0;
/** Puts the selected brand on the board: its draft while the agent is at work on it. */
async function show() {
  const seq = ++showSeq;
  renderList();
  if (selected === 'new') { shown = null; look = null; render(); return; }
  let b = find(selected);
  const working = running === selected || (!b?.ready && b?.hasDraft);
  if (working) {
    const [d, j] = await Promise.all([Brands.run('show', selected, '--draft'), Brands.call('job', { id: selected })]);
    if (seq !== showSeq || !on) return;
    if (d.ok) b = { ...d.data, job: j.job };
    if (j.ok) { logs = j.log; message = j.job?.message || ''; }
  }
  if (!b) return;
  const lk = await Brands.lookOf(b.theme, media).catch((e) => { console.warn('brand', e); return null; });
  if (seq !== showSeq || !on) return;
  shown = b; look = lk;
  Host.forget([lk?.key || '']);
  render();
  film();
}
/** Changes the brand by its tools and shows the result. */
async function act(say, ...args) {
  if (busy) return null;
  busy = say; renderDock(); renderHead();
  const r = await Brands.run(...args);
  busy = '';
  if (!on) return r;
  if (!r.ok) { toast(r.error, 'error'); renderDock(); renderHead(); return r; }
  if (args[0] === 'preset' || args[0] === 'duplicate') select(r.data.id, false);
  for (const n of r.data?.notes || []) toast(n);
  await reload();
  return r;
}
function select(id, load = true) {
  selected = id; store.set('brandSelected', id);
  logs = []; message = '';
  E.main?.scrollTo(0, 0);
  if (load) show();
}
/** The examples the window can't draw itself are filmed by the toolkit, one brand at a time. */
async function film() {
  const b = shown;
  if (!b?.ready || b.draft || filming || running === b.id || (b.previews?.current && b.previews.items.length >= FILMED.length)) return;
  filming = b.id;
  const poll = setInterval(async () => {
    const r = await Brands.run('show', b.id);
    if (r.ok && shown?.id === b.id && !shown.draft && r.data.key === shown.key) { shown.previews = r.data.previews; fillFilms(); }
  }, 4000);
  const r = await Brands.run('export-previews', b.id);
  clearInterval(poll);
  filming = null;
  if (!on) return;
  if (r.ok) {
    const at = find(b.id); if (at) at.previews = r.data.previews;
    if (shown?.id === b.id && !shown.draft && shown.key === r.data.key) { shown.previews = r.data.previews; fillFilms(); } else film();
  } else for (const el of view.querySelectorAll('.br-tile.waiting')) el.classList.add('failed');
}

// ---------- the list ----------
function swatch(b) {
  const el = canvas('br-swatch', (ctx, t, w) => {
    const c = looks.get(b.id);
    if (c?.key !== b.key) { if (!c?.loading) { looks.set(b.id, { loading: true }); Brands.lookOf(b.theme, media).catch(() => null).then((lk) => { looks.set(b.id, { key: b.key, look: lk }); el._act.dirty = true; wake(); }); } return; }
    if (!background(ctx, t, w, c.look)) return false;
    const C = colorsOf(b), face = b.theme?.faces.filter((f) => f.role === 'display' && !f.italic).sort((x, y) => Math.abs(x.weight - (b.theme.style.weight)) - Math.abs(y.weight - (b.theme.style.weight)))[0]?.name || 'Rubik 700';
    ctx.fillStyle = C.cream; ctx.font = `${w * 0.3}px "${face}"`; ctx.textBaseline = 'alphabetic';
    const word = b.theme?.style.case === 'upper' ? 'AA' : b.theme?.style.case === 'lower' ? 'aa' : 'Aa';
    ctx.fillText(word, w * 0.08, w * 0.45);
    ctx.fillStyle = C.orange; ctx.beginPath(); const r = Math.min(1, (b.theme?.style.corner ?? 24) / 24) * w * 0.05; ctx.roundRect(w * 0.82, w * 0.36, w * 0.1, w * 0.1, r); ctx.fill();
  }, { max: 200, still: b.id !== selected });
  return el;
}
function renderList() {
  clear(E.list);
  for (const b of brands) {
    const it = h('button', `br-item${b.id === selected ? ' on' : ''}`);
    const t = h('span', 'br-item-t');
    t.append(h('b', '', b.name));
    const sub = running === b.id ? 'Being designed…' : !b.ready ? 'Not finished' : b.isDefault ? 'For new videos' : '';
    if (sub) t.append(h('small', running === b.id ? 'work' : '', sub));
    it.append(b.ready ? swatch(b) : h('span', 'br-swatch none'), t);
    it.setAttribute('aria-current', String(b.id === selected));
    it.addEventListener('click', () => select(b.id));
    E.list.append(it);
  }
  E.fresh.classList.toggle('on', selected === 'new');
  E.where.textContent = remote ? `On ${remote}` : '';
}

// ---------- the board ----------
function render() {
  if (!on) return;
  renderList();
  clear(E.board);
  E.board.classList.toggle('start', selected === 'new' && !problem);
  if (problem) { const p = h('div', 'br-center'); p.append(h('h2', '', 'Brands aren’t available'), h('p', '', problem), button('br-btn', 'Try again', () => enter())); E.board.append(p); E.dock.hidden = true; return; }
  E.dock.hidden = false;
  if (selected === 'new') renderStart();
  else if (shown && !shown.ready) { const p = h('div', 'br-center'); p.append(h('h2', '', 'This style isn’t finished'), h('p', '', shown.job?.message || 'Say what it should look like, or go on where it stopped.')); E.board.append(p); }
  else if (shown) renderBoard();
  renderDock();
  wake();
}
function section(title, note) {
  const s = h('section', 'br-sec'), hd = h('header');
  hd.append(h('h3', '', title)); if (note) hd.append(h('span', '', note));
  s.append(hd);
  return s;
}
const faceOf = (role, weight = 700, italic = false) => {
  const all = (look?.theme.faces || []).filter((f) => f.role === role && !!f.italic === italic);
  if (all.length) return all.reduce((a, b) => (Math.abs(b.weight - weight) < Math.abs(a.weight - weight) ? b : a)).name;
  return look ? null : role === 'mono' ? 'Fira Mono 500' : `Rubik ${[400, 500, 600, 700].reduce((a, b) => (Math.abs(b - weight) < Math.abs(a - weight) ? b : a))}`;
};
const cased = (s) => { const c = look?.theme.style?.case; return c === 'upper' ? s.toLocaleUpperCase() : c === 'lower' ? s.toLocaleLowerCase() : s; };
function paintVars() {
  const C = look?.theme.colors || colorsOf(shown), st = look?.theme.style || {};
  const s = E.board.style;
  for (const k of ['ink', 'ink800', 'cream', 'orange']) s.setProperty(`--b-${k}`, C[k]);
  s.setProperty('--b-track', `${st.tracking ?? -0.035}em`); s.setProperty('--b-r', `${Math.min(18, (st.corner ?? 24) * 0.5)}px`);
  s.setProperty('--b-display', `"${faceOf('display', st.weight || 700)}"`); s.setProperty('--b-body', `"${faceOf('body', 400)}"`); s.setProperty('--b-mono', `"${faceOf('mono', 500)}"`);
}
function renderHead() {
  if (!E.head?.isConnected || !shown) return;
  const b = shown, own = b.kind === 'own' && !b.draft, row = E.head;
  const left = h('div', 'br-head-l');
  if (own) {
    const n = h('input', 'br-name'); n.value = b.name; n.setAttribute('aria-label', 'Name'); n.maxLength = 48; n.size = Math.max(6, b.name.length);
    n.addEventListener('change', () => { if (n.value.trim() && n.value.trim() !== b.name) act('Renaming', 'set', b.id, `name=${n.value.trim()}`); });
    n.addEventListener('keydown', (e) => { if (e.key === 'Enter') n.blur(); });
    left.append(n);
  } else left.append(h('span', 'br-name', b.draft ? `${b.name}, draft` : b.name));
  if (own && b.history.length > 1) {
    const s = h('select', 'br-select'); s.title = 'Every change is kept as a version';
    for (const v of [...b.history].reverse()) { const o = h('option', '', `Version ${v.version}${v.version === b.version ? '' : `, ${shortTime(v.at)}`}`); o.value = v.version; s.append(o); }
    s.value = b.version;
    s.addEventListener('change', () => act('Going back', 'restore', b.id, `--version=${s.value}`));
    left.append(s);
  }
  const right = h('div', 'br-head-r');
  if (!b.draft) {
    if (own) right.append(button('br-btn quiet', '', async () => {
      const r = await act('Removing', 'remove', b.id);
      if (r?.ok) undoRemove(b);
    }, { ic: 'trash', title: 'Remove this style' }));
    right.append(button('br-btn quiet', 'Duplicate', () => act('Copying', 'duplicate', b.id), { ic: 'copy' }));
    right.append(b.isDefault ? Object.assign(h('span', 'br-default')) : button('br-btn primary', 'Use for new videos', () => act('Saving', 'use', b.id).then((r) => r?.ok && toast(`New videos start with ${b.name}`))));
    if (b.isDefault) right.lastChild.append(icon('check'), h('span', '', 'Used for new videos'));
  }
  row.replaceChildren(left, right);
  for (const c of row.querySelectorAll('button, select, input')) c.disabled = !!busy;
}
let undoTimer = 0;
function undoRemove(b) {
  const bar = h('div', 'br-undo');
  bar.append(h('span', '', `${b.name} was removed. Videos that used it take this Mac’s look.`), button('br-link', 'Put it back', async () => { bar.remove(); const r = await Brands.run('unremove', b.id); if (!r.ok) toast(r.error, 'error'); else { selected = b.id; reload(); } }));
  view.querySelector('.br-undo')?.remove(); view.append(bar);
  clearTimeout(undoTimer); undoTimer = setTimeout(() => bar.remove(), 12e3);
}

function renderBoard() {
  const b = shown;
  paintVars();
  // The name, as big as it goes, on the moving background.
  const hero = h('div', 'br-hero'), name = h('h1', '', cased(b.name));
  hero.append(canvas('br-bg', (ctx, t, w) => background(ctx, t, w, look), { max: 1920 }), name);
  const fit = () => { name.style.fontSize = '100px'; const k = hero.clientWidth * 0.84 / Math.max(1, name.scrollWidth); name.style.fontSize = `${Math.round(Math.min(100 * k, hero.clientHeight * 0.42))}px`; };
  requestAnimationFrame(fit); hero._fit = fit;
  if (b.logo) { const l = new Image(); l.className = 'br-hero-logo'; l.alt = ''; l.src = media(b.logo, `${b.key}${b.version}`); hero.append(l); }
  E.head = h('div', 'br-head');
  E.board.append(hero, E.head);
  renderHead();

  // Motion graphics.
  const gs = section('Motion', 'the graphics your videos use'), grid = h('div', 'br-grid');
  TILES.forEach((id, i) => grid.append(tile(id, i)));
  gs.append(grid);

  // Colors.
  const cs = section('Colors', b.kind === 'own' && !b.draft ? 'click to copy, or change one' : 'click to copy'), pal = h('div', 'br-pal');
  for (const [role, label] of COLORS) pal.append(chip(role, label));
  cs.append(pal);

  // Type.
  const ts = section('Type'), type = h('div', 'br-type'), fonts = b.look?.fonts || DEFAULT_THEME.fonts;
  const big = h('div', 'br-spec big'); big.append(fontName('display', fonts.display), h('p', 'aa', cased('Aa')), h('p', 'line', cased('Zażółć gęślą jaźń 0123')));
  const col = h('div', 'br-spec-col');
  const body = h('div', 'br-spec'); body.append(fontName('body', fonts.body), h('p', 'copy', 'Small words sit here: labels, sources, the line under a number. They have to be read in a second, on a phone, by someone doing something else.'));
  const mono = h('div', 'br-spec'); mono.append(fontName('mono', fonts.mono), h('p', 'data', '12 480 zł  +18.4%\n00:42:07  v2.1'));
  col.append(body, mono); type.append(big, col); ts.append(type);

  // Captions.
  const caps = section('Captions'), words = ['make', 'it', 'once,', 'then', 'let', 'it', 'run'].map((w, i) => ({ w, s: 0.2 + i * 0.36, e: 0.2 + i * 0.36 + 0.34 }));
  const capTile = h('div', 'br-cap');
  const settings = CAP.captionSettings({ captions: { style: 'pop', size: 1.5 } });
  const cues = CAP.captionCues({ fps: 30, sources: { a: { duration: 6 } }, clips: [{ id: 'a', src: 'a', in: 0, out: 6 }], captions: { style: 'pop', size: 1.5 } }, { a: words });
  capTile.append(canvas('', (ctx, t, w, hh) => {
    room(ctx, w, hh);
    CAP.drawCaptions(ctx, t, cues, { settings, scale: w / 1920, theme: look ? footageTheme(look.theme) : DEFAULT_THEME });
  }, { max: 1400, length: 3.8 }));
  caps.append(capTile);

  // Backgrounds.
  const bs = section('Background', b.kind === 'own' && !b.draft ? 'pick another, it takes your colors' : ''), strip = h('div', 'br-bgs');
  if (look) {
    const now = look.theme.style.background.type, all = [...(now === 'custom' ? ['custom'] : []), ...Object.keys(GENERATORS)];
    for (const type of all) {
      const theme = { ...look.theme, style: { ...look.theme.style, background: { ...(type === now ? look.theme.style.background : { seed: 7, loop: 12 }), type } } };
      const paint = type === 'custom' ? look.paint : makeBackground(theme, { makeCanvas: (w, hh) => new OffscreenCanvas(w, hh) });
      const it = h('button', `br-bgt${type === now ? ' on' : ''}`), cv = canvas('', (ctx, t, w) => { ctx.save(); ctx.scale(w / 1920, w / 1920); try { paint(ctx, t); } catch {} ctx.restore(); }, { max: 420, still: true, from: 2 });
      it.append(cv, h('span', '', type === 'custom' ? 'Its own' : GENERATORS[type].label));
      it.addEventListener('pointerenter', () => { cv._act.still = false; }); it.addEventListener('pointerleave', () => { cv._act.still = true; });
      it.disabled = b.kind !== 'own' || b.draft;
      it.addEventListener('click', () => { if (type !== now) act('Changing the background', 'set', b.id, `scene.background.type=${type}`); });
      strip.append(it);
    }
    bs.append(strip);
  }

  // Logo.
  const ls = section('Logo'), lg = h('div', 'br-logo');
  if (b.logo) { const im = new Image(); im.alt = 'Logo'; im.src = media(b.logo, `${b.key}${Date.now()}`); lg.append(im); } else lg.append(h('p', '', b.kind === 'own' ? 'No logo yet. Drop an SVG or PNG here.' : 'No logo.'));
  if (b.kind === 'own' && !b.draft) {
    const set = async (files) => { const r = await keep(files[0], true); if (!r) return; const x = await Brands.call('logo', { id: b.id, ref: r.ref }); if (!x.ok) toast(x.error, 'error'); else reload(); };
    const row = h('div', 'br-logo-a');
    row.append(button('br-btn quiet', b.logo ? 'Replace' : 'Choose a file', () => pick(set, false)));
    if (b.logo) row.append(button('br-btn quiet', 'Remove', async () => { const x = await Brands.call('logo', { id: b.id }); if (!x.ok) toast(x.error, 'error'); else reload(); }));
    lg.append(row); dropping(lg, set);
  }
  ls.append(lg);
  const pair = h('div', 'br-pair'); pair.append(caps, ls);
  E.board.append(gs, cs, ts, ...(look ? [bs] : []), pair);
}

function tile(id, i) {
  const s = SAMPLES[id], el = h('figure', `br-tile t-${id}`);
  if (LIVE.includes(id)) {
    const o = { id: `brand-${id}`, scene: `${tk.editor}/scenes/${id}.mjs`, props: s.props, dur: s.duration };
    const lk = () => look;
    const cv = canvas('', (ctx, t, w, hh) => {
      const sc = Host.scene(o, '', media, () => { cv._act.start = performance.now() - i * 130; cv._act.dirty = true; wake(); }, 'brand', lk(), true);
      if (!sc) return;
      o.dur ||= sc.mod.meta?.duration || 5; cv._act.length = o.dur;
      if ((sc.cfg?.layer || sc.mod.meta?.layer) === 'over') room(ctx, w, hh); else background(ctx, 0, w, lk());
      return Host.draw(ctx, o, sc, t, w / 1920, media, 30, () => { cv._act.dirty = true; wake(); });
    }, { max: 960 });
    el.append(cv);
  } else { el.dataset.film = id; el.classList.add('waiting'); el.append(h('span', 'br-wait')); }
  el.append(h('figcaption', '', s.label));
  if (FILMED.includes(id)) queueMicrotask(fillFilms);
  return el;
}
function fillFilms() {
  for (const el of E.board.querySelectorAll('[data-film]')) {
    const p = shown?.previews, x = p?.current && p.items.find((k) => k.id === el.dataset.film);
    const src = x ? media(x.video, shown.key || 'house') : '';
    if ((el._src || '') === src) continue;
    el._src = src;
    const old = el.querySelector('video'); if (old) { seen.unobserve(old); old.remove(); }
    el.classList.toggle('waiting', !x);
    if (!x) continue;
    const v = h('video'); v.muted = v.loop = v.playsInline = true; v.preload = 'auto'; v.poster = media(x.poster, shown.key || 'house'); v.src = src;
    el.prepend(v); seen.observe(v);
  }
}

// ---------- colors by hand ----------
let liveTimer = 0;
function chip(role, label) {
  const C = look?.theme.colors || colorsOf(shown), hex = C[role], own = shown.kind === 'own' && !shown.draft;
  const el = h('div', `br-chip r-${role}`);
  const paint = (c) => { el.style.background = c; el.style.color = luminance(c) > 0.32 ? '#000' : '#fff'; code.textContent = c; };
  const copy = h('button', 'br-chip-c'), code = h('code');
  copy.append(h('span', '', label), code); copy.title = `Copy. ${contrast(hex, C.ink).toFixed(1)}:1 on the background`;
  copy.addEventListener('click', async () => { await window.desk.copy({ text: code.textContent }); toast(`${code.textContent} copied`); });
  el.append(copy);
  if (own) {
    const inp = h('input'); inp.type = 'color'; inp.value = hex; inp.title = `Change ${label.toLowerCase()}`;
    const wrap = h('label', 'br-chip-e'); wrap.append(icon('spark'), inp); wrap.title = `Change ${label.toLowerCase()}`;
    inp.addEventListener('input', () => { paint(inp.value); clearTimeout(liveTimer); liveTimer = setTimeout(() => tryColor(role, inp.value), 90); });
    inp.addEventListener('change', () => { clearTimeout(liveTimer); if (inp.value !== hex) act('Saving the color', 'set', shown.id, `color.${role}=${inp.value}`).then((r) => { if (r && !r.ok) show(); }); });
    el.append(wrap);
  }
  paint(hex);
  return el;
}
/** The board in another color while it's being picked, before anything is saved. */
async function tryColor(role, value) {
  const b = shown;
  if (!b?.theme) return;
  const colors = { ...b.theme.colors, [role]: value };
  // The shades that follow a color, as `brand set` will make them.
  if (role === 'orange') { colors.orangeHi = mix(value, '#ffffff', 0.28); colors.orangeLo = mix(value, '#000000', 0.22); }
  if (role === 'ink') { const to = luminance(value) < 0.18 ? '#ffffff' : '#000000'; colors.ink900 = mix(value, to, 0.025); colors.ink850 = mix(value, to, 0.05); colors.ink800 = mix(value, to, 0.09); }
  const lk = await Brands.lookOf({ ...b.theme, colors, key: `try${value}${role}`, customKey: b.theme.key }, media);
  if (shown !== b || !on) return;
  look = lk; Host.forget([lk.key]); paintVars();
  for (const a of acts) if (E.board.contains(a.el)) a.dirty = true;
  wake();
}
function fontName(role, family) {
  const row = h('div', 'br-font');
  row.append(h('span', '', { display: 'Headlines', body: 'Text', mono: 'Data' }[role]), h('b', '', family));
  if (shown.kind === 'own' && !shown.draft) row.append(button('br-link', 'Change', () => {
    const i = h('input', 'br-input'); i.placeholder = 'Any Google font'; i.spellcheck = false;
    i.addEventListener('keydown', (e) => { if (e.key === 'Enter' && i.value.trim()) act(`Fetching ${i.value.trim()}`, 'set', shown.id, `font.${role}=${i.value.trim()}`); if (e.key === 'Escape') { e.stopPropagation(); render(); } });
    row.replaceChildren(row.firstChild, i); i.focus();
  }));
  return row;
}

// ---------- a new style ----------
const IDEAS = ['Swiss poster: white, black and one red, tight grotesk, precise', 'Warm analog tape: brown, cream and amber, soft serif, slow', 'Terminal at night: near-black green, monospace, hard cuts'];
function renderStart() {
  const s = h('div', 'br-start');
  s.append(h('h2', '', 'What should your videos look like?'), h('p', '', 'Describe it below and an agent designs the whole style: colors, type, a moving background and how things move. Or start from one of these.'));
  const g = h('div', 'br-presets');
  for (const p of PRESETS) {
    const theme = { colors: { ...DEFAULT_THEME.colors, ...p.colors }, fonts: p.fonts, style: p.scene }, paint = makeBackground(theme, { makeCanvas: (w, hh) => new OffscreenCanvas(w, hh) });
    const b = h('button', 'br-preset'), t = h('span', 'br-preset-t');
    t.style.color = theme.colors.cream; t.append(h('b', '', p.scene.case === 'upper' ? p.name.toUpperCase() : p.name), h('i'));
    t.lastChild.style.cssText = `background:${theme.colors.orange};border-radius:${Math.min(12, p.scene.corner / 2)}px`;
    b.append(canvas('', (ctx, t2, w) => { ctx.save(); ctx.scale(w / 1920, w / 1920); paint(ctx, t2); ctx.restore(); }, { max: 900 }), t, h('span', 'br-preset-p', p.prompt));
    b.addEventListener('click', () => act(`Setting up ${p.name}`, 'preset', p.id));
    b.disabled = !!busy;
    g.append(b);
  }
  const ideas = h('div', 'br-ideas');
  for (const x of IDEAS) ideas.append(button('br-idea', x, () => { E.ta.value = x; grow(); E.ta.focus(); }));
  s.append(g, ideas);
  E.board.append(s);
}

// ---------- the box ----------
const agents = () => (tk?.providers || []).filter((p) => p.installed);
function agent() {
  const saved = store.get('brandAgent', {}), a = agents().find((p) => p.id === saved.provider) || agents()[0];
  if (!a) return null;
  const m = a.models.find((x) => x.id === saved.model) || a.models.find((x) => x.id === a.model) || a.models[0];
  const effort = m?.efforts.includes(saved.effort) ? saved.effort : m?.efforts.includes('medium') ? 'medium' : m?.defaultEffort;
  return { provider: a.id, model: m?.id, effort, efforts: m?.efforts || [] };
}
function renderAgent() {
  const a = agent();
  E.agent.replaceChildren();
  if (!a) { E.agent.append(h('span', 'br-hint', tk && !tk.ok ? tk.error : 'Install Claude, Codex or Antigravity to design a style.')); return; }
  const m = h('select', 'br-select'), e = h('select', 'br-select');
  for (const p of agents()) for (const x of p.models) { const o = h('option', '', x.label); o.value = `${p.id}|${x.id}`; m.append(o); }
  m.value = `${a.provider}|${a.model}`; m.title = 'Agent';
  for (const x of a.efforts) { const o = h('option', '', { xhigh: 'Extra high' }[x] || x[0].toUpperCase() + x.slice(1)); o.value = x; e.append(o); }
  e.value = a.effort; e.title = 'Effort';
  const save = () => { const [provider, model] = m.value.split('|'); store.set('brandAgent', { provider, model, effort: e.value }); renderAgent(); };
  m.addEventListener('change', save); e.addEventListener('change', save);
  E.agent.append(m, e);
}
function grow() {
  E.ta.style.height = 'auto';
  // Hidden while a job runs, it measures 0: left on auto, it has its one line when it comes back.
  if (E.ta.scrollHeight) E.ta.style.height = `${Math.min(160, E.ta.scrollHeight)}px`;
}
function renderDock() {
  if (!E.dock) return;
  const here = running && running === selected, other = running && !here;
  E.dock.classList.toggle('working', !!here);
  E.status.hidden = !(here || busy || other || (shown?.kind === 'own' && ['failed', 'stopped'].includes(shown.job?.state) && shown.hasDraft));
  E.status.replaceChildren();
  if (here) {
    E.status.append(h('i', 'br-pulse'), h('b', '', message || 'Working'), h('span', '', lastSaid()), button('br-btn quiet', 'Stop', async () => { await Brands.call('stop'); }, { ic: 'stop' }));
  } else if (busy) E.status.append(h('i', 'br-pulse'), h('b', '', `${busy}…`));
  else if (other) E.status.append(h('i', 'br-pulse'), h('b', '', `${find(running)?.name || 'Another style'} is being designed`), button('br-btn quiet', 'Show', () => select(running)));
  else if (!E.status.hidden) {
    const j = shown.job;
    E.status.append(h('b', '', j.state === 'stopped' ? 'Stopped before it was done' : 'It didn’t finish'), h('span', '', j.state === 'failed' ? j.message : ''));
    if (shown.ready && !shown.draft) E.status.append(button('br-btn quiet', 'Forget it', () => act('Clearing', 'discard', shown.id)));
    E.status.append(button('br-btn quiet', 'Go on', () => send(true)));
  }
  E.form.hidden = !!here;
  E.ta.placeholder = selected === 'new' ? 'Describe the look: mood, colors, type, how things move…' : shown?.kind === 'own' ? `Change ${shown.name}: “calmer”, “swap the font for something wider”…` : 'Say what to change. It goes into a copy.';
  E.send.disabled = !!(busy || running || !agent() || !tk?.ok);
  E.send.lastChild.textContent = selected === 'new' ? 'Design it' : 'Change it';
  clearPics();
}
const lastSaid = () => { const e = [...logs].reverse().find((x) => x.kind === 'text') || logs.at(-1); return (e?.text || '').replace(/[*`#]/g, '').split('\n')[0].slice(0, 220); };
function clearPics() {
  E.pics.replaceChildren();
  for (const r of [...refs, ...(logoRef ? [logoRef] : [])]) {
    const p = h('span', 'br-pic'), im = new Image(); im.src = r.url; im.alt = r.name;
    p.append(im, button('', '', () => { if (r === logoRef) logoRef = null; else refs = refs.filter((x) => x !== r); clearPics(); }, { ic: 'x', title: 'Take it out' }));
    if (r === logoRef) p.append(h('em', '', 'Logo'));
    else { p.title = 'Click to use as the logo'; im.addEventListener('click', () => { if (logoRef) refs.push(logoRef); logoRef = r; refs = refs.filter((x) => x !== r); clearPics(); }); }
    E.pics.append(p);
  }
  E.pics.hidden = !E.pics.childElementCount;
}
/** Hands a picture to the engine: { ref, url, name }. A photo is made smaller first, a logo stays as it is. */
async function keep(file, logo = false) {
  if (!file || !/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type)) { toast('Pictures can be PNG, JPEG, WebP or SVG', 'error'); return null; }
  let blob = file, ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' }[file.type];
  try {
    if (!logo && ext !== 'svg' && file.size > 2e6) {
      const bmp = await createImageBitmap(file), k = Math.min(1, 1800 / Math.max(bmp.width, bmp.height)), cv = h('canvas');
      cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k); cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.88)); ext = 'jpg';
    }
    const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = () => no(r.error); r.readAsDataURL(blob); });
    const r = await Brands.call('ref', { name: `picture.${ext}`, data });
    if (!r.ok) throw new Error(r.error);
    return { ref: r.ref, url: URL.createObjectURL(blob), name: file.name || 'Picture' };
  } catch (e) { toast(String(e?.message || e), 'error'); return null; }
}
async function attach(files) { for (const f of [...files].slice(0, 6)) { const r = await keep(f); if (r) refs.push(r); } clearPics(); }
function pick(then, multiple = true) { const i = h('input'); i.type = 'file'; i.accept = 'image/png,image/jpeg,image/webp,image/svg+xml'; i.multiple = multiple; i.addEventListener('change', () => { if (i.files.length) then([...i.files]); }); i.click(); }
function dropping(el, then) {
  el.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); el.classList.add('over'); } });
  el.addEventListener('dragleave', () => el.classList.remove('over'));
  el.addEventListener('drop', (e) => { el.classList.remove('over'); const f = [...(e.dataTransfer?.files || [])]; if (f.length) { e.preventDefault(); e.stopPropagation(); then(f); } });
}
async function send(goOn = false) {
  const prompt = goOn === true ? '' : E.ta.value.trim(), a = agent();
  if (!a || busy || running) return;
  if (goOn !== true && !prompt && !refs.length && !logoRef) { E.ta.focus(); return; }
  busy = 'Starting'; renderDock();
  const r = await Brands.call('start', { id: selected === 'new' ? null : selected, prompt, refs: refs.map((x) => x.ref), logo: logoRef?.ref || null, provider: a.provider, model: a.model, effort: a.effort });
  busy = '';
  if (!r.ok) { toast(r.error, 'error'); renderDock(); return; }
  if (goOn !== true) { E.ta.value = ''; grow(); refs = []; logoRef = null; }
  running = r.id; logs = []; message = 'Reading your request';
  selected = r.id; store.set('brandSelected', r.id);
  if (on) await reload();
}

// ---------- the page ----------
function build() {
  if (E.list) return;
  const side = h('aside', 'br-side');
  E.fresh = button('br-new', 'New style', () => select('new'), { ic: 'spark' });
  E.where = h('span', 'br-hint');
  E.list = h('div', 'br-list');
  side.append(E.fresh, E.list, E.where);
  E.main = h('main', 'br-main');
  E.board = h('div', 'br-board');
  E.main.append(E.board);
  E.dock = h('div', 'br-dock');
  E.status = h('div', 'br-status'); E.status.setAttribute('role', 'status');
  E.form = h('div', 'br-form');
  E.pics = h('div', 'br-pics');
  E.ta = h('textarea'); E.ta.rows = 1; E.ta.setAttribute('aria-label', 'What it should look like');
  E.ta.addEventListener('input', grow);
  E.ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  E.ta.addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); attach(f); } });
  E.agent = h('div', 'br-agent');
  E.send = button('br-btn primary', 'Design it', () => send());
  const row = h('div', 'br-form-r');
  row.append(button('br-btn quiet', 'Pictures', () => pick(attach), { ic: 'image', title: 'References or your logo (paste and drop work too)' }), E.agent, E.send);
  E.form.append(E.pics, E.ta, row);
  E.dock.append(E.status, E.form);
  dropping(E.dock, attach);
  view.append(side, E.main, E.dock);
  for (const ev of ['pointermove', 'pointerdown', 'wheel', 'keydown']) view.addEventListener(ev, touch, { passive: true });
  document.addEventListener('visibilitychange', () => { if (on) { films(); wake(); } });
  addEventListener('resize', () => { view.querySelector('.br-hero')?._fit?.(); for (const a of acts) a.dirty = true; wake(); });
  const mine = (ev) => on && !!ev?._remote === !!remote;
  window.desk.brand.onLog((ev) => { if (mine(ev) && ev.id === selected) { logs.push(ev.entry); renderDock(); } });
  window.desk.brand.onDraft((ev) => {
    if (!mine(ev) || ev.id !== running) return;
    if (ev.message && ev.id === selected) { message = ev.message; renderDock(); }
    if (ev.changed && ev.id === selected) { clearTimeout(E.draftTimer); E.draftTimer = setTimeout(show, 700); }
  });
  window.desk.brand.onJob((ev) => {
    if (!mine(ev)) return;
    running = ev.running ? ev.id : null;
    if (!ev.running) { clearTimeout(E.draftTimer); reload().then(() => { if (ev.state === 'done') toast(`${find(ev.id)?.name || 'The style'} is ready`); }); } else renderDock();
  });
  window.desk.brand.onChanged((ev) => { if (mine(ev) && !busy) { clearTimeout(E.changeTimer); E.changeTimer = setTimeout(() => on && reload(), 200); } });
  // Another Mac edits now: its brands are the ones to show.
  let where = null;
  window.desk.remoteEdit?.onStatus?.((st) => { const now = st?.client?.enabled ? `${st.client.url}|${st.client.status === 'ok'}` : ''; if (on && where !== null && now !== where) enter(); where = now; });
}
async function enter() {
  build();
  on = true; view.hidden = false; document.body.classList.add('on-brand');
  touched = performance.now();
  const r = await Brands.call('toolkit');
  if (!on) return;
  if (!r.ok || !r.toolkit?.editor) { problem = r.error || r.toolkit?.error || 'The editing toolkit isn’t available.'; tk = null; render(); return; }
  if (base && base !== r.mediaBase) { Host.reset(); looks.clear(); }
  tk = r.toolkit; base = r.mediaBase; media = Brands.mediaFrom(base); remote = r.host || null;
  renderAgent();
  try { await Host.init(media, tk); } catch (e) { console.warn('brand', e); }
  if (on) await reload();
}

export const brandPage = {
  /** `o`: { toast } from app.js. */
  setup(o) { host = o; },
  enter,
  leave() {
    on = false; view.hidden = true; document.body.classList.remove('on-brand');
    cancelAnimationFrame(raf); raf = 0;
    if (E.board) { clear(E.board); clear(E.list); }
    Host.forget();
  },
  select, send,
  /** For tests and screenshots. */
  get state() { return { on, selected, shown, running, message, busy, brands, acts: acts.size, awake: awake(), drawing: !!raf, filming, look: look?.key || '' }; },
};
