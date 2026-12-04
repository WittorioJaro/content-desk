// window.desk: the API app.js uses (the one the Electron preload used to expose), backed by Tauri commands.
//
// Two things keep it fast:
// - Bytes travel as raw IPC bodies (no JSON arrays of numbers).
// - An edit doesn't send the whole workspace back. The Rust side returns only what changed (the edited
//   piece and the word counts); this file patches its copy of the snapshot and hands the window the
//   same object it always got, so app.js needs no changes.
(() => {
  'use strict';
  const T = window.__TAURI__;
  const invoke = T.core.invoke;
  let cache = null;

  function applyDelta(d) {
    if (!d || !cache) return;
    if (d.state) { cache.state = d.state; return; }
    const st = cache.state;
    if (d.article) {
      const i = st.articles.findIndex((a) => a.id === d.article.id);
      if (i >= 0) st.articles[i] = d.article; else st.articles.unshift(d.article);
    }
    if (d.accountability) st.accountability = d.accountability;
  }

  const on = (event, before) => (fn) => {
    let un = null, dead = false;
    T.event.listen(event, (e) => { if (before) before(e.payload); fn(e.payload); })
      .then((u) => { if (dead) u(); else un = u; });
    return () => { dead = true; if (un) un(); };
  };
  const bytesOf = (b) => (b instanceof Uint8Array ? b : new Uint8Array(b));
  const raw = (cmd, bytes, headers = {}) => invoke(cmd, bytesOf(bytes), { headers });

  window.desk = {
    init: async () => (cache = await invoke('init')),
    op: async (name, ...args) => {
      const r = await invoke('op', { name, args });
      applyDelta(r.delta);
      return { ok: r.ok, result: r.result, error: r.error, snapshot: cache };
    },
    checkInbox: () => invoke('check_inbox'),
    setSync: (cfg) => invoke('set_sync', { serverUrl: String(cfg?.serverURL ?? ''), enabled: !!cfg?.enabled }),
    syncNow: () => invoke('sync_now'),
    exportCover: (bytes, name) => raw('export_cover', bytes, { 'x-name': encodeURIComponent(name || '') }),
    reveal: (which) => invoke('reveal', { which: String(which) }),
    openLink: (url) => invoke('open_link', { url: String(url) }),
    selectCover: (id, choice, mode = 'x') => invoke('select_cover', { id, choice: choice || null, mode }),
    coverSettings: (s) => invoke('cover_settings', { settings: s || {} }),
    suggestCovers: (id, mode = 'x') => invoke('suggest_covers', { id, mode }),
    considerCovers: (id, mode = 'x') => invoke('consider_covers', { id, mode }),
    coverImage: (file) => invoke('cover_image', { file }),
    saveImage: (bytes) => raw('save_image', bytes),
    pickImages: () => invoke('pick_images'),
    readImage: (hash, ext) => invoke('read_image', { hash, ext }),
    copy: (forms = {}) => invoke('clipboard_write', { text: String(forms.text ?? ''), html: forms.html == null ? null : String(forms.html) }),
    copyImage: (bytes) => raw('clipboard_image', bytes),
    prepareDrag: (bytes, name) => raw('drag_prepare', bytes, { 'x-name': encodeURIComponent(name || '') }),
    startDrag: (what) => { invoke('start_drag', { what }).catch(() => {}); },
    onCovers: on('desk:covers'),
    onState: on('desk:state', (s) => { cache = s; }),
    onSync: on('desk:sync'),
    onInbox: on('desk:inbox'),
    onCommand: on('desk:command'),
    onToast: on('desk:toast'),
    onFocus: on('desk:focus'),
    onProject: on('desk:project'),
    // Projects and the Record step (recorder.rs).
    revealProject: (id) => invoke('reveal_project', { id }),
    projectInfo: (id) => invoke('project_info', { id }),
    rec: {
      open: (id) => invoke('rec_open', { id }),
      close: () => invoke('rec_close'),
      send: (cmd) => invoke('rec_send', { cmd }),
      snapshot: () => invoke('rec_snapshot'),
      onState: on('rec:state'),
      onTranscript: on('rec:transcript'),
      onEvent: on('rec:event'),
      onEngine: on('rec:engine'),
    },
  };

  // The window drags by its top strip (WebKit has no -webkit-app-region).
  addEventListener('DOMContentLoaded', () => {
    const bar = document.getElementById('dragbar');
    if (bar) bar.setAttribute('data-tauri-drag-region', '');
    // Title grows with its text (Chromium's field-sizing: content).
    const title = document.getElementById('title');
    if (title && !CSS.supports('field-sizing', 'content')) {
      const fit = () => { title.style.height = 'auto'; title.style.height = `${title.scrollHeight}px`; };
      title.addEventListener('input', fit);
      new MutationObserver(fit).observe(title, { attributes: true });
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      Object.defineProperty(title, 'value', { get() { return desc.get.call(this); }, set(v) { desc.set.call(this, v); requestAnimationFrame(fit); } });
      addEventListener('resize', fit);
    }
  });
})();
