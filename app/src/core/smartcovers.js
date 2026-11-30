'use strict';
// Smart covers: once a piece has a title and a few sentences, the user's own Codex CLI (signed in with
// their ChatGPT account) generates three 5:2 cover images for it in the background, using Codex's
// built-in image generation. Three runs go in parallel, one per art direction, and each image appears
// in the app as soon as it's ready.
//
// What leaves the Mac: only the title and the opening (~180 words) of the piece, sent by the Codex CLI,
// and only while "Smart covers" is on. Codex saves each image under ~/.codex/generated_images; the app
// moves it into its own covers/suggested/ folder. Settings stay local in covers.json; chosen covers and
// completed suggestions sync across Macs via state.json + /v1/blobs/<sha256>.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { writeAtomic } = require('./store');
const { wordCount, fromUnixMs, toUnixMs, stableStringify } = require('./model');
const { plainText, sniffImage } = require('../shared/doc.mjs');

const MAX_COVER_BYTES = 20 << 20;

const MIN_WORDS = 60;          // "a title and some words"
const REGEN_WORDS = 200;       // suggest again once the piece has grown this much
const EXCERPT_WORDS = 180;
const MAX_AUTO_RUNS = 4;       // per piece; "Suggest again" is always allowed
const TIMEOUT_MS = 4 * 60 * 1000;

const SEARCH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.npm-global/bin'), '/usr/bin'];

const DIRECTIONS = [
  { name: 'Bold', style: 'Bold geometric: flat shapes and color fields, Swiss-poster feel.' },
  { name: 'Atmosphere', style: 'Atmospheric scene: soft light, depth and haze, cinematic calm.' },
  { name: 'Object', style: 'Symbolic object close-up: tactile, hand-crafted materials, soft studio lighting.' },
];

const YOUTUBE_DIRECTIONS = [
  { name: 'Hook', style: 'High-contrast hero shot: one unmistakable central subject in dramatic studio or rim lighting, clean background separation, bold color contrast that pops at small YouTube feed sizes.' },
  { name: 'Story', style: 'Cinematic curiosity frame: an intriguing scene or visual contrast that tells a story at a glance, strong rule-of-thirds composition, rich depth and atmosphere.' },
  { name: 'Graphic', style: 'Bold creator graphic: striking minimalist composition with vivid color blocking and an iconic visual metaphor, crisp poster-level punch.' },
];

const directionsFor = (mode) => (mode === 'youtube' ? YOUTUBE_DIRECTIONS : DIRECTIONS);

function articleContent(article, mode = 'x') {
  if (mode === 'youtube' && article.youtube) return { title: article.youtube.title, body: article.youtube.body };
  return { title: article.title, body: article.body };
}

function findCodex() {
  if (process.env.WD_CODEX_BIN) return process.env.WD_CODEX_BIN;
  for (const dir of [...(process.env.PATH || '').split(':'), ...SEARCH_DIRS]) {
    const p = path.join(dir, 'codex');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function excerptOf(body, n = EXCERPT_WORDS) {
  const words = plainText(body).trim().split(/\s+/);
  return words.slice(0, n).join(' ') + (words.length > n ? ' …' : '');
}

function promptFor({ title, excerpt, direction, mode = 'x' }) {
  if (mode === 'youtube') {
    return `Use your built-in image_gen tool to create ONE YouTube video thumbnail concept, then reply with only the absolute path of the generated file. Generate exactly one image; don't read files or run other commands.

Format: widescreen 16:9 YouTube thumbnail (1920x1080 or 1536x864 if you can choose the size; otherwise an exact 16:9 landscape image, with the key focal point comfortably inside the 16:9 frame).
No watermarks, no YouTube UI chrome, no cluttered or tiny text (prefer purely visual storytelling; at most 2–3 bold, crisp words only if they clearly elevate the concept).
Style: scroll-stopping YouTube thumbnail concept. ${direction.style} High contrast, instantly readable silhouette and focal point at small feed sizes, vivid intentional color grading.
Subject: a compelling visual hook for what this YouTube video is about.

Video title: ${title}
Video script / notes:
${excerpt}
`;
  }
  return `Use your built-in image_gen tool to create ONE cover image for a blog article, then reply with only the absolute path of the generated file. Generate exactly one image; don't read files or run other commands.

Format: a very wide banner, exactly 5:2 (2000x800 pixels if you can choose the size; otherwise the widest landscape size, with everything important inside the middle 60% of the height so it can be cropped to 5:2).
Absolutely no text, letters, numbers, logos, signatures or watermarks anywhere in the image.
Style: minimalist but eye-catching editorial cover art. ${direction.style} One clear focal point, generous negative space, a confident limited palette, poster-grade craft.
Subject: a visual metaphor for what the article is about (not its literal words).

Article title: ${title}
Opening of the article:
${excerpt}
`;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HASH_RE = /^[0-9a-f]{64}$/;
const REL_COVER_RE = /^suggested\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\.png$/;

const isValidHash = (s) => typeof s === 'string' && HASH_RE.test(s);
const isPNGBytes = (buf) => Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function sha256File(file) {
  try {
    const buf = fs.readFileSync(file);
    return isPNGBytes(buf) ? sha256Bytes(buf) : null;
  } catch { return null; }
}

function safeCoverRelPath(articleId, file, hash) {
  if (typeof file === 'string' && REL_COVER_RE.test(file) && !file.includes('..')) return file;
  const safeId = String(articleId || 'cover').replace(/[^A-Za-z0-9_-]/g, '');
  return `suggested/${safeId}/${String(hash || 'cover').slice(0, 16)}.png`;
}

function isPNG(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(8);
    fs.readSync(fd, b, 0, 8, 0);
    fs.closeSync(fd);
    return b.equals(PNG_MAGIC);
  } catch { return false; }
}

function isWritableDir(dir) {
  if (!dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch { return false; }
}

/**
 * Returns an existing, writable temp directory.
 * Guards against a stale/deleted TMPDIR inherited from an ephemeral parent shell.
 */
function resolveTempDir() {
  const current = os.tmpdir();
  if (isWritableDir(current)) return current;
  if (process.platform === 'darwin') {
    try {
      const darwinTmp = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (isWritableDir(darwinTmp)) return path.resolve(darwinTmp);
    } catch {}
  }
  for (const dir of ['/tmp', '/var/tmp']) {
    if (isWritableDir(dir)) return dir;
  }
  return current;
}

function childEnvWithTemp(baseEnv, tmpDir) {
  const env = { ...baseEnv };
  if (tmpDir !== os.tmpdir() || (env.TMPDIR && !isWritableDir(env.TMPDIR))) env.TMPDIR = tmpDir;
  if (env.TMP && !isWritableDir(env.TMP)) env.TMP = tmpDir;
  if (env.TEMP && !isWritableDir(env.TEMP)) env.TEMP = tmpDir;
  return env;
}

/**
 * One Codex run that generates one image. Resolves to the absolute path Codex saved it at (checked to
 * be a fresh PNG inside Codex's generated_images folder), or rejects with a readable error.
 * Image generation needs a writable sandbox, so Codex works in an empty temporary folder.
 */
function runCodexImage({ bin, title, excerpt, direction, mode = 'x', model, effort, timeoutMs = TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tmpDir = resolveTempDir();
    const work = fs.mkdtempSync(path.join(tmpDir, 'wd-covers-'));
    const out = path.join(work, 'answer.txt');
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'workspace-write', '-C', work, '-o', out];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    args.push('-');
    const env = childEnvWithTemp({ ...process.env, PATH: [...SEARCH_DIRS, process.env.PATH || ''].join(':') }, tmpDir);
    const child = spawn(bin, args, { cwd: work, env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const cleanup = () => { clearTimeout(timer); fs.rmSync(work, { recursive: true, force: true }); };
    child.on('error', (e) => { cleanup(); reject(new Error(`Couldn't start Codex (${e.message})`)); });
    child.on('close', (code, signal) => {
      let answer = '';
      try { answer = fs.readFileSync(out, 'utf8').trim(); } catch {}
      cleanup();
      if (signal) return reject(new Error('Codex took too long'));
      const errLine = (stderr.match(/ERROR:? (.*)/) || [])[1];
      if (code !== 0) return reject(new Error(errLine || `Codex exited with ${code}`));
      const file = (answer.match(/\/[^\s"'`]+\.png/i) || [])[0];
      if (!file) return reject(new Error(/no[_ ]tool|not available|unavailable/i.test(answer) ? 'Codex has no image tool here' : 'Codex didn’t return an image'));
      const root = path.join(codexHome(), 'generated_images') + path.sep;
      const real = path.resolve(file);
      let st;
      try { st = fs.statSync(real); } catch { return reject(new Error('Codex’s image file is missing')); }
      if (!real.startsWith(root) || !isPNG(real) || st.mtimeMs < started - 5000) return reject(new Error('Codex returned an unexpected file'));
      resolve(real);
    });
    child.stdin.end(promptFor({ title, excerpt, direction, mode }));
  });
}

// ---- Local store + policy ----------------------------------------------------------------------

class SmartCovers {
  constructor(root, { onChange = () => {}, debounceMs = 6000, run = runCodexImage } = {}) {
    this.file = path.join(root, 'covers.json');
    this.coversDir = path.join(root, 'covers');
    this.dir = path.join(this.coversDir, 'suggested');
    this.onChange = onChange;
    this.debounceMs = debounceMs;
    this.run = run;
    this.timers = new Map();
    this.running = null;
    this.data = { settings: { smart: true, model: 'gpt-6-luna', effort: 'low' }, articles: {} };
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data.settings = { ...this.data.settings, ...(d.settings || {}) };
      this.data.articles = d.articles || {};
    } catch {}
    let backfilled = false;
    const cleanSlot = (slot) => {
      if (!slot) return;
      if (slot.suggestions?.status === 'running') slot.suggestions.status = 'stale';
      // early builds stored SVG designs; images replaced them
      if (slot.suggestions?.covers?.some((c) => !c.file)) slot.suggestions = { ...slot.suggestions, status: 'stale', covers: [] };
      if (slot.selected && slot.selected.kind !== 'gen' && !slot.selected.file) delete slot.selected;
      // backfill sha256 hashes for existing local PNG covers so they can sync
      if (slot.selected?.kind === 'image' && !isValidHash(slot.selected.hash)) {
        const h = this.hashOfRel(slot.selected.file);
        if (h) { slot.selected.hash = h; backfilled = true; }
      }
      for (const c of slot.suggestions?.covers || []) {
        if (c.kind === 'image' && !isValidHash(c.hash)) {
          const h = this.hashOfRel(c.file);
          if (h) { c.hash = h; backfilled = true; }
        }
      }
    };
    for (const a of Object.values(this.data.articles)) {
      cleanSlot(a);
      cleanSlot(a.youtube);
    }
    if (backfilled) this.save();
    this.bin = findCodex();
  }

  save() { writeAtomic(this.file, JSON.stringify(this.data, null, 2)); }
  entry(id) { return (this.data.articles[id] ||= {}); }
  slot(id, mode = 'x', create = false) {
    const e = create ? this.entry(id) : this.data.articles[id];
    if (!e) return null;
    if (mode !== 'youtube') return e;
    return create ? (e.youtube ||= {}) : (e.youtube || null);
  }
  isRunning(id, mode) { return !!(this.running && this.running.id === id && (!mode || this.running.mode === mode)); }

  hashOfRel(rel) {
    try { return sha256File(this.imagePath(rel)); } catch { return null; }
  }

  snapshot() {
    return { settings: this.data.settings, available: !!this.bin, articles: this.data.articles, running: this.running };
  }

  /** Absolute path of a stored cover image (relative to covers/), refusing anything outside it. */
  imagePath(rel) {
    const base = this.coversDir + path.sep;
    const p = path.resolve(base, String(rel));
    if (!p.startsWith(base) || !/\.png$/i.test(p)) throw new Error('Not a cover image');
    return p;
  }

  setSettings(s) {
    this.data.settings = { ...this.data.settings, ...s };
    this.save();
    this.onChange(null);
  }

  select(id, choice, mode = 'x') {
    const s = this.slot(id, mode, true);
    const at = Date.now();
    s.selectedAt = at;
    if (choice) {
      const next = { ...choice, at };
      if (next.kind === 'image' && !isValidHash(next.hash) && next.file) {
        const h = this.hashOfRel(next.file);
        if (h) next.hash = h;
      }
      s.selected = next;
    } else delete s.selected;
    this.save();
    this.onChange(id, null, mode);
  }

  /**
   * Imports an image file into covers/suggested/<id>/ as a PNG suitable for use as a cover/thumbnail.
   * Accepts PNG directly; on macOS, converts JPEG/GIF/WebP to PNG via `sips`.
   */
  importCoverFile(id, filePath, { name = 'Custom cover', mode = 'x' } = {}) {
    const resolved = path.resolve(String(filePath));
    let buf;
    try { buf = fs.readFileSync(resolved); } catch (e) { throw new Error(`Could not read cover image "${filePath}": ${e.message}`); }
    if (buf.length > MAX_COVER_BYTES) throw new Error(`Cover image is too large (max ${MAX_COVER_BYTES >> 20} MB)`);
    let pngBuf = buf;
    if (!isPNGBytes(buf)) {
      const kind = sniffImage(buf);
      if (!kind) throw new Error(`File "${filePath}" is not a PNG, JPEG, GIF, or WebP image`);
      const tmpDir = resolveTempDir();
      const tmp = path.join(tmpDir, `wd-cover-conv-${process.pid}-${Date.now()}.png`);
      try {
        execFileSync('sips', ['-s', 'format', 'png', resolved, '--out', tmp], {
          stdio: 'ignore',
          env: childEnvWithTemp(process.env, tmpDir),
        });
        pngBuf = fs.readFileSync(tmp);
      } catch {
        throw new Error('Cover images must be PNG (automatic conversion from other formats requires macOS sips)');
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      if (!isPNGBytes(pngBuf)) throw new Error('Converted cover image is not a valid PNG');
      if (pngBuf.length > MAX_COVER_BYTES) throw new Error(`Converted cover PNG is too large (max ${MAX_COVER_BYTES >> 20} MB)`);
    }
    const hash = sha256Bytes(pngBuf);
    const safeId = String(id).toUpperCase().replace(/[^A-Za-z0-9_-]/g, '');
    const prefix = mode === 'youtube' ? 'yt-' : '';
    const rel = `suggested/${safeId}/${prefix}cover-${hash.slice(0, 12)}.png`;
    const dest = this.imagePath(rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) writeAtomic(dest, pngBuf);
    return { kind: 'image', file: rel, hash, name: String(name || 'Custom cover').trim() || 'Custom cover' };
  }

  /** Clean CoverChoice for state.json / sync (omits UI-only `at`, ensures safe path & hash). */
  toSyncedChoice(id, choice) {
    if (!choice) return null;
    if (choice.kind === 'gen') {
      const out = { kind: 'gen', style: choice.style, variant: choice.variant, seed: choice.seed };
      if (typeof choice.name === 'string') out.name = choice.name;
      return out;
    }
    if (choice.kind === 'image') {
      const hash = isValidHash(choice.hash) ? choice.hash : this.hashOfRel(choice.file);
      if (!isValidHash(hash)) return null;
      const out = { kind: 'image', file: safeCoverRelPath(id, choice.file, hash), hash };
      if (typeof choice.name === 'string') out.name = choice.name;
      if (typeof choice.idea === 'string') out.idea = choice.idea;
      return out;
    }
    return null;
  }

  exportSyncedSuggestions(id, mode = 'x') {
    const s = this.slot(id, mode)?.suggestions;
    if (!s || s.status !== 'ready' || !s.covers?.length) return null;
    const covers = s.covers.map((c) => this.toSyncedChoice(id, c)).filter(Boolean);
    if (!covers.length) return null;
    return {
      at: fromUnixMs(s.at || Date.now()),
      basis: { title: String(s.basis?.title || ''), words: Number(s.basis?.words) | 0 },
      covers,
      autoRuns: Number.isInteger(s.autoRuns) ? s.autoRuns : 0,
    };
  }

  /** Export legacy local covers.json entries in AppState.covers shape for one-time migration. */
  exportLegacyCovers() {
    const out = {};
    const exportSlot = (id, src, mode) => {
      const cov = {};
      if (src.selected) {
        const sel = this.toSyncedChoice(id, src.selected);
        if (sel) {
          cov.selected = sel;
          cov.selectedAt = fromUnixMs(src.selectedAt || src.selected.at || Date.now());
        }
      } else if (typeof src.selectedAt === 'number') {
        cov.selectedAt = fromUnixMs(src.selectedAt);
      }
      const sug = this.exportSyncedSuggestions(id, mode);
      if (sug) cov.suggestions = sug;
      return cov;
    };
    for (const [id, e] of Object.entries(this.data.articles)) {
      const cov = exportSlot(id, e, 'x');
      if (e.youtube) {
        const yt = exportSlot(id, e.youtube, 'youtube');
        if (yt.selected !== undefined || yt.selectedAt !== undefined || yt.suggestions !== undefined) cov.youtube = yt;
      }
      if (cov.selected !== undefined || cov.selectedAt !== undefined || cov.suggestions !== undefined || cov.youtube !== undefined) {
        out[id.toUpperCase()] = cov;
      }
    }
    return out;
  }

  /** Folds synced cover state from state.json into local covers.json and cleans up stale files. */
  applySyncedCovers(syncedCovers, liveArticleIds = null) {
    const before = stableStringify(this.data.articles);
    const coversMap = syncedCovers || {};
    const applySlot = (id, mode, dst, src) => {
      if (!src) return;
      if (src.selectedAt !== undefined) {
        const at = Math.round(toUnixMs(src.selectedAt));
        dst.selectedAt = at;
        if (src.selected) {
          const sel = { ...src.selected, at };
          if (sel.kind === 'image') sel.file = safeCoverRelPath(id, sel.file, sel.hash);
          dst.selected = sel;
        } else {
          delete dst.selected;
        }
      }
      if (src.suggestions && dst.suggestions?.status !== 'running' && !this.isRunning(id, mode)) {
        const sugCovers = (src.suggestions.covers || []).map((c) => (
          c.kind === 'image' ? { ...c, file: safeCoverRelPath(id, c.file, c.hash) } : { ...c }
        ));
        dst.suggestions = {
          status: 'ready',
          at: Math.round(toUnixMs(src.suggestions.at)),
          pending: 0,
          covers: sugCovers,
          basis: { title: src.suggestions.basis?.title || '', words: src.suggestions.basis?.words || 0 },
          autoRuns: src.suggestions.autoRuns || 0,
        };
      }
    };
    for (const [id, cov] of Object.entries(coversMap)) {
      const e = this.entry(id);
      applySlot(id, 'x', e, cov);
      if (cov.youtube) applySlot(id, 'youtube', (e.youtube ||= {}), cov.youtube);
      if (!this.isRunning(id) && e.suggestions?.status !== 'running' && e.youtube?.suggestions?.status !== 'running') {
        this.pruneUnusedFiles(id);
      }
    }
    if (liveArticleIds) {
      for (const id of Object.keys(this.data.articles)) {
        if (!coversMap[id] && !liveArticleIds.has(id) && !this.isRunning(id)) {
          delete this.data.articles[id];
          fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
        }
      }
    }
    const changed = stableStringify(this.data.articles) !== before;
    if (changed) this.save();
    return changed;
  }

  pruneUnusedFiles(id) {
    const e = this.data.articles[id];
    const dir = path.join(this.dir, id);
    if (!e || !fs.existsSync(dir)) return;
    const keep = new Set();
    for (const s of [e, e.youtube]) {
      if (!s) continue;
      if (s.selected?.file) keep.add(path.basename(s.selected.file));
      for (const c of s.suggestions?.covers || []) if (c.file) keep.add(path.basename(c.file));
    }
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/\.png$/i.test(name) && !keep.has(name)) fs.rmSync(path.join(dir, name), { force: true });
      }
    } catch {}
  }

  forget(id) {
    if (!this.data.articles[id]) return;
    delete this.data.articles[id];
    this.save();
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
  }

  /** Should this article get (new) suggestions now for the given mode? */
  wants(article, mode = 'x') {
    if (!this.data.settings.smart || !this.bin) return false;
    const { title, body } = articleContent(article, mode);
    const words = wordCount(body);
    if (!title.trim() || words < MIN_WORDS) return false;
    const s = this.slot(article.id, mode)?.suggestions;
    if (!s || s.status === 'stale') return true;
    if (s.status === 'running') return false;
    if ((s.autoRuns || 0) >= MAX_AUTO_RUNS) return false;
    if (s.status === 'error') return Date.now() - (s.at || 0) > 10 * 60 * 1000; // retry after a while
    return s.basis.title.trim() !== title.trim() || words - s.basis.words >= REGEN_WORDS;
  }

  /** Call after any edit: waits until the writer pauses, then suggests covers if it's time. */
  consider(article, getArticle, mode = 'x') {
    if (!this.wants(article, mode)) return;
    const key = `${article.id}:${mode}`;
    clearTimeout(this.timers.get(key));
    const schedule = (delay) => {
      this.timers.set(key, setTimeout(() => {
        this.timers.delete(key);
        const a = getArticle(article.id);
        if (!a || !this.wants(a, mode)) return;
        if (this.running) { schedule(Math.max(1000, this.debounceMs)); return; }
        this.generate(a, { auto: true, mode });
      }, delay));
    };
    schedule(this.debounceMs);
  }

  async generate(article, { auto = false, mode = 'x' } = {}) {
    if (!this.bin) throw new Error('Codex isn’t installed (looked for the codex command)');
    if (this.running) return false; // one piece/mode at a time
    const id = article.id;
    const { title: rawTitle, body: rawBody } = articleContent(article, mode);
    const dirs = directionsFor(mode);
    const s = this.slot(id, mode, true);
    const prev = s.suggestions;
    const at = Date.now();
    s.suggestions = {
      status: 'running', at, pending: dirs.length, covers: [],
      basis: { title: rawTitle, words: wordCount(rawBody) },
      autoRuns: (prev?.autoRuns || 0) + (auto ? 1 : 0),
    };
    this.running = { id, mode };
    this.save();
    this.onChange(id, 'running', mode);
    const dir = path.join(this.dir, id);
    fs.mkdirSync(dir, { recursive: true });
    const title = rawTitle.trim(), excerpt = excerptOf(rawBody);
    const prefix = mode === 'youtube' ? 'yt-' : '';
    const errors = [];
    await Promise.all(dirs.map(async (direction, i) => {
      try {
        const src = await this.run({ bin: this.bin, title, excerpt, direction, mode, model: this.data.settings.model, effort: this.data.settings.effort });
        const name = `${prefix}${at}-${i + 1}.png`;
        const dest = path.join(dir, name);
        try { fs.renameSync(src, dest); } catch { fs.copyFileSync(src, dest); fs.rmSync(src, { force: true }); }
        try { fs.rmdirSync(path.dirname(src)); } catch {} // Codex's per-run folder, if now empty
        const hash = sha256File(dest);
        const item = { kind: 'image', file: `suggested/${id}/${name}`, name: direction.name, idea: direction.style };
        if (hash) item.hash = hash;
        s.suggestions.covers.push(item);
        s.suggestions.covers.sort((x, y) => dirs.findIndex((d) => d.name === x.name) - dirs.findIndex((d) => d.name === y.name));
      } catch (err) {
        errors.push(err.message);
      } finally {
        s.suggestions.pending--;
        if (s.suggestions.pending > 0) { this.save(); this.onChange(id, 'progress', mode); }
      }
    }));
    s.suggestions.status = s.suggestions.covers.length ? 'ready' : 'error';
    if (errors.length) s.suggestions.error = errors[0];
    s.suggestions.at = Date.now();
    // drop the previous round's images from this slot, except any chosen cover/thumbnail
    const e = this.entry(id);
    const keep = new Set([e.selected?.file, e.youtube?.selected?.file].filter(Boolean));
    for (const c of prev?.covers || []) if (c.file && !keep.has(c.file)) fs.rmSync(path.join(this.coversDir, c.file), { force: true });
    this.running = null;
    this.save();
    this.onChange(id, s.suggestions.status, mode);
    return true;
  }
}

module.exports = {
  SmartCovers, runCodexImage, findCodex, excerptOf, promptFor, resolveTempDir,
  DIRECTIONS, YOUTUBE_DIRECTIONS, MIN_WORDS, REGEN_WORDS, EXCERPT_WORDS,
  sha256File, sha256Bytes, isPNGBytes, isValidHash, safeCoverRelPath,
};
