// Shorts in the editor. On a video: the Shorts popover, where you make one from the part you marked or have your
// agent suggest moments and pick from them. On a short: the Framing popover and dragging the picture sideways, for
// which part of the wide recording the frame shows. The model is ../shared/shorts.mjs and frame.mjs.
//
// The agent only proposes (it writes Edit/moments.json through `cdedit shorts propose`, which checks it). The shorts
// are made by the toolkit when you pick, so what the agent writes can't damage anything.
//
// `host` is what edit.js lends: getters for its state and its functions (see createShorts's call there).
import { h, icon, button } from './dom.js';
import { rebuild, invalidate, onSettle } from './stable.js';
import { momentsBrief, MIN_SHORT } from '../shared/shorts.mjs';
import { isVertical, clipWindow, dragReframe } from '../shared/frame.mjs';
import { videos } from './videos.js';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const REQUEST = 'Find moments for shorts';

export function createShorts(host) {
  const { E } = host;
  const say = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  // What's known about the video on screen: { pid, supported, saved, at, picked, title, busy, error }
  let on = null;
  const mine = () => { if (on?.pid !== host.projectId) on = { pid: host.projectId, supported: null, saved: null, picked: new Set(), title: '', busy: false, error: '' }; return on; };
  const open = () => !!E.shortsPop?.classList.contains('on');
  const isShort = () => String(host.projectId).includes('/shorts/');

  function wrap() {
    E.shortsBtn = button('ev-btn sm', 'Shorts', (e) => { e.stopPropagation(); toggle(); }, { ic: 'film' });
    E.shortsPop = h('div', 'ev-pop shorts');
    E.shortsPop.addEventListener('pointerdown', (e) => e.stopPropagation());
    E.shortsPop.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); toggle(false); } });
    const w = h('div', 'ev-export-wrap ev-shorts-wrap');
    w.append(E.shortsBtn, E.shortsPop);
    document.addEventListener('pointerdown', (e) => { if (open() && !e.target.closest('.ev-shorts-wrap')) toggle(false); });
    return w;
  }
  function toggle(v = !open()) {
    E.shortsPop.classList.toggle('on', v);
    if (!v) return;
    invalidate(E.shortsPop);
    draw();
    if (!isVertical(host.edit)) look();
  }

  // ---------- on a video ----------
  /** The part you'd make a short from: what's marked, else the selected clip. */
  function range() {
    const { marks, sel, lay } = host;
    if (marks.in != null || marks.out != null) { const from = marks.in ?? 0, to = marks.out ?? lay.duration; if (to - from >= MIN_SHORT) return { from, to, of: 'The part you marked' }; }
    const c = sel?.type === 'clip' && lay.clips.find((k) => k.id === sel.id);
    return c && c.end - c.start >= MIN_SHORT ? { from: c.start, to: c.end, of: 'The selected clip' } : null;
  }
  const looking = () => (host.S?.running || host.S?.queued) && String(host.S.job?.brief || host.S.queued?.brief || '').includes(REQUEST);
  const why = (r) => (/not permitted|unknown command/i.test(r?.error || '')
    ? `Update Content Desk on ${host.S?.remote?.host || 'the other Mac'} to make shorts from here.`
    : (r?.error || 'It didn’t work.').trim().split('\n').pop().replace(/^✗ /, ''));

  /** Reads the proposals, and whether the Mac that has the project can make shorts. */
  async function look() {
    const me = mine(), pid = me.pid;
    const r = await host.run(pid, ['shorts', 'moments', '--json', 'compact'], 'shorts-look').catch((e) => ({ ok: false, error: String(e) }));
    if (on !== me) return;
    if (!r.ok) { if (/not permitted|unknown command/i.test(r.error || '')) { me.supported = false; me.error = why(r); } }
    else {
      me.supported = true;
      try {
        const got = JSON.parse(r.out.trim().split('\n').pop());
        if (got.at !== me.at) { me.at = got.at; me.picked = new Set(); }
        me.saved = got.moments;
      } catch { /* an answer that can't be read is no proposals */ }
    }
    draw();
  }
  async function make(args, count) {
    const me = mine(), pid = me.pid;
    if (me.busy) return;
    me.busy = true; me.error = ''; draw();
    let r;
    try {
      // The short is cut from what's on disk: your last change first.
      const unsaved = await host.settled();
      if (unsaved) throw Error(`Your last change isn’t saved (${unsaved}).`);
      r = await host.run(pid, ['shorts', 'add', ...args, '--json', 'compact'], 'shorts');
      if (!r.ok) throw Error(why(r));
      const made = JSON.parse(r.out.trim().split('\n').pop());
      const left = new Set(made.flatMap((s) => s.dropped.map((o) => o.id))).size;
      videos.refresh(pid);
      me.picked = new Set(); me.title = '';
      const extra = left ? ` ${plural(left, 'graphic or clip')} made for the wide frame stayed in the video.`.replace('graphic or clips', 'graphics and clips') : '';
      if (count === 1 && host.projectId === pid) { toggle(false); await host.go(`${pid}/shorts/${made[0].slug}`); host.toast(`Your short is ready to adjust.${extra}`); }
      else host.toast(`Made ${plural(made.length, 'short')}. They’re under the video in the list.${extra}`);
    } catch (e) { me.error = e?.message || String(e); }
    finally { me.busy = false; draw(); }
  }
  async function find(btn) {
    const me = mine(), pid = me.pid;
    if (host.locked || host.S?.queued) return;
    btn.disabled = true;
    const { brief: was, job } = host.S;
    const original = (job?.brief || was || '').replace(/^\*\*Revision\*\*[\s\S]*?---\nThe original brief:\n\n/, '');
    // Shaped like any other request, so the conversation shows it as one short line.
    const brief = `**Revision** (a question only: the timeline stays as it is).\n\nMessage:\n${REQUEST}.\n\nCurrent playhead: doesn’t matter here.\n\n${momentsBrief()}\n---\nThe original brief:\n\n${original}`;
    const a = host.agent();
    const unsaved = await host.settled();
    const r = unsaved ? { ok: false, error: `Your last change isn’t saved (${unsaved}).` } : await host.start(pid, brief, a).catch((e) => ({ ok: false, error: String(e) }));
    if (on !== me || host.projectId !== pid) return;
    me.error = r.ok ? '' : why(r);
    if (r.ok) await host.load(r.state);
    draw();
  }

  function shortRow(s) {
    const b = h('button', 'sh-row');
    b.append(icon('film'), h('b', '', s.title || s.slug), h('span', '', s.duration ? say(s.duration) : ''));
    b.title = 'Open this short';
    b.addEventListener('click', () => { toggle(false); host.go(s.id); });
    return b;
  }
  function momentRow(m, me) {
    const li = h('li', 'sh-moment'), box = h('input');
    box.type = 'checkbox'; box.id = `sh-${m.id}`; box.checked = me.picked.has(m.id); box.disabled = me.busy;
    box.addEventListener('change', () => { if (box.checked) me.picked.add(m.id); else me.picked.delete(m.id); draw(); });
    const words = h('label'); words.htmlFor = box.id;
    words.append(h('b', '', m.title), h('span', '', m.reason));
    const go = button('ev-note-t', `${say(m.from)}–${say(m.to)}`, () => { host.seek(m.from); host.play(); }, { title: 'Play it in the video' });
    const top = h('div', 'sh-when'); top.append(go, h('span', '', `${Math.round(m.to - m.from)} s`));
    const side = h('div'); side.append(words, top);
    li.append(box, side);
    return li;
  }
  function drawVideo(p, me) {
    const made = videos.shorts(me.pid), r = range(), moments = me.saved || [], busy = me.busy, stuck = host.locked || !!host.S?.queued;
    if (made.length) {
      p.append(h('h4', '', 'Shorts of this video'));
      const list = h('div', 'sh-made');
      for (const s of made) list.append(shortRow(s));
      p.append(list);
    }
    if (me.supported === false) { p.append(h('h4', '', 'Make shorts'), h('p', 'ev-warn', me.error)); return; }
    p.append(h('h4', '', 'From a part you choose'));
    if (r) {
      const name = h('input', 'ev-text sh-name');
      name.placeholder = 'Name of the short'; name.maxLength = 90; name.value = me.title;
      name.setAttribute('aria-label', name.placeholder);
      const go = button('ev-btn sm', 'Make short', () => make(['--from', String(r.from), '--to', String(r.to), ...(me.title.trim() ? [`--title=${me.title.trim()}`] : [])], 1), { disabled: busy });
      name.addEventListener('input', () => { me.title = name.value; });
      name.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); name.blur(); go.click(); } });
      const row = h('div', 'sh-new'); row.append(name, go);
      p.append(h('p', 'ev-hint', `${r.of}: ${say(r.from)}–${say(r.to)}, ${Math.round(r.to - r.from)} s.`), row);
    } else p.append(h('p', 'ev-hint', 'Mark its start and end with I and O, or select a clip on the timeline.'));
    p.append(h('h4', '', 'Suggested moments'));
    if (looking()) {
      const line = h('div', 'sh-busy');
      line.append(h('i', 'ev-spin'), h('span', '', host.S.queued ? 'Waiting for another edit to finish' : 'Looking for moments. You can work on another video meanwhile.'), button('ev-btn ghost sm', 'Stop', () => host.cancel(me.pid)));
      p.append(line);
    } else {
      if (moments.length) {
        const list = h('ul', 'sh-moments');
        for (const m of moments) list.append(momentRow(m, me));
        p.append(list);
        const n = moments.filter((m) => me.picked.has(m.id)).length;
        const row = h('div', 'ev-row');
        row.append(button('ev-btn sm primary', busy ? 'Making…' : n > 1 ? `Make ${n} shorts` : 'Make short', () => make(['--moments', moments.filter((m) => me.picked.has(m.id)).map((m) => m.id).join(',')], n), { disabled: busy || !n }));
        p.append(row);
      } else p.append(h('p', 'ev-hint', 'Your editing agent finds parts of 20 to 60 seconds that stand on their own. You pick the ones to make.'));
      const row = h('div', 'ev-row sh-ask');
      const ask = button(`ev-btn sm${moments.length ? ' ghost' : ' primary'}`, moments.length ? 'Look again' : 'Find moments', () => find(ask), { ic: 'spark', disabled: stuck || busy || !host.agent().ready, title: stuck ? 'The editor is working on this video' : !host.agent().ready ? 'Install an editing agent first' : '' });
      row.append(host.picker(), ask);
      p.append(row);
    }
    if (me.error) p.append(h('p', 'ev-warn', me.error));
    p.append(h('p', 'ev-hint sh-foot', 'A short starts with your cuts, zooms and captions. Graphics, B-roll and screen recordings are made for the wide frame and stay in the video.'));
  }

  // ---------- on a short: framing ----------
  const clipAt = (T) => host.lay?.clips.find((c) => T >= c.start && T < c.end) || host.lay?.clips.at(-1);
  /** Which framing a change is for: the selected clip, a clip that has its own, else the whole short. */
  const target = () => { const c = clipAt(host.T); return c && (c.reframe || (host.sel?.type === 'clip' && host.sel.id === c.id)) ? c : null; };
  const put = (d, id, x) => { const t = id ? d.clips.find((c) => c.id === id) : d; if (!t) return false; if (x == null) delete t.reframe; else t.reframe = { x }; d.rev = (d.rev || 0) + 1; return true; };
  /** The framing controls of the whole short (`clip` null) or one clip. */
  function framing(clip) {
    const { edit } = host, at = clip || clipAt(host.T), w = clipWindow(edit, clip ? at : { ...at, reframe: undefined });
    if (!w) return [];
    const room = 1 - w.w, key = clip ? `reframe:${clip.id}` : 'reframe';
    const set = (x, o) => host.change((d) => put(d, clip?.id, x), o);
    const nodes = [];
    if (room > 0.001) {
      const [sl, val] = host.slider(0, 100, 1, Math.round((w.x / room) * 100), (v) => (v === 0 ? 'Left' : v === 100 ? 'Right' : `${v}%`), (v) => set(Math.round(((v / 100) * room + w.w / 2) * 1e4) / 1e4, { merge: key, side: false }));
      sl.setAttribute('aria-label', 'Framing, left to right');
      sl.title = 'Which part of the recording the frame shows';
      nodes.push(host.field('Position', sl, val));
    }
    const own = clip ? clip.reframe : edit.reframe;
    const face = edit.sources?.[at.src]?.face;
    nodes.push(button('ev-btn ghost sm', clip ? 'Same as the whole short' : face ? 'Follow the face' : 'Center it', () => set(null), { disabled: host.locked || !own }));
    return nodes;
  }
  function drawShort(p) {
    p.append(h('h4', '', 'Framing'), h('p', 'ev-hint', 'Which part of the wide recording this short shows.'), ...framing(null));
    p.append(h('p', 'ev-hint sh-foot', 'In Timeline you can also drag the picture sideways. Select a clip first to frame only that one.'));
  }
  /** A press on the picture of a short: a drag moves the framing, a click plays. False in a wide video. */
  function stageDown(e, click) {
    if (!isVertical(host.edit)) return false;
    e.preventDefault();
    const clip = clipAt(host.T), t = target(), base = JSON.stringify(host.edit), x0 = e.clientX, wide = E.stage.clientWidth, scale = host.scale();
    let draft = null;
    const onMove = (ev) => {
      if (host.locked || (!draft && Math.abs(ev.clientX - x0) < 4)) return;
      if (!draft) { host.pause(); E.stage.classList.add('framing'); }
      const from = JSON.parse(base);
      put(from, t?.id, dragReframe(from, from.clips.find((c) => c.id === clip.id), -(ev.clientX - x0) / wide / scale));
      draft = from;
      host.previewFrame(draft);
    };
    const events = ['pointerup', 'pointercancel', 'blur'];
    const onUp = (ev) => {
      removeEventListener('pointermove', onMove); for (const k of events) removeEventListener(k, onUp);
      E.stage.classList.remove('framing');
      if (draft) host.commit(draft, { base }); else if (ev.type === 'pointerup') click();
    };
    addEventListener('pointermove', onMove); for (const k of events) addEventListener(k, onUp);
    return true;
  }

  function draw() {
    if (!E.shortsBtn || !host.edit) return;
    const short = isVertical(host.edit);
    E.shortsBtn.hidden = !short && isShort();
    E.shortsBtn.lastChild.textContent = short ? 'Framing' : 'Shorts';
    E.shortsBtn.title = short ? 'Which part of the recording this short shows' : 'Make vertical shorts from this video';
    if (!open()) return;
    // It opens upward: never past the bar at the top of the window, however long the lists get.
    E.shortsPop.style.maxHeight = `${Math.max(220, E.shortsBtn.getBoundingClientRect().top - 66)}px`;
    const me = mine();
    const key = short
      ? JSON.stringify(['short', host.projectId, host.edit.reframe, host.locked, clipAt(host.T)?.src])
      : JSON.stringify([me.pid, me.supported, me.saved, [...me.picked], me.busy, me.error, range(), looking(), host.locked, !!host.S?.queued, host.agent(), videos.shorts(me.pid).map((s) => [s.id, s.title, s.duration])]);
    rebuild(E.shortsPop, key, () => (short ? drawShort(E.shortsPop) : drawVideo(E.shortsPop, me)));
  }
  onSettle(draw);
  videos.onChange(draw);
  let working = '';
  return {
    wrap, draw, toggle, framing, stageDown, look, looking,
    /** The project was read again: an agent that was looking may have found something. */
    loaded() {
      const now = looking() ? host.projectId : '';
      if (working && !now && working === host.projectId) { invalidate(E.shortsPop || document.body); look(); if (host.S?.job?.state === 'done') host.toast('Moments are ready. Pick them under Shorts.'); }
      working = now;
      draw();
    },
    get state() { const me = mine(); return { ...me, picked: [...me.picked], range: host.lay ? range() : null, looking: looking() }; },
    pick(id) { mine().picked.add(id); draw(); },
  };
}
