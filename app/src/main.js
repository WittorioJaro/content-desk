'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeTheme, session, clipboard, ClipboardItem, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { Store } = require('./core/store');
const { Workspace } = require('./core/workspace');
const M = require('./core/model');
const { SmartCovers } = require('./core/smartcovers');
const { startBridge } = require('./core/bridge');

const E2E = process.env.WD_E2E === '1';
if (!E2E && !app.requestSingleInstanceLock()) app.quit();

let win = null;
let ws = null;
let smart = null;
let bridge = null;
const sync = { status: 'off', message: 'Sync is off', inFlight: false, timer: null, debounce: null, lastConflicts: 0 };
let readyResolve;
const whenReady = new Promise((r) => { readyResolve = r; });

function snapshot() {
  return {
    state: ws.state,
    deviceId: ws.deviceId,
    writable: ws.writable,
    loadError: ws.loadError,
    paths: { root: ws.store.root, inbox: ws.store.inboxDir, covers: ws.store.coversDir, state: ws.store.stateFile },
    sync: { config: ws.syncConfig, status: sync.status, message: sync.message, lastSync: ws.syncState.lastSync ?? null },
    covers: smart.snapshot(),
  };
}

const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };
const pushState = () => send('desk:state', snapshot());
function setSync(status, message) {
  sync.status = status;
  sync.message = message;
  send('desk:sync', snapshot().sync);
}

// ---- Sync loop: at launch, every 30 s, and a few seconds after you stop typing ---------------------

async function syncNow(followUp = true) {
  if (!ws.writable || !ws.syncEnabled || sync.inFlight) return;
  sync.inFlight = true;
  setSync('syncing', 'Syncing…');
  try {
    const out = await ws.syncOnce();
    const coversChanged = smart.applySyncedCovers(ws.state.covers, new Set(ws.state.articles.map((a) => a.id)));
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setSync('ok', out.conflicts > 0 ? `Synced ${time} · kept ${out.conflicts} conflict cop${out.conflicts === 1 ? 'y' : 'ies'}` : `Synced ${time}`);
    pushState();
    if (coversChanged || out.blobsDownloaded > 0) send('desk:covers', { covers: smart.snapshot(), id: null, status: 'synced' });
    sync.inFlight = false;
    if (out.needsPush && followUp) await syncNow(false);
  } catch (e) {
    sync.inFlight = false;
    const msg = e.name === 'TimeoutError' ? 'server did not answer' : e.cause?.code || e.message;
    setSync('error', `Sync failed: ${msg}`);
  }
}

function restartSyncLoop() {
  clearInterval(sync.timer);
  if (!ws.writable) return setSync('paused', 'Sync paused (read-only)');
  if (!ws.syncEnabled) return setSync('off', 'Sync is off');
  sync.timer = setInterval(() => syncNow(), 30000);
  syncNow();
}

function scheduleSync() {
  if (!ws.syncEnabled) return;
  clearTimeout(sync.debounce);
  sync.debounce = setTimeout(() => syncNow(), 3000);
}

// ---- Inbox ------------------------------------------------------------------------------------------

function importInbox(manual) {
  if (!ws.writable) return { added: 0, errors: ['Read-only: inbox import is paused'], addedIds: [] };
  const r = ws.importInbox();
  if (r.added > 0 || manual) {
    pushState();
    send('desk:inbox', r);
  }
  if (r.added > 0) scheduleSync();
  return r;
}

let inboxWatch = null, inboxDebounce = null;
function watchInbox() {
  try {
    inboxWatch = fs.watch(ws.store.inboxDir, { persistent: false }, (_e, name) => {
      if (!name || !/\.(txt|md)$/i.test(name)) return;
      clearTimeout(inboxDebounce);
      inboxDebounce = setTimeout(() => importInbox(false), 700);
    });
  } catch {}
}

// ---- IPC --------------------------------------------------------------------------------------------

const considerCovers = (id, mode = 'x') => { const a = ws.article(id); if (a) smart.consider(a, (i) => ws.article(i), mode); };
const ops = {
  newArticle: () => ws.newArticle(),
  setTitle: (id, t) => { ws.setTitle(id, t); considerCovers(id, 'x'); },
  setBody: (id, b) => { ws.setBody(id, b); considerCovers(id, 'x'); },
  setYoutubeTitle: (id, t) => { ws.setYoutubeTitle(id, t); considerCovers(id, 'youtube'); },
  setYoutubeBody: (id, b) => { ws.setYoutubeBody(id, b); considerCovers(id, 'youtube'); },
  deleteArticle: (id) => { ws.deleteArticle(id); smart.forget(id); },
  setPosted: (id, mode, on) => ws.setPosted(id, mode, on),
  setGoal: (g) => ws.setGoal(g),
  addIdea: (t) => ws.addIdea(t),
  toggleIdea: (id) => ws.toggleIdea(id),
};

// ---- Images, clipboard, dragging out ---------------------------------------------------------------
// Covers and images leave the app by clipboard or by dragging, never through a save-to-Desktop step.
// A drawn cover has no file of its own, so it's rendered once into a temporary folder for the drag
// (overwritten each time, cleared at launch); images placed in pieces are dragged straight from images/.

const dragDir = () => path.join(app.getPath('temp'), 'Writing Desk drag');
const safeName = (name, fallback) => String(name || '').replace(/[^\p{L}\p{N} ._–-]+/gu, '').trim().slice(0, 80) || fallback;
const IMAGE_FILTER = { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] };
const MAX_PICK_BYTES = 40 << 20;

function dragIcon(file) {
  let icon = nativeImage.createFromPath(file);
  if (!icon.isEmpty()) icon = icon.resize({ width: Math.min(220, icon.getSize().width) });
  if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 64 });
  return icon;
}

function registerImageIPC() {
  ipcMain.handle('desk:image-save', (_e, bytes) => {
    try { return { ok: true, image: ws.saveImage(bytes) }; } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('desk:image-pick', async () => {
    if (E2E) return { ok: true, images: [] };
    const r = await dialog.showOpenDialog(win, { title: 'Add images', properties: ['openFile', 'multiSelections'], filters: [IMAGE_FILTER] });
    if (r.canceled) return { ok: true, images: [] };
    const images = [], errors = [];
    for (const f of r.filePaths) {
      try {
        if (fs.statSync(f).size > MAX_PICK_BYTES) throw new Error('too large');
        images.push(ws.saveImage(fs.readFileSync(f)));
      } catch (e) { errors.push(`${path.basename(f)}: ${e.message}`); }
    }
    return { ok: !errors.length, images, error: errors.join('; ') };
  });
  ipcMain.handle('desk:image-read', (_e, hash, ext) => fs.readFileSync(ws.imagePath(hash, ext)));
  ipcMain.handle('desk:clipboard-write', async (_e, { text = '', html } = {}) => {
    const item = { 'text/plain': String(text) };
    if (html) item['text/html'] = String(html);
    await clipboard.write([new ClipboardItem(item)]);
    return true;
  });
  ipcMain.handle('desk:clipboard-image', async (_e, bytes) => {
    const buf = Buffer.from(bytes);
    if (nativeImage.createFromBuffer(buf).isEmpty()) return false;
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) })]);
    return true;
  });
  /** Writes a rendered cover to the drag folder ahead of a drag. Returns its path. */
  ipcMain.handle('desk:drag-prepare', (_e, bytes, name) => {
    const dir = dragDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeName(name, 'cover')}.png`);
    fs.writeFileSync(file, Buffer.from(bytes));
    return file;
  });
  // Must answer during the renderer's dragstart, so this is a plain message, not a round trip.
  ipcMain.on('desk:drag-start', (e, what) => {
    try {
      let file = null;
      if (what?.image) file = ws.imagePath(what.image.hash, what.image.ext);
      else if (typeof what?.file === 'string' && path.dirname(path.resolve(what.file)) === dragDir()) file = path.resolve(what.file);
      if (file && fs.existsSync(file)) e.sender.startDrag({ file, icon: dragIcon(file) });
    } catch {}
  });
}

function registerIPC() {
  registerImageIPC();
  ipcMain.handle('desk:init', () => snapshot());
  ipcMain.handle('desk:op', (_e, name, ...args) => {
    if (!ops[name]) throw new Error(`unknown op ${name}`);
    try {
      const result = ops[name](...args);
      scheduleSync();
      return { ok: true, result, snapshot: snapshot() };
    } catch (e) {
      return { ok: false, error: e.message, snapshot: snapshot() };
    }
  });
  ipcMain.handle('desk:inbox', () => importInbox(true));
  // Covers: chosen cover and Codex suggestions (synced via state.json + /v1/blobs; settings stay local)
  ipcMain.handle('desk:cover-select', (_e, id, choice, mode = 'x') => {
    smart.select(id, choice, mode);
    if (ws.writable) {
      const synced = choice ? smart.toSyncedChoice(id, choice) : null;
      if (!choice || synced) {
        ws.setCoverSelected(id, synced, undefined, mode);
        scheduleSync();
      }
    }
    return smart.snapshot();
  });
  ipcMain.handle('desk:cover-image', (_e, rel) => fs.readFileSync(smart.imagePath(rel)));
  ipcMain.handle('desk:cover-settings', (_e, s) => { smart.setSettings(s); return smart.snapshot(); });
  ipcMain.handle('desk:cover-consider', (_e, id, mode = 'x') => { considerCovers(id, mode); });
  ipcMain.handle('desk:cover-suggest', async (_e, id, mode = 'x') => {
    const a = ws.article(id);
    if (!a) return { ok: false, error: 'No such piece' };
    if (!smart.bin) return { ok: false, error: 'Codex isn’t installed (looked for the codex command)' };
    if (smart.running) return { ok: false, error: `Codex is already drawing ${smart.running.mode === 'youtube' ? 'thumbnails' : 'covers'}` };
    smart.generate(a, { mode }).catch(() => {}); // runs in the background; progress arrives as desk:covers events
    return { ok: true };
  });
  ipcMain.handle('desk:sync-config', (_e, cfg) => {
    try { ws.setSyncConfig(cfg); } catch (e) { return { ok: false, error: e.message }; }
    restartSyncLoop();
    return { ok: true, sync: snapshot().sync };
  });
  ipcMain.handle('desk:sync-now', async () => { await syncNow(); return snapshot().sync; });
  ipcMain.handle('desk:export-cover', async (_e, bytes, name) => {
    const safe = String(name || 'cover').replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'cover';
    let target = path.join(ws.store.coversDir, `${safe}.png`);
    if (!E2E) {
      const r = await dialog.showSaveDialog(win, { title: 'Export cover', defaultPath: target, filters: [{ name: 'PNG image', extensions: ['png'] }] });
      if (r.canceled || !r.filePath) return null;
      target = r.filePath;
    }
    fs.writeFileSync(target, Buffer.from(bytes));
    return target;
  });
  ipcMain.handle('desk:reveal', (_e, which) => {
    const p = { inbox: ws.store.inboxDir, covers: ws.store.coversDir, data: ws.store.root }[which];
    if (p) shell.openPath(p);
    else if (which === 'state') shell.showItemInFolder(ws.store.stateFile);
    else if (typeof which === 'string' && which.startsWith(ws.store.coversDir)) shell.showItemInFolder(which);
  });
}

// ---- Window & menu ----------------------------------------------------------------------------------

function command(name) { send('desk:command', name); }

function buildMenu() {
  const t = [
    { role: 'appMenu', submenu: [
      { role: 'about' }, { type: 'separator' },
      { label: 'Sync Settings…', accelerator: 'Cmd+,', click: () => command('sync') },
      { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] },
    { label: 'File', submenu: [
      { label: 'New Piece', accelerator: 'Cmd+N', click: () => command('new') },
      { label: 'Generate Covers…', accelerator: 'Cmd+K', click: () => command('covers') },
      { type: 'separator' },
      { label: 'Check Ideas Inbox', accelerator: 'Shift+Cmd+I', click: () => importInbox(true) },
      { label: 'Open Inbox Folder', click: () => shell.openPath(ws.store.inboxDir) },
      { label: 'Show Data in Finder', click: () => shell.showItemInFolder(ws.store.stateFile) },
      { type: 'separator' }, { role: 'close' },
    ] },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' }, { type: 'separator' },
      { label: 'Copy Article', accelerator: 'Shift+Cmd+C', click: () => command('copy-article') },
      { label: 'Copy Title', accelerator: 'Alt+Shift+Cmd+C', click: () => command('copy-title') },
      { label: 'Copy Cover', accelerator: 'Alt+Cmd+C', click: () => command('copy-cover') },
    ] },
    { label: 'Format', submenu: [
      { label: 'Body Text', accelerator: 'Alt+Cmd+0', click: () => command('format-p') },
      { label: 'Heading', accelerator: 'Alt+Cmd+1', click: () => command('format-h1') },
      { label: 'Subheading', accelerator: 'Alt+Cmd+2', click: () => command('format-h2') },
      { type: 'separator' },
      { label: 'Insert Divider', accelerator: 'Alt+Cmd+-', click: () => command('insert-hr') },
      { label: 'Insert Image…', accelerator: 'Alt+Cmd+I', click: () => command('insert-image') },
    ] },
    { label: 'View', submenu: [
      { label: 'Your Writing', accelerator: 'Cmd+O', click: () => command('articles') },
      { label: 'Prompts', accelerator: 'Cmd+I', click: () => command('prompts') },
      { label: 'Momentum', accelerator: 'Cmd+J', click: () => command('momentum') },
      { label: 'Focus', accelerator: 'Cmd+.', click: () => command('focus') },
      { label: 'Switch Mode (X / YouTube)', accelerator: 'Shift+Cmd+Y', click: () => command('mode') },
      { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
      ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }, { role: 'reload' }]),
    ] },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(t));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 720, minHeight: 520,
    show: false,
    title: 'Writing Desk',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 20, y: 20 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141312' : '#F6F3ED',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.once('ready-to-show', () => { if (!E2E) win.show(); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
  return win;
}

app.whenReady().then(async () => {
  // The renderer may only load local files; it has no network access at all.
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !/^(file|data|blob|devtools|chrome-extension):/.test(details.url) });
  });
  fs.rmSync(dragDir(), { recursive: true, force: true }); // covers rendered for earlier drags
  ws = new Workspace(new Store());
  smart = new SmartCovers(ws.store.root, {
    debounceMs: Number(process.env.WD_COVER_DEBOUNCE) || 6000,
    onChange: (id, status, mode = 'x') => {
      if (status === 'ready' && id && ws.writable) {
        const sug = smart.exportSyncedSuggestions(id, mode);
        if (sug) {
          ws.setCoverSuggestions(id, sug, mode);
          scheduleSync();
        }
      }
      send('desk:covers', { covers: smart.snapshot(), id, status, mode });
    },
  });
  if (ws.writable) {
    ws.migrateCovers(smart.exportLegacyCovers());
    smart.applySyncedCovers(ws.state.covers, new Set(ws.state.articles.map((a) => a.id)));
  }
  ws.onSaveError = (e) => send('desk:toast', { kind: 'error', text: `Not saved: ${e.message}` });
  try {
    bridge = await startBridge({
      root: ws.store.root,
      ws,
      smart,
      onStateChanged: () => {
        pushState();
        scheduleSync();
      },
      onCoversChanged: (id, status, mode = 'x') => {
        send('desk:covers', { covers: smart.snapshot(), id, status, mode });
        scheduleSync();
      },
      syncNow: async () => {
        await syncNow();
        return snapshot().sync;
      },
      focusPiece: (id, mode) => {
        send('desk:focus', { id, mode });
        if (win && !win.isDestroyed() && !E2E) {
          if (win.isMinimized()) win.restore();
          win.show();
        }
      },
    });
  } catch (e) {
    process.stderr.write(`Warning: could not start local agent bridge: ${e.message}\n`);
  }
  registerIPC();
  buildMenu();
  createWindow();
  if (ws.writable) {
    importInbox(false);
    watchInbox();
  }
  restartSyncLoop();
  readyResolve({ win, ws, bridge });
});

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('activate', () => { if (!win) createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin' || E2E) app.quit(); });
app.on('before-quit', () => { if (ws) ws.flush(); inboxWatch?.close(); bridge?.close(); });

module.exports = { whenReady, M };
