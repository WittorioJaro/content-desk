// The project's archive: a copy on a server or drive you choose, and the local media out of the way.
//
// Nothing is set up to begin with. You choose the folder, and whether marking a video as posted archives it.
// Each project keeps its panel, so a transfer goes on (and reports here) while you look at something else.
import { h, button } from './dom.js';
import { fileSize, remoteHost } from './files.js';

const desk = window.desk;
const panels = new Map();
const NEEDS = 'Export the full video first.';
const ON_POSTED = [
  ['off', 'Do nothing', 'Archive by hand when you want to'],
  ['archive', 'Archive it', 'Copy the project to the archive. Local files stay'],
  ['offload', 'Archive and free space', 'Copy it, check every file, then move the local recordings and edit to the Trash'],
];

// Copying and moving run as "archive" (an edit waits for them), short questions beside it.
let asked = 0;
async function run(id, command, ...args) {
  const moves = ['send', 'offload', 'restore', 'posted'].includes(command);
  const r = await desk.edit.run(id, ['archive', command, ...args], moves ? 'archive' : `archive-${command}-${++asked}`);
  if (!r.ok) throw Error(r.error?.trim().split('\n').pop() || 'Stopped. Nothing was lost.');
  return JSON.parse(r.out.trim().split('\n').at(-1));
}
const day = (iso) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

export function archivePanel(id, folder, { toast, settled, changed }) {
  const cached = panels.get(id);
  if (cached?.folder === folder) return cached;
  const node = h('section', 'pb-archive');
  let info = null, editing = false, draft = '', choices = [], error = '', message = '', confirming = false;
  let task = null; // { text, stoppable }
  const hint = (text) => h('p', 'ev-hint', text);
  const here = () => remoteHost() || 'this Mac';

  async function perform(text, fn, stoppable = false) {
    if (task) return;
    task = { text, stoppable };
    message = error = '';
    confirming = false;
    draw();
    try { await fn(); }
    catch (e) { error = task.stopped ? 'Stopped.' : e.message || String(e); }
    finally { task = null; draw(); }
  }
  async function load() {
    if (task) return;
    try { info = await run(id, 'status'); error = ''; }
    catch (e) { error = e.message; }
    if (!editing && !task) draw();
  }
  const reload = async () => { info = await run(id, 'status'); changed(id); };

  const send = () => perform('Checking the export…', async () => {
    await settled();
    const r = await run(id, 'send', '--destination', info.destination);
    message = r.existing ? 'Nothing changed since the last copy. It’s complete.' : `Copied and checked ${r.count} files.`;
    toast('Archived. Local files are still here.');
    await reload();
  }, true);
  const offload = () => perform('Checking every file against the archive…', async () => {
    await settled();
    const r = await run(id, 'offload');
    message = r.moved ? `${fileSize(r.freed)} moved to the Trash on ${here()}. Empty the Trash to get the space back.` : 'There was nothing left to move.';
    await reload();
  }, true);
  const restore = () => perform('Copying back from the archive…', async () => {
    const r = await run(id, 'restore');
    message = `Restored ${r.restored} files.${r.kept ? ` ${r.kept} were here already.` : ''}`;
    await reload();
  }, true);

  function setup() {
    const input = h('input', 'pb-in mono');
    input.type = 'text';
    input.value = draft;
    input.placeholder = 'my-server:~/backups or /Volumes/Video';
    input.setAttribute('aria-label', 'Archive folder');
    input.spellcheck = false;
    input.oninput = () => { draft = input.value; };
    const save = () => perform('Saving…', async () => {
      Object.assign(info ||= {}, await run(id, 'save', '--destination', draft));
      editing = false;
    });
    input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') save(); if (e.key === 'Escape') { editing = false; draw(); } };
    const row = h('div', 'ev-row');
    row.append(button('ev-btn sm primary', 'Save', save),
      button('ev-btn sm', 'Find servers', () => perform('Looking on the local network…', async () => {
        choices = (await run(id, 'discover')).choices;
        if (!choices.length) message = 'No servers found. Type the folder instead.';
      })),
      button('ev-btn ghost sm', 'Cancel', () => { editing = false; error = message = ''; draw(); }));
    node.append(input);
    for (const c of choices) {
      node.append(button('ev-export', c.label, () => {
        if (c.smb) perform('Opening Finder…', async () => { await run(id, 'mount', '--host', c.smb); message = 'Connect in Finder, then use Find servers to select the mounted share.'; });
        else { draft = c.value; input.value = draft; input.focus(); }
      }));
    }
    node.append(row, hint(`A folder that exists already: on a server ${here()} reaches with SSH keys, or on a connected drive. The address is saved on ${here()} only.`));
  }

  function draw() {
    node.replaceChildren();
    const head = h('div', 'pb-sec-head');
    head.append(h('h4', '', 'Archive'));
    const { destination, record } = info || {};
    if (destination && !task && !editing) head.append(button('ev-btn ghost sm', 'Change', () => { editing = true; draft = destination; error = message = ''; draw(); }));
    node.append(head);
    if (task) {
      const row = h('div', 'pb-task');
      row.append(h('span', 'ev-job-line', task.text));
      if (task.stoppable) row.append(button('ev-btn ghost sm', 'Stop', () => { task.stopped = true; desk.edit.cancelRun('archive', id); }));
      node.append(row);
      return;
    }
    if (editing) setup();
    else if (!info) node.append(hint(error ? '' : 'Checking…'));
    else if (!destination && !record) {
      node.append(hint('Send finished projects to your own server or a drive, and free up space here.'),
        button('ev-btn sm', 'Choose a folder', () => { editing = true; draft = ''; error = message = ''; draw(); }));
    } else {
      if (destination) node.append(h('div', 'pb-target', destination));
      if (record?.offloaded) {
        node.append(hint(`Archived ${day(record.at)}. The recordings and the edit are only in the archive now; the script and this page stay here.`),
          button('ev-btn sm', 'Restore', restore, { title: `Copy it back to ${here()} from ${record.path}` }));
      } else {
        const ready = info.exports.some((e) => e.final);
        if (record) node.append(hint(`Archived ${day(record.at)} · ${record.count} files, ${fileSize(record.bytes)}. Local files are still here.`));
        const row = h('div', 'ev-row');
        row.append(button('ev-btn sm archive-send', record ? 'Archive again' : 'Archive now', send, { disabled: !ready || !destination, title: ready ? '' : NEEDS }));
        if (record && !confirming) row.append(button('ev-btn ghost sm', 'Free up space…', () => { confirming = true; draw(); }));
        node.append(row);
        if (!ready) node.append(hint(`${NEEDS} Archiving waits for a finished video.`));
        if (confirming) {
          const ask = h('div', 'pb-ask');
          const yes = h('div', 'ev-row');
          yes.append(button('ev-btn sm danger', 'Move to Trash', offload), button('ev-btn ghost sm', 'Keep', () => { confirming = false; draw(); }));
          ask.append(h('p', '', `Move this project’s recordings, edit and exports on ${here()} to the Trash? Every file is compared with the archive first. You can restore them later.`), yes);
          node.append(ask);
        }
      }
      if (destination) {
        const pick = h('label', 'pb-onposted');
        const select = h('select');
        for (const [value, name] of ON_POSTED) { const o = h('option', '', name); o.value = value; select.append(o); }
        select.value = info.onPosted;
        const what = hint(ON_POSTED.find(([v]) => v === info.onPosted)[2]);
        select.onchange = () => perform('Saving…', async () => { Object.assign(info, await run(id, 'save', '--on-posted', select.value)); });
        pick.append(h('span', '', 'When I mark a video as posted'), select);
        node.append(pick, what);
      }
    }
    if (message) node.append(h('p', 'pb-ok', message));
    if (error) node.append(h('p', 'ev-warn', error));
  }
  const panel = {
    node, folder, load, draw,
    /** Marked as posted: does what was chosen above. */
    posted: () => perform('Archiving…', async () => {
      if (!['archive', 'offload'].includes((await run(id, 'status')).onPosted)) return;
      await settled();
      const r = await run(id, 'posted');
      if (r.skipped === 'no-export') { message = 'Not archived: there is no finished export yet.'; toast(`Posted. ${message}`); }
      else if (!r.skipped) toast(r.moved ? `Archived. ${fileSize(r.freed)} moved to the Trash.` : 'Archived. Local files are still here.');
      if (!r.skipped) await reload();
    }, true).then(() => { if (error) toast(`Not archived: ${error}`, 'error'); }),
    progress(line) {
      if (!task) return;
      try {
        const { percent } = JSON.parse(line);
        if (percent == null) return;
        task.text = percent >= 100 ? 'Checking every file…' : `Copying · ${percent}%`;
        const el = node.querySelector('.ev-job-line');
        if (el) el.textContent = task.text;
      } catch {}
    },
  };
  draw();
  panels.set(id, panel);
  return panel;
}

desk.edit.onRun(({ folder, tag, line }) => {
  if (tag !== 'archive') return;
  for (const p of panels.values()) if (p.folder === folder) p.progress(line);
});
