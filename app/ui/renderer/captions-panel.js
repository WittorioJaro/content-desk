// Captions in the editor: the Captions row on the timeline, editing one in place (there or on the picture), and the
// side panel (every caption as a list you can type through, and how they look). The model is ../shared/captions.mjs
// and caption-edit.mjs, the same code the export and `cdedit captions` use; every change goes through the editor's
// change()/commit(), so it's checked, undoable and saved like any other.
//
// `host` is what edit.js lends: getters for its state (edit, lay, T, sel, words, locked, playing, review, mode) and
// its functions (see createCaptions's call there).
import { h, icon, button, store } from './dom.js';
import * as CAP from '../shared/captions.mjs';
import * as ED from '../shared/caption-edit.mjs';
import { CAPTION_LIMITS } from '../shared/caption-rules.mjs';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const STYLES = {
  pop: ['Pop', 'A few words at a time, the one being said in the accent color'],
  boxed: ['Boxed', 'A box jumps to the word being said'],
  punch: ['Punch', 'One big word at a time'],
  build: ['Build', 'Words arrive as they are said'],
  karaoke: ['Karaoke', 'A line on a dark pill, words light up as they are said'],
  clean: ['Clean', 'A plain subtitle, up to a line at a time'],
};
export const captionStyleName = (k) => STYLES[k]?.[0] || 'Pop';
const POSITIONS = [['bottom', 'Bottom'], ['middle', 'Middle'], ['top', 'Top']];

export function createCaptions(host) {
  const { E } = host;
  const say = (T) => { const m = Math.floor(T / 60); return `${m}:${(T - m * 60).toFixed(1).padStart(4, '0')}`; };

  // ---------- the captions of the edit as it stands ----------
  let memo = { edit: null, lay: null, words: null, key: '', list: [], cues: [], shown: [], set: null };
  const NONE = { list: [], cues: [], shown: [], set: null };
  /** { list, cues, set }: recomputed only when something captions are made from changed (not for every drag). */
  function model() {
    const { edit, lay, words } = host;
    if (!edit?.captions || !lay || !words) return NONE;
    if (memo.edit === edit && memo.lay === lay && memo.words === words) return memo;
    const key = JSON.stringify([edit.captions, edit.width, edit.height, lay.clips.map((c) => [c.src, c.in, c.out]), CAP.quietSpans(edit, lay)]);
    if (memo.key === key && memo.words === words) { Object.assign(memo, { edit, lay }); return memo; }
    const set = CAP.captionSettings(edit), list = set ? CAP.captionList(edit, words, { lay }) : [];
    memo = { edit, lay, words, key, list, set, cues: set ? CAP.drawnCues(list, set) : [], shown: list.filter((c) => !c.hidden) };
    return memo;
  }
  const isOn = () => !!CAP.captionSettings(host.edit);
  const find = (id) => { const { list } = model(), { T } = host; return list.find((c) => c.id === id && T >= c.start && T < c.end) || list.find((c) => c.id === id) || null; };
  const at = (T) => { const { cues, shown } = model(), i = CAP.cueAt(cues, T); return i < 0 ? null : shown[i]; };
  const selected = () => (host.sel?.type === 'caption' ? find(host.sel.id) : null);
  const drawOptions = () => ({ settings: model().set, frame: CAP.captionFrame(host.edit), theme: host.theme });

  /** Changes the captions; `fn(draft)` returns the caption's id (it gets one of its own the first time). */
  function change(fn, { select = true, ...opts } = {}) {
    let id = false;
    const was = host.sel;
    const r = host.change((d) => {
      id = fn(d);
      if (id === false || id == null) return false;
      // The panel is drawn as part of the change: by then it must be about the caption under its new id.
      if (select && typeof id === 'string') host.sel = { type: 'caption', id };
    }, opts);
    if (!r) { host.sel = was; return false; }
    if (select) reveal();
    drawRow();
    return id;
  }
  const words = () => host.words || {};
  function turnOn(on = true) {
    if (!change((d) => ED.setCaptions(d, { on }), { select: false })) return;
    if (!on && host.sel?.type === 'caption') host.select(null);
    if (on) { openPanel('text'); if (!model().list.length) host.toast('No words to show yet: the takes have no transcript.', 'error'); }
  }

  // ---------- the row on the timeline ----------
  const row = () => E.rows?.captions;
  let blocks = { list: null, k: 0, all: [], merged: false }, rowKey = '';
  /** The blocks at this zoom. Too narrow to read, neighbours share one (the same ones wherever you scroll). */
  function layoutBlocks(k) {
    const { list } = model();
    if (blocks.list === list && blocks.k === k) return blocks;
    const widths = list.map((c) => (c.end - c.start) * k).sort((a, b) => a - b), typical = widths[widths.length >> 1] || 0;
    const merged = typical < 46, all = [];
    for (const c of list) {
      const p = all.at(-1);
      if (merged && p && (p.end - p.start) * k < 110 && (c.start - p.end) * k < 14 && c.hidden === p.items[0].hidden) { p.items.push(c); p.end = Math.max(p.end, c.end); }
      else all.push({ start: c.start, end: c.end, items: [c] });
    }
    return (blocks = { list, k, all, merged });
  }
  /** Only what's in view: a 20-minute video has some 800 captions. */
  function drawRow() {
    const r = row();
    if (!r || host.review || !host.lay) return;
    const on = isOn(), k = host.pps(), sc = E.scroll, x0 = sc.scrollLeft - 150, x1 = sc.scrollLeft + sc.clientWidth + 150;
    if (!on || !model().list.length) {
      const key = `off:${on}:${!!host.edit?.captions}:${host.locked}:${!!host.words}`;
      if (key === rowKey) return;
      rowKey = key;
      for (const n of [...r.children]) if (n !== inline?.box) n.remove();
      const wrap = h('div', 'tl-cap-off');
      if (on) wrap.append(h('span', '', host.words ? 'No words to caption yet' : ''));
      else wrap.append(button('tl-cap-add', host.edit?.captions ? 'Turn captions on' : 'Add captions', () => turnOn(), { disabled: host.locked, title: 'Captions from what you say, word by word' }));
      wrap.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) e.stopPropagation(); });
      r.append(wrap);
      return;
    }
    const { all, list } = layoutBlocks(k), sel = host.sel?.type === 'caption' ? host.sel.id : '';
    let lo = 0, hi = all.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (all[m].end * k < x0) lo = m + 1; else hi = m; }
    let n = lo;
    while (n < all.length && all[n].start * k <= x1) n++;
    const key = [lo, n, k, sel, host.locked].join('|');
    if (rowKey === key && drawRow.list === list) return;
    rowKey = key; drawRow.list = list;
    const out = [];
    for (const b of all.slice(lo, n)) {
      const c = b.items[0], one = b.items.length === 1, w = Math.max(3, (b.end - b.start) * k - 1);
      const el = h('div', `tl-block cue${one ? '' : ' many'}${c.hidden ? ' off' : ''}${one && !c.auto && !c.hidden ? ' edited' : ''}`);
      el.dataset.type = 'caption'; el.dataset.id = c.id;
      el.style.left = `${b.start * k}px`; el.style.width = `${w}px`;
      const text = b.items.map((x) => x.text).join(' ');
      if (w > 20) el.append(h('span', 'lbl', text));
      if (one && w > 14 && !c.hidden && !host.locked) el.append(h('i', 'grip l'), h('i', 'grip r'));
      if (b.items.some((x) => x.id === sel)) {
        el.classList.add('sel');
        if (!one) {
          // Inside a shared block, where the selected one is.
          const s = b.items.find((x) => x.id === sel), m = h('i', 'here');
          m.style.left = `${(s.start - b.start) * k}px`; m.style.width = `${Math.max(2, (s.end - s.start) * k)}px`;
          el.append(m);
        }
      }
      el.title = c.hidden ? `Hidden: ${text}\nSelect it to bring it back` : one ? `${text}\n${say(c.start)}–${say(c.end)}. Double-click to edit` : `${text.length > 160 ? `${text.slice(0, 160)}…` : text}\nDouble-click a word’s place to edit, or zoom in`;
      el._items = b.items;
      out.push(el);
    }
    for (const x of [...r.children]) if (x !== inline?.box) x.remove();
    r.prepend(...out);
  }
  /** The caption of a block under output time t. */
  const itemAt = (el, t) => { const xs = el._items || []; return xs.find((c) => t < c.end) || xs.at(-1); };
  /** Where to stop to see a caption whole: past its entrance, not yet leaving. */
  const settled = (c) => clamp(Math.max(c.start + 0.16, c.a ?? 0), c.start, Math.max(c.start, c.end - 0.12));
  function goTo(c) { if (host.T < c.start || host.T >= c.end - 0.02) { host.pause(); host.seek(settled(c)); } }

  /** A press on the row (edit.js hands over presses on a caption). */
  function rowDown(e, el) {
    const t0 = host.timeAt(e), c = itemAt(el, t0);
    if (!c) return;
    e.preventDefault();
    closeInline(true);
    if (host.mode === 'blade' && !host.locked && !c.hidden) { split(c, t0); return; }
    host.select({ type: 'caption', id: c.id }, { reveal: false });
    host.pause();
    goTo(c);
    if (host.locked || c.hidden || el._items.length > 1) return;
    const grip = e.target.classList.contains('grip') ? (e.target.classList.contains('l') ? 'start' : 'end') : 'move';
    const base = JSON.stringify(host.edit), x0 = e.clientX, pts = host.snapPoints(null).filter((p) => p !== c.start && p !== c.end);
    let draft = null, id = c.id;
    const onMove = (ev) => {
      if (!draft && Math.abs(ev.clientX - x0) < 3) return;
      const dt = (ev.clientX - x0) / host.pps(), snapOn = host.snapping !== ev.altKey;
      const a = host.snap(c.start + dt, pts, snapOn), b = host.snap(c.end + dt, pts, snapOn);
      const want = {};
      let hit = null;
      if (grip === 'move') {
        const useA = a.hit != null && (b.hit == null || Math.abs(a.t - c.start - dt) <= Math.abs(b.t - c.end - dt)), len = c.end - c.start;
        want.start = useA ? a.t : b.hit != null ? b.t - len : c.start + dt;
        want.end = want.start + len;
        hit = useA ? a.hit : b.hit;
      } else { const s = grip === 'start' ? a : b; want[grip] = s.t; hit = s.hit; }
      draft = JSON.parse(base);
      id = ED.setCueTime(draft, words(), c.id, want) || c.id;
      host.sel = { type: 'caption', id };
      host.showSnap(hit);
      host.preview(draft);
    };
    const events = ['pointerup', 'pointercancel', 'blur'];
    const onUp = () => {
      removeEventListener('pointermove', onMove); for (const k of events) removeEventListener(k, onUp);
      host.showSnap(null);
      if (!draft) return;
      const moved = JSON.stringify(draft) !== base;
      if (!moved) host.sel = { type: 'caption', id: c.id };
      if (!moved || !host.commit(draft, { base })) { host.sel = { type: 'caption', id: c.id }; host.redraw(); }
      const now = find(id);
      if (now && (host.T < now.start || host.T >= now.end)) host.seek(settled(now));
    };
    addEventListener('pointermove', onMove); for (const k of events) addEventListener(k, onUp);
  }
  function rowDouble(e) {
    // The first click selected it, which redrew the row: look again at what's under the pointer.
    const under = document.elementFromPoint(e.clientX, e.clientY) || e.target;
    if (under.closest('input, button')) return false;
    const el = under.closest('.tl-block.cue'), t = host.timeAt(e);
    if (el) { const c = itemAt(el, t); if (c) edit(c); return true; }
    if (under.closest('.tl-row.captions') && isOn()) { host.seek(t); addHere(); return true; }
    return false;
  }
  /** Brings the selected caption into view on the timeline. */
  function reveal() {
    const c = selected();
    if (c) show(c.start, c.end);
  }
  function show(from, to) {
    const sc = E.scroll, a = from * host.pps(), b = to * host.pps();
    if (b < sc.scrollLeft || a > sc.scrollLeft + sc.clientWidth) sc.scrollLeft = Math.max(0, a - 80);
  }

  // ---------- typing in place: on the row, or on the picture ----------
  let inline = null; // { box, input, item (null: a new one at `T`), T, where, done }
  function closeInline(keep) {
    if (!inline || inline.done) return false;
    const { box, input, item, T: when, where } = inline, text = input.value.trim();
    inline.done = true;
    inline = null;
    box.remove();
    let id = item?.id;
    if (keep && !host.locked) {
      if (!item) { if (text) id = change((d) => { const r = ED.addCue(d, words(), when, text); return r; }) || id; }
      else if (text !== item.text || item.hidden) id = change((d) => ED.setCueText(d, words(), item.id, text)) || id;
    }
    if (where === 'stage') host.redrawStage();
    rowKey = ''; drawRow();
    return id || true;
  }
  function openInline(item, where, when) {
    closeInline(true);
    if (host.locked) return;
    host.pause();
    const input = h('input', where === 'stage' ? 'ev-cap-type' : 'tl-cap-type');
    input.value = item?.text || '';
    input.placeholder = item ? 'Empty hides it' : 'Type a caption';
    input.spellcheck = true;
    const box = input;
    inline = { box, input, item, T: when, where };
    const stop = (e) => e.stopPropagation();
    for (const k of ['pointerdown', 'dblclick', 'click']) input.addEventListener(k, stop);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); closeInline(false); }
      else if (e.key === 'Enter') { e.preventDefault(); closeInline(true); }
      else if (e.key === 'Tab') {
        e.preventDefault();
        const { shown } = model(), i = item ? shown.findIndex((c) => c.id === item.id && c.start === item.start) : -1;
        const next = item ? shown[i + (e.shiftKey ? -1 : 1)]?.start : null;
        closeInline(true);
        // Found again by its time: what was typed may have changed the ids.
        const to = next != null && model().shown.reduce((a, c) => (Math.abs(c.start - next) < Math.abs(a.start - next) ? c : a));
        if (to) { host.select({ type: 'caption', id: to.id }); host.seek(settled(to)); openInline(to, where); }
      }
    });
    input.addEventListener('blur', () => { if (inline?.input === input) closeInline(true); });
    if (where === 'stage') {
      const { rect, k } = stageRect(item), px = Math.max(13, rect.size * k);
      input.style.font = CAP.captionFont(host.theme, rect.font, px, rect.weight);
      const grow = () => {
        const g = measure();
        g.font = input.style.font;
        const w = Math.min(E.stage.clientWidth * 0.94, Math.max(160, g.measureText(input.value || input.placeholder).width + px * 1.4));
        input.style.width = `${w}px`;
      };
      input.style.top = `${(rect.y + rect.h / 2) * k}px`;
      input.addEventListener('input', grow);
      grow();
      E.stage.append(input);
      host.redrawStage();
    } else {
      const k = host.pps(), start = item?.start ?? when, w = Math.max(240, item ? (item.end - item.start) * k : 0), sc = E.scroll;
      const x = clamp(start * k, sc.scrollLeft + 4, Math.max(sc.scrollLeft + 4, sc.scrollLeft + sc.clientWidth - w - 8));
      input.style.left = `${x}px`; input.style.width = `${w}px`;
      row().append(input);
    }
    input.focus({ preventScroll: true });
    input.select();
  }
  /** Opens a caption for typing where you're looking: on the row. */
  function edit(c, where = 'row') {
    if (!c || host.locked) return;
    host.select({ type: 'caption', id: c.id });
    goTo(c);
    openInline(find(c.id) || c, where);
  }

  // ---------- on the picture ----------
  let ctx2d = null;
  const measure = () => (ctx2d ||= document.createElement('canvas').getContext('2d'));
  function stageRect(c) {
    const { shown, cues } = model(), i = shown.findIndex((x) => x.id === c.id && x.start === c.start), frame = CAP.captionFrame(host.edit);
    return { rect: CAP.captionRect(measure(), cues[i < 0 ? 0 : i], { ...drawOptions() }), k: E.stage.clientWidth / frame.w, frame };
  }
  /** The caption under a point of the picture, when it's holding still. */
  function onPicture(e) {
    const c = !host.review && !host.playing && at(host.T);
    if (!c) return null;
    const { rect, k, frame } = stageRect(c), r = E.stage.getBoundingClientRect(), x = (e.clientX - r.left) / k, y = (e.clientY - r.top) / k;
    return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h ? { c, rect, k, frame } : null;
  }
  /** A press on the picture: selects the caption there; dragging it up or down moves where captions sit. */
  function stageDown(e) {
    const hit = onPicture(e);
    if (!hit) return false;
    e.preventDefault();
    closeInline(true);
    const { c, rect, k, frame } = hit;
    host.select({ type: 'caption', id: c.id });
    if (host.locked) return true;
    const base = JSON.stringify(host.edit), y0 = e.clientY, own = c.look?.position != null, { set } = model();
    const p = c.look?.position ?? set.position, low = CAP.bottomShare(set, frame);
    const from = p === 'bottom' ? low : typeof p === 'number' ? p : (rect.y + rect.h / 2) / frame.h;
    let draft = null;
    const onMove = (ev) => {
      if (!draft && Math.abs(ev.clientY - y0) < 3) return;
      let to = clamp(from + (ev.clientY - y0) / k / frame.h, ...CAPTION_LIMITS.position), name = null;
      if (host.snapping !== ev.altKey) for (const [n, v] of [['bottom', low], ['middle', 0.5], ['top', CAP.topShare(frame)]]) if (Math.abs(to - v) * frame.h * k < 9) { to = v; name = n; }
      draft = JSON.parse(base);
      const position = name ?? Math.round(to * 1000) / 1000;
      if (own) ED.setCueLook(draft, words(), c.id, { position }); else ED.setCaptions(draft, { position });
      E.guideY.classList.toggle('on', name === 'middle');
      host.stagePreview(draft);
    };
    const events = ['pointerup', 'pointercancel', 'blur'];
    const onUp = () => {
      removeEventListener('pointermove', onMove); for (const n of events) removeEventListener(n, onUp);
      E.guideY.classList.remove('on');
      if (draft) host.commit(draft, { base });
    };
    addEventListener('pointermove', onMove); for (const n of events) addEventListener(n, onUp);
    return true;
  }
  function stageDouble(e) {
    const hit = onPicture(e);
    if (!hit || host.locked) return false;
    edit(hit.c, 'stage');
    return true;
  }

  // ---------- actions ----------
  /** Edits the caption at the playhead, or starts one there. */
  function addHere() {
    if (host.locked) return;
    if (!isOn()) { turnOn(); return; }
    host.pause();
    const c = at(host.T);
    if (c) { edit(c); return; }
    // Try it on a copy first: is there room before the next one?
    if (!ED.addCue(JSON.parse(JSON.stringify(host.edit)), words(), host.T, 'x')) { host.toast('No room for a caption here: the next one starts right away.', 'error'); return; }
    host.select(null);
    show(host.T, host.T);
    openInline(null, 'row', host.T);
  }
  function split(c = at(host.T), t = host.T) {
    if (host.locked) return;
    if (!c) { host.toast('There’s no caption at the playhead.', 'error'); return; }
    let both = null;
    if (!change((d) => { both = ED.splitCue(d, words(), c.id, t); return both ? both[1] : false; })) host.toast('A caption splits between its words: this one has only one.', 'error');
  }
  function merge(c = selected() || at(host.T)) {
    if (!c || host.locked) return;
    const id = change((d) => ED.mergeCue(d, words(), c.id));
    if (!id) host.toast('There’s no caption after this one.', 'error');
  }
  function hide(c = selected()) {
    if (!c || host.locked) return;
    if (c.hidden) return;
    if (change((d) => ED.hideCue(d, words(), c.id), { select: !c.free }) && c.free) host.select(null);
  }
  const unhide = (c) => change((d) => ED.showCue(d, words(), c.id));
  /** Back to the automatic words. */
  function reset(c) {
    const T = (c.start + c.end) / 2;
    if (!change((d) => (ED.resetCue(d, c.id) ? 'gone' : false), { select: false })) return;
    const now = model().shown.find((x) => T >= x.start && T < x.end);
    host.select(now ? { type: 'caption', id: now.id } : null, { reveal: false });
  }
  function setTime(c, want, opts) { return change((d) => ED.setCueTime(d, words(), c.id, want), opts); }
  const nudge = (dt) => { const c = selected(); if (c && !c.hidden) setTime(c, { start: c.start + dt, end: c.end + dt }, { merge: 'nudge:caption' }); };
  function fixWord(from, to) {
    let n = 0;
    if (!change((d) => { n = ED.fixWord(d, words(), from, to); return n === false ? false : 'fixed'; }, { select: false })) { host.toast(`No caption says “${from}”.`, 'error'); return false; }
    host.toast(to ? `“${from}” is “${to}” in ${n} place${n === 1 ? '' : 's'}` : `“${from}” is as it was heard again`);
    return true;
  }
  /** C: edit or add; ⇧C: split; ⌥C: merge with the next. True when it was one of them. */
  function shortcut(e) {
    if (!(e.key.toLowerCase() === 'c' || (e.altKey && e.code === 'KeyC'))) return false;
    if (e.shiftKey) split(); else if (e.altKey) merge(); else addHere();
    return true;
  }

  // ---------- the side panel ----------
  let tab = store.get('editSideTab', 'library'), page = 'text';
  function setTab(t) { tab = t; store.set('editSideTab', t); host.select(null); }
  function openPanel(p) { page = p || page; setTab('captions'); }
  function tabs() {
    const seg = h('div', 'ev-seg ev-side-tabs');
    for (const [k, name] of [['library', 'Library'], ['captions', 'Captions']]) seg.append(button(tab === k ? 'on' : '', name, () => setTab(k)));
    return seg;
  }
  function panel() {
    const wrap = h('section', 'ev-caps'), { list, set } = model(), on = isOn();
    const head = h('div', 'ev-caps-head');
    const sw = h('button', `ev-switch${on ? ' on' : ''}`);
    sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(on));
    sw.disabled = host.locked;
    sw.append(h('i'), h('span', '', on ? 'On' : 'Off'));
    sw.title = on ? 'Turn captions off (your changes are kept)' : 'Turn captions on';
    sw.addEventListener('click', () => turnOn(!on));
    head.append(h('h4', '', 'Captions'), sw);
    wrap.append(head);
    if (!on) {
      wrap.append(h('p', 'ev-hint', 'What you say, word by word on the picture. They come from the transcript and follow every cut; you can correct any of them.'));
      if (host.edit.captions) wrap.append(h('p', 'ev-hint', 'Your changes to them are kept for when they’re on again.'));
      wrap.append(button('ev-btn sm primary', host.edit.captions ? 'Turn captions on' : 'Add captions', () => turnOn(), { disabled: host.locked }));
      return wrap;
    }
    const seg = h('div', 'ev-seg wide');
    for (const [k, name] of [['text', 'Text'], ['style', 'Style']]) seg.append(button(page === k ? 'on' : '', name, () => { page = k; host.renderSide(); }));
    wrap.append(seg);
    if (page === 'style') wrap.append(...styleControls(set));
    else {
      wrap.classList.add('text');
      if (!list.length) wrap.append(h('p', 'ev-hint', 'There are no words to show. The takes need a transcript: the editing agent makes one, or the Record step does.'));
      else wrap.append(fixRow(), listBox());
    }
    return wrap;
  }
  const look = (o, opts) => change((d) => ED.setCaptions(d, o), { select: false, ...opts });

  // How they look.
  const SAMPLE = [{ start: 0, end: 9, words: [{ w: 'say', t: 0.5, e: 1 }, { w: 'it', t: 1, e: 1.5 }, { w: 'well', t: 2, e: 3 }] }];
  function sample(cv, style, set) {
    const dpr = window.devicePixelRatio || 1, w = 136, hh = 46, frame = { w: 520, h: Math.round((520 * hh) / w) };
    cv.width = w * dpr; cv.height = hh * dpr;
    const one = style === 'punch', upper = set.upper ?? CAP.styleDefaults(style).upper;
    const cues = SAMPLE.map((c) => ({ ...c, words: (one ? [{ w: 'say', t: 0.5, e: 2 }] : c.words).map((x) => ({ ...x, w: upper ? x.w.toUpperCase() : x.w })) }));
    const c2 = cv.getContext('2d');
    c2.clearRect(0, 0, cv.width, cv.height);
    CAP.drawCaptions(c2, one ? 1.5 : style === 'build' ? 2.5 : 1.3, cues, { settings: { ...set, style, position: 'middle', size: style === 'clean' || style === 'karaoke' ? 1.25 : one ? 0.8 : 1 }, theme: host.theme, frame, scale: cv.width / frame.w });
  }
  let samples = [];
  document.fonts?.addEventListener?.('loadingdone', () => { for (const [cv, k] of samples) if (cv.isConnected && model().set) sample(cv, k, model().set); });
  function styleControls(set) {
    const c = host.edit.captions, dis = host.locked;
    const grid = h('div', 'ev-cap-styles');
    samples = [];
    for (const [k, [name, tip]] of Object.entries(STYLES)) {
      const b = h('button', `ev-cap-style${set.style === k ? ' on' : ''}`), cv = h('canvas');
      sample(cv, k, set);
      samples.push([cv, k]);
      b.append(cv, h('span', '', name));
      b.title = tip; b.disabled = dis;
      b.addEventListener('click', () => look({ style: k }));
      grid.append(b);
    }
    const pos = h('div', 'ev-seg');
    for (const [k, name] of POSITIONS) pos.append(button(set.position === k ? 'on' : '', name, () => look({ position: k }), { disabled: dis }));
    const def = CAP.styleDefaults(set.style), n = set.words ?? def.words;
    const count = host.stepper(n, (v) => String(v), (d) => look({ words: clamp(n + Math.sign(d), ...CAPTION_LIMITS.words) }, { merge: 'capwords' }));
    if (dis) for (const b of count.querySelectorAll('button')) b.disabled = true;
    const caps = h('div', 'ev-seg'), upper = set.upper ?? def.upper;
    for (const [v, name] of [[false, 'As said'], [true, 'UPPERCASE']]) caps.append(button(upper === v ? 'on' : '', name, () => look({ upper: v === def.upper ? null : v }), { disabled: dis }));
    const color = (k, label, fallback) => {
      const i = h('input', 'ev-color');
      i.type = 'color'; i.value = set[k] || fallback; i.disabled = dis;
      i.addEventListener('input', () => look({ [k]: i.value }, { merge: `cap${k}`, side: false }));
      i.addEventListener('change', () => host.renderSide());
      const back = button('ev-icon sm', '', () => look({ [k]: null }), { ic: 'undo', title: 'The brand’s color', disabled: dis });
      back.style.visibility = set[k] ? '' : 'hidden';
      return host.field(label, back, i);
    };
    const changed = ['position', 'size', 'words', 'upper', 'color', 'accent'].some((k) => c[k] != null);
    const out = [
      grid,
      host.field('Position', pos),
      ...(typeof set.position === 'number' ? [h('p', 'ev-hint tight', 'Placed by hand. Pick one to put them back.')] : []),
      host.field('Size', ...host.slider(50, 200, 5, Math.round(set.size * 100), (v) => `${v}%`, (v) => look({ size: v / 100 }, { merge: 'capsize', side: false }))),
      host.field('Words at a time', count),
      host.field('Letters', caps),
      color('color', 'Text', host.theme.colors.cream),
      color('accent', 'Accent', host.theme.colors.orange),
    ];
    const size = out.find((x) => x.querySelector?.('.ev-range'))?.querySelector('.ev-range');
    // Double-click on a slider goes to its neutral value: here that's 100%, not the smallest.
    if (size) size.addEventListener('dblclick', (e) => { e.stopImmediatePropagation(); look({ size: null }); host.renderSide(); }, true);
    if (changed) out.push(button('ev-btn ghost sm', 'Reset to the style’s own look', () => look({ position: null, size: null, words: null, upper: null, color: null, accent: null }), { disabled: dis }));
    out.push(h('p', 'ev-hint', 'Drag a caption up or down on the picture to place them all.'));
    return out;
  }

  // Corrections: a word heard wrong, right everywhere.
  function fixInputs(from, done) {
    const a = h('input', 'ev-input'), b = h('input', 'ev-input'), go = button('ev-btn sm', 'Fix all', () => run(), { title: 'Correct it wherever it’s said' });
    a.placeholder = 'Heard'; b.placeholder = 'Should be';
    a.value = from || '';
    const run = () => {
      const x = a.value.trim(), y = b.value.trim();
      if (!x) { a.focus(); return; }
      if (!y) { b.focus(); return; }
      a.blur(); b.blur(); go.blur();
      if (fixWord(x, y)) { a.value = b.value = ''; done?.(); }
    };
    for (const i of [a, b]) {
      i.disabled = host.locked; i.spellcheck = false;
      i.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); run(); } if (e.key === 'Escape') i.blur(); });
    }
    go.disabled = host.locked;
    const r = h('div', 'ev-cap-fix');
    r.append(a, h('span', '', '→'), b, go);
    return { r, a, b };
  }
  function fixRow() {
    const box = h('div', 'ev-cap-fixes'), fix = Object.entries(host.edit.captions.fix || {});
    box.append(fixInputs().r);
    if (fix.length) {
      const chips = h('div', 'ev-cap-chips');
      for (const [k, v] of fix) {
        const c = h('span', 'ev-cap-chip');
        c.append(h('s', '', k), h('b', '', v), button('ev-icon sm', '', () => fixWord(k, ''), { ic: 'x', title: 'Undo this correction', disabled: host.locked }));
        chips.append(c);
      }
      box.append(chips);
    }
    return box;
  }

  // Every caption as a line to type in. Kept and patched in place: typing and tabbing must never lose the caret.
  let box = null, lines = [], now = -1, scrolledAt = 0, following = false;
  function line() {
    const el = h('div', 'ev-cap-line'), t = h('button', 'ev-cap-t'), input = h('input'), off = h('button', 'ev-icon sm');
    t.tabIndex = -1; off.tabIndex = -1;
    input.spellcheck = true;
    const L = { el, t, input, off, item: null, hidden: null };
    const commit = () => {
      if (!L.item || host.locked) return;
      if (input.value.trim() === L.item.text && !L.item.hidden) { input.value = L.item.text; return; }
      if (L.item.hidden && input.value.trim() === L.item.text) return;
      const c = L.item;
      if (!change((d) => ED.setCueText(d, words(), c.id, input.value), { select: false, side: false })) input.value = c.text;
    };
    t.addEventListener('click', () => { host.pause(); host.seek(settled(L.item)); show(L.item.start, L.item.end); });
    off.addEventListener('click', () => { const c = L.item; if (c.hidden) change((d) => ED.showCue(d, words(), c.id), { select: false }); else change((d) => ED.hideCue(d, words(), c.id), { select: false }); });
    input.addEventListener('focus', () => { if (!L.item) return; host.pause(); if (at(host.T)?.start !== L.item.start) host.seek(settled(L.item)); show(L.item.start, L.item.end); });
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      const go = (d) => { e.preventDefault(); const n = lines[lines.indexOf(L) + d]; if (n) { n.input.focus(); n.input.select(); } else input.blur(); };
      if (e.key === 'Enter' || e.key === 'ArrowDown') go(1);
      else if (e.key === 'ArrowUp') go(-1);
      else if (e.key === 'Escape') { input.value = L.item.text; input.blur(); }
    });
    el.append(t, input, off);
    return L;
  }
  function patchLines() {
    if (!box?.isConnected && !patchLines.fresh) return;
    const { list } = model();
    while (lines.length < list.length) { const L = line(); lines.push(L); box.append(L.el); }
    while (lines.length > list.length) lines.pop().el.remove();
    list.forEach((c, i) => {
      const L = lines[i];
      if (L.item !== c) {
        L.item = c;
        const time = say(c.start), cls = `ev-cap-line${c.hidden ? ' off' : c.auto ? '' : ' edited'}${i === now ? ' now' : ''}`;
        if (L.t.textContent !== time) L.t.textContent = time;
        if (L.el.className !== cls) L.el.className = cls;
        if (document.activeElement !== L.input && L.input.value !== c.text) L.input.value = c.text;
        if (L.hidden !== !!c.hidden) { L.hidden = !!c.hidden; L.off.replaceChildren(icon(c.hidden ? 'undo' : 'x')); L.off.title = c.hidden ? 'Bring it back' : 'Hide this caption'; }
      }
      if (L.input.readOnly !== host.locked) { L.input.readOnly = host.locked; L.off.disabled = host.locked; }
    });
  }
  function listBox() {
    if (!box) {
      box = h('div', 'ev-cap-list');
      box.addEventListener('scroll', () => { if (!following) scrolledAt = performance.now(); following = false; box._top = box.scrollTop; });
    }
    const top = box._top || 0;
    patchLines.fresh = true; patchLines(); patchLines.fresh = false;
    // Being taken out of the page and put back loses the scroll position.
    requestAnimationFrame(() => { if (box.scrollTop !== top) { following = true; box.scrollTop = top; } now = -1; tick(); });
    return box;
  }
  /** Follows the playhead in the list (not while you type there or have just scrolled it). */
  function tick() {
    if (host.review || !box?.isConnected) return;
    const { list } = model(), { T } = host;
    let i = now;
    if (!(list[i] && T >= list[i].start && T < list[i].end)) {
      let lo = 0, hi = list.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].start <= T) lo = m + 1; else hi = m; }
      i = lo - 1;
    }
    if (i === now) return;
    lines[now]?.el.classList.remove('now');
    now = i;
    const L = lines[i];
    if (!L) return;
    L.el.classList.add('now');
    if (box.contains(document.activeElement) || performance.now() - scrolledAt < 2500) return;
    const y = L.el.offsetTop - box.offsetTop, vh = box.clientHeight;
    if (y < box.scrollTop + 30 || y > box.scrollTop + vh - 60) { following = true; box.scrollTop = Math.max(0, y - vh * 0.35); }
  }

  /** The panel of the selected caption. */
  function inspector(c) {
    const sec = h('section', 'ev-sec insp'), top = h('div', 'ev-insp-top');
    let id = c.id;
    const dis = host.locked;
    top.append(button('ev-back', 'Captions', () => openPanel('text'), { title: 'Every caption (Esc)' }),
      h('span', 'ev-badge k-caption', c.hidden ? 'Hidden' : c.free ? 'Added' : c.auto ? 'Caption' : 'Edited'));
    sec.append(top);
    if (c.hidden) {
      sec.append(h('p', 'ev-said', `“${c.text}”`), h('p', 'ev-hint', 'Nothing shows here while this is said.'));
      const r = h('div', 'ev-row');
      r.append(button('ev-btn sm', 'Bring it back', () => unhide(c), { ic: 'undo', disabled: dis }));
      sec.append(r);
      return sec;
    }
    const ta = h('textarea', 'ev-input multi');
    ta.rows = 2; ta.value = c.text; ta.disabled = dis; ta.dataset.field = 'text';
    ta.addEventListener('input', () => { if (ta.value.trim()) { const r = change((d) => ED.setCueText(d, words(), id, ta.value), { merge: 'captext', side: false }); if (r) id = r; } });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); ta.blur(); } });
    ta.addEventListener('blur', () => { if (!ta.value.trim()) { const x = find(id); if (x) hide(x); } });
    sec.append(ta);

    const time = h('div', 'ev-group'), sec2 = (v) => { const m = Math.floor(v / 60); return `${m}:${(v - m * 60).toFixed(2).padStart(5, '0')}`; };
    time.append(h('h5', '', 'Timing'));
    for (const [k, label] of [['start', 'Starts'], ['end', 'Ends']]) {
      const st = host.stepper(c[k], sec2, (d) => setTime(c, { [k]: c[k] + d * 0.05 }, { merge: `cap${k}` }));
      if (dis) for (const b of st.querySelectorAll('button')) b.disabled = true;
      time.append(host.field(label, st));
    }
    sec.append(time);

    const fix = h('div', 'ev-group'), chips = h('div', 'ev-cap-words'), slot = h('div');
    fix.append(h('h5', '', 'Fix a word everywhere'), chips, slot);
    for (const w of c.words) {
      const b = button('ev-cap-word', w.w, () => {
        const f = fixInputs(CAP.displayWord(w.w), () => host.renderSide());
        for (const x of chips.children) x.classList.toggle('on', x === b);
        slot.replaceChildren(f.r);
        f.b.focus();
      }, { disabled: dis, title: 'Heard wrong? Correct it wherever it’s said' });
      chips.append(b);
    }
    sec.append(fix);

    const more = h('div', 'ev-group'), s = h('select', 'ev-select');
    more.append(h('h5', '', 'Style'));
    for (const [v, name] of [['', 'Same as the others'], ...Object.entries(STYLES).map(([k, x]) => [k, x[0]])]) { const o = h('option', '', name); o.value = v; o.selected = (c.look?.style || '') === v; s.append(o); }
    s.disabled = dis;
    s.addEventListener('change', () => { s.blur(); change((d) => ED.setCueLook(d, words(), id, { style: s.value || null })); });
    more.append(host.field('Only this one', s));
    sec.append(more);

    const r = h('div', 'ev-row');
    r.append(button('ev-btn ghost sm', 'Play it', () => { host.seek(Math.max(0, c.start - 0.5)); host.play(); }, { ic: 'play' }),
      button('ev-btn ghost sm', 'Split', () => split(find(id)), { disabled: dis || c.words.length < 2, title: 'In two at the playhead (⇧C)' }),
      button('ev-btn ghost sm', 'Merge', () => merge(find(id)), { disabled: dis, title: 'With the next one (⌥C)' }),
      button('ev-btn danger sm', c.free ? 'Remove' : 'Hide', () => hide(find(id)), { ic: c.free ? 'trash' : 'x', disabled: dis, title: c.free ? 'Backspace' : 'Backspace. You can bring it back' }));
    if (!c.auto && !c.free) r.append(button('ev-btn ghost sm', 'Reset to automatic', () => reset(find(id)), { ic: 'undo', disabled: dis, title: 'The transcript’s words and timing' }));
    sec.append(r, h('p', 'ev-hint', c.free ? 'Drag it on the timeline to move it, its edges to change how long it shows.' : 'It stays on its words when you change the cut. Drag its edges on the timeline to show it longer or shorter.'));
    return sec;
  }

  return {
    get cues() { return inline?.where === 'stage' ? [] : model().cues; }, // typing on the picture: the box is the caption
    get list() { return model().list; },
    get on() { return isOn(); },
    get tab() { return tab; }, openTab: setTab,
    drawOptions, find, at, drawRow, rowDown, rowDouble, reveal, stageDown, stageDouble, shortcut, addHere, split, merge, hide, nudge, setTime,
    openPanel, tabs, panel, inspector, tick, turnOn, edit,
    /** After anything changed: the row and the list. */
    refresh() { if (isOn()) host.fonts(); drawRow(); patchLines(); },
    /** Leaving (another project, Review): what was typed is kept. */
    finish() {
      closeInline(true);
      // A field in the side panel keeps what's typed when it loses focus; a shortcut takes you away without that.
      const field = document.activeElement;
      if (field && field !== document.body && E.side?.contains(field)) field.blur();
    },
    closeInline,
    /** The selection changed (to a caption, or away from one). */
    selected(show) { rowKey = ''; if (host.sel?.type === 'caption' && show) reveal(); drawRow(); },
  };
}
