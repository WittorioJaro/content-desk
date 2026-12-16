// Catalog schema, built-in enrichment for existing templates, and deterministic metadata extraction for both
// HTML/GSAP (`*.html`) and Skia canvas (`*.mjs`) motion graphics scenes in `editor/scenes/` or custom libraries.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

export const MOTION_CATEGORIES = Object.freeze([
  'metric',
  'comparison',
  'process',
  'system',
  'emphasis',
  'overlay',
  'ui',
]);

export const VALID_KINDS = Object.freeze(['graphic', 'title', 'lower-third']);

/**
 * Rich catalog metadata for existing built-in templates that predate embedded `cd-meta` / `export const catalog`.
 * Explicit metadata embedded inside a template file always overrides these fallback fields.
 */
export const BUILTIN_CATALOG = Object.freeze({
  number: {
    kind: 'graphic',
    category: 'metric',
    family: 'hero-number',
    motion: 'count-up',
    faceSafe: false,
    tags: ['number', 'stat', 'metric', 'cost', 'price', 'money', 'euro', 'dollar', 'count', 'counter', 'bar'],
    intents: [
      'big hero number counting up',
      'monthly cost or price reveal with optional comparison bar',
      'single headline metric or count',
    ],
    propsSchema: {
      value: { type: 'number', description: 'target hero number' },
      prefix: { type: 'string', description: 'optional currency or sign prefix' },
      unit: { type: 'string', description: 'optional unit in Fira Mono (e.g. €/mo)' },
      decimals: { type: 'number', description: 'decimal places (default 0)' },
      from: { type: 'number', description: 'starting count value (default 0)' },
      compare: { type: 'number', description: 'optional 0..1 ratio to draw comparison bar' },
      invert: { type: 'boolean', description: 'invert bar heights when higher is better' },
    },
  },
  callout: {
    kind: 'graphic',
    category: 'metric',
    family: 'side-callout',
    motion: 'count-rise',
    faceSafe: true,
    tags: ['callout', 'number', 'stat', 'over', 'side', 'floating', 'views', 'metric', 'emphasis'],
    intents: [
      'big number or 1-2 words popping beside the speaker over A-roll',
      'quick stat callout without leaving the talking head',
    ],
    propsSchema: {
      value: { type: 'number', description: 'optional hero number to count up' },
      prefix: { type: 'string', description: 'optional prefix' },
      unit: { type: 'string', description: 'optional unit' },
      text: { type: 'string', description: 'optional 1-2 words instead of value' },
      side: { type: 'string', description: 'auto | left | right' },
      decimals: { type: 'number', description: 'decimal places' },
    },
  },
  'before-after': {
    kind: 'graphic',
    category: 'comparison',
    family: 'chaos-wipe',
    motion: 'sweep-wipe',
    faceSafe: false,
    tags: ['before', 'after', 'wipe', 'mess', 'clean', 'simplify', 'refactor', 'transformation', 'comparison'],
    intents: [
      'tangled chaos wiped into a clean organized system',
      'before versus after visual transformation without labels',
    ],
    propsSchema: {
      hub: { type: 'string', description: 'center hub icon (default server)' },
      spokes: { type: 'array', description: 'satellite icon names' },
      wipeAt: { type: 'number', description: 'seconds when wipe crosses frame (default 1.8)' },
    },
  },
  list: {
    kind: 'graphic',
    category: 'process',
    family: 'vertical-cards',
    motion: 'stagger-cards',
    faceSafe: false,
    tags: ['list', 'steps', 'tips', 'items', 'sequence', 'cards', 'checklist', 'vertical', 'numbered'],
    intents: [
      'vertical numbered sequence of steps or tips with dimming focus',
      '3 to 5 items arriving on spoken beats with recap',
    ],
    propsSchema: {
      items: { type: 'array', description: '2-5 items [{ label, icon? }]' },
      beats: { type: 'array', description: 'optional seconds per item' },
      recap: { type: 'boolean', description: 're-light all items at the end (default true)' },
    },
  },
  system: {
    kind: 'graphic',
    category: 'system',
    family: 'hub-spoke',
    motion: 'node-pop',
    faceSafe: false,
    tags: ['system', 'hub', 'network', 'architecture', 'nodes', 'devices', 'services', 'connect', 'ecosystem'],
    intents: [
      'central hub connecting to surrounding devices or services',
      'how parts of a system connect with live data pulses',
    ],
    propsSchema: {
      hub: { type: 'string', description: 'center icon name (default server)' },
      satellites: { type: 'array', description: '2-8 surrounding icon names' },
      label: { type: 'string', description: 'optional 1-3 word hub label' },
      beats: { type: 'array', description: 'optional seconds when each satellite pops' },
    },
  },
  chapter: {
    kind: 'graphic',
    category: 'emphasis',
    family: 'chapter-card',
    motion: 'index-rise',
    faceSafe: false,
    tags: ['chapter', 'section', 'divider', 'part', 'transition', 'numbered', 'headline', 'topic'],
    intents: [
      'section or chapter divider card with 01 index and headline',
      'transitioning to a new part of a long-form video',
    ],
    propsSchema: {
      index: { type: 'number', description: 'chapter number (e.g. 1, 2, 3)' },
      text: { type: 'string', description: 'short headline with one *accent* word' },
      icon: { type: 'string', description: 'optional icon instead of index number' },
    },
  },
  'kinetic-title': {
    kind: 'title',
    category: 'emphasis',
    family: 'kinetic-headline',
    motion: 'blur-words',
    faceSafe: false,
    tags: ['title', 'headline', 'kinetic', 'words', 'quote', 'thesis', 'hook', 'punchline', 'emphasis'],
    intents: [
      'single key line arriving word by word out of blur',
      'punchy thesis or memorable quote full-frame',
    ],
    propsSchema: {
      text: { type: 'string', description: 'key line <= 6 words with one *accent* word' },
      size: { type: 'number', description: 'font size px (default 104)' },
    },
  },
  marker: {
    kind: 'title',
    category: 'emphasis',
    family: 'marker-highlight',
    motion: 'bar-sweep',
    faceSafe: false,
    tags: ['marker', 'highlight', 'accent', 'emphasis', 'headline', 'point', 'key-word', 'underline'],
    intents: [
      'key line where an orange marker sweeps behind the emphasized word on beat',
      'highlighting the decisive word in a claim',
    ],
    propsSchema: {
      text: { type: 'string', description: 'line with *marked* word(s)' },
      markAt: { type: 'number', description: 'seconds when marker sweeps (default 0.9)' },
      size: { type: 'number', description: 'font size px (default 96)' },
    },
  },
  'word-roll': {
    kind: 'title',
    category: 'emphasis',
    family: 'slot-headline',
    motion: 'slot-roll',
    faceSafe: false,
    tags: ['roll', 'slot', 'reveal', 'surprise', 'timeline', 'number', 'options', 'punchline', 'twist'],
    intents: [
      'rolling through decoy options before landing on the real answer',
      'reveal with comedic or surprising twist on time or price',
    ],
    propsSchema: {
      text: { type: 'string', description: 'line ending in *final value*' },
      options: { type: 'array', description: 'decoy values that roll past first' },
      landAt: { type: 'number', description: 'seconds when final value lands (default 1.3)' },
      size: { type: 'number', description: 'font size px (default 104)' },
    },
  },
  title: {
    kind: 'title',
    category: 'emphasis',
    family: 'over-title',
    motion: 'text-rise',
    faceSafe: true,
    tags: ['title', 'over', 'headline', 'key-line', 'caption', 'statement', 'speaker'],
    intents: [
      'clean single-line title rising over the A-roll without leaving the speaker',
      'key phrase layered over talking head footage',
    ],
    propsSchema: {
      text: { type: 'string', description: 'short line <= 6 words with one *accent* word' },
      align: { type: 'string', description: 'left | center | right' },
      y: { type: 'number', description: 'vertical position 0..1 (default 0.8)' },
      size: { type: 'number', description: 'font size px (default 72)' },
    },
  },
  text: {
    kind: 'title',
    category: 'emphasis',
    family: 'over-text',
    motion: 'text-rise',
    faceSafe: true,
    tags: ['text', 'custom', 'words', 'over', 'label', 'freeform', 'pill'],
    intents: [
      'freeform 1-2 line text overlay in house typography',
      'draggable label or short note over footage',
    ],
    propsSchema: {
      text: { type: 'string', description: 'short text (supports \\n and *accent*)' },
      backdrop: { type: 'string', description: 'shadow | pill | none' },
      size: { type: 'number', description: 'font size px (default 88)' },
    },
  },
  'lower-third': {
    kind: 'lower-third',
    category: 'overlay',
    family: 'pill-lower-third',
    motion: 'pill-clip',
    faceSafe: true,
    tags: ['lower-third', 'name', 'tool', 'speaker', 'person', 'product', 'pill', 'glass', 'over'],
    intents: [
      'glass pill lower third with orange dot for naming a tool, person, or place',
      'introducing speaker or mentioning a product over A-roll',
    ],
    propsSchema: {
      text: { type: 'string', description: '1-3 word name or tool' },
      mono: { type: 'boolean', description: 'use Fira Mono font' },
      icon: { type: 'string', description: 'optional brand icon name' },
      side: { type: 'string', description: 'left | right' },
    },
  },
  'mask-reveal': {
    kind: 'lower-third',
    category: 'overlay',
    family: 'sweep-lower-third',
    motion: 'sweep-wipe',
    faceSafe: true,
    tags: ['lower-third', 'mask', 'reveal', 'wipe', 'name', 'tool', 'product', 'brand', 'over'],
    intents: [
      'orange bar sweeping left to right to reveal a tool or name cleanly over A-roll',
      'minimal borderless lower third alternative to glass pill',
    ],
    propsSchema: {
      text: { type: 'string', description: '1-3 word name, tool or place' },
    },
  },
  screen: {
    kind: 'graphic',
    category: 'ui',
    family: 'screen-frame',
    motion: 'push-highlight',
    faceSafe: false,
    tags: ['screen', 'screenshot', 'ui', 'app', 'website', 'interface', 'mockup', 'highlight', 'demo'],
    intents: [
      'displaying a real screenshot in a framed slow push-in with orange region highlight',
      'calling attention to a specific area of an app or webpage',
    ],
    propsSchema: {
      image: { type: 'string', description: 'absolute or relative path to screenshot image' },
      highlight: { type: 'object', description: '{ x, y, w, h, at } normalized 0..1 highlight box' },
      tilt: { type: 'number', description: 'optional subtle tilt in degrees (-4..4)' },
    },
  },
  image: {
    kind: 'graphic',
    category: 'ui',
    family: 'image-card',
    motion: 'card-rise',
    faceSafe: false,
    tags: ['image', 'logo', 'photo', 'card', 'asset', 'picture', 'over'],
    intents: [
      'floating a logo, product photo, or screenshot card over the A-roll',
      'placing a user-supplied image asset cleanly on frame',
    ],
    propsSchema: {
      image: { type: 'string', description: 'absolute or relative path to image file' },
      width: { type: 'number', description: 'logical px width (default 520)' },
      frame: { type: 'string', description: 'card | none' },
      radius: { type: 'number', description: 'corner radius px (default 18)' },
    },
  },
});

/** Extracts a balanced JS literal expression following `export const <name> =` without executing scene code. */
function extractExportLiteral(src, name) {
  const re = new RegExp(`export\\s+const\\s+${name}\\s*=\\s*([\\[{])`);
  const m = re.exec(src);
  if (!m) return undefined;
  const open = m[1];
  const close = open === '{' ? '}' : ']';
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let quote = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        const raw = src.slice(start, i + 1);
        try {
          return vm.runInNewContext(`(${raw})`, Object.create(null), { timeout: 50 });
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function cleanList(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
}

function cleanStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))];
}

export function resolveKind(rec) {
  if (rec?.kind && VALID_KINDS.includes(rec.kind)) return rec.kind;
  if (rec?.category === 'overlay' || rec?.id === 'lower-third' || rec?.id === 'mask-reveal') return 'lower-third';
  if (rec?.category === 'emphasis' && rec?.id !== 'chapter') return 'title';
  return 'graphic';
}

function inferCategory(id, meta, description) {
  const hay = `${id} ${meta.label || ''} ${description || ''} ${(meta.tags || []).join(' ')}`.toLowerCase();
  if (/\b(lower-third|badge|mask-reveal|tag|pill)\b/.test(hay) && meta.layer === 'over') return 'overlay';
  if (/\b(before|after|compare|split|versus|vs|delta|bar)\b/.test(hay)) return 'comparison';
  if (/\b(funnel|gauge|chart|curve|number|metric|stat|callout|percent|cost)\b/.test(hay)) return 'metric';
  if (/\b(pipeline|workflow|list|steps|sequence|process)\b/.test(hay)) return 'process';
  if (/\b(system|tree|hub|network|transfer|status|uptime|node)\b/.test(hay)) return 'system';
  if (/\b(screen|prompt|terminal|cli|image|ui|mockup)\b/.test(hay)) return 'ui';
  return 'emphasis';
}

/**
 * Parses a single template file (`*.html` or `*.mjs`) into a normalized, searchable catalog entry.
 */
export function parseTemplateFile(filePath, { source = 'builtin', rootDir } = {}) {
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase();
  if (ext !== '.html' && ext !== '.mjs') return null;
  const base = path.basename(abs, ext);
  const src = fs.readFileSync(abs, 'utf8');
  const st = fs.statSync(abs);
  const hash = crypto.createHash('sha1').update(src).digest('hex').slice(0, 16);

  let description = '';
  let fileMeta = {};
  let defaults = {};
  let fields = null;
  let fileCatalog = {};

  if (ext === '.html') {
    const commentMatch = src.match(/<!--([\s\S]*?)-->/);
    if (commentMatch) {
      description = commentMatch[1]
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ');
    }
    const metaMatch = src.match(/<script\s+type="application\/json"\s+id="cd-meta">([\s\S]*?)<\/script>/);
    if (metaMatch) {
      try { fileMeta = JSON.parse(metaMatch[1]); } catch {}
    }
    defaults = (fileMeta.defaults && typeof fileMeta.defaults === 'object') ? fileMeta.defaults : {};
  } else {
    const commentLines = [];
    for (const line of src.split('\n')) {
      if (line.startsWith('//')) commentLines.push(line.replace(/^\/\/\s?/, '').trim());
      else if (commentLines.length) break;
    }
    description = commentLines.filter(Boolean).join(' ');
    fileMeta = extractExportLiteral(src, 'meta') || {};
    defaults = extractExportLiteral(src, 'defaults') || {};
    fields = extractExportLiteral(src, 'fields') || null;
    fileCatalog = extractExportLiteral(src, 'catalog') || {};
  }

  const builtin = BUILTIN_CATALOG[base] || {};
  const merged = { ...builtin, ...fileMeta, ...fileCatalog };
  const layer = merged.layer === 'over' ? 'over' : 'full';
  const duration = Number(merged.duration) > 0.2 ? Number(merged.duration) : 4.5;
  const category = MOTION_CATEGORIES.includes(merged.category)
    ? merged.category
    : inferCategory(base, { ...merged, layer }, description);

  const family = String(merged.family || `${category}-${base}`).trim().toLowerCase();
  const motion = String(merged.motion || (ext === '.html' ? 'gsap-custom' : 'canvas-custom')).trim().toLowerCase();
  const label = String(merged.label || base.replace(/-/g, ' ')).trim();
  const tags = cleanList([
    ...(builtin.tags || []),
    ...(fileMeta.tags || []),
    ...(fileCatalog.tags || []),
    category,
    layer,
    ext === '.html' ? 'html' : 'canvas',
  ]);
  const intents = cleanStrings([
    ...(fileCatalog.intents || fileMeta.intents || builtin.intents || []),
  ]);
  const propsSchema = (merged.propsSchema && typeof merged.propsSchema === 'object')
    ? merged.propsSchema
    : (builtin.propsSchema || {});
  const faceSafe = merged.faceSafe != null ? Boolean(merged.faceSafe) : layer === 'over';

  const record = {
    id: base,
    label,
    format: ext === '.html' ? 'html' : 'mjs',
    engine: ext === '.html' ? 'gsap' : 'canvas',
    layer,
    kind: resolveKind({ id: base, kind: merged.kind, category }),
    category,
    family,
    motion,
    duration,
    minDur: Number.isFinite(Number(merged.minDur)) ? Number(merged.minDur) : null,
    faceSafe,
    description,
    tags,
    intents,
    defaults: defaults && typeof defaults === 'object' ? defaults : {},
    propsSchema,
    fields: Array.isArray(fields) ? fields : null,
    source,
    path: abs,
    relPath: rootDir ? path.relative(rootDir, abs) : path.basename(abs),
    hash,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
  };

  return record;
}

/** Validates a normalized catalog record. Returns `{ valid, errors }`. */
export function validateTemplateRecord(rec) {
  const errors = [];
  if (!rec || typeof rec !== 'object') return { valid: false, errors: ['template record must be an object'] };
  if (!rec.id || !/^[a-z0-9][a-z0-9_-]*$/i.test(rec.id)) errors.push(`invalid template id: ${JSON.stringify(rec.id)}`);
  if (rec.format !== 'html' && rec.format !== 'mjs') errors.push(`unsupported format: ${rec.format}`);
  if (rec.layer !== 'full' && rec.layer !== 'over') errors.push(`invalid layer: ${rec.layer}`);
  if (!VALID_KINDS.includes(rec.kind)) errors.push(`invalid kind: ${rec.kind}`);
  if (!MOTION_CATEGORIES.includes(rec.category)) errors.push(`invalid category: ${rec.category}`);
  if (!rec.family) errors.push('missing family');
  if (!rec.motion) errors.push('missing motion signature');
  if (!(Number(rec.duration) > 0.2 && Number(rec.duration) < 120)) errors.push(`duration out of range: ${rec.duration}`);
  if (!rec.path || !fs.existsSync(rec.path)) errors.push(`template file missing: ${rec.path}`);
  return { valid: errors.length === 0, errors };
}
