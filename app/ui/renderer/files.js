// The project's files, on this Mac or on the Mac you edit on. Files are added from the clipboard, a drop or a
// file picker; the paths come from the system (main.rs), so a copied video isn't read through the page.
//
// On this Mac the folder button opens Finder. While you edit on another Mac it opens the window below, which
// shows that Mac's folder: look at files, add some, save one to this Mac.
import { h, button, icon } from './dom.js';

const desk = window.desk;
const IMAGE = /\.(png|jpe?g|webp|gif|heic|avif|tiff?)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm)$/i;
export const isImage = (name) => IMAGE.test(name);
export const FILE_ICON = (name) => (IMAGE.test(name) ? 'image' : VIDEO.test(name) || /\.(mkv|avi|mts)$/i.test(name) ? 'film' : 'file');
export const hasFiles = (data) => [...(data?.types || [])].includes('Files');
export const fileSize = (n) => (n == null ? '' : n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);
/** Where the window loads a file from (the media server of this Mac, or the way to the other one). */
export const fileUrl = (base, path, v) => `${base || 'cdmedia://localhost'}${path.split('/').map(encodeURIComponent).join('/')}${v ? `?v=${encodeURIComponent(v)}` : ''}`;

let remote = null; // { url, host } while editing on another Mac
const follow = (st) => { remote = st?.client?.enabled ? { host: st.client.hostName || st.client.url } : null; };
desk.remoteEdit?.onStatus(follow);
desk.remoteEdit?.status().then(follow).catch(() => {});
export const remoteHost = () => remote?.host || null;

/** Adds files to a folder of the project: 'clipboard' and 'drop' come with the event's data, 'pick' asks.
 *  Returns { files, error?, stopped? }. */
export async function addFiles(id, dir, from, data) {
  // Read now: an event's files are gone once its handler returns.
  const blobs = data ? [...data.files] : [];
  const r = await desk.files.add(id, dir, from);
  if (r.files.length || r.error || r.stopped || !blobs.length) return r;
  // Nothing on disk to copy (a screenshot, an image from a web page): send the bytes.
  const files = [];
  for (const blob of blobs) {
    const one = await desk.files.addBytes(id, dir, blobName(blob), await blob.arrayBuffer());
    files.push(...one.files);
    if (!one.ok || one.stopped) return { ...one, files };
  }
  return { ok: true, files };
}
/** The web calls every pasted picture "image.png". A date tells them apart. */
function blobName(blob) {
  if (blob.name && !/^image\.\w+$/i.test(blob.name)) return blob.name;
  const d = new Date(), two = (n) => String(n).padStart(2, '0');
  const ext = blob.name?.split('.').pop() || blob.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
  return `Pasted ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} at ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}.${ext}`;
}

export function showProjectFolder(id) {
  if (!id) return;
  if (remote) openFiles(id);
  else desk.revealProject(id);
}

// ---------- the window ----------
const overlay = document.querySelector('#overlay-files');
const sheet = document.querySelector('#overlay-files .fl-body');
let view = null; // { id, dir, entries, base, host, pick, busy, error, open }

/** Shows the project's files. `pick`: choosing an image hands it to this function and closes the window. */
export async function openFiles(id, { dir = '', pick = null } = {}) {
  window.__desk.closeAll();
  overlay.classList.add('open');
  view = { id, dir, entries: null, pick };
  await go(dir);
}
const close = () => { overlay.classList.remove('open'); view = null; };

async function go(dir) {
  const v = view;
  if (!v) return;
  Object.assign(v, { dir, open: null, error: null, loading: true });
  if (!v.entries) draw();
  let r;
  try { r = await desk.files.list(v.id, dir); } catch (e) { r = { ok: false, error: e?.message || String(e) }; }
  if (view !== v || v.dir !== dir) return;
  v.loading = false;
  v.host = r.host || null;
  if (r.ok) Object.assign(v, { entries: r.entries, base: r.mediaBase, folder: r.folder });
  else Object.assign(v, { entries: [], error: r.error });
  draw();
}

async function add(from, data) {
  const v = view;
  if (!v || v.busy) return;
  v.busy = 'Adding…';
  draw();
  let r;
  try { r = await addFiles(v.id, v.dir, from, data); } catch (e) { r = { files: [], error: e?.message || String(e) }; }
  v.busy = null;
  if (view !== v) return;
  await go(v.dir);
  if (r.error && view === v) { v.error = r.error; draw(); }
}
desk.files?.onProgress?.((p) => {
  if (!view?.busy || p.id !== view.id) return;
  view.busy = `Sending ${p.name} · ${Math.round(100 * p.done / Math.max(1, p.total))}%`;
  const line = sheet.querySelector('.fl-busy span');
  if (line) line.textContent = view.busy;
});

async function save(entry) {
  const v = view;
  if (!v || v.busy) return;
  v.busy = `Saving ${entry.name} to Downloads…`;
  draw();
  let r;
  try { r = await desk.edit.downloadExport(entry.path); } catch (e) { r = { ok: false, error: e?.message || String(e) }; }
  v.busy = null;
  v.error = r.ok ? null : r.error;
  if (view === v) draw();
}

function draw() {
  const v = view, fresh = [];
  const head = h('div', 'fl-head');
  const crumbs = h('div', 'fl-crumbs');
  const parts = v.dir ? v.dir.split('/') : [];
  crumbs.append(button('fl-crumb', v.folder?.split('/').pop() || 'Project', () => go('')));
  parts.forEach((p, i) => crumbs.append(h('i', '', '›'), button('fl-crumb', p, () => go(parts.slice(0, i + 1).join('/')))));
  head.append(crumbs, h('p', 'caption', v.pick ? 'Choose an image.' : v.host ? `On ${v.host}. Drop or paste files here to add them.` : 'On this Mac.'));
  fresh.push(head);

  if (v.busy) {
    const busy = h('div', 'fl-busy');
    busy.append(h('span', '', v.busy));
    if (/^(Adding|Sending)/.test(v.busy)) busy.append(button('ghost small', 'Stop', () => desk.files.stop()));
    fresh.push(busy);
  }
  if (v.error) fresh.push(h('p', 'fl-error', v.error));

  if (v.open) {
    const box = h('div', 'fl-preview');
    const src = fileUrl(v.base, v.open.path, v.open.mtime);
    const el = h(isImage(v.open.name) ? 'img' : 'video');
    if (el.tagName === 'VIDEO') { el.controls = true; el.preload = 'metadata'; }
    el.src = src;
    box.append(el);
    fresh.push(box);
  } else {
    const list = h('div', 'fl-list');
    const shown = (v.entries || []).filter((e) => !v.pick || e.dir || /\.(png|jpe?g|webp|gif)$/i.test(e.name));
    for (const e of shown) {
      const row = h('div', 'fl-row');
      const main = h('button', 'fl-file');
      const th = h('span', 'fl-th');
      if (!e.dir && isImage(e.name) && e.size < 30e6) {
        const img = h('img');
        img.loading = 'lazy';
        img.src = fileUrl(v.base, e.path, e.mtime);
        img.onerror = () => th.replaceChildren(icon('image'));
        th.append(img);
      } else th.append(icon(e.dir ? 'folder' : FILE_ICON(e.name)));
      main.append(th, h('b', '', e.name), h('span', '', e.dir ? '' : fileSize(e.size)));
      const canOpen = isImage(e.name) || VIDEO.test(e.name);
      main.onclick = () => {
        if (e.dir) go(e.rel);
        else if (v.pick) { const { pick } = v; close(); pick(e); }
        else if (canOpen) { v.open = e; draw(); }
        else if (v.host) save(e);
        else desk.edit.revealPath(e.path);
      };
      row.append(main);
      if (!e.dir && !v.pick) {
        row.append(v.host
          ? button('icon', '', () => save(e), { ic: 'download', title: 'Save to this Mac’s Downloads' })
          : button('icon', '', () => desk.edit.revealPath(e.path), { ic: 'folder', title: 'Show in Finder' }));
      }
      list.append(row);
    }
    if (v.loading && !v.entries) list.append(h('p', 'caption', 'Loading…'));
    else if (!shown.length && !v.error) list.append(h('p', 'caption', v.pick ? 'No images in this folder.' : 'This folder is empty.'));
    fresh.push(list);
  }

  const foot = h('div', 'row end');
  if (v.open) {
    foot.append(button('ghost', 'Back', () => { v.open = null; draw(); }));
    if (v.host) foot.append(button('primary', 'Save to this Mac', () => save(v.open), { disabled: !!v.busy }));
  } else {
    if (v.host && !v.pick) foot.append(button('ghost', 'Open this Mac’s folder', () => desk.revealProject(v.id), { title: 'The project folder on this Mac, in Finder' }));
    foot.append(button('primary', 'Add files…', () => add('pick'), { disabled: !!v.busy }));
  }
  fresh.push(foot);
  const scroll = sheet.querySelector('.fl-list')?.scrollTop || 0;
  sheet.replaceChildren(...fresh);
  if (sheet.querySelector('.fl-list')) sheet.querySelector('.fl-list').scrollTop = scroll;
}

overlay.addEventListener('dragover', (e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
overlay.addEventListener('drop', (e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); add('drop', e.dataTransfer); } });
document.addEventListener('paste', (e) => {
  if (!view || !overlay.classList.contains('open') || !hasFiles(e.clipboardData)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  add('clipboard', e.clipboardData);
}, true);
