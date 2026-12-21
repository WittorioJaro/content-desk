// The panel stays bound to its original project even if an export or upload outlives the window's selection.
const panels = new Map();

export function archivePanel(id, folder, { h, button, desk, toast, afterSave }) {
  const cached = panels.get(id);
  if (cached?.folder === folder) return cached;
  const node = h('section', 'ev-archive');
  let config = '', draft = '', editing = false, choices = [], exports = [], task = '', error = '', message = '';
  let busy = false, loading = false;
  const hint = text => h('p', 'ev-hint', text);
  const action = (label, fn, disabled = false) => button('ev-btn sm', label, fn, { disabled });
  async function run(command, ...args) {
    const r = await desk.edit.run(id, ['archive', command, ...args], 'archive-' + id);
    if (!r.ok) throw Error(r.error?.trim() || 'Archive operation stopped.');
    return JSON.parse(r.out.trim().split('\n').at(-1));
  }
  async function perform(label, fn) {
    if (task) return;
    task = label;
    message = error = '';
    draw();
    try { await fn(); }
    catch (e) { error = e.message || String(e); }
    finally { task = ''; draw(); }
  }
  async function load() {
    if (task || loading) return;
    loading = true;
    if (!editing) draw();
    try {
      const result = await run('status');
      if (task) return;
      config = result.destination;
      exports = result.exports;
      error = '';
    } catch (e) {
      error = e.message;
    } finally { loading = false; if (!editing) draw(); }
  }
  function send() {
    perform('Preparing archive…', async () => {
      await afterSave();
      const result = await run('send', '--destination', config);
      message = 'Verified ' + result.count + ' files · ' + result.path;
      toast('Archived ' + folder.split('/').pop() + '. Local files kept.');
    });
  }
  function draw() {
    node.replaceChildren();
    const top = h('div', 'ev-archive-head');
    top.append(h('h5', '', 'Project archive'));
    if (!task && !loading) top.append(button('ev-btn ghost sm', editing ? 'Cancel' : config ? 'Change' : 'Set up', () => {
      editing = !editing;
      draft = config;
      error = message = '';
      draw();
    }));
    node.append(top);
    if (task || loading) {
      node.append(hint(task || 'Checking exports…'));
    } else if (editing) {
      const input = h('input', 'ev-archive-path');
      input.type = 'text';
      input.value = draft;
      input.placeholder = 'host:~/backups or /Volumes/Video';
      input.setAttribute('aria-label', 'Archive destination');
      input.spellcheck = false;
      input.oninput = () => { draft = input.value; };
      const save = () => perform('Saving…', async () => {
        config = (await run('save', '--destination', draft)).destination;
        editing = false;
      });
      input.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') save(); };
      const controls = h('div', 'ev-row');
      controls.append(action('Find servers', () => perform('Looking on the local network…', async () => {
        choices = (await run('discover')).choices;
        if (!choices.length) message = 'No servers found. Enter a path manually.';
      })), action('Save path', save));
      node.append(input, controls);
      for (const choice of choices) {
        node.append(button('ev-export', choice.label, () => {
          if (choice.smb) {
            perform('Opening Finder…', async () => {
              await run('mount', '--host', choice.smb);
              message = 'Connect in Finder, then use Find servers to select the mounted share.';
            });
          } else {
            draft = choice.value;
            input.value = draft;
            input.focus();
          }
        }));
      }
      node.append(hint('Choose an existing folder. SSH uses your saved keys and trusted hosts. Connect SMB shares in Finder.'));
    } else {
      if (config) node.append(h('div', 'ev-archive-target', config));
      const final = exports.find(e => e.final);
      if (final) {
        node.append(button('ev-btn archive-send', 'Send project to archive', config ? send : () => {
          editing = true; draw();
        }, { ic:'folder', disabled:busy }));
        node.append(hint('Copies all project files except temporary work. Originals stay on this Mac.'));
      } else {
        node.append(hint('Available after a full export at timeline resolution.'));
      }
    }
    if (message) node.append(hint(message));
    if (error) node.append(h('p', 'ev-warn', error));
    for (const row of node.parentElement?.querySelectorAll('.ev-exports .ev-export') || []) {
      const item = exports.find(e => e.name === row.querySelector('b').textContent);
      if (item) row.querySelector('span').dataset.resolution = item.width + '×' + item.height + ' · ';
    }
  }
  const panel = {
    node, folder, load,
    attach(disabled) { busy = disabled; draw(); },
    progress(line) {
      if (!task) return;
      try {
        const { percent } = JSON.parse(line);
        if (percent == null) return;
        task = percent === 100 ? 'Verifying archive…' : 'Sending project · ' + percent + '%';
        node.querySelector('.ev-hint').textContent = task;
      } catch {}
    },
  };
  panels.set(id, panel);
  return panel;
}

export function archiveProgress(folder, tag, line) {
  const panel = panels.get(tag.slice('archive-'.length));
  if (panel?.folder === folder) panel.progress(line);
}
