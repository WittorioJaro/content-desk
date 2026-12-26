// Edit, all videos: what each one looks like and where it is, several edited or exported in one go. It's what
// Edit shows until you open a video.
import { h, icon, button } from './dom.js';
import { rebuild, invalidate, onSettle } from './stable.js';
import { videos, statusLine, minutes, plainTakes } from './videos.js';
import { sharedBrief, editStep } from './edit.js';
import { remoteHost } from './files.js';

const desk = window.desk;
const root = document.querySelector('#videos-view');
let host = null, visible = false;
const picked = new Set();
let brief = null; // { ids, form } while you say how the picked ones should be edited

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const status = (id) => videos.get(id) || null;
const waiting = (s) => s?.queued?.state === 'queued';
const can = {
  edit: (s) => !!s?.takes && !s.running && !s.queued && !s.offloaded,
  start: (s) => s?.queued && s.queued.state !== 'queued' && !s.running,
  stop: (s) => !!s && (s.running || waiting(s) || !!s.exporting),
  export: (s) => !!s?.timeline && !s.running && !s.exporting && !s.offloaded,
};
const which = (what) => [...picked].filter((id) => can[what](status(id)));

// The same picture element each time the cards are drawn again (progress does that often): a new one would blink,
// most of all when it comes from another Mac.
const pictures = new Map();
function picture(id, src) {
  let img = pictures.get(id);
  if (img?.getAttribute('src') !== src || (img.complete && !img.naturalWidth)) { img = h('img'); img.alt = ''; img.src = src; pictures.set(id, img); }
  return img;
}
function card(it) {
  const s = status(it.id), on = picked.has(it.id);
  const li = h('li', `ov-card${on ? ' on' : ''}${it.child ? ' child' : ''}`);
  li.dataset.id = it.id;
  const pic = h('div', 'ov-pic');
  const src = videos.thumb(it.id);
  if (src) { const img = picture(it.id, src); img.classList.toggle('tall', !!s?.vertical); pic.append(img); } else pic.append(icon('film'));
  const length = minutes(s?.duration);
  if (length) pic.append(h('span', 'ov-time', length));
  const st = it.status;
  if (st.part != null) { const bar = h('i', 'vd-bar'); const f = h('i'); f.style.width = `${Math.round(st.part * 100)}%`; bar.append(f); pic.append(bar); }
  const open = h('button', 'ov-open');
  open.append(pic, h('b', '', it.title));
  open.title = `Open ${it.title}`;
  open.addEventListener('click', (e) => { if (e.metaKey || e.shiftKey || picked.size) pick(it.id); else host.open(it.id); });
  const line = h('div', 'ov-line');
  line.append(statusLine(st));
  const more = st.kind === 'working' && st.tip ? st.tip : !s ? '' : s.vertical ? 'Short' : st.text !== plainTakes(s.takes) ? plainTakes(s.takes) : '';
  if (more) line.append(h('span', 'ov-more', more));
  const box = h('button', 'ov-check');
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', String(on));
  box.setAttribute('aria-label', `Select ${it.title}`);
  box.append(icon('check'));
  box.addEventListener('click', () => pick(it.id));
  li.append(open, line, box);
  if (st.kind === 'attention' && st.tip) li.append(h('p', 'ov-why', st.tip));
  return li;
}
function pick(id) {
  if (picked.has(id)) picked.delete(id); else picked.add(id);
  if (brief) brief = null;
  redraw();
}

/** What you can do with the ones you picked. A button only counts the videos it would act on. */
function actions() {
  const bar = h('div', 'ov-bar');
  bar.setAttribute('role', 'toolbar');
  bar.append(h('b', '', plural(picked.size, 'video')));
  const act = (label, what, fn, ic, cls = '') => {
    const ids = which(what);
    const b = button(`ev-btn sm${cls}`, ids.length && ids.length < picked.size ? `${label} ${ids.length}` : label, () => fn(ids), { ic, disabled: !ids.length });
    return b;
  };
  bar.append(act('Edit…', 'edit', askBrief, 'spark', ' primary'));
  if (which('start').length) bar.append(act('Start', 'start', (ids) => each(ids, (id) => desk.edit.line('start', id)), 'play'));
  bar.append(act('Export', 'export', exportAll, 'export'));
  if (which('stop').length) bar.append(act('Stop', 'stop', stop, 'x', ' ghost'));
  bar.append(button('ev-btn sm ghost', 'Clear', () => { picked.clear(); brief = null; redraw(); }));
  return bar;
}
async function each(ids, fn) {
  const failed = [];
  for (const id of ids) {
    let r;
    try { r = await fn(id); } catch (e) { r = { ok: false, error: String(e) }; }
    if (r?.ok === false) failed.push(`${host.title(id)}: ${r.error || 'didn’t work'}`);
  }
  videos.refresh();
  if (failed.length) host.toast(failed.length === 1 ? failed[0] : `${plural(failed.length, 'video')} didn’t start. ${failed[0]}`, 'error');
  return ids.length - failed.length;
}
function stop(ids) {
  return each(ids, async (id) => {
    if (status(id)?.exporting) await editStep.stopExport(id);
    if (status(id)?.running || waiting(status(id))) await desk.edit.cancel(id);
  });
}
function exportAll(ids) {
  editStep.exportMany(ids.map((id) => ({ id, folder: status(id).folder, remote: !!remoteHost() })));
  host.toast(ids.length > 2 ? `Exporting ${ids.length} videos, two at a time.` : `Exporting ${plural(ids.length, 'video')}.`);
  picked.clear();
  redraw();
}

function askBrief(ids) {
  const toolkit = videos.info.toolkit;
  if (!toolkit?.ok) { host.toast(toolkit?.error || 'The editing tools aren’t ready yet.', 'error'); return; }
  brief = { ids, form: sharedBrief(toolkit), busy: false };
  redraw();
  root.querySelector('.ov-brief')?.scrollIntoView({ block: 'nearest' });
}
function briefPanel() {
  const { ids, form } = brief, again = ids.filter((id) => status(id)?.timeline);
  const panel = h('section', 'ov-brief');
  panel.append(h('h3', '', `How should ${ids.length === 1 ? 'it' : `these ${ids.length}`} be edited?`));
  panel.append(form.node);
  if (again.length) panel.append(h('p', 'ev-warn', `${again.length === ids.length ? (ids.length === 1 ? 'It has' : 'They all have') : `${plural(again.length, 'video')} already ${again.length === 1 ? 'has' : 'have'}`} an edit. A new one replaces that timeline (the old one is kept in Edit/history).`));
  const foot = h('div', 'ev-row');
  const go = button('ev-btn primary', ids.length === 1 ? 'Start editing' : `Start ${ids.length} edits`, async () => {
    if (brief?.busy) return;
    brief.busy = true;
    go.disabled = true;
    const { brief: text, provider, model, effort } = form.take();
    await editStep.settled();
    const n = await each(ids, (id) => desk.edit.start(id, text, false, model, false, provider, effort));
    brief = null;
    picked.clear();
    redraw();
    const { limit } = videos.info;
    if (n) host.toast(n > limit ? `Editing ${limit} at a time. The others start by themselves.` : `Editing ${plural(n, 'video')}.`);
  }, { ic: 'spark', disabled: !form.ready });
  go.dataset.startBtn = '1';
  foot.append(form.pickers, h('span', 'ov-gap'), button('ev-btn ghost', 'Cancel', () => { brief = null; redraw(); }), go);
  panel.append(foot);
  return panel;
}

function limitControl() {
  const { limit, maxLimit } = videos.info;
  const box = h('div', 'ov-limit');
  box.title = 'More at once finish sooner but use more of the Mac, and more of your agent’s limits. The rest wait in line.';
  const set = async (n) => { const r = await videos.setLimit(n); if (r?.ok === false) host.toast(r.error, 'error'); };
  const less = button('', '−', () => set(limit - 1), { disabled: limit <= 1 }), more = button('', '+', () => set(limit + 1), { disabled: limit >= maxLimit });
  less.setAttribute('aria-label', 'Fewer at once');
  more.setAttribute('aria-label', 'More at once');
  box.append(h('span', '', 'Edits at once'), less, h('b', '', String(limit)), more);
  return box;
}

function draw() {
  if (!visible || !host) return;
  const items = host.items(), { supported, limit, maxLimit, toolkit } = videos.info;
  for (const id of [...picked]) if (!items.some((i) => i.id === id)) picked.delete(id);
  const key = JSON.stringify([items, [...picked], supported, limit, maxLimit, !!brief, toolkit?.ok, items.map((i) => { const s = status(i.id); return [s?.duration, s?.takes, s?.thumb, s?.timeline, !!s?.exporting]; })]);
  rebuild(root, key, () => {
    const page = h('div', 'ov-page');
    const head = h('header', 'ov-head');
    const words = h('div');
    words.append(h('h2', '', 'All videos'));
    const busy = items.filter((i) => i.status.kind === 'working').length, lined = items.filter((i) => i.status.kind === 'waiting').length;
    words.append(h('p', '', supported === false ? `Update Content Desk on ${remoteHost() || 'the other Mac'} to see how each video is doing and edit several at once.`
      : busy || lined ? [busy && `${busy} in progress`, lined && `${lined} waiting`].filter(Boolean).join(', ')
      : 'Open one, or select several to edit or export them together.'));
    head.append(words);
    if (supported) head.append(limitControl());
    page.append(head);
    if (!items.length) {
      const none = h('div', 'ov-none');
      none.append(h('p', '', supported === null ? 'Looking at your videos…' : 'Nothing to edit yet. Videos show up here once they have a take.'));
      if (supported !== null) none.append(button('ev-btn', 'Go to Record', () => host.record()));
      page.append(none);
    }
    if (brief) page.append(briefPanel());
    const list = h('ul', 'ov-grid');
    for (const it of items) list.append(card(it));
    page.append(list);
    root.append(page);
    if (picked.size && !brief && supported) root.append(actions());
  });
}
function redraw() { invalidate(root); const at = root.scrollTop; draw(); root.scrollTop = at; }
onSettle(draw);

export const overview = {
  /** `h`: { toast, items(), open(id), title(id), record() } from app.js. */
  setup(h) { host = h; },
  enter() { visible = true; invalidate(root); draw(); videos.refresh(); },
  leave() { visible = false; },
  draw,
  pick,
  get state() { return { visible, picked: [...picked], brief: !!brief }; },
};
