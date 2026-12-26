// Step 4, Publish: up to three titles and thumbnails to test, the description with its timestamps, the hand-off to
// YouTube Studio, and the archive once it's out.
//
// Everything is kept in <Project>/Publish/ on the Mac that has the project (editor/lib/publish.mjs), so it's the
// same page whether you're at that Mac or editing on it from another one. Content Desk doesn't upload: videos
// sent through YouTube's API by an app Google hasn't audited are locked to private, and title and thumbnail tests
// can only be started in Studio.
import { h, icon, button } from './dom.js';
import { addFiles, hasFiles, openFiles, fileUrl, fileSize, remoteHost } from './files.js';
import { archivePanel } from './archive.js';
import { agentFor, editStep } from './edit.js';

const desk = window.desk;
const DIR = 'Publish';
const ABC = ['A', 'B', 'C'];
const TITLE_MAX = 100, TEXT_MAX = 5000, THUMB = [1280, 720], THUMB_BYTES = 2e6;
const UPLOAD = 'https://www.youtube.com/upload';
const root = document.querySelector('#publish-view');

let id = null, visible = false;
let state = null;      // what the Edit step knows of the project: folder, media address, exports, agents
let kit = null;        // publish.json, with paths and issues worked out (publish.mjs)
let titles = [], description = '', stamps = ''; // what's in the fields now
let shown = { title: 0, thumb: 0 };
let error = null, drafting = false, adding = null, before = null;
let host = { posted: () => false, togglePosted() {}, toast() {}, title: () => '', go() {} };
const ui = {};

const toast = (...a) => host.toast(...a);
const mine = (pid) => visible && id === pid;
let asked = 0;
async function call(pid, ...args) {
  const r = await desk.edit.run(pid, ['publish', ...args], `publish-${++asked}`);
  if (!r.ok) throw Error(/not permitted|rejected this connection/i.test(r.error) && remoteHost() ? `Update Content Desk on ${remoteHost()} to publish from here.` : r.error?.trim().split('\n').pop() || 'Something went wrong.');
  return JSON.parse(r.out.trim().split('\n').at(-1));
}

// ---------- saving: a moment after you stop typing, one at a time, in order ----------
let pending = {}, timer = 0, saving = Promise.resolve(), saveError = null;
function edited(patch) {
  Object.assign(pending, patch);
  clearTimeout(timer);
  timer = setTimeout(flush, 600);
}
/** Writes what's waiting to be saved. Resolves when everything so far is on disk. */
function flush() {
  clearTimeout(timer);
  const patch = pending, pid = id;
  pending = {};
  // A half-typed timestamp can't be saved yet. It goes on its own, so it doesn't hold up the rest.
  const { chapterText, ...rest } = patch;
  const parts = [rest, chapterText == null ? {} : { chapterText }].filter((x) => Object.keys(x).length);
  if (parts.length) {
    saving = saving.then(async () => {
      saveError = null;
      for (const part of parts) {
        try {
          const next = await call(pid, 'save', '--data', JSON.stringify(part));
          if (id === pid) kit = { ...kit, ...next };
        } catch (e) {
          saveError = e.message;
          // Keep it for the next save, under anything typed since.
          if (id === pid) pending = { ...part, ...pending };
        }
      }
      if (mine(pid)) { status(); preview(); }
    });
  }
  return saving;
}

// ---------- opening ----------
export const publishStep = {
  setup(h) { host = h; },
  async enter(pid, { again = false } = {}) {
    if (id && (id !== pid || again)) await flush();
    const fresh = id !== pid || again;
    id = pid;
    visible = true;
    if (fresh) { state = kit = error = before = null; pending = {}; saveError = null; titles = []; description = stamps = ''; shown = { title: 0, thumb: 0 }; root.replaceChildren(h('p', 'pb-loading', 'Opening…')); }
    try {
      const r = await desk.edit.open(pid);
      if (!mine(pid)) return;
      if (!r.ok) throw Error(r.error);
      state = r.state;
      await flush();
      const next = await call(pid, 'get');
      if (!mine(pid)) return;
      kit = next;
      error = null;
      if (!Object.keys(pending).length) fill();
    } catch (e) {
      if (!mine(pid)) return;
      error = e.message || String(e);
    }
    draw();
    if (!error) panel().load();
  },
  /** Nothing to publish yet: says what comes here. */
  none() {
    if (id) flush();
    id = state = kit = null;
    visible = false;
    const card = h('div', 'pb-problem');
    card.append(h('h2', '', 'Nothing to publish yet'), h('p', '', 'Videos show up here once they’re edited: titles and thumbnails to test, a description with timestamps, and the archive.'), button('ev-btn', 'Go to Edit', () => host.go('edit', null)));
    root.replaceChildren(card);
  },
  leave() {
    if (!visible) return;
    flush();
    visible = false;
  },
  settle: async () => { await flush(); if (saveError) throw Error(`Your titles and description aren’t saved. ${saveError}`); },
  /** The video was marked as posted: archive it, if that's what you chose. */
  async posted(pid) {
    // A piece that never got a folder has nothing to archive (and shouldn't get one for this).
    if (!remoteHost() && !(await desk.projectInfo(pid)).folder) return;
    const r = await desk.edit.state(pid);
    if (!r.ok) return;
    const p = pid === id && state ? panel() : panelFor(pid, r.state.folder);
    await p.posted();
  },
  get state() { return { id, kit, state, error, drafting, adding, pending, titles, description, stamps }; },
  add: (from, data) => add(from, data),
};
function fill() {
  titles = ABC.map((_, i) => kit.titles[i] || '');
  description = kit.description;
  stamps = kit.chapterText;
}
const panelFor = (pid, folder) => archivePanel(pid, folder, {
  toast,
  settled: async () => { await publishStep.settle(); await editStep.prepareUpdate(); },
  changed: (p) => { if (mine(p)) publishStep.enter(p); },
});
const panel = () => panelFor(id, state.folder);

desk.remoteEdit?.onStatus((st) => {
  const key = st?.client?.enabled ? st.client.url || 'on' : '';
  if (publishStep.remoteKey !== undefined && publishStep.remoteKey !== key) {
    // What's waiting was typed for the copy on the other Mac. Never save it onto this one.
    clearTimeout(timer);
    pending = {};
    const pid = id;
    id = null;
    if (visible) publishStep.enter(pid);
  }
  publishStep.remoteKey = key;
});

// ---------- the page ----------
function section(title, note, ...right) {
  const s = h('section', 'pb-sec');
  const head = h('div', 'pb-sec-head');
  head.append(h('h4', '', title), ...(note ? [h('span', 'pb-note', note)] : []), ...right);
  s.append(head);
  return s;
}
const copy = (what, text) => button('ev-icon sm', '', async (e) => {
  const value = text();
  if (!value) return;
  await desk.copy({ text: value });
  toast(`${what} copied`);
}, { ic: 'copy', title: `Copy ${what.toLowerCase()}` });

function draw() {
  const at = ['.pb-main', '.pb-side'].map((x) => root.querySelector(x)?.scrollTop || 0);
  root.replaceChildren();
  if (error) {
    const card = h('div', 'pb-problem');
    card.append(h('h2', '', 'Couldn’t open this page'), h('p', '', error), button('ev-btn', 'Try again', () => publishStep.enter(id, { again: true })));
    root.append(card);
    return;
  }
  const main = h('div', 'pb-main'), side = h('aside', 'pb-side');
  root.append(main, side);
  main.append(titlesSection(), thumbsSection(), textSection());
  ui.preview = h('div', 'pb-preview');
  ui.next = h('section', 'pb-sec');
  side.append(ui.preview, ui.next, panel().node);
  panel().draw();
  status();
  preview();
  handoff();
  [main.scrollTop, side.scrollTop] = at;
}

function titlesSection() {
  const s = section('Titles', 'Up to three to test');
  titles.forEach((value, i) => {
    const row = h('div', 'pb-title');
    const input = h('input', 'pb-in');
    input.type = 'text';
    input.value = value;
    input.placeholder = i === 0 ? 'Your title' : 'Another title to test';
    input.setAttribute('aria-label', `Title ${ABC[i]}`);
    input.dataset.title = i;
    const count = h('span', 'pb-count');
    const fresh = () => {
      const n = [...input.value.trim()].length;
      count.textContent = n ? `${n}/${TITLE_MAX}` : '';
      count.classList.toggle('over', n > TITLE_MAX);
    };
    input.oninput = () => { titles[i] = input.value; shown.title = i; fresh(); preview(); edited({ titles: titles.slice() }); };
    input.onfocus = () => { if (input.value.trim()) { shown.title = i; preview(); } };
    fresh();
    row.append(h('b', '', ABC[i]), input, count, copy(`Title ${ABC[i]}`, () => input.value.trim()));
    s.append(row);
  });
  return s;
}

// ---------- thumbnails ----------
async function add(from, data) {
  const pid = id, room = ABC.length - kit.thumbnails.length;
  if (adding || !room) return;
  adding = 'Adding…';
  thumbs();
  let r;
  try { r = await addFiles(pid, DIR, from, data); } catch (e) { r = { files: [], error: e?.message || String(e) }; }
  adding = null;
  if (r.error) toast(r.error, 'error');
  const files = r.files.filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f.name));
  if (files.length < r.files.length) toast('Saved in the Publish folder. Only PNG and JPG can be a thumbnail.', 'error');
  if (mine(pid)) await use([...kit.thumbnails.map((t) => t.file), ...files.slice(0, room).map((f) => f.rel)]);
}
async function use(files) {
  pending.thumbnails = files;
  await flush();
  if (!visible) return;
  shown.thumb = Math.max(0, Math.min(shown.thumb, files.length - 1));
  if (saveError) toast(saveError, 'error');
  thumbs();
  preview();
  handoff();
}
const thumbUrl = (t) => fileUrl(state.mediaBase, t.path, t.mtime);

function thumbsSection() {
  const s = section('Thumbnails', 'Drop, paste or choose up to three. 1280×720 or larger');
  ui.thumbs = h('div', 'pb-thumbs');
  s.append(ui.thumbs, ui.thumbNote = h('p', 'ev-warn'));
  s.addEventListener('dragover', (e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; ui.thumbs.classList.add('dropping'); } });
  s.addEventListener('dragleave', (e) => { if (!s.contains(e.relatedTarget)) ui.thumbs.classList.remove('dropping'); });
  s.addEventListener('drop', (e) => { ui.thumbs.classList.remove('dropping'); if (hasFiles(e.dataTransfer)) { e.preventDefault(); add('drop', e.dataTransfer); } });
  thumbs();
  return s;
}
const sizes = new Map(); // picture address -> [width, height]
function thumbs() {
  const cells = kit.thumbnails.map((t, i) => {
    const cell = h('div', 'pb-thumb');
    if (t.size == null) cell.append(h('div', 'pb-missing', `${t.file.split('/').pop()} isn’t in the project folder any more.`));
    else {
      const img = h('img');
      const src = thumbUrl(t);
      img.alt = `Thumbnail ${ABC[i]}`;
      img.onload = () => { sizes.set(src, [img.naturalWidth, img.naturalHeight]); note(); size.textContent = `${img.naturalWidth}×${img.naturalHeight} · ${fileSize(t.size)}`; };
      img.src = src;
      cell.append(img);
    }
    const size = h('span', 'pb-count');
    const bar = h('div', 'pb-thumb-bar');
    bar.append(h('b', '', ABC[i]), size,
      button('ev-icon sm', '', () => take(t.path), state.remote ? { ic: 'download', title: 'Save to this Mac’s Downloads' } : { ic: 'folder', title: 'Show in Finder' }),
      button('ev-icon sm', '', () => use(kit.thumbnails.filter((x) => x !== t).map((x) => x.file)), { ic: 'x', title: 'Remove from the test (the file stays in the Publish folder)' }));
    cell.append(bar);
    cell.addEventListener('pointerenter', () => { shown.thumb = i; preview(); });
    return cell;
  });
  if (cells.length < ABC.length) {
    const cell = h('div', 'pb-thumb pb-add');
    cell.append(h('b', '', ABC[cells.length]));
    if (adding) cell.append(h('span', 'ev-job-line', adding), button('ev-btn ghost sm', 'Stop', () => desk.files.stop()));
    else {
      cell.append(button('ev-btn sm', 'Choose files…', () => add('pick'), { ic: 'image' }),
        button('ev-btn ghost sm', 'From the project', () => openFiles(id, { pick: (f) => use([...kit.thumbnails.map((t) => t.file), f.rel]) })));
    }
    cells.push(cell);
  }
  ui.thumbs.replaceChildren(...cells);
  note();
}
desk.files?.onProgress?.((p) => {
  if (!adding || p.id !== id) return;
  adding = `Sending ${p.name} · ${Math.round(100 * p.done / Math.max(1, p.total))}%`;
  const line = ui.thumbs?.querySelector('.ev-job-line');
  if (line) line.textContent = adding;
});
function note() {
  const notes = [];
  kit.thumbnails.forEach((t, i) => {
    const [w, hh] = sizes.get(thumbUrl(t)) || [];
    if (w && (w < THUMB[0] || hh < THUMB[1])) notes.push(`${ABC[i]} is smaller than ${THUMB.join('×')}. In a test, YouTube would then show all of them at 480p.`);
    else if (w && Math.abs(w / hh - 16 / 9) > 0.02) notes.push(`${ABC[i]} isn’t 16:9, so YouTube adds bars or crops it.`);
    if (t.size > THUMB_BYTES) notes.push(`${ABC[i]} is over 2 MB. YouTube may ask for a smaller file.`);
  });
  ui.thumbNote.textContent = notes.join(' ');
}

// ---------- description and timestamps ----------
function textSection() {
  ui.write = button('ev-btn sm', 'Write it for me', write, { ic: 'spark' });
  const s = section('Description & timestamps', '', ui.write);
  ui.desc = h('textarea', 'ev-text');
  ui.desc.rows = 7;
  ui.desc.value = description;
  ui.desc.placeholder = 'What the video is about. The first two lines show in search.';
  ui.desc.setAttribute('aria-label', 'Description');
  ui.desc.oninput = () => { description = ui.desc.value; status(); edited({ description }); };
  ui.stamps = h('textarea', 'ev-text mono');
  ui.stamps.rows = 6;
  ui.stamps.value = stamps;
  ui.stamps.placeholder = '0:00 Start\n1:24 The first part\n…';
  ui.stamps.setAttribute('aria-label', 'Timestamps');
  ui.stamps.spellcheck = false;
  ui.stamps.oninput = () => { stamps = ui.stamps.value; status(); edited({ chapterText: stamps }); };
  ui.textNote = h('p', 'ev-warn');
  ui.textHint = h('p', 'ev-hint');
  const row = h('div', 'ev-row');
  row.append(ui.copyAll = button('ev-btn sm', 'Copy description & timestamps', async () => {
    await desk.copy({ text: whole() });
    toast('Description and timestamps copied');
  }, { ic: 'copy' }), ui.undo = button('ev-btn ghost sm', 'Put my text back', putBack, { ic: 'undo' }), ui.count = h('span', 'pb-count'));
  s.append(ui.desc, ui.stamps, ui.textNote, row, ui.textHint);
  return s;
}
const whole = () => [description.trim(), stamps.trim()].filter(Boolean).join('\n\n');
async function write() {
  const pid = id, agent = agentFor(state, pid);
  if (drafting || !agent) return;
  drafting = true;
  before = whole() ? { description, chapterText: stamps } : null;
  status();
  try {
    await flush();
    const title = titles.find((t) => t.trim()) || host.title(pid);
    const next = await call(pid, 'draft', '--agent', agent.id, ...(agent.model ? ['--model', agent.model] : []), ...(agent.effort ? ['--effort', agent.effort] : []), ...(title ? ['--title', title] : []));
    drafting = false;
    if (id !== pid) return;
    // What you typed meanwhile wins.
    if (pending.description != null || pending.chapterText != null) { toast('You kept typing, so your text stays.'); before = null; }
    else { kit = { ...kit, ...next }; description = next.description; stamps = next.chapterText; }
    if (!visible) return;
    ui.desc.value = description;
    ui.stamps.value = stamps;
  } catch (e) {
    drafting = false;
    before = null;
    if (mine(pid)) toast(e.message, 'error');
  }
  if (mine(pid)) status();
}
function putBack() {
  ({ description, chapterText: stamps } = before);
  ui.desc.value = description;
  ui.stamps.value = stamps;
  edited({ description, chapterText: stamps });
  before = null;
  status();
}
function status() {
  if (!ui.write || !kit) return;
  const agent = agentFor(state, id);
  ui.write.lastElementChild.textContent = drafting ? 'Writing…' : whole() ? 'Write again' : 'Write it for me';
  ui.write.disabled = drafting || !kit.hasTimeline || !agent || !!state.running;
  ui.write.classList.toggle('primary', !whole() && !drafting);
  ui.write.title = agent ? `${agent.name} reads what you say in the cut and writes both. Change the model in Edit.` : '';
  ui.undo.hidden = !before || drafting;
  ui.copyAll.disabled = !whole();
  const n = [...whole()].length;
  ui.count.textContent = n ? `${n}/${TEXT_MAX}` : '';
  ui.count.classList.toggle('over', n > TEXT_MAX);
  ui.textNote.textContent = saveError ? `Not saved: ${saveError}` : pending.chapterText == null && stamps.trim() ? kit.issues.join(' ') : '';
  ui.textHint.textContent = !kit.hasTimeline
    ? (state.archived?.offloaded ? 'The edit is archived. Restore it to write this again.' : 'Edit the video first: the timestamps come from its timeline.')
    : !agent ? 'Install Claude, Codex or Antigravity to have this written for you.'
    : drafting ? 'Reading the transcript of the cut. This usually takes under a minute.'
    : 'Timestamps follow the cut: trim something and they move with it.';
}

// ---------- how it will look ----------
function preview() {
  if (!ui.preview) return;
  const t = kit.thumbnails[shown.thumb] || kit.thumbnails[0];
  const title = titles[shown.title]?.trim() || titles.find((x) => x.trim()) || host.title(id) || 'Your title';
  const card = h('div', 'pb-card');
  const pic = h('div', 'pb-pic');
  if (t?.size != null) { const img = h('img'); img.alt = ''; img.src = thumbUrl(t); pic.append(img); } else pic.append(icon('image'));
  if (kit.duration) {
    const s = Math.floor(kit.duration), hrs = Math.floor(s / 3600), two = (n) => String(n).padStart(2, '0');
    pic.append(h('span', '', hrs ? `${hrs}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`));
  }
  card.append(pic, h('b', '', title), h('i', '', 'Your channel · 1 hour ago'));
  const pick = (name, list, key) => {
    const seg = h('div', 'ev-seg');
    list.forEach((on, i) => { if (on) seg.append(button(shown[key] === i ? 'on' : '', `${name} ${ABC[i]}`, () => { shown[key] = i; preview(); })); });
    return seg.childElementCount > 1 ? [seg] : [];
  };
  ui.preview.replaceChildren(card, ...pick('Title', titles.map((x) => x.trim()), 'title'), ...pick('Image', kit.thumbnails, 'thumb'));
}

// ---------- to YouTube ----------
async function take(path) {
  if (!state.remote) { desk.edit.revealPath(path); return; }
  const name = path.split('/').pop();
  toast(`Saving ${name} to Downloads…`);
  const r = await desk.edit.downloadExport(path).catch((e) => ({ ok: false, error: String(e) }));
  toast(r.ok ? `${name} is in Downloads` : r.error, r.ok ? '' : 'error');
}
function handoff() {
  if (!ui.next) return;
  const s = ui.next;
  const head = h('div', 'pb-sec-head');
  head.append(h('h4', '', 'Post it'));
  const list = h('ol', 'pb-steps');
  const step = (text, ...ctl) => { const li = h('li'); li.append(h('p', '', text), ...ctl); list.append(li); };
  const final = kit.exports.find((e) => e.final);
  const file = final && (state.exports || []).find((e) => e.name === final.name);
  if (file) step(`${file.name} · ${fileSize(file.size)}`, button('ev-btn sm', state.remote ? 'Save the video to this Mac' : 'Show the video', () => take(file.path), { ic: state.remote ? 'download' : 'folder' }));
  else if (state.archived?.offloaded) step('The finished video is in the archive.');
  else step('No finished video yet.', button('ev-btn sm', 'Export it in Edit', () => host.go('edit', id)));
  step('Upload it in YouTube Studio, with title A, thumbnail A and the description.', button('ev-btn sm', 'Open YouTube Studio', () => desk.openLink(UPLOAD), { ic: 'link' }));
  if (titles.filter((t) => t.trim()).length > 1 || kit.thumbnails.length > 1) {
    step('In the video’s details, choose A/B Testing and add the others. YouTube keeps the one people watch longest.');
  }
  // A piece is posted once, with its video; its shorts have no mark of their own.
  const on = host.posted(id);
  if (!id.includes('/')) step(on ? 'Marked as posted.' : 'When it’s live:', button(`ev-btn sm${on ? ' ghost' : ''}`, on ? 'Not posted after all' : 'Mark as posted', async () => { await host.togglePosted(id); if (visible) handoff(); }, { ic: on ? 'undo' : 'check' }));
  s.replaceChildren(head, list);
}

// Paste an image anywhere on the page: it's a thumbnail.
document.addEventListener('paste', (e) => {
  if (!visible || !kit || error || !hasFiles(e.clipboardData) || document.querySelector('.overlay.open')) return;
  if (e.target.closest?.('input, textarea') && e.clipboardData.getData('text/plain')) return;
  e.preventDefault();
  if (kit.thumbnails.length >= ABC.length) toast('Remove one first: YouTube tests up to three.', 'error');
  else add('clipboard', e.clipboardData);
});
// The cut or an export changed while this page is open.
let again = 0;
desk.edit.onFile((ev) => {
  if (!visible || !state || ev.folder !== state.folder || drafting) return;
  clearTimeout(again);
  again = setTimeout(async () => {
    const pid = id;
    await flush();
    if (!mine(pid) || root.contains(document.activeElement) && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
    publishStep.enter(pid);
  }, 1500);
});
