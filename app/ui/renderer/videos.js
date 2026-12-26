// Where every video is: takes, being edited, queued, exporting, exported. One request answers for all of them
// (`desk.edit.overview`), and it's only asked again when something happened: the app's own events say when.
import { h } from './dom.js';

// ---------- what a status means, in words ----------
/** How far an export is (0 to 1), from one of the toolkit's progress lines. */
export function exportPart(p, before = 0) {
  if (!p) return before;
  if (p.phase === 'video' && p.total) return 0.08 + 0.87 * (p.done / p.total);
  if (p.phase === 'audio') return Math.max(before, 0.04);
  if (p.phase === 'mux') return 0.97;
  if (p.phase === 'done') return 1;
  return before;
}
export const nth = (n) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const time = (iso) => Date.parse(iso || '') || 0;

/**
 * A status from overview.rs as { kind, text, part?, tip? }. `part` is how far it is (0 to 1).
 * Kinds: working, waiting, attention, ready, done, idle.
 */
export function statusOf(s) {
  if (!s) return { kind: 'idle', text: 'No takes yet' };
  if (s.exporting) {
    if (s.exporting.waiting > 0) return { kind: 'waiting', text: 'Waiting to export' };
    const part = s.exporting.part || 0;
    return { kind: 'working', text: `Exporting ${Math.round(part * 100)}%`, part };
  }
  const job = s.job || {};
  if (s.running) {
    const part = job.revision ? null : job.done ?? null;
    return { kind: 'working', text: `${job.revision ? 'Revising' : 'Editing'}${part ? ` ${Math.round(part * 100)}%` : ''}`, part, tip: job.label || job.message || '' };
  }
  if (s.queued?.state === 'queued') return { kind: 'waiting', text: 'Queued', tip: s.queued.position ? `${nth(s.queued.position)} in line. Starts by itself.` : 'Starts by itself' };
  if (s.queued) return { kind: 'attention', text: 'Not started', tip: s.queued.error || 'It’s waiting for you to start it.' };
  if (s.offloaded) return { kind: 'idle', text: 'Archived' };
  // What went wrong stops mattering once you've worked on the video or exported it since.
  const moved = job.endedAt && Math.max(time(s.editedAt), time(s.exported?.at)) > time(job.endedAt) + 2000;
  if (job.state === 'running') return { kind: 'attention', text: 'Interrupted', tip: 'Content Desk quit while it was being edited.' };
  if (job.state === 'failed' && !moved) return { kind: 'attention', text: 'Needs attention', tip: job.message || '' };
  if (job.state === 'cancelled' && !s.timeline) return { kind: 'idle', text: 'Stopped' };
  if (s.timeline) return s.exported && time(s.exported.at) + 1000 >= time(s.editedAt) ? { kind: 'done', text: 'Exported' } : { kind: 'ready', text: 'Ready' };
  return s.takes ? { kind: 'idle', text: 'No edit yet' } : { kind: 'idle', text: 'No takes yet' };
}
export const minutes = (s) => (s > 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '');
export const plainTakes = (n) => (n ? `${n} take${n === 1 ? '' : 's'}` : 'No takes yet');

/** The status as a small line: a dot and words, with a thin bar while something runs. */
export function statusLine(st) {
  const line = h('span', `vd-status ${st.kind}`);
  line.append(h('i', 'vd-dot'), h('span', '', st.text));
  if (st.tip) line.title = st.tip;
  return line;
}

// ---------- the store ----------
const desk = window.desk;
const known = new Map();   // id -> status, null (no folder yet)
const folders = new Map(); // folder -> id
const listeners = new Set();
const stale = new Set();
let ids = () => [];
let everything = false, timer = 0, asking = false, remote = '', tries = 0;
let info = { supported: null, limit: 3, maxLimit: 8, mediaBase: '', toolkit: null };

const tell = () => listeners.forEach((f) => f());
function keep(id, s) {
  // The line that says how far an export is comes as the toolkit wrote it.
  if (s?.exporting) {
    let last = s.exporting.last;
    try { if (typeof last === 'string') last = JSON.parse(last); } catch { last = null; }
    s.exporting.part = Math.max(exportPart(last), known.get(id)?.exporting?.part || 0);
  }
  // A new edit starts without a picture: the last one stays until there is one.
  if (s && !s.thumb) s.thumb = known.get(id)?.thumb || null;
  known.set(id, s);
  if (s?.folder) folders.set(s.folder, id);
  for (const c of s?.shorts || []) keep(c.id, c);
}
async function ask() {
  timer = 0;
  if (asking) return;
  const all = [...new Set(ids().map((id) => id.split('/')[0]))];
  const some = everything ? all : all.filter((id) => stale.has(id));
  everything = false; stale.clear();
  if (!all.length) return;
  if (!some.length) return;
  asking = true;
  const host = remote;
  try {
    const r = await desk.edit.overview(some);
    if (host !== remote) everything = true;
    else if (r?.ok) {
      tries = 0;
      info = { ...info, supported: true, limit: r.limit ?? info.limit, maxLimit: r.maxLimit ?? info.maxLimit, mediaBase: r.mediaBase || '', toolkit: r.toolkit || info.toolkit };
      for (const id of some) keep(id, r.projects?.[id] ?? null);
      tell();
    } else if (r?.unsupported) { info = { ...info, supported: false }; known.clear(); tell(); }
    else if (tries++ < 3) { everything = true; setTimeout(soon, 5000 * tries); }
  } catch { if (tries++ < 3) { everything = true; setTimeout(soon, 5000 * tries); } }
  finally { asking = false; if (stale.size) soon(); }
}
/** Events come in bursts (an agent writes many files): one question a moment later covers them. */
function soon() { if (!timer) timer = setTimeout(ask, info.supported === null ? 0 : 400); }

export const videos = {
  /** `list()`: the ids that matter now. */
  setup(list) { ids = list; this.refresh(); },
  refresh(id = null) { if (id) stale.add(id.split('/')[0]); else { everything = true; } soon(); },
  /** undefined: not known (yet, or an older Mac on the other end); null: nothing recorded. */
  get: (id) => known.get(id),
  shorts: (id) => known.get(id)?.shorts || [],
  idOf: (folder) => folders.get(folder) || null,
  get info() { return info; },
  thumb(id) {
    const f = known.get(id)?.thumb;
    return f ? `${info.mediaBase || 'cdmedia://localhost'}${f.split('/').map(encodeURIComponent).join('/')}` : '';
  },
  onChange(f) { listeners.add(f); return () => listeners.delete(f); },
  async setLimit(n) {
    const r = await desk.edit.line('limit', null, n);
    if (r?.ok) { info = { ...info, limit: r.limit ?? n }; this.refresh(); tell(); }
    return r;
  },
};

const here = (ev) => Boolean(ev?._remote) === Boolean(remote);
function heard(ev) {
  if (!here(ev)) return;
  const id = ev.folder && folders.get(ev.folder);
  videos.refresh(id || null);
}
desk?.edit?.onFile?.(heard);
desk?.edit?.onJob?.(heard);
desk?.edit?.onResync?.(() => videos.refresh());
desk?.onProject?.(({ id }) => videos.refresh(id));
// Export progress arrives several times a second: it's put in place here, not asked for.
desk?.edit?.onRun?.((ev) => {
  if (ev.tag !== 'export' || !here(ev)) return;
  const id = folders.get(ev.folder), s = id && known.get(id);
  if (!s) return;
  let p; try { p = JSON.parse(ev.line); } catch { return; }
  const before = s.exporting ? statusOf(s).text : '';
  s.exporting = 'waiting' in p ? { waiting: p.waiting, part: 0 } : { waiting: 0, part: exportPart(p, s.exporting?.part || 0) };
  if (statusOf(s).text !== before) tell();
});
desk?.remoteEdit?.onStatus?.((st) => {
  const key = st?.client?.enabled ? st.client.url || 'on' : '';
  if (key === remote) return;
  remote = key;
  known.clear(); folders.clear();
  info = { ...info, supported: null, toolkit: null };
  tries = 0;
  tell();
  videos.refresh();
});
desk?.remoteEdit?.status?.().then((st) => { const key = st?.client?.enabled ? st.client.url || 'on' : ''; if (key !== remote) { remote = key; videos.refresh(); } }).catch(() => {});
