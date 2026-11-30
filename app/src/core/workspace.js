'use strict';
// Owns the in-memory state and is the only thing that writes state.json.
//
// Safety rule: if an existing state.json can't be read or decoded, the workspace opens read-only
// and never writes (no edits, no inbox import, no sync), leaving the file untouched for recovery.

const fs = require('node:fs');
const path = require('node:path');
const M = require('./model');
const S = require('./sync');
const inbox = require('./inbox');
const { writeAtomic } = require('./store');
const { isValidHash, sha256Bytes, safeCoverRelPath } = require('./smartcovers');
const Doc = require('../shared/doc.mjs');

const MAX_IMAGE_BYTES = 20 << 20; // the sync server's blob limit

class ReadOnlyError extends Error {}

function validServerURL(text) {
  try {
    const u = new URL(String(text).trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? u : null;
  } catch { return null; }
}

function coverFilePath(coversDir, articleId, file, hash) {
  const rel = safeCoverRelPath(articleId, file, hash);
  const base = path.resolve(coversDir) + path.sep;
  const full = path.resolve(base, rel);
  if (!full.startsWith(base) || !/\.png$/i.test(full)) return null;
  return { rel, full };
}

function forEachImageCover(covers, fn) {
  const visit = (id, slot) => {
    if (!slot) return;
    if (slot.selected?.kind === 'image' && isValidHash(slot.selected.hash)) fn(id, slot.selected);
    for (const c of slot.suggestions?.covers || []) {
      if (c.kind === 'image' && isValidHash(c.hash)) fn(id, c);
    }
  };
  for (const [id, cov] of Object.entries(covers || {})) {
    visit(id, cov);
    visit(id, cov?.youtube);
  }
}

/** Images placed in article bodies (both the X and the YouTube version). */
function forEachBodyImage(articles, fn) {
  for (const a of articles || []) {
    for (const body of [a.body, a.youtube?.body]) for (const img of Doc.bodyImages(body)) fn(img);
  }
}

class Workspace {
  /** @param {import('./store').Store} store */
  constructor(store, { saveDelayMs = 250 } = {}) {
    this.store = store;
    this.saveDelayMs = saveDelayMs;
    this.saveTimer = null;
    this.onSaveError = () => {};
    try {
      this.state = store.load();
      this.loadError = null;
    } catch (e) {
      this.state = M.emptyState();
      this.loadError = `Couldn't read ${store.stateFile} (${e.message}). The file was left untouched.`;
    }
    this.deviceId = store.deviceId();
    this.syncConfig = store.loadSyncConfig();
    this.syncState = store.loadSyncState();
    this._confirmedBlobs = new Set();
    if (this.writable) {
      // v1 migration (saved with the next write): give old history this Mac's id, and mark a goal
      // changed from the default as set, so an empty server can't reset it.
      M.renameDevice(this.state.accountability, M.LEGACY_DEVICE, this.deviceId);
      const acc = this.state.accountability;
      if (acc.goalUpdated === undefined && acc.dailyGoal !== M.DEFAULT_GOAL) acc.goalUpdated = 1 - M.REF_EPOCH;
    }
  }

  get writable() { return this.loadError === null; }

  guard() { if (!this.writable) throw new ReadOnlyError(`Writing is disabled: ${this.loadError}`); }

  /** Saves soon (coalescing keystrokes). If a save fails the change stays in memory and is retried. */
  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), this.saveDelayMs);
  }

  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.writable) return true;
    try { this.store.save(this.state); return true; } catch (e) { this.onSaveError(e); return false; }
  }

  get pendingSave() { return this.saveTimer !== null; }

  mutate(change) {
    this.guard();
    change(this.state);
    this.scheduleSave();
  }

  article(id) { return this.state.articles.find((a) => a.id === id); }

  newArticle() {
    const t = M.now();
    const a = { id: M.newId(), title: '', body: '', created: t, updated: t };
    this.mutate((s) => s.articles.unshift(a));
    return a.id;
  }

  setTitle(id, title) {
    this.mutate(() => {
      const a = this.article(id);
      if (!a || a.title === title) return;
      a.title = title;
      a.updated = M.now();
    });
  }

  setBody(id, body, date = new Date(), { recordWords = true } = {}) {
    this.mutate((s) => {
      const a = this.article(id);
      if (!a || a.body === body) return;
      const old = M.wordCount(a.body);
      a.body = body;
      a.updated = M.now();
      if (recordWords) M.recordEdit(s.accountability, old, M.wordCount(body), this.deviceId, date);
    });
  }

  setYoutubeTitle(id, title) {
    this.mutate(() => {
      const a = this.article(id);
      if (!a) return;
      if (a.youtube && a.youtube.title === title) return;
      if (!a.youtube) a.youtube = { title: a.title, body: a.body };
      a.youtube.title = title;
      a.updated = M.now();
    });
  }

  setYoutubeBody(id, body, date = new Date(), { recordWords = true } = {}) {
    this.mutate((s) => {
      const a = this.article(id);
      if (!a) return;
      if (a.youtube && a.youtube.body === body) return;
      const prevBody = a.youtube ? a.youtube.body : a.body;
      if (!a.youtube) a.youtube = { title: a.title, body: a.body };
      const old = M.wordCount(prevBody);
      a.youtube.body = body;
      a.updated = M.now();
      if (recordWords) M.recordEdit(s.accountability, old, M.wordCount(body), this.deviceId, date);
    });
  }

  /** Marks the X article or the YouTube video as posted (or not). */
  setPosted(id, mode, on) {
    this.mutate(() => {
      const a = this.article(id);
      if (!a) return;
      const key = mode === 'youtube' ? 'youtube' : 'x';
      if ((a.posted?.[key] !== undefined) === !!on) return;
      const posted = { ...(a.posted || {}) };
      if (on) posted[key] = M.now(); else delete posted[key];
      if (Object.keys(posted).length) a.posted = posted; else delete a.posted;
      a.updated = M.now();
    });
  }

  // ---- Images in pieces --------------------------------------------------------------------------

  /** Absolute path of a stored image, refusing anything that isn't a well-formed reference. */
  imagePath(hash, ext) {
    if (!isValidHash(hash) || !Doc.IMAGE_EXTS.includes(ext)) throw new Error('Not an image reference');
    return path.join(this.store.imagesDir, Doc.imageFile(hash, ext));
  }

  /** Stores image bytes by content hash (once). Returns { hash, ext }. */
  saveImage(bytes) {
    this.guard();
    const buf = Buffer.from(bytes);
    const kind = Doc.sniffImage(buf);
    if (!kind) throw new Error('That file isn’t a PNG, JPEG, GIF or WebP image');
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`Images can be up to ${MAX_IMAGE_BYTES >> 20} MB (this one is ${(buf.length / 1048576).toFixed(1)} MB)`);
    const hash = sha256Bytes(buf);
    const full = this.imagePath(hash, kind.ext);
    if (!fs.existsSync(full)) writeAtomic(full, buf);
    return { hash, ext: kind.ext };
  }

  deleteArticle(id) {
    this.mutate((s) => {
      s.articles = s.articles.filter((a) => a.id !== id);
      s.tombstones[id] = M.now();
      delete s.covers[id];
    });
  }

  setCoverSelected(id, choice, at = M.now(), mode = 'x') {
    this.mutate((s) => {
      const key = id.toUpperCase();
      const cov = (s.covers[key] ||= {});
      const slot = mode === 'youtube' ? (cov.youtube ||= {}) : cov;
      if (choice) slot.selected = choice; else delete slot.selected;
      slot.selectedAt = at;
    });
  }

  setCoverSuggestions(id, suggestions, mode = 'x') {
    if (!suggestions) return;
    this.mutate((s) => {
      const key = id.toUpperCase();
      const cov = (s.covers[key] ||= {});
      const slot = mode === 'youtube' ? (cov.youtube ||= {}) : cov;
      slot.suggestions = suggestions;
    });
  }

  /** One-time fold of legacy local covers.json entries into state.json (only for live articles). */
  migrateCovers(legacyCovers) {
    if (!this.writable || !legacyCovers) return false;
    const live = new Set(this.state.articles.map((a) => a.id));
    let changed = false;
    for (const [id, legacy] of Object.entries(legacyCovers)) {
      if (!live.has(id)) continue;
      const cur = this.state.covers[id] || {};
      let dirty = false;
      if (cur.selectedAt === undefined && (legacy.selected !== undefined || legacy.selectedAt !== undefined)) {
        if (legacy.selected !== undefined) cur.selected = legacy.selected;
        cur.selectedAt = legacy.selectedAt ?? M.now();
        dirty = true;
      }
      if (!cur.suggestions && legacy.suggestions) {
        cur.suggestions = legacy.suggestions;
        dirty = true;
      }
      if (dirty) {
        this.state.covers[id] = cur;
        changed = true;
      }
    }
    if (changed) this.flush();
    return changed;
  }

  setGoal(goal) {
    this.mutate((s) => {
      s.accountability.dailyGoal = Math.max(50, Math.round(goal));
      s.accountability.goalUpdated = M.now();
    });
  }

  addIdea(text, source = 'added in app') {
    const t = text.trim();
    if (!t) return null;
    const idea = { id: M.newId(), text: t, source: String(source || 'added in app'), added: M.now(), done: false };
    this.mutate((s) => s.ideas.push(idea));
    return idea.id;
  }

  toggleIdea(id) {
    this.mutate((s) => {
      const i = s.ideas.find((x) => x.id === id);
      if (!i) return;
      i.done = !i.done;
      i.updated = M.now();
    });
  }

  setIdeaDone(id, done) {
    this.mutate((s) => {
      const i = s.ideas.find((x) => x.id === id);
      if (!i || i.done === !!done) return;
      i.done = !!done;
      i.updated = M.now();
    });
  }

  /** Imports the inbox, saving before any file is archived. */
  importInbox() {
    this.guard();
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const { state, result } = inbox.importInbox(this.store, this.state, (s) => this.store.save(s), M.now);
    this.state = state;
    return result;
  }

  // ---- Sync -------------------------------------------------------------------------------------

  setSyncConfig(cfg) {
    const c = { serverURL: String(cfg.serverURL || '').trim(), enabled: !!cfg.enabled };
    if (c.enabled && !validServerURL(c.serverURL)) throw new Error("Sync server URL isn't valid (expected http://host:port)");
    this.store.saveSyncConfig(c);
    if (this.syncConfig.serverURL !== c.serverURL) this._confirmedBlobs.clear();
    this.syncConfig = c;
  }

  get syncEnabled() { return this.syncConfig.enabled && !!validServerURL(this.syncConfig.serverURL); }

  makeSyncRequest() { return { state: structuredClone(this.state), bases: { ...this.syncState.base } }; }

  /** Folds a server response into local state and saves it. Returns { conflicts, needsPush }. */
  applySync(sent, response, baseOverrides = null) {
    this.guard();
    const r = S.reconcile(this.state, sent.state, response.state, sent.bases);
    this.state = r.state;
    if (baseOverrides) {
      const finByID = new Map(this.state.articles.map((a) => [a.id, a]));
      const respByID = new Map(response.state.articles.map((a) => [a.id, a]));
      for (const [id, rawFp] of Object.entries(baseOverrides)) {
        const fin = finByID.get(id), resp = respByID.get(id);
        if (fin && resp && S.fingerprint(fin) === S.fingerprint(resp)) r.base[id] = rawFp;
        else if (sent.bases[id] !== undefined) r.base[id] = sent.bases[id];
        else r.base[id] = rawFp;
      }
    }
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.store.save(this.state);
    this.syncState = { base: r.base, lastSync: M.now() };
    this.store.saveSyncState(this.syncState);
    return { conflicts: response.conflicts, needsPush: !S.statesEqual(this.state, S.normalized(response.state)) };
  }

  /** Collects hash -> local file path for all cover and body images currently on disk. */
  _localBlobMap(covers, articles = this.state.articles) {
    const map = new Map();
    forEachImageCover(covers, (id, c) => {
      if (map.has(c.hash)) return;
      const p = coverFilePath(this.store.coversDir, id, c.file, c.hash);
      if (p && fs.existsSync(p.full)) map.set(c.hash, p.full);
    });
    forEachBodyImage(articles, ({ hash, ext }) => {
      if (map.has(hash)) return;
      const full = this.imagePath(hash, ext);
      if (fs.existsSync(full)) map.set(hash, full);
    });
    return map;
  }

  async _uploadBlob(baseHref, hash, filePath, { timeoutMs, fetchImpl }) {
    let bytes;
    try { bytes = fs.readFileSync(filePath); } catch { return false; }
    const kind = Doc.sniffImage(bytes);
    if (!kind || sha256Bytes(bytes) !== hash) return false;
    const url = new URL(`v1/blobs/${hash}`, baseHref);
    const res = await fetchImpl(url, {
      method: 'PUT', headers: { 'Content-Type': kind.mime }, body: bytes, signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 200) { this._confirmedBlobs.add(hash); return true; }
    return false;
  }

  /** Uploads local cover PNGs the server doesn't have yet. Returns false if the server has no blob endpoint. */
  async _uploadMissingBlobs(baseHref, covers, articles, { timeoutMs, fetchImpl }) {
    const local = this._localBlobMap(covers, articles);
    const toCheck = [...local.keys()].filter((h) => !this._confirmedBlobs.has(h));
    if (!toCheck.length) return true;
    const res = await fetchImpl(new URL('v1/blobs/missing', baseHref), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: toCheck }), signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return false; // older server without cover blob support
    if (res.status !== 200) return true;
    const data = JSON.parse(await res.text());
    const missing = new Set(Array.isArray(data.missing) ? data.missing : []);
    for (const h of toCheck) if (!missing.has(h)) this._confirmedBlobs.add(h);
    for (const h of missing) {
      const p = local.get(h);
      if (p) await this._uploadBlob(baseHref, h, p, { timeoutMs, fetchImpl }).catch(() => {});
    }
    return true;
  }

  /** Downloads any cover or body images referenced by synced state that aren't on this Mac yet. */
  async _downloadMissingBlobs(baseHref, covers, articles, { timeoutMs, fetchImpl }) {
    const needed = new Map(); // hash -> Set<fullPath>
    const need = (hash, full) => {
      if (fs.existsSync(full)) return;
      let set = needed.get(hash);
      if (!set) { set = new Set(); needed.set(hash, set); }
      set.add(full);
    };
    forEachImageCover(covers, (id, c) => {
      const p = coverFilePath(this.store.coversDir, id, c.file, c.hash);
      if (p) need(c.hash, p.full);
    });
    forEachBodyImage(articles, ({ hash, ext }) => need(hash, this.imagePath(hash, ext)));
    let downloaded = 0;
    for (const [hash, paths] of needed) {
      try {
        const res = await fetchImpl(new URL(`v1/blobs/${hash}`, baseHref), { signal: AbortSignal.timeout(timeoutMs) });
        if (res.status !== 200) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!Doc.sniffImage(buf) || sha256Bytes(buf) !== hash) continue;
        for (const full of paths) {
          fs.mkdirSync(path.dirname(full), { recursive: true });
          writeAtomic(full, buf);
        }
        this._confirmedBlobs.add(hash);
        downloaded++;
      } catch {}
    }
    return downloaded;
  }

  /** One round trip with the configured server. Only ever contacts that URL. */
  async syncOnce({ timeoutMs = 20000, fetchImpl = fetch } = {}) {
    this.guard();
    const base = validServerURL(this.syncConfig.serverURL);
    if (!base) throw new Error("Sync server URL isn't valid (expected http://host:port)");
    const baseHref = base.href.endsWith('/') ? base.href : base.href + '/';
    const sent = this.makeSyncRequest();
    const blobsSupported = await this._uploadMissingBlobs(baseHref, sent.state.covers, sent.state.articles, { timeoutMs, fetchImpl });

    const url = new URL('v1/sync', baseHref);
    const body = JSON.stringify(S.canonical({ state: sent.state, bases: S.rawBases(sent.bases) }));
    const res = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`Server returned ${res.status}: ${text.slice(0, 300)}`);
    const raw = JSON.parse(text);
    const caps = new Set(Array.isArray(raw.capabilities) ? raw.capabilities : []);
    const serverSupportsCovers = caps.has('covers') || (raw.state && Object.prototype.hasOwnProperty.call(raw.state, 'covers'));
    const serverSupportsYoutube = caps.has('youtube');
    const serverSupportsPosted = caps.has('posted');
    const response = { state: M.decodeState(raw.state), conflicts: raw.conflicts | 0 };
    if (!serverSupportsCovers) response.state.covers = structuredClone(sent.state.covers);
    let baseOverrides = null;
    if (!serverSupportsPosted || !serverSupportsYoutube) {
      // Older servers decode only the fields they know and drop newer ones; keep ours locally
      // and keep each article's base at the server's raw fingerprint so upgrading the server
      // later fast-forwards them cleanly without conflicts.
      const sentByID = new Map(sent.state.articles.map((a) => [a.id, a]));
      for (const r of response.state.articles) {
        const s = sentByID.get(r.id);
        if (!s) continue;
        const restorePosted = !serverSupportsPosted && s.posted && !r.posted;
        const restoreYoutube = !serverSupportsYoutube && s.youtube && !r.youtube;
        if (restorePosted || restoreYoutube) {
          (baseOverrides ||= {})[r.id] = S.fingerprint(r);
          if (restorePosted) r.posted = structuredClone(s.posted);
          if (restoreYoutube) r.youtube = structuredClone(s.youtube);
        }
      }
      if (!serverSupportsYoutube && serverSupportsCovers) {
        const liveIDs = new Set(response.state.articles.map((a) => a.id));
        for (const [id, scov] of Object.entries(sent.state.covers || {})) {
          if (scov?.youtube && liveIDs.has(id) && !response.state.covers[id]?.youtube) {
            response.state.covers[id] = { ...(response.state.covers[id] || {}), youtube: structuredClone(scov.youtube) };
          }
        }
      }
    }
    const out = this.applySync(sent, response, baseOverrides);

    let blobsDownloaded = 0;
    if (blobsSupported && serverSupportsCovers) {
      // Backfill any blobs the server says it still lacks (e.g. after server blobs/ reset).
      if (Array.isArray(raw.missingBlobs) && raw.missingBlobs.length) {
        const local = this._localBlobMap(this.state.covers, this.state.articles);
        for (const h of raw.missingBlobs) {
          this._confirmedBlobs.delete(h);
          const p = local.get(h);
          if (p) await this._uploadBlob(baseHref, h, p, { timeoutMs, fetchImpl }).catch(() => {});
        }
      }
      blobsDownloaded = await this._downloadMissingBlobs(baseHref, this.state.covers, this.state.articles, { timeoutMs, fetchImpl });
    }
    return { ...out, blobsDownloaded };
  }
}

module.exports = { Workspace, ReadOnlyError, validServerURL };
