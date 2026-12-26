// The list of videos down the left side of Write, Record, Edit and Publish: what's in play there and how it's
// doing, one click to switch. Folded, it's a strip of initials; each area remembers whether it's folded.
import { store, h, icon, button } from './dom.js';
import { rebuild, invalidate, onSettle } from './stable.js';
import { neighbour } from './areas.js';

const root = document.querySelector('#rail');
// { items(area), current(area), pick(id), add(title), busy(), next(area, id), carry(area, id), all: { on, go } }
let host = null;
let area = null, adding = false;

const roomy = () => innerWidth >= 1360;
const open = () => adding || store.get(`rail:${area}`, area === 'write' || area === 'publish' ? innerWidth >= 1000 : roomy());
/** Two letters that tell videos apart in the folded strip. */
export function initials(title) {
  const w = String(title || '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return ((w[0]?.[0] || '·') + (w[1]?.[0] || w[0]?.[1] || '')).toUpperCase();
}

const ADD = { write: 'New piece', record: 'New video', edit: 'New video', publish: 'New video' };
const EMPTY = {
  write: 'Nothing open. Start a new piece.',
  record: 'Name a video to record its first take.',
  edit: 'Videos show up here once they have a take.',
  publish: 'Videos show up here once they’re edited.',
};
function row(it, current, wide) {
  const li = h('li', `${it.id === current ? 'on' : ''}${it.child ? ' child' : ''}`);
  const b = h('button', 'rl-item');
  b.dataset.id = it.id;
  if (it.id === current) b.setAttribute('aria-current', 'true');
  b.title = [it.title, it.status.text, it.status.tip].filter(Boolean).join('\n');
  const line = h('span', `vd-status ${it.status.kind}`);
  line.append(h('i', 'vd-dot'), h('span', '', it.status.text));
  if (wide) b.append(h('span', 'rl-title', it.title), line);
  else { b.setAttribute('aria-label', `${it.title}, ${it.status.text}`); b.append(h('span', 'rl-short', initials(it.title)), h('i', `vd-dot ${it.status.kind}`)); }
  if (it.status.part != null) { const bar = h('i', 'vd-bar'); const f = h('i'); f.style.width = `${Math.round(it.status.part * 100)}%`; bar.append(f); b.append(bar); }
  b.addEventListener('click', () => host.pick(it.id));
  li.append(b);
  const next = it.id === current && host.next(area, it.id);
  if (next) li.append(button('rl-next', wide ? next.label : '', () => host.carry(next.area, it.id), { ic: 'arrowRight', title: next.label }));
  return li;
}
function draw() {
  if (!area || !host) return;
  const wide = open(), items = host.items(area), current = host.current(area), all = area === 'edit';
  document.body.classList.toggle('rail-open', wide);
  const key = JSON.stringify([area, wide, adding, current, items, items.map((i) => i.id === current && host.next(area, i.id)?.label)]);
  // While you name a new video, the list waits (stable.js would hold it too, but not when it's this that changed).
  rebuild(root, key, () => {
    const head = h('div', 'rl-head');
    const fold = button('rl-fold', '', () => { adding = false; store.set(`rail:${area}`, !wide); redraw(); }, { ic: 'chevron', title: wide ? 'Fold the list' : 'Show the list' });
    fold.setAttribute('aria-expanded', String(wide));
    fold.setAttribute('aria-label', fold.title);
    const plus = button('rl-add', '', () => { if (area === 'write') host.add(); else { adding = true; redraw(); root.querySelector('input')?.focus(); } }, { ic: 'plus', title: ADD[area] });
    plus.setAttribute('aria-label', ADD[area]);
    head.append(...(wide ? [fold, h('b', '', 'Videos'), plus] : [fold, plus]));
    if (wide && area === 'write') head.children[1].textContent = 'In progress';
    root.append(head);
    if (adding) root.append(nameField());
    if (all) {
      const b = button(`rl-all${current ? '' : ' on'}`, wide ? 'All videos' : '', () => host.pick(null), { ic: 'grid', title: 'All videos' });
      if (!wide) b.setAttribute('aria-label', 'All videos');
      root.append(b);
    }
    const list = h('ul', 'rl-list');
    for (const it of items) list.append(row(it, current, wide));
    if (!items.length && wide && !adding) root.append(h('p', 'rl-empty', EMPTY[area]));
    root.append(list);
  });
}
function nameField() {
  const f = h('input', 'rl-name');
  f.placeholder = 'Name of the video';
  f.maxLength = 200;
  f.setAttribute('aria-label', 'Name of the new video');
  let over = false;
  const done = async (make) => {
    if (over) return;
    over = true;
    const title = f.value.trim();
    adding = false;
    f.blur();
    if (make && title) await host.add(title);
    redraw();
  };
  f.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    e.stopPropagation();
    if (e.key === 'Enter') done(true);
    if (e.key === 'Escape') done(false);
  });
  f.addEventListener('blur', () => { if (!f.value.trim()) done(false); });
  return f;
}
function redraw() {
  const list = root.querySelector('.rl-list')?.scrollTop || 0;
  invalidate(root);
  draw();
  const now = root.querySelector('.rl-list');
  if (now) now.scrollTop = list;
}
onSettle(() => rail.draw());
addEventListener('resize', () => rail.draw());

export const rail = {
  setup(h) { host = h; },
  /** Shows the list of an area (null: none, on the home and Brand pages). */
  show(next) {
    if (next !== area) { adding = false; if (next) invalidate(root); }
    area = next;
    document.body.classList.toggle('has-rail', !!area);
    if (!area) { document.body.classList.remove('rail-open'); return; }
    draw();
    root.querySelector('li.on')?.scrollIntoView?.({ block: 'nearest' });
  },
  draw() {
    const at = root.querySelector('.rl-list')?.scrollTop || 0;
    draw();
    const list = root.querySelector('.rl-list');
    if (list && list.scrollTop !== at) list.scrollTop = at;
  },
  /** Moves to the next (1) or previous (-1) video of the list. */
  step(dir) {
    if (!area) return;
    const id = neighbour(host.items(area).map((i) => i.id), host.current(area), dir);
    if (id && id !== host.current(area)) host.pick(id);
  },
};
