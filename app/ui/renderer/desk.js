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
      /** Moves a finished take, with its files, to another video. */
      moveTake: (from, to, take) => invoke('rec_move_take', { from, to, take }),
      onState: on('rec:state'),
      onTranscript: on('rec:transcript'),
      onEvent: on('rec:event'),
      onEngine: on('rec:engine'),
    },
    // The Edit step (editjob.rs): the editing agent, the timeline file, toolkit commands.
    edit: {
      open: (id) => invoke('edit_open', { id }),
      leave: () => invoke('edit_leave'),
      state: (id) => invoke('edit_state', { id }),
      save: (id, edit, baseRev, expectedRemote = null) => invoke('edit_save', { id, edit, baseRev, expectedRemote }),
      start: (id, brief, resume = false, model = null, quick = false, provider = null, effort = null) => invoke('edit_start', { id, brief, resume, quick, model, provider, effort }),
      resume: (id, message = null, model = null, effort = null) => invoke('edit_resume', { id, message, model, effort }),
      cancel: (id = null) => invoke('edit_cancel', { id }),
      run: (id, args, tag) => invoke('edit_run', { id, args, tag }),
      cancelRun: (tag, id = null) => invoke('edit_run_cancel', { tag, id }),
      downloadExport: (path) => invoke('edit_download_export', { path }),
      /** The light status of many videos at once (overview.rs). Never makes a folder. */
      overview: (ids) => invoke('edit_overview', { ids }),
      /** The line of edits: 'limit' (value: how many at once), 'start' or 'discard' one that never started. */
      line: (op, id = null, value = null) => invoke('edit_line', { op, id, value }),
      revealPath: (path) => invoke('reveal_path', { path }),
      /** A line in the app log (playback stalls and the like). Never throws. */
      log: (line) => { try { invoke('ui_log', { line: String(line) }).catch(() => {}); } catch {} },
      gallery: id => invoke('open_gallery', { id }),
      onMotion: on('motion:add'),
      motionResult: (id,message) => T.event.emitTo('gallery-'+id, 'motion:result', {id,message}),
      onFile: on('edit:file'),
      onJob: on('edit:job'),
      onLog: on('edit:log'),
      onRun: on('edit:run'),
      onResync: on('edit:resync'),
    },
    // Brands (brandjob.rs), on the Mac that edits. See brands.js for the requests.
    brand: {
      call: (op, payload = {}) => invoke('brand_call', { op, payload }),
      onJob: on('brand:job'),
      onLog: on('brand:log'),
      onDraft: on('brand:draft'),
      onChanged: on('brand:changed'),
    },
    // Files in the project folder (projectfiles.rs), here or on the Mac this one edits on.
    files: {
      list: (id, dir = '') => invoke('files_list', { id, dir }),
      /** from: 'clipboard' | 'drop' | 'pick'. `files` comes back empty when the pasteboard holds no files. */
      add: (id, dir, from) => invoke('files_add', { id, dir, from }),
      addBytes: (id, dir, name, bytes) => raw('files_add_bytes', bytes, { 'x-id': encodeURIComponent(id), 'x-dir': encodeURIComponent(dir), 'x-name': encodeURIComponent(name) }),
      stop: () => invoke('files_stop'),
      onProgress: on('files:progress'),
    },
    remoteEdit: {
      status: () => invoke('remote_edit_status'),
      setHost: ({ enabled, port = null, rotateToken = false, allowLan = null }) => invoke('remote_edit_set_host', { enabled: !!enabled, port, rotateToken: !!rotateToken, allowLan }),
      setClient: ({ enabled, url = '', token = '' }) => invoke('remote_edit_set_client', { enabled: !!enabled, url: String(url), token: String(token) }),
      test: ({ url = '', token = '' }) => invoke('remote_edit_test', { url: String(url), token: String(token) }),
      checkUpdate: () => invoke('remote_edit_update_check'),
      installUpdate: (version) => invoke('remote_edit_update_install', { version: String(version) }),
      hostHealth: () => invoke('remote_edit_host_health'),
      onStatus: on('desk:remote-edit'),
      onCache: on('desk:remote-cache'),
    },
  };

  // The window drags by its top strip (WebKit has no -webkit-app-region): a press on anything in the top 52 px that
  // isn't a control (the header's empty space, the project name, the strip itself) moves the window; a
  // double-click there zooms it, like a title bar.
  const TOP = 52;
  const CONTROL = 'button, a[href], input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="tab"], [role="button"], .no-drag';
  addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.clientY > TOP || e.target.closest?.(CONTROL)) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el && el !== e.target && el.closest?.(CONTROL)) return;
    e.preventDefault();
    if (e.detail === 2) invoke('plugin:window|internal_toggle_maximize').catch(() => {});
    else invoke('plugin:window|start_dragging').catch(() => {});
  }, true);
  addEventListener('DOMContentLoaded', () => {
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

  // Never let an unexpected UI error or rejected promise disappear silently or throw from the handler itself.
  addEventListener('error', (e) => {
    try { console.error('[ui error]', e?.message || e, e?.filename ? `${e.filename}:${e.lineno}` : ''); } catch {}
  });
  addEventListener('unhandledrejection', (e) => {
    try { console.error('[ui unhandledrejection]', e?.reason?.stack || e?.reason || e); } catch {}
  });
})();
