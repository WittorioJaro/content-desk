// Which videos belong in each area's list, and what the list says about them. Pure: everything comes in as
// arguments, so it's tested without a window.
import { articleOf } from './areas.js';
import { statusOf, plainTakes } from './videos.js';

export const shortTitle = (slug) => { const t = String(slug || '').replace(/[-_]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : 'Short'; };
const some = (s) => !!s && !!(s.takes || s.timeline || s.running || s.queued || s.exporting || s.offloaded || s.shorts?.length);
const cut = (s) => !!s && !!(s.timeline || s.exported || s.offloaded || s.exporting);

/**
 * `area`; `articles` from the workspace; `current`: the area's video; `status(id)`: overview.rs, undefined when
 * unknown; `live`: whether statuses are to be had at all (false with an older Mac on the other end, null: not yet);
 * `title(a)`, `words(a)`, `settled(a)` (posted everywhere), `posted(a)` (the video is out).
 * Returns [{ id, title, child, status: { kind, text, part?, tip? } }]. In the order they were started, so a list
 * never moves while you work or step through it.
 */
export function listFor(area, { articles, current, status, live, title, words, settled, posted }) {
  const here = articleOf(current);
  const belongs = (a) => {
    if (a.id === here) return true;
    if (settled(a)) return false;
    if (area === 'write' || area === 'record') return true;
    if (area === 'publish' && posted(a)) return false;
    if (live === false) return true;
    return (area === 'edit' ? some : cut)(status(a.id));
  };
  const say = (id, a) => {
    const s = status(id);
    if (area === 'write') { const n = words(a); return { kind: 'idle', text: n ? `${n.toLocaleString()} word${n === 1 ? '' : 's'}` : 'Empty' }; }
    if (s === undefined) return { kind: 'idle', text: '' };
    if (area === 'record') return { kind: s?.takes ? 'ready' : 'idle', text: plainTakes(s?.takes) };
    if (area === 'publish' && a && posted(a)) return { kind: 'done', text: 'Posted' };
    const st = statusOf(s);
    return area === 'publish' && st.kind === 'ready' ? { ...st, kind: 'idle', text: 'Not exported yet' } : st;
  };
  const out = [];
  for (const a of articles.filter(belongs).sort((x, y) => y.created - x.created || (x.id < y.id ? -1 : 1))) {
    out.push({ id: a.id, title: title(a), child: false, status: say(a.id, a) });
    if (area !== 'edit' && area !== 'publish') continue;
    for (const c of status(a.id)?.shorts || []) if (area === 'edit' || cut(c) || c.id === current) out.push({ id: c.id, title: c.title || shortTitle(c.slug), child: true, status: say(c.id, null) });
  }
  return out;
}
