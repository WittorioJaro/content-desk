// Indexed, searchable motion graphics library for Content Desk (`cdedit`).
//
// Responsibilities:
// - Index built-in templates (`editor/scenes/`) + optional custom library folders into `<data>/editor/motion/index.json`
// - Search templates by natural-language beat/intent, category, layer, kind, format, tags, or face-safety
// - Deterministically pick templates & plan full multi-beat sequences while avoiding repetition (exact template,
//   visual family, motion signature, category streaks, timeline proximity, and cross-project history)
// - Materialize any chosen template straight into a project's `Edit/graphics/<id>/` folder ready for `renderScene()`
// - Audit an existing timeline (`edit.json`) for repetition and suggest concrete replacements
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataRoot, EDITOR_ROOT, loadSettings } from './config.mjs';
import { readJSON, writeJSON, UserError } from './util.mjs';
import { withLock } from './shared-state.mjs';
import { MOTION_CATEGORIES, BUILTIN_CATALOG, parseTemplateFile, validateTemplateRecord, resolveKind } from './motion-catalog.mjs';
import { DEFAULT_VARIETY_POLICY, MotionVarietyTracker, auditMotionVariety, stableHash, stableUnit } from './motion-variety.mjs';

export {
  MOTION_CATEGORIES,
  BUILTIN_CATALOG,
  parseTemplateFile,
  validateTemplateRecord,
  resolveKind,
  DEFAULT_VARIETY_POLICY,
  MotionVarietyTracker,
  auditMotionVariety,
  stableHash,
  stableUnit,
};

export const MOTION_INDEX_VERSION = 1;
const IGNORED_FILES = new Set(['html-starter.html']);

/** Directory for persisted motion index & cross-project usage history. */
export function motionDir(customDataDir) {
  return path.join(customDataDir ? path.resolve(customDataDir) : dataRoot(), 'editor', 'motion');
}

export const indexFile = (customDataDir) => path.join(motionDir(customDataDir), 'index.json');
export const usageFile = (customDataDir) => path.join(motionDir(customDataDir), 'usage.json');

/** Resolves ordered template directories: built-in `editor/scenes/` first, then configured/extra dirs. */
export function resolveLibraryDirs({ dirs = [], includeBuiltins = true, dataDir } = {}) {
  const out = [];
  const seen = new Set();
  const add = (d, source) => {
    if (!d) return;
    const abs = path.resolve(String(d));
    if (seen.has(abs) || !fs.existsSync(abs)) return;
    seen.add(abs);
    out.push({ dir: abs, source });
  };
  if (includeBuiltins) add(path.join(EDITOR_ROOT, 'scenes'), 'builtin');
  if (includeBuiltins) add(path.join(motionDir(dataDir), 'saved'), 'custom');
  const cfgDirs = [].concat(loadSettings().motionLibrary || []);
  for (const d of cfgDirs) add(d, 'custom');
  for (const d of [].concat(dirs || [])) add(d, 'custom');
  return out;
}

function listSceneFiles(dirEntries) {
  const files = [];
  for (const { dir, source } of dirEntries) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith('.') || IGNORED_FILES.has(e.name)) continue;
      if (!e.name.endsWith('.html') && !e.name.endsWith('.mjs')) continue;
      const abs = path.join(dir, e.name);
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      files.push({ abs, dir, source, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    }
  }
  return files;
}

function fingerprintFiles(files) {
  const h = crypto.createHash('sha1');
  h.update(`v${MOTION_INDEX_VERSION}\n`);
  for (const f of files) h.update(`${f.source}|${f.abs}|${f.size}|${f.mtimeMs}\n`);
  return h.digest('hex').slice(0, 16);
}

// ---- Indexing --------------------------------------------------------------------------------------------

/**
 * Scans template directories, builds a validated, deterministically sorted index, and optionally saves it.
 */
export function buildMotionIndex({ dirs = [], includeBuiltins = true, dataDir, save = true } = {}) {
  const dirEntries = resolveLibraryDirs({ dirs, includeBuiltins, dataDir });
  const files = listSceneFiles(dirEntries);
  const fingerprint = fingerprintFiles(files);

  const byId = new Map();
  const errors = [];
  for (const f of files) {
    const rec = parseTemplateFile(f.abs, { source: f.source, rootDir: f.dir });
    if (!rec) continue;
    const v = validateTemplateRecord(rec);
    if (!v.valid) {
      errors.push({ file: f.abs, errors: v.errors });
      continue;
    }
    // Later directories (custom libraries) intentionally override built-ins of the same id.
    byId.set(rec.id, rec);
  }

  const sortedIds = [...byId.keys()].sort((a, b) => a.localeCompare(b));
  const templates = {};
  const categoryCounts = {};
  for (const id of sortedIds) {
    const rec = byId.get(id);
    templates[id] = rec;
    categoryCounts[rec.category] = (categoryCounts[rec.category] || 0) + 1;
  }

  const index = {
    version: MOTION_INDEX_VERSION,
    builtAt: new Date().toISOString(),
    fingerprint,
    dirs: dirEntries.map((d) => d.dir),
    count: sortedIds.length,
    categories: categoryCounts,
    templates,
    ...(errors.length ? { errors } : {}),
  };

  if (save) writeJSON(indexFile(dataDir), index);
  return index;
}

/**
 * Loads the cached motion index if fresh for the current files on disk; automatically rebuilds when stale or missing.
 */
export function loadMotionIndex({ dirs = [], includeBuiltins = true, dataDir, refresh = false, save = true } = {}) {
  const dirEntries = resolveLibraryDirs({ dirs, includeBuiltins, dataDir });
  const files = listSceneFiles(dirEntries);
  const fp = fingerprintFiles(files);
  if (!refresh) {
    const cached = readJSON(indexFile(dataDir), null);
    if (cached && cached.version === MOTION_INDEX_VERSION && cached.fingerprint === fp && cached.templates) {
      return cached;
    }
  }
  return buildMotionIndex({ dirs, includeBuiltins, dataDir, save });
}

/** Lists indexed templates with optional filters, sorted deterministically by id. */
export function listMotionTemplates({ index, category, layer, kind, format, source, faceSafe, dirs, includeBuiltins, dataDir } = {}) {
  const ix = index || loadMotionIndex({ dirs, includeBuiltins, dataDir });
  return Object.values(ix.templates)
    .filter((t) => {
      if (category && t.category !== category) return false;
      if (layer && t.layer !== layer) return false;
      if (kind && t.kind !== kind) return false;
      if (format && t.format !== format) return false;
      if (source && t.source !== source) return false;
      if (faceSafe != null && Boolean(t.faceSafe) !== Boolean(faceSafe)) return false;
      return true;
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Looks up a single template by id, returning null if not found. */
export function getMotionTemplate(id, opts = {}) {
  if (!id) return null;
  const ix = opts.index || loadMotionIndex(opts);
  return ix.templates[String(id)] || null;
}

// ---- Cross-project usage history -------------------------------------------------------------------------

export function loadMotionUsage({ dataDir } = {}) {
  return readJSON(usageFile(dataDir), { version: 1, lastProject: null, templates: {} });
}

/** Records that a template was used in a project so future projects rotate deterministically across the library. */
export function recordMotionUsage(templateId, { project = 'unknown', graphicId = null, at = new Date().toISOString(), dataDir } = {}) {
  if (!templateId) return null;
  return withLock(usageFile(dataDir), () => {
    const usage = loadMotionUsage({ dataDir });
    const cur = usage.templates[templateId] || { uses: 0, projects: [], lastProject: null, lastUsedAt: null };
    const projName = String(project || 'unknown');
    const projects = [...new Set([...(cur.projects || []), projName])];
    usage.templates[templateId] = {
      uses: (cur.uses || 0) + 1,
      projects,
      lastProject: projName,
      lastGraphicId: graphicId || cur.lastGraphicId || null,
      lastUsedAt: at,
    };
    usage.lastProject = projName;
    writeJSON(usageFile(dataDir), usage);
    return usage.templates[templateId];
  });
}

export function resetMotionUsage({ dataDir } = {}) {
  const empty = { version: 1, lastProject: null, templates: {} };
  writeJSON(usageFile(dataDir), empty);
  return empty;
}

// ---- Search ----------------------------------------------------------------------------------------------

const STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'in', 'on', 'at', 'by', 'is', 'it', 'be', 'as', 'or', 'and', 'with',
  'this', 'that', 'from', 'into', 'our', 'your', 'my', 'we', 'you', 'they', 'how', 'show', 'showing', 'make',
]);

const CONCEPT_SYNONYMS = Object.freeze({
  cost: ['price', 'money', 'euro', 'dollar', 'number', 'metric', 'savings', 'delta', 'compare'],
  price: ['cost', 'money', 'number', 'metric', 'delta'],
  money: ['cost', 'price', 'roi', 'savings', 'number', 'metric'],
  save: ['savings', 'hours', 'delta', 'reduction', 'speedup', 'bar', 'gauge'],
  saved: ['savings', 'hours', 'delta', 'reduction', 'bar', 'curve'],
  savings: ['cost', 'hours', 'delta', 'reduction', 'comparison', 'bar'],
  percent: ['percentage', 'ratio', 'gauge', 'ring', 'score', 'accuracy', 'metric'],
  percentage: ['percent', 'ratio', 'gauge', 'ring', 'metric'],
  rate: ['percent', 'gauge', 'ring', 'funnel', 'conversion', 'curve'],
  conversion: ['funnel', 'drop', 'leads', 'stages', 'pipeline'],
  leads: ['funnel', 'conversion', 'sales', 'pipeline'],
  growth: ['curve', 'trend', 'chart', 'line', 'trajectory', 'over-time'],
  trend: ['growth', 'curve', 'chart', 'line', 'trajectory'],
  chart: ['growth', 'curve', 'bar', 'bars', 'gauge', 'metric'],
  compare: ['comparison', 'bars', 'versus', 'vs', 'before', 'after', 'delta', 'split'],
  comparison: ['compare', 'bars', 'before', 'after', 'delta', 'split'],
  versus: ['comparison', 'before', 'after', 'delta', 'split', 'bars', 'contrast'],
  vs: ['comparison', 'before', 'after', 'delta', 'split', 'bars', 'contrast'],
  faster: ['speedup', 'delta', 'split', 'bars', 'comparison', 'reduction'],
  speedup: ['faster', 'delta', 'split', 'bars', 'reduction'],
  drop: ['reduction', 'delta', 'funnel', 'split', 'cost'],
  workflow: ['pipeline', 'steps', 'process', 'stages', 'list', 'automation'],
  pipeline: ['workflow', 'steps', 'process', 'stages', 'flow', 'funnel'],
  steps: ['pipeline', 'list', 'process', 'sequence', 'stages', 'tips'],
  tips: ['list', 'steps', 'sequence', 'cards'],
  checklist: ['list', 'steps', 'items'],
  architecture: ['system', 'hub', 'tree', 'delegation', 'network', 'nodes'],
  agents: ['delegation', 'tree', 'orchestrator', 'parallel', 'prompt', 'system'],
  agent: ['delegation', 'tree', 'prompt', 'terminal', 'automation'],
  parallel: ['delegation', 'tree', 'branches', 'orchestrator'],
  sync: ['transfer', 'backup', 'files', 'data', 'nodes', 'system'],
  backup: ['transfer', 'sync', 'files', 'server', 'offsite'],
  deploy: ['transfer', 'ship', 'pipeline', 'terminal', 'server'],
  uptime: ['status', 'online', 'always', 'reliable', 'monitor', 'server'],
  reliable: ['uptime', 'status', 'always', 'monitor', 'online'],
  cli: ['prompt', 'terminal', 'command', 'code', 'ui'],
  command: ['prompt', 'terminal', 'cli', 'code'],
  prompt: ['terminal', 'cli', 'command', 'ai', 'card'],
  screenshot: ['screen', 'ui', 'app', 'website', 'mockup', 'highlight'],
  demo: ['screen', 'ui', 'prompt', 'terminal'],
  logo: ['image', 'brand', 'asset', 'card'],
  headline: ['title', 'kinetic', 'marker', 'contrast', 'emphasis', 'chapter'],
  quote: ['kinetic', 'title', 'marker', 'contrast', 'emphasis'],
  punchline: ['word-roll', 'contrast', 'marker', 'kinetic', 'emphasis'],
  hook: ['kinetic', 'word-roll', 'contrast', 'marker', 'title'],
  reframe: ['contrast', 'strike', 'myth', 'marker', 'emphasis'],
  myth: ['contrast', 'strike', 'reframe', 'before'],
  section: ['chapter', 'divider', 'part', 'transition'],
  speaker: ['lower-third', 'mask-reveal', 'name', 'callout', 'over'],
  name: ['lower-third', 'mask-reveal', 'badge', 'overlay'],
  tool: ['lower-third', 'mask-reveal', 'badge', 'screen', 'overlay'],
  badge: ['callout', 'tag', 'corner', 'chip', 'overlay', 'lower-third'],
  stat: ['number', 'callout', 'gauge', 'curve', 'metric', 'delta'],
});

function tokenize(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^\p{L}\p{N}-]+/gu, ' ')
    .split(/\s+/)
    .flatMap((tok) => (tok.includes('-') ? [tok, ...tok.split('-')] : [tok]))
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

function tokenMatch(hayTokens, qTok) {
  return hayTokens.some((h) => h === qTok || (qTok.length > 3 && (h.startsWith(qTok) || qTok.startsWith(h))));
}

function buildSearchCorpus(tpl) {
  return {
    idTokens: tokenize(tpl.id),
    labelTokens: tokenize(tpl.label),
    categoryTokens: tokenize(`${tpl.category} ${tpl.family} ${tpl.motion} ${tpl.kind}`),
    tagTokens: (tpl.tags || []).flatMap(tokenize),
    intentTokens: (tpl.intents || []).flatMap(tokenize),
    descTokens: tokenize(tpl.description),
    propTokens: Object.keys(tpl.propsSchema || tpl.defaults || {}).flatMap(tokenize),
  };
}

function scoreLexical(tpl, query, extraTags = []) {
  const rawTokens = [...new Set([...tokenize(query), ...extraTags.flatMap(tokenize)])];
  if (!rawTokens.length) return { relevance: 1, matchedTerms: [], matchReasons: [] };

  const corpus = buildSearchCorpus(tpl);
  let score = 0;
  const matched = new Set();
  const reasons = new Set();

  const qNorm = String(query || '').trim().toLowerCase();
  if (qNorm && qNorm === tpl.id) {
    score += 20;
    matched.add(tpl.id);
    reasons.add('exact id match');
  }

  for (const w of rawTokens) {
    let hit = false;
    if (tokenMatch(corpus.idTokens, w)) { score += 5.5; hit = true; reasons.add(`id:${w}`); }
    if (tokenMatch(corpus.tagTokens, w)) { score += 4.0; hit = true; reasons.add(`tag:${w}`); }
    if (tokenMatch(corpus.intentTokens, w)) { score += 3.5; hit = true; reasons.add(`intent:${w}`); }
    if (tokenMatch(corpus.categoryTokens, w)) { score += 3.0; hit = true; reasons.add(`category:${w}`); }
    if (tokenMatch(corpus.labelTokens, w)) { score += 2.5; hit = true; reasons.add(`label:${w}`); }
    if (tokenMatch(corpus.descTokens, w)) { score += 1.5; hit = true; reasons.add(`desc:${w}`); }
    if (tokenMatch(corpus.propTokens, w)) { score += 1.0; hit = true; reasons.add(`prop:${w}`); }
    if (hit) matched.add(w);
  }

  // Domain concept synonym expansion (weighted lower than direct hits, capped per synonym)
  const synCandidates = new Set();
  for (const w of rawTokens) {
    for (const s of CONCEPT_SYNONYMS[w] || []) {
      if (!rawTokens.includes(s)) synCandidates.add(s);
    }
  }
  let synScore = 0;
  for (const s of synCandidates) {
    if (tokenMatch(corpus.tagTokens, s) || tokenMatch(corpus.categoryTokens, s)) {
      synScore += 1.6;
      reasons.add(`related:${s}`);
    } else if (tokenMatch(corpus.intentTokens, s) || tokenMatch(corpus.descTokens, s)) {
      synScore += 0.9;
      reasons.add(`related:${s}`);
    }
  }
  score += Math.min(6, synScore);

  // Bonus when multiple distinct query terms hit (prefers tighter semantic fit over single-word coincidence)
  if (matched.size >= 2) score += matched.size * 1.25;

  return {
    relevance: Math.round(score * 1000) / 1000,
    matchedTerms: [...matched],
    matchReasons: [...reasons].slice(0, 6),
  };
}

/**
 * Searches the indexed motion graphics library with multi-field + synonym scoring and optional variety ranking.
 */
export function searchMotionLibrary(query = '', opts = {}) {
  const ix = opts.index || loadMotionIndex({ dirs: opts.dirs, includeBuiltins: opts.includeBuiltins, dataDir: opts.dataDir });
  const exclude = new Set([].concat(opts.excludeIds || []).filter(Boolean));
  const requiredTags = (opts.tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  const limit = Number.isFinite(Number(opts.limit)) ? Number(opts.limit) : 10;

  let candidates = Object.values(ix.templates).filter((t) => {
    if (exclude.has(t.id)) return false;
    if (opts.layer && t.layer !== opts.layer) return false;
    if (opts.category && t.category !== opts.category) return false;
    if (opts.kind && t.kind !== opts.kind) return false;
    if (opts.format && t.format !== opts.format) return false;
    if (opts.source && t.source !== opts.source) return false;
    if (opts.faceSafe != null && Boolean(t.faceSafe) !== Boolean(opts.faceSafe)) return false;
    if (opts.maxDuration != null && t.duration > Number(opts.maxDuration)) return false;
    if (requiredTags.length && !requiredTags.every((rt) => (t.tags || []).includes(rt))) return false;
    return true;
  });

  const qText = [query, opts.intent].filter(Boolean).join(' ').trim();
  const hasQuery = qText.length > 0;

  let tracker = opts.tracker || null;
  if (!tracker && (opts.recent || opts.edit || opts.history || opts.avoidRepetition)) {
    const existing = [
      ...(opts.edit ? extractEditMotionPlacements(opts.edit, { projectDir: opts.projectDir, index: ix }) : []),
      ...(opts.recent || []),
    ];
    tracker = new MotionVarietyTracker({
      seed: opts.seed || opts.edit?.title || 'search',
      policy: opts.policy,
      existing,
      history: opts.history || null,
      templatesById: new Map(Object.entries(ix.templates)),
    });
  }

  const scored = [];
  for (const tpl of candidates) {
    const lex = scoreLexical(tpl, qText);
    if (hasQuery && lex.relevance <= 0 && !opts.includeZeroMatches) continue;
    let total = lex.relevance;
    let penalty = 0;
    let blocked = false;
    let varietyReasons = [];
    let tieBreaker = 0;
    if (tracker) {
      const ev = tracker.evaluate(tpl, {
        relevance: lex.relevance,
        slotIndex: opts.slotIndex ?? tracker.placements.length,
        at: opts.at ?? null,
        preferred: opts.preferred === tpl.id,
      });
      total = ev.total;
      penalty = ev.penalty;
      blocked = ev.blocked;
      varietyReasons = ev.reasons;
      tieBreaker = ev.tieBreaker;
    } else if (opts.seed) {
      tieBreaker = stableUnit(`${opts.seed}|${opts.slotIndex ?? 0}|${tpl.id}`) * 0.05;
      total = Math.round((lex.relevance + tieBreaker) * 10000) / 10000;
    }
    scored.push({
      id: tpl.id,
      template: tpl,
      score: total,
      relevance: lex.relevance,
      penalty,
      blocked,
      tieBreaker,
      matchedTerms: lex.matchedTerms,
      matchReasons: lex.matchReasons,
      varietyReasons,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.relevance - a.relevance || a.id.localeCompare(b.id));
  return scored.slice(0, Math.max(0, limit));
}

// ---- Deterministic picking & multi-beat planning ---------------------------------------------------------

/**
 * Deterministically picks the best template for a single beat while avoiding repetition against prior placements
 * and cross-project usage history.
 */
export function pickMotionTemplate(request, opts = {}) {
  const req = typeof request === 'string' ? { query: request } : { ...(request || {}) };
  const ix = opts.index || loadMotionIndex({ dirs: opts.dirs, includeBuiltins: opts.includeBuiltins, dataDir: opts.dataDir });
  const templatesById = new Map(Object.entries(ix.templates));

  const history = opts.history !== undefined
    ? opts.history
    : (opts.useHistory ? loadMotionUsage({ dataDir: opts.dataDir }) : null);

  let tracker = opts.tracker || null;
  if (!tracker) {
    const existing = [
      ...(opts.edit ? extractEditMotionPlacements(opts.edit, { projectDir: opts.projectDir, index: ix }) : []),
      ...(opts.recent || []),
    ];
    tracker = new MotionVarietyTracker({
      seed: opts.seed || opts.edit?.title || req.seed || 'default',
      policy: opts.policy,
      existing,
      history,
      templatesById,
    });
  }

  const slotIndex = opts.slotIndex ?? tracker.placements.length;
  const searchOpts = {
    index: ix,
    tracker,
    slotIndex,
    at: req.at ?? opts.at ?? null,
    intent: req.intent,
    category: req.category,
    layer: req.layer,
    kind: req.kind,
    format: req.format,
    faceSafe: req.faceSafe,
    tags: req.tags,
    maxDuration: req.maxDuration,
    excludeIds: req.excludeIds,
    preferred: req.preferred,
    limit: 50,
  };

  const warnings = [];
  let ranked = searchMotionLibrary(req.query || '', searchOpts);

  if (!ranked.length) {
    if (opts.strict) {
      throw new UserError(`no motion template matches request: ${JSON.stringify(req)}`);
    }
    // Relax query first (keeping category & layer constraints), then relax category if still empty.
    ranked = searchMotionLibrary('', { ...searchOpts, intent: undefined, includeZeroMatches: true });
    if (!ranked.length && req.category) {
      ranked = searchMotionLibrary('', { ...searchOpts, category: undefined, intent: undefined, includeZeroMatches: true });
    }
    if (!ranked.length) {
      throw new UserError(`no motion templates available for filters: ${JSON.stringify({ layer: req.layer, format: req.format })}`);
    }
    warnings.push(`no exact lexical match for "${req.query || req.intent || ''}"; fell back deterministically by category/layer`);
  }

  // Prefer non-blocked (non-adjacent-repeat) candidates whenever a reasonable alternative exists.
  const nonBlocked = ranked.filter((r) => !r.blocked);
  const chosen = nonBlocked.length ? nonBlocked[0] : ranked[0];
  if (chosen.blocked) {
    warnings.push(`only eligible template "${chosen.id}" repeats the previous graphic`);
  }

  if (opts.commit !== false && opts.tracker) {
    opts.tracker.record(chosen.template, { id: req.id || null, at: req.at ?? null });
  }

  const mergedProps = {
    ...(chosen.template.defaults || {}),
    ...(req.props && typeof req.props === 'object' ? req.props : {}),
  };

  return {
    id: chosen.id,
    template: chosen.template,
    score: chosen.score,
    relevance: chosen.relevance,
    penalty: chosen.penalty,
    reasons: [...chosen.matchReasons, ...chosen.varietyReasons],
    warnings,
    alternatives: ranked.filter((r) => r.id !== chosen.id).slice(0, 3).map((r) => ({
      id: r.id,
      score: r.score,
      relevance: r.relevance,
      penalty: r.penalty,
      category: r.template.category,
      family: r.template.family,
      motion: r.template.motion,
    })),
    props: mergedProps,
  };
}

/**
 * Deterministically assigns templates across a full sequence of planned beats, guaranteeing anti-repetition
 * across adjacent slots, sliding windows, visual families, motion signatures, and optional cross-project history.
 */
export function planMotionSequence(beats, opts = {}) {
  const list = Array.isArray(beats) ? beats : [];
  const ix = opts.index || loadMotionIndex({ dirs: opts.dirs, includeBuiltins: opts.includeBuiltins, dataDir: opts.dataDir });
  const templatesById = new Map(Object.entries(ix.templates));

  const existing = [
    ...(opts.edit ? extractEditMotionPlacements(opts.edit, { projectDir: opts.projectDir, index: ix }) : []),
    ...(opts.recent || []),
  ];
  const history = opts.history !== undefined
    ? opts.history
    : (opts.useHistory === false ? null : loadMotionUsage({ dataDir: opts.dataDir }));

  const seed = String(
    opts.seed
      || opts.edit?.title
      || `plan-${stableHash(JSON.stringify(list.map((b) => [b.id, b.query, b.category, b.layer, b.at])))}`,
  );

  const tracker = new MotionVarietyTracker({
    seed,
    policy: opts.policy,
    existing,
    history,
    templatesById,
  });

  const assignments = [];
  const warnings = [];
  for (let i = 0; i < list.length; i++) {
    const beat = typeof list[i] === 'string' ? { query: list[i] } : { ...(list[i] || {}) };
    const graphicId = beat.id || `g${i + 1}`;
    const pick = pickMotionTemplate(
      { ...beat, id: graphicId },
      { index: ix, tracker, commit: true, strict: opts.strict, slotIndex: existing.length + i },
    );
    if (pick.warnings.length) warnings.push(...pick.warnings.map((w) => `${graphicId}: ${w}`));
    assignments.push({
      graphicId,
      at: beat.at ?? null,
      query: beat.query || beat.intent || '',
      templateId: pick.id,
      template: pick.template,
      layer: beat.layer || pick.template.layer,
      kind: beat.kind || pick.template.kind,
      duration: beat.dur ?? beat.duration ?? pick.template.duration,
      label: beat.label || pick.template.label,
      props: pick.props,
      score: pick.score,
      relevance: pick.relevance,
      penalty: pick.penalty,
      reasons: pick.reasons,
      warnings: pick.warnings,
      alternatives: pick.alternatives,
    });
  }

  const allPlacements = [
    ...existing,
    ...assignments.map((a) => ({
      id: a.graphicId,
      template: a.templateId,
      family: a.template.family,
      motion: a.template.motion,
      category: a.template.category,
      layer: a.layer,
      at: a.at,
    })),
  ];
  const audit = auditMotionVariety(allPlacements, ix, { policy: opts.policy, seed });

  return {
    seed,
    assignments,
    warnings,
    audit,
    summary: {
      planned: assignments.length,
      uniqueTemplates: new Set(assignments.map((a) => a.templateId)).size,
      uniqueFamilies: new Set(assignments.map((a) => a.template.family)).size,
      uniqueMotions: new Set(assignments.map((a) => a.template.motion)).size,
      varietyScore: audit.score,
    },
  };
}

// ---- Timeline extraction & auditing ----------------------------------------------------------------------

/**
 * Extracts motion graphic placements from an `edit.json` timeline object (reading `graphics/<id>/scene.json`
 * when `projectDir` is provided and an overlay doesn't carry `template` directly).
 */
export function extractEditMotionPlacements(edit, { projectDir = null, index = null } = {}) {
  if (!edit || !Array.isArray(edit.overlays)) return [];
  const ix = index || null;
  const out = [];
  for (const o of edit.overlays) {
    if (!o || (!o.scene && !o.template && !['graphic', 'title', 'lower-third'].includes(o.kind))) continue;
    let templateId = o.template || null;
    if (!templateId && projectDir && o.id) {
      const sj = path.join(path.resolve(projectDir), 'Edit', 'graphics', o.id, 'scene.json');
      const cfg = readJSON(sj, null);
      if (cfg?.template) templateId = cfg.template;
    }
    if (!templateId) continue;
    const tpl = ix?.templates?.[templateId] || null;
    out.push({
      id: o.id,
      template: templateId,
      family: tpl?.family || null,
      motion: tpl?.motion || null,
      category: tpl?.category || null,
      layer: o.layer || tpl?.layer || null,
      at: Number.isFinite(Number(o.at?.t)) ? Number(o.at.t) : null,
    });
  }
  return out;
}

/** Convenience audit of an `edit.json` object against the indexed motion library. */
export function auditEditMotionVariety(edit, opts = {}) {
  const ix = opts.index || loadMotionIndex({ dirs: opts.dirs, includeBuiltins: opts.includeBuiltins, dataDir: opts.dataDir });
  const placements = extractEditMotionPlacements(edit, { projectDir: opts.projectDir, index: ix });
  return auditMotionVariety(placements, ix, { policy: opts.policy, seed: opts.seed || edit?.title || 'audit' });
}

// ---- Materialization into a project's Edit/graphics/<id>/ ------------------------------------------------

/**
 * Instantiates an indexed template (or pick/assignment result) into `<project>/Edit/graphics/<graphicId>/`,
 * writing `scene.html` or `scene.mjs` plus a `cdedit`-compatible `scene.json` ready for `renderScene()` / `cdedit graphic render`.
 */
export function materializeMotionGraphic(projectOrDir, graphicId, templateOrPick, opts = {}) {
  if (!graphicId || !/^[A-Za-z][\w-]{0,31}$/.test(String(graphicId))) {
    throw new UserError(`invalid graphic id "${graphicId}" (must match /^[A-Za-z][\\w-]{0,31}$/)`);
  }
  const ix = opts.index || loadMotionIndex({ dirs: opts.dirs, includeBuiltins: opts.includeBuiltins, dataDir: opts.dataDir });

  let template = null;
  let pickProps = {};
  let pickDur;
  let pickLayer;
  let pickLabel;

  if (typeof templateOrPick === 'string') {
    template = ix.templates[templateOrPick];
  } else if (templateOrPick && typeof templateOrPick === 'object') {
    if (templateOrPick.template && typeof templateOrPick.template === 'object') {
      template = templateOrPick.template;
      pickProps = templateOrPick.props || {};
      pickDur = templateOrPick.duration;
      pickLayer = templateOrPick.layer;
      pickLabel = templateOrPick.label;
    } else if (templateOrPick.templateId) {
      template = ix.templates[templateOrPick.templateId];
      pickProps = templateOrPick.props || {};
      pickDur = templateOrPick.duration;
      pickLayer = templateOrPick.layer;
      pickLabel = templateOrPick.label;
    } else if (templateOrPick.id && templateOrPick.path) {
      template = templateOrPick;
    } else if (templateOrPick.id) {
      template = ix.templates[templateOrPick.id];
      pickProps = templateOrPick.props || {};
    }
  }

  if (!template) {
    throw new UserError(`unknown motion template: ${JSON.stringify(typeof templateOrPick === 'string' ? templateOrPick : templateOrPick?.id || templateOrPick?.templateId)}`);
  }
  if (!fs.existsSync(template.path)) {
    throw new UserError(`template file not found on disk: ${template.path}`);
  }

  const graphicsRoot = typeof projectOrDir === 'string'
    ? path.join(path.resolve(projectOrDir), 'Edit', 'graphics')
    : projectOrDir?.graphics;
  if (!graphicsRoot) throw new UserError('materializeMotionGraphic requires a project directory or project paths object');

  const dir = path.join(graphicsRoot, graphicId);
  fs.mkdirSync(dir, { recursive: true });

  const isHtml = template.format === 'html';
  const entryName = isHtml ? 'scene.html' : 'scene.mjs';
  const otherName = isHtml ? 'scene.mjs' : 'scene.html';
  const entryFile = path.join(dir, entryName);

  fs.copyFileSync(template.path, entryFile);
  fs.rmSync(path.join(dir, otherName), { force: true });

  const duration = Number(opts.dur ?? opts.duration ?? pickDur ?? template.duration ?? 5);
  const layer = opts.layer ?? pickLayer ?? template.layer ?? 'full';
  const label = opts.label ?? pickLabel ?? template.label ?? graphicId;
  const props = {
    ...(template.defaults || {}),
    ...(pickProps || {}),
    ...(opts.props && typeof opts.props === 'object' ? opts.props : {}),
  };

  const cfg = {
    template: template.id,
    html: isHtml || undefined,
    kind: opts.kind || resolveKind(template),
    duration,
    layer,
    label,
    props,
    motionMeta: {
      category: template.category,
      family: template.family,
      motion: template.motion,
      hash: template.hash,
    },
  };

  const sceneJsonPath = path.join(dir, 'scene.json');
  writeJSON(sceneJsonPath, cfg);

  if (opts.recordUsage) {
    const projectName = opts.projectTitle
      || (typeof projectOrDir === 'string' ? path.basename(path.resolve(projectOrDir)) : projectOrDir?.title)
      || 'unknown';
    recordMotionUsage(template.id, { project: projectName, graphicId, dataDir: opts.dataDir });
  }

  return { id: graphicId, dir, entryFile, sceneJsonPath, cfg, template };
}
