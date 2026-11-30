'use strict';
// Agent-facing tools and resources for Writing Desk.
// Single source of truth used by:
//   - The running Electron app's local bridge (live UI updates + automatic sync)
//   - The standalone MCP server (stdio JSON-RPC 2.0)
//   - The `writing-desk` CLI

const fs = require('node:fs');
const path = require('node:path');
const M = require('./model');
const Doc = require('../shared/doc.mjs');
const { STYLES, seedFrom } = require('../shared/cover-seed.mjs');
const { DIRECTIONS, YOUTUBE_DIRECTIONS } = require('./smartcovers');

const SERVER_INSTRUCTIONS = `Writing Desk is a local macOS writing app for drafting X Articles (long-form posts with 5:2 covers) and YouTube videos (scripts/descriptions with 16:9 thumbnails), plus a separate Prompts/Ideas panel and daily word-count Momentum tracking.

Key concepts:
- **Pieces** are drafted posts. Each piece can hold an X article (title + body + 5:2 cover) and/or a YouTube video draft (youtube_title + youtube_body + 16:9 thumbnail). A piece is "open" until its active formats are marked posted, at which point it "settles".
- **Body format**: Plain text, one block per line:
  - \`# Heading\` for a heading
  - \`## Subheading\` for a subheading
  - \`---\` for a horizontal divider
  - \`![alt](wd-image:<sha256>.<ext>)\` for an embedded image (import images first with \`attach_image\`)
  - Blank lines separate paragraphs. Never wrap plain prose in bold/italic markdown if unnecessary; keep it clean and readable.
- **Covers**: Every piece can have a cover (X: 5:2, YouTube: 16:9). The fastest way to give a new draft a great-looking cover immediately is an offline drawn cover via \`cover: { style: "Horizon" }\` (styles: ${STYLES.join(', ')}, optional integer \`variant\`). You can also set a custom PNG/image via \`image_path\`, or ask Codex to paint 3 covers with \`generate_covers\`.
- **Ideas / Prompts**: Short 1-line prompts kept in the Prompts panel ("From the inbox"), separate from drafted pieces. Use \`add_ideas\` when the user wants to capture raw ideas for later, or \`create_piece\` (in parallel for multiple posts!) when the user wants actual drafts created.
- **Word count & streak**: Agent-written edits default to \`count_toward_goal: false\` so AI drafts don't inflate the user's personal daily writing streak unless explicitly requested.`;

// ---- Helpers -------------------------------------------------------------------------------------

const iso = (ref) => (typeof ref === 'number' && Number.isFinite(ref) ? new Date(M.toUnixMs(ref)).toISOString() : null);
const normId = (id) => {
  if (typeof id !== 'string' || !id.trim()) throw new Error('Missing required "id" (piece or idea UUID).');
  return id.trim().toUpperCase();
};
const normMode = (mode) => {
  if (mode === undefined || mode === null || mode === '') return 'x';
  if (mode === 'x' || mode === 'youtube') return mode;
  throw new Error(`Invalid mode "${mode}". Expected "x" or "youtube".`);
};

function draftOf(article, mode = 'x') {
  if (mode === 'youtube' && article.youtube) return { title: article.youtube.title, body: article.youtube.body };
  return { title: article.title, body: article.body };
}

function coverSlotFor(ctx, id, mode = 'x') {
  const smartSlot = ctx.smart.slot(id, mode);
  const stateCov = ctx.ws.state.covers?.[id];
  const stateSlot = mode === 'youtube' ? stateCov?.youtube : stateCov;
  const selected = smartSlot?.selected ?? stateSlot?.selected ?? null;
  const suggestions = smartSlot?.suggestions ?? (stateSlot?.suggestions
    ? { status: 'ready', ...stateSlot.suggestions, at: Math.round(M.toUnixMs(stateSlot.suggestions.at)) }
    : null);
  return { selected, suggestions };
}

function hasX(ctx, a) {
  return !!(a.title.trim() || Doc.plainText(a.body).trim() || coverSlotFor(ctx, a.id, 'x').selected) || !hasYT(ctx, a);
}
function hasYT(ctx, a) {
  return !!((a.youtube && (a.youtube.title.trim() || Doc.plainText(a.youtube.body).trim())) || coverSlotFor(ctx, a.id, 'youtube').selected);
}
function formatsOf(ctx, a) {
  return [hasX(ctx, a) && 'x', hasYT(ctx, a) && 'youtube'].filter(Boolean);
}
function isPosted(a, mode) {
  return a.posted?.[mode === 'youtube' ? 'youtube' : 'x'] !== undefined;
}
function shownFormats(ctx, a, kind = 'all') {
  if (kind === 'all') return formatsOf(ctx, a);
  if (kind === 'x') return hasX(ctx, a) ? ['x'] : [];
  return hasYT(ctx, a) ? ['youtube'] : [];
}
function isSettled(ctx, a, kind = 'all') {
  const fm = shownFormats(ctx, a, kind);
  return fm.length > 0 && fm.every((k) => isPosted(a, k));
}

function formatCoverChoice(c, coversDir) {
  if (!c) return null;
  if (c.kind === 'gen') {
    return {
      kind: 'drawn',
      style: STYLES[c.style] || c.name || String(c.style),
      style_index: c.style,
      variant: c.variant ?? 0,
      keywords: c.seed?.keywords || [],
    };
  }
  const out = {
    kind: 'image',
    name: c.name || null,
    file: c.file || null,
    hash: c.hash || null,
  };
  if (c.idea) out.idea = c.idea;
  if (c.file && coversDir) out.path = path.join(coversDir, c.file);
  return out;
}

function formatCoverSlot(ctx, id, mode = 'x') {
  const { selected, suggestions } = coverSlotFor(ctx, id, mode);
  const running = ctx.smart.isRunning(id, mode);
  const out = {
    selected: formatCoverChoice(selected, ctx.smart.coversDir),
  };
  if (suggestions || running) {
    out.suggestions = {
      status: running ? 'running' : (suggestions?.status || 'ready'),
      pending: suggestions?.pending || 0,
      error: suggestions?.error || null,
      covers: (suggestions?.covers || []).map((c, i) => ({ index: i, ...formatCoverChoice(c, ctx.smart.coversDir) })),
    };
  }
  return out;
}

function formatPieceSummary(ctx, a) {
  const formats = formatsOf(ctx, a);
  const xCover = coverSlotFor(ctx, a.id, 'x').selected;
  const ytCover = coverSlotFor(ctx, a.id, 'youtube').selected;
  const out = {
    id: a.id,
    title: a.title,
    snippet: Doc.plainText(a.body).trim().slice(0, 220),
    word_count: M.wordCount(a.body),
    formats,
    posted: {
      x: iso(a.posted?.x),
      youtube: iso(a.posted?.youtube),
    },
    settled: isSettled(ctx, a, 'all'),
    cover: formatCoverChoice(xCover, ctx.smart.coversDir),
    created: iso(a.created),
    updated: iso(a.updated),
  };
  if (a.youtube || ytCover) {
    out.youtube = {
      title: a.youtube?.title ?? '',
      snippet: Doc.plainText(a.youtube?.body ?? '').trim().slice(0, 220),
      word_count: M.wordCount(a.youtube?.body ?? ''),
      cover: formatCoverChoice(ytCover, ctx.smart.coversDir),
    };
  }
  return out;
}

function formatPieceDetail(ctx, a) {
  const out = {
    id: a.id,
    title: a.title,
    body: a.body,
    word_count: M.wordCount(a.body),
    formats: formatsOf(ctx, a),
    posted: {
      x: iso(a.posted?.x),
      youtube: iso(a.posted?.youtube),
    },
    settled: isSettled(ctx, a, 'all'),
    cover: formatCoverSlot(ctx, a.id, 'x'),
    images: Doc.bodyImages(a.body).map((img) => ({
      ...img,
      markdown: `![](${Doc.imageRef(img.hash, img.ext)})`,
      path: ctx.ws.imagePath(img.hash, img.ext),
    })),
    created: iso(a.created),
    updated: iso(a.updated),
  };
  const ytSlot = formatCoverSlot(ctx, a.id, 'youtube');
  if (a.youtube || ytSlot.selected || ytSlot.suggestions) {
    const ytBody = a.youtube?.body ?? '';
    out.youtube = {
      title: a.youtube?.title ?? '',
      body: ytBody,
      word_count: M.wordCount(ytBody),
      cover: ytSlot,
      images: Doc.bodyImages(ytBody).map((img) => ({
        ...img,
        markdown: `![](${Doc.imageRef(img.hash, img.ext)})`,
        path: ctx.ws.imagePath(img.hash, img.ext),
      })),
    };
  }
  return out;
}

function formatIdea(i) {
  return {
    id: i.id,
    text: i.text,
    source: i.source,
    done: i.done,
    added: iso(i.added),
    updated: iso(i.updated),
  };
}

function resolveStyleIndex(style) {
  if (typeof style === 'number' && Number.isInteger(style) && style >= 0 && style < STYLES.length) return style;
  if (typeof style === 'string') {
    const idx = STYLES.findIndex((s) => s.toLowerCase() === style.trim().toLowerCase());
    if (idx !== -1) return idx;
  }
  throw new Error(`Unknown drawn cover style "${style}". Valid styles are: ${STYLES.join(', ')}.`);
}

function appendText(existing, addition) {
  const add = String(addition ?? '');
  if (!add) return existing;
  if (!existing) return add;
  if (existing.endsWith('\n\n') || add.startsWith('\n')) return existing + add;
  if (existing.endsWith('\n')) return `${existing}\n${add}`;
  return `${existing}\n\n${add}`;
}

function applyCoverSpec(ctx, article, spec, mode = 'x') {
  if (!spec || typeof spec !== 'object') throw new Error('Cover specification must be an object.');
  const id = article.id;

  if (spec.clear === true) {
    ctx.smart.select(id, null, mode);
    ctx.ws.setCoverSelected(id, null, undefined, mode);
    ctx.onCoversChanged?.(id, null, mode);
    return formatCoverSlot(ctx, id, mode);
  }

  let choice = null;
  const hasStyle = spec.style !== undefined && spec.style !== null;
  const hasImage = typeof spec.image_path === 'string' && spec.image_path.trim().length > 0;
  const hasSugIdx = spec.suggestion_index !== undefined && spec.suggestion_index !== null;
  const hasSugName = typeof spec.suggestion_name === 'string' && spec.suggestion_name.trim().length > 0;
  const ways = [hasStyle, hasImage, hasSugIdx || hasSugName].filter(Boolean).length;
  if (ways === 0) {
    throw new Error(`Provide one of: "style" (${STYLES.join(', ')}), "image_path", "suggestion_index", "suggestion_name", or "clear": true.`);
  }
  if (ways > 1) {
    throw new Error('Provide only one cover source at a time ("style", "image_path", or a Codex suggestion).');
  }

  if (hasStyle) {
    const styleIdx = resolveStyleIndex(spec.style);
    const variant = spec.variant === undefined ? 0 : Math.max(0, Math.floor(Number(spec.variant)));
    if (!Number.isFinite(variant)) throw new Error('"variant" must be a non-negative integer.');
    const d = draftOf(article, mode);
    choice = {
      kind: 'gen',
      style: styleIdx,
      variant,
      seed: seedFrom(d.title, d.body),
      name: STYLES[styleIdx],
    };
  } else if (hasImage) {
    choice = ctx.smart.importCoverFile(id, spec.image_path, { name: spec.name, mode });
  } else {
    const { suggestions } = coverSlotFor(ctx, id, mode);
    const list = suggestions?.covers || [];
    if (!list.length) {
      throw new Error(`No Codex cover suggestions exist yet for this piece (${mode}). Call generate_covers first, or choose a drawn "style".`);
    }
    if (hasSugIdx) {
      const idx = Math.floor(Number(spec.suggestion_index));
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
        throw new Error(`suggestion_index ${spec.suggestion_index} out of range (0..${list.length - 1}).`);
      }
      choice = { ...list[idx] };
    } else {
      const target = spec.suggestion_name.trim().toLowerCase();
      const found = list.find((c) => (c.name || '').toLowerCase() === target);
      if (!found) {
        const names = list.map((c) => c.name).filter(Boolean).join(', ');
        throw new Error(`No suggestion named "${spec.suggestion_name}". Available: ${names || 'none'}.`);
      }
      choice = { ...found };
    }
  }

  const { idea, ...keep } = choice;
  ctx.smart.select(id, keep, mode);
  const synced = ctx.smart.toSyncedChoice(id, keep);
  if (synced) ctx.ws.setCoverSelected(id, synced, undefined, mode);
  ctx.onCoversChanged?.(id, null, mode);
  return formatCoverSlot(ctx, id, mode);
}

const COVER_SPEC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  description: `Cover/thumbnail to apply. Provide either an offline drawn style ({ style, variant? }) or a local image file ({ image_path, name? }). Drawn styles: ${STYLES.join(', ')}.`,
  properties: {
    style: {
      type: 'string',
      enum: STYLES,
      description: `Offline deterministic cover art style drawn from the piece's words (${STYLES.join(', ')}).`,
    },
    variant: {
      type: 'integer',
      minimum: 0,
      description: 'Optional composition/palette shuffle variant (0, 1, 2, ...). Defaults to 0.',
    },
    image_path: {
      type: 'string',
      description: 'Absolute path to a local image file (PNG preferred; JPEG/GIF/WebP converted to PNG on macOS) to import and set as the cover.',
    },
    name: {
      type: 'string',
      description: 'Optional display label when using image_path.',
    },
  },
};

// ---- Tool definitions ----------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'get_status',
    description: 'Get an overview of Writing Desk: open/settled piece counts, prompt counts, today’s writing progress and streak, daily goal, sync state, Codex cover-generation availability, and whether the desktop app is currently running live.',
    mutates: false,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    handler(ctx) {
      const s = ctx.ws.state;
      const acc = s.accountability;
      const todayWords = M.wordsOn(acc);
      const openPieces = s.articles.filter((a) => !isSettled(ctx, a, 'all')).length;
      const settledPieces = s.articles.length - openPieces;
      const openIdeas = s.ideas.filter((i) => !i.done).length;
      const doneIdeas = s.ideas.length - openIdeas;
      return {
        live_app_connected: !!ctx.isLive,
        writable: ctx.ws.writable,
        load_error: ctx.ws.loadError,
        counts: {
          pieces_total: s.articles.length,
          pieces_open: openPieces,
          pieces_settled: settledPieces,
          ideas_open: openIdeas,
          ideas_done: doneIdeas,
        },
        momentum: {
          today_words: todayWords,
          daily_goal: acc.dailyGoal,
          goal_met: M.goalMet(acc),
          words_remaining: Math.max(0, acc.dailyGoal - todayWords),
          streak_days: M.streak(acc),
          best_streak_days: M.bestStreak(acc),
          recent_14_days: M.recent(acc, 14),
        },
        covers: {
          drawn_styles: STYLES,
          codex_directions_x: DIRECTIONS.map((d) => d.name),
          codex_directions_youtube: YOUTUBE_DIRECTIONS.map((d) => d.name),
          codex_available: !!ctx.smart.bin,
          smart_enabled: !!ctx.smart.data.settings.smart,
          running: ctx.smart.running,
        },
        sync: {
          enabled: ctx.ws.syncEnabled,
          server_url: ctx.ws.syncConfig.serverURL || null,
          last_sync: iso(ctx.ws.syncState.lastSync),
        },
        paths: {
          root: ctx.ws.store.root,
          state: ctx.ws.store.stateFile,
          inbox: ctx.ws.store.inboxDir,
          covers: ctx.ws.store.coversDir,
          images: ctx.ws.store.imagesDir,
        },
      };
    },
  },

  {
    name: 'list_pieces',
    description: 'List and search drafted pieces (X articles and YouTube videos), newest updated first. Returns summaries (id, title, snippet, word count, formats, posted/settled status, cover) without full bodies. Use get_piece to read the full text of a piece.',
    mutates: false,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Optional case-insensitive search substring matched across X and YouTube titles and bodies.',
        },
        kind: {
          type: 'string',
          enum: ['all', 'x', 'youtube'],
          description: 'Filter by format: "all" (default), "x" (X articles), or "youtube" (YouTube videos).',
        },
        status: {
          type: 'string',
          enum: ['all', 'open', 'settled'],
          description: 'Filter by status: "all" (default), "open" (unposted drafts), or "settled" (posted pieces).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of pieces to return (default 50).',
        },
      },
    },
    handler(ctx, args = {}) {
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const kind = ['all', 'x', 'youtube'].includes(args.kind) ? args.kind : 'all';
      const status = ['all', 'open', 'settled'].includes(args.status) ? args.status : 'all';
      const limit = Number.isInteger(args.limit) ? Math.min(500, Math.max(1, args.limit)) : 50;

      let items = ctx.ws.state.articles.filter((a) => {
        if (!shownFormats(ctx, a, kind).length) return false;
        if (q) {
          const hay = [a.title, Doc.plainText(a.body), a.youtube?.title || '', Doc.plainText(a.youtube?.body || '')];
          if (!hay.some((t) => t.toLowerCase().includes(q))) return false;
        }
        const settled = isSettled(ctx, a, kind);
        if (status === 'open' && settled) return false;
        if (status === 'settled' && !settled) return false;
        return true;
      });
      items.sort((a, b) => b.updated - a.updated);
      const total = items.length;
      items = items.slice(0, limit);
      return {
        total,
        returned: items.length,
        pieces: items.map((a) => formatPieceSummary(ctx, a)),
      };
    },
  },

  {
    name: 'get_piece',
    description: 'Read a single piece in full by ID, including its X article title/body, YouTube title/body (if any), word counts, posted status, selected cover and Codex cover suggestions, and embedded images.',
    mutates: false,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'UUID of the piece (from list_pieces or create_piece).' },
      },
    },
    handler(ctx, args = {}) {
      const id = normId(args.id);
      const a = ctx.ws.article(id);
      if (!a) throw new Error(`Piece not found: ${id}`);
      return formatPieceDetail(ctx, a);
    },
  },

  {
    name: 'create_piece',
    description: `Create a new drafted piece (X article and/or YouTube video) in a single call, optionally setting its title, body, cover/thumbnail, and opening it in the desktop app. Call this once per post (in parallel for multiple ideas). Body uses one block per line: "# Heading", "## Subheading", "---" divider, blank lines between paragraphs, and "![alt](wd-image:<hash>.<ext>)" for images.`,
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'X article title (single line).' },
        body: { type: 'string', description: 'X article body text. Supports "# Heading", "## Subheading", "---" dividers, and blank-line-separated paragraphs.' },
        youtube_title: { type: 'string', description: 'Optional YouTube video title.' },
        youtube_body: { type: 'string', description: 'Optional YouTube script, outline, or description.' },
        cover: COVER_SPEC_SCHEMA,
        youtube_cover: COVER_SPEC_SCHEMA,
        count_toward_goal: {
          type: 'boolean',
          description: 'If true, counts the added words toward today’s personal writing goal/streak. Defaults to false so AI-drafted text does not inflate the user’s writing streak.',
        },
        open: {
          type: 'boolean',
          description: 'If true and the Writing Desk desktop app is open, switches the editor to this new piece.',
        },
      },
    },
    handler(ctx, args = {}) {
      const recordWords = args.count_toward_goal === true;
      const id = ctx.ws.newArticle();
      if (typeof args.title === 'string') ctx.ws.setTitle(id, args.title.replace(/\r?\n/g, ' '));
      if (typeof args.body === 'string') ctx.ws.setBody(id, args.body, new Date(), { recordWords });
      if (typeof args.youtube_title === 'string' || typeof args.youtube_body === 'string') {
        const hasXContent = (typeof args.title === 'string' && args.title.length > 0) || (typeof args.body === 'string' && args.body.length > 0);
        const ytTitle = typeof args.youtube_title === 'string' ? args.youtube_title.replace(/\r?\n/g, ' ') : (hasXContent ? ctx.ws.article(id).title : '');
        const ytBody = typeof args.youtube_body === 'string' ? args.youtube_body : (hasXContent ? ctx.ws.article(id).body : '');
        ctx.ws.setYoutubeTitle(id, ytTitle);
        ctx.ws.setYoutubeBody(id, ytBody, new Date(), { recordWords });
      }
      const a = ctx.ws.article(id);
      if (args.cover) applyCoverSpec(ctx, a, args.cover, 'x');
      if (args.youtube_cover) applyCoverSpec(ctx, a, args.youtube_cover, 'youtube');
      ctx.onStateChanged?.();
      if (args.open === true) {
        const openMode = (!args.title && !args.body && (args.youtube_title || args.youtube_body)) ? 'youtube' : 'x';
        ctx.focusPiece?.(id, openMode);
      }
      return {
        piece: formatPieceDetail(ctx, ctx.ws.article(id)),
        live_app_updated: !!ctx.isLive,
      };
    },
  },

  {
    name: 'update_piece',
    description: 'Update an existing piece’s title, body (replace or append), YouTube title/body (replace or append), or posted status. Only the fields you pass are modified.',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'UUID of the piece to update.' },
        title: { type: 'string', description: 'New X article title.' },
        body: { type: 'string', description: 'Replace the entire X article body.' },
        append_body: { type: 'string', description: 'Append text to the end of the X article body (mutually exclusive with "body").' },
        youtube_title: { type: 'string', description: 'New YouTube video title.' },
        youtube_body: { type: 'string', description: 'Replace the entire YouTube body.' },
        append_youtube_body: { type: 'string', description: 'Append text to the end of the YouTube body (mutually exclusive with "youtube_body").' },
        posted_x: { type: 'boolean', description: 'Mark (true) or unmark (false) the X article as posted.' },
        posted_youtube: { type: 'boolean', description: 'Mark (true) or unmark (false) the YouTube video as posted.' },
        count_toward_goal: {
          type: 'boolean',
          description: 'If true, net new words count toward today’s personal writing streak. Defaults to false.',
        },
      },
    },
    handler(ctx, args = {}) {
      const id = normId(args.id);
      const a = ctx.ws.article(id);
      if (!a) throw new Error(`Piece not found: ${id}`);
      if (args.body !== undefined && args.append_body !== undefined) {
        throw new Error('Pass either "body" or "append_body", not both.');
      }
      if (args.youtube_body !== undefined && args.append_youtube_body !== undefined) {
        throw new Error('Pass either "youtube_body" or "append_youtube_body", not both.');
      }
      const recordWords = args.count_toward_goal === true;

      if (typeof args.title === 'string') ctx.ws.setTitle(id, args.title.replace(/\r?\n/g, ' '));
      if (typeof args.body === 'string') ctx.ws.setBody(id, args.body, new Date(), { recordWords });
      else if (typeof args.append_body === 'string') ctx.ws.setBody(id, appendText(a.body, args.append_body), new Date(), { recordWords });

      if (typeof args.youtube_title === 'string') ctx.ws.setYoutubeTitle(id, args.youtube_title.replace(/\r?\n/g, ' '));
      if (typeof args.youtube_body === 'string') ctx.ws.setYoutubeBody(id, args.youtube_body, new Date(), { recordWords });
      else if (typeof args.append_youtube_body === 'string') {
        const curYt = a.youtube ? a.youtube.body : a.body;
        ctx.ws.setYoutubeBody(id, appendText(curYt, args.append_youtube_body), new Date(), { recordWords });
      }

      if (typeof args.posted_x === 'boolean') ctx.ws.setPosted(id, 'x', args.posted_x);
      if (typeof args.posted_youtube === 'boolean') ctx.ws.setPosted(id, 'youtube', args.posted_youtube);

      ctx.onStateChanged?.();
      return {
        piece: formatPieceDetail(ctx, ctx.ws.article(id)),
        live_app_updated: !!ctx.isLive,
      };
    },
  },

  {
    name: 'delete_piece',
    description: 'Permanently delete a piece and its covers (records a tombstone so deletion also syncs to other Macs).',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'UUID of the piece to delete.' },
      },
    },
    handler(ctx, args = {}) {
      const id = normId(args.id);
      const a = ctx.ws.article(id);
      if (!a) throw new Error(`Piece not found: ${id}`);
      const title = a.title;
      ctx.ws.deleteArticle(id);
      ctx.smart.forget(id);
      ctx.onStateChanged?.();
      return { deleted: true, id, title, live_app_updated: !!ctx.isLive };
    },
  },

  {
    name: 'open_piece',
    description: 'Switch the open Writing Desk desktop window to display a specific piece (and optionally switch between X Article and YouTube mode). Only affects the UI when Writing Desk is currently running.',
    mutates: false,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'UUID of the piece to show in the editor.' },
        mode: { type: 'string', enum: ['x', 'youtube'], description: 'Optional editor mode to switch to ("x" or "youtube").' },
      },
    },
    handler(ctx, args = {}) {
      const id = normId(args.id);
      const a = ctx.ws.article(id);
      if (!a) throw new Error(`Piece not found: ${id}`);
      const mode = args.mode ? normMode(args.mode) : null;
      if (!ctx.isLive || !ctx.focusPiece) {
        return { opened: false, id, mode, reason: 'Writing Desk desktop app is not currently running.' };
      }
      ctx.focusPiece(id, mode);
      return { opened: true, id, title: a.title, mode };
    },
  },

  {
    name: 'set_cover',
    description: `Set or remove the cover (X: 5:2) or thumbnail (YouTube: 16:9) of a piece. Choose one of four ways: (1) offline drawn art via "style" (${STYLES.join(', ')}) + optional "variant" (0, 1, 2…); (2) custom image file via "image_path"; (3) pick an existing Codex suggestion via "suggestion_index" or "suggestion_name"; or (4) remove the cover with "clear": true.`,
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'UUID of the piece.' },
        mode: { type: 'string', enum: ['x', 'youtube'], description: 'Target slot: "x" for 5:2 article cover (default) or "youtube" for 16:9 thumbnail.' },
        style: { type: 'string', enum: STYLES, description: `Offline drawn art style (${STYLES.join(', ')}).` },
        variant: { type: 'integer', minimum: 0, description: 'Shuffle variant for drawn art (0, 1, 2…). Defaults to 0.' },
        image_path: { type: 'string', description: 'Absolute path to a local image file (PNG, or JPEG/GIF/WebP converted to PNG on macOS).' },
        name: { type: 'string', description: 'Optional display label when setting a cover from image_path.' },
        suggestion_index: { type: 'integer', minimum: 0, description: '0-based index into existing Codex cover suggestions for this piece/mode.' },
        suggestion_name: { type: 'string', description: 'Name of an existing Codex suggestion (e.g. "Bold", "Atmosphere", "Object" for X; "Hook", "Story", "Graphic" for YouTube).' },
        clear: { type: 'boolean', description: 'If true, removes the currently selected cover/thumbnail.' },
      },
    },
    handler(ctx, args = {}) {
      const id = normId(args.id);
      const a = ctx.ws.article(id);
      if (!a) throw new Error(`Piece not found: ${id}`);
      const mode = normMode(args.mode);
      const cover = applyCoverSpec(ctx, a, args, mode);
      ctx.onStateChanged?.();
      return { id, mode, cover, live_app_updated: !!ctx.isLive };
    },
  },

  {
    name: 'generate_covers',
    description: 'Ask Writing Desk’s Codex CLI integration to paint 3 cover images (X: 5:2 Bold/Atmosphere/Object; YouTube: 16:9 Hook/Story/Graphic) from the piece’s title and opening (~180 words). Requires the `codex` CLI to be installed on this Mac. Can run in the background when the desktop app is open, or wait until images are ready.',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'UUID of the piece.' },
        mode: { type: 'string', enum: ['x', 'youtube'], description: '"x" for 5:2 covers (default) or "youtube" for 16:9 thumbnails.' },
        wait: { type: 'boolean', description: 'Wait for Codex to finish generating (usually 30–60 s) and return the generated covers. Defaults to false when desktop app is running (runs in background), and always true when the desktop app is closed.' },
        auto_select: { type: 'boolean', description: 'When waiting and at least one cover is generated, automatically select the first generated cover on the piece.' },
      },
    },
    async handler(ctx, args = {}) {
      const id = normId(args.id);
      const a = ctx.ws.article(id);
      if (!a) throw new Error(`Piece not found: ${id}`);
      const mode = normMode(args.mode);
      const d = draftOf(a, mode);
      if (!d.title.trim()) throw new Error(`Give this piece a ${mode === 'youtube' ? 'YouTube ' : ''}title before generating Codex covers.`);
      if (!ctx.smart.bin) throw new Error('Codex CLI is not installed on this Mac (no "codex" command found). You can still use set_cover with a drawn style or image_path.');
      if (ctx.smart.running) throw new Error(`Codex is already generating ${ctx.smart.running.mode === 'youtube' ? 'thumbnails' : 'covers'} for piece ${ctx.smart.running.id}.`);

      const shouldWait = args.wait === true || args.auto_select === true || !ctx.isLive;
      if (!shouldWait) {
        ctx.smart.generate(a, { mode }).catch(() => {});
        return { started: true, running: true, id, mode, live_app_updated: true };
      }

      await ctx.smart.generate(a, { mode });
      const sug = ctx.smart.exportSyncedSuggestions(id, mode);
      if (sug) ctx.ws.setCoverSuggestions(id, sug, mode);
      if (args.auto_select === true && sug?.covers?.length) {
        const first = ctx.smart.slot(id, mode)?.suggestions?.covers?.[0];
        if (first) {
          const { idea, ...keep } = first;
          ctx.smart.select(id, keep, mode);
          const synced = ctx.smart.toSyncedChoice(id, keep);
          if (synced) ctx.ws.setCoverSelected(id, synced, undefined, mode);
        }
      }
      ctx.onCoversChanged?.(id, sug ? 'ready' : 'error', mode);
      ctx.onStateChanged?.();
      return {
        started: true,
        running: false,
        id,
        mode,
        cover: formatCoverSlot(ctx, id, mode),
        live_app_updated: !!ctx.isLive,
      };
    },
  },

  {
    name: 'attach_image',
    description: 'Import a local image file (PNG, JPEG, GIF, or WebP, up to 20 MB) into Writing Desk’s synced image store and return its `![alt](wd-image:<hash>.<ext>)` markdown line. Optionally appends it directly to a piece’s body.',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'Absolute path to a local PNG, JPEG, GIF, or WebP file.' },
        alt: { type: 'string', description: 'Optional alt text for the image.' },
        piece_id: { type: 'string', description: 'Optional piece UUID to append the image block to.' },
        mode: { type: 'string', enum: ['x', 'youtube'], description: 'Draft body to append to when piece_id is given (default "x").' },
      },
    },
    handler(ctx, args = {}) {
      if (typeof args.file_path !== 'string' || !args.file_path.trim()) throw new Error('Missing required "file_path".');
      const resolved = path.resolve(args.file_path);
      let bytes;
      try { bytes = fs.readFileSync(resolved); } catch (e) { throw new Error(`Could not read image "${args.file_path}": ${e.message}`); }
      const saved = ctx.ws.saveImage(bytes);
      const alt = String(args.alt ?? '').replace(/[\]\r\n]/g, '');
      const markdown = `![${alt}](${Doc.imageRef(saved.hash, saved.ext)})`;
      const out = {
        hash: saved.hash,
        ext: saved.ext,
        markdown,
        path: ctx.ws.imagePath(saved.hash, saved.ext),
      };
      if (args.piece_id) {
        const id = normId(args.piece_id);
        const a = ctx.ws.article(id);
        if (!a) throw new Error(`Piece not found: ${id}`);
        const mode = normMode(args.mode);
        if (mode === 'youtube') {
          const curYt = a.youtube ? a.youtube.body : a.body;
          ctx.ws.setYoutubeBody(id, appendText(curYt, markdown), new Date(), { recordWords: false });
        } else {
          ctx.ws.setBody(id, appendText(a.body, markdown), new Date(), { recordWords: false });
        }
        ctx.onStateChanged?.();
        out.piece_id = id;
        out.mode = mode;
      }
      out.live_app_updated = !!ctx.isLive;
      return out;
    },
  },

  {
    name: 'list_ideas',
    description: 'List prompt ideas in the Prompts panel ("From the inbox"), separate from drafted pieces.',
    mutates: false,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['open', 'done', 'all'],
          description: 'Filter by completion: "open" (default), "done", or "all".',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter on idea text.',
        },
      },
    },
    handler(ctx, args = {}) {
      const status = ['open', 'done', 'all'].includes(args.status) ? args.status : 'open';
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      let ideas = ctx.ws.state.ideas.filter((i) => {
        if (status === 'open' && i.done) return false;
        if (status === 'done' && !i.done) return false;
        if (q && !i.text.toLowerCase().includes(q)) return false;
        return true;
      });
      ideas.sort((a, b) => (b.updated ?? b.added) - (a.updated ?? a.added));
      return {
        total: ideas.length,
        ideas: ideas.map(formatIdea),
      };
    },
  },

  {
    name: 'add_ideas',
    description: 'Add one or more short prompt ideas to the Prompts panel (separate from drafted pieces). Useful for capturing raw post ideas or prompts for later; use create_piece to actually draft posts.',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['ideas'],
      properties: {
        ideas: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'List of idea/prompt strings to add.',
        },
        source: {
          type: 'string',
          description: 'Optional source label shown under each idea (defaults to "added by agent").',
        },
        dedupe: {
          type: 'boolean',
          description: 'If true (default), skip ideas that already exist (case-insensitive).',
        },
      },
    },
    handler(ctx, args = {}) {
      if (!Array.isArray(args.ideas) || !args.ideas.length) throw new Error('"ideas" must be a non-empty array of strings.');
      const source = typeof args.source === 'string' && args.source.trim() ? args.source.trim() : 'added by agent';
      const dedupe = args.dedupe !== false;
      const seen = new Set(ctx.ws.state.ideas.map((i) => i.text.toLowerCase()));
      const added = [];
      const skipped = [];
      for (const raw of args.ideas) {
        const text = String(raw ?? '').trim();
        if (!text) continue;
        if (dedupe && seen.has(text.toLowerCase())) {
          skipped.push(text);
          continue;
        }
        seen.add(text.toLowerCase());
        const id = ctx.ws.addIdea(text, source);
        if (id) added.push(formatIdea(ctx.ws.state.ideas.find((x) => x.id === id)));
      }
      if (added.length) ctx.onStateChanged?.();
      return { added, skipped, live_app_updated: !!ctx.isLive };
    },
  },

  {
    name: 'update_idea',
    description: 'Mark a prompt idea in the Prompts panel as done (true) or open/not done (false). Useful after turning an idea into a draft piece.',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'done'],
      properties: {
        id: { type: 'string', description: 'UUID of the idea (from list_ideas or add_ideas).' },
        done: { type: 'boolean', description: 'true to mark done, false to reopen.' },
      },
    },
    handler(ctx, args = {}) {
      const id = normId(args.id);
      const existing = ctx.ws.state.ideas.find((x) => x.id === id);
      if (!existing) throw new Error(`Idea not found: ${id}`);
      if (typeof args.done !== 'boolean') throw new Error('"done" must be a boolean.');
      ctx.ws.setIdeaDone(id, args.done);
      ctx.onStateChanged?.();
      return {
        idea: formatIdea(ctx.ws.state.ideas.find((x) => x.id === id)),
        live_app_updated: !!ctx.isLive,
      };
    },
  },

  {
    name: 'import_inbox',
    description: 'Import any pending .txt or .md files from the Writing Desk inbox/ folder into the Prompts panel and archive processed files to inbox/imported/.',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    handler(ctx) {
      const r = ctx.ws.importInbox();
      if (r.added > 0) ctx.onStateChanged?.();
      return {
        added: r.added,
        archived: r.archived,
        errors: r.errors,
        added_ids: r.addedIds,
        live_app_updated: !!ctx.isLive,
      };
    },
  },

  {
    name: 'set_daily_goal',
    description: 'Set the daily writing word-count goal (minimum 50 words).',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['goal'],
      properties: {
        goal: { type: 'integer', minimum: 50, description: 'Daily word-count target (minimum 50).' },
      },
    },
    handler(ctx, args = {}) {
      const goal = Number(args.goal);
      if (!Number.isFinite(goal) || goal < 50) throw new Error('"goal" must be a number >= 50.');
      ctx.ws.setGoal(goal);
      ctx.onStateChanged?.();
      return {
        daily_goal: ctx.ws.state.accountability.dailyGoal,
        today_words: M.wordsOn(ctx.ws.state.accountability),
        goal_met: M.goalMet(ctx.ws.state.accountability),
        live_app_updated: !!ctx.isLive,
      };
    },
  },

  {
    name: 'sync_now',
    description: 'Run an immediate sync with the configured Writing Desk Tailscale sync server (uploads local drafts/covers/images and pulls remote changes).',
    mutates: true,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    async handler(ctx) {
      if (!ctx.ws.syncEnabled) {
        return { synced: false, reason: 'Sync is turned off (no enabled sync server configured).' };
      }
      if (ctx.syncNow) {
        const res = await ctx.syncNow();
        return { synced: true, ...res, live_app_updated: !!ctx.isLive };
      }
      const out = await ctx.ws.syncOnce();
      ctx.smart.applySyncedCovers(ctx.ws.state.covers, new Set(ctx.ws.state.articles.map((a) => a.id)));
      return {
        synced: true,
        conflicts: out.conflicts,
        blobs_downloaded: out.blobsDownloaded,
        needs_push: out.needsPush,
        last_sync: iso(ctx.ws.syncState.lastSync),
        live_app_updated: false,
      };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function listTools() {
  return TOOLS.map(({ name, description, inputSchema, annotations }) => ({
    name,
    description,
    inputSchema,
    annotations,
  }));
}

function getTool(name) {
  return TOOL_MAP.get(name) || null;
}

async function callTool(ctx, name, args = {}) {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    const names = TOOLS.map((t) => t.name).join(', ');
    throw new Error(`Unknown tool "${name}". Available tools: ${names}`);
  }
  if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  if (tool.mutates && !ctx.ws.writable) {
    throw new Error(`Writing Desk is read-only: ${ctx.ws.loadError}`);
  }
  return await tool.handler(ctx, args || {});
}

// ---- MCP Resources -------------------------------------------------------------------------------

const RESOURCES = [
  {
    uri: 'writing-desk://status',
    name: 'Workspace Status',
    description: 'Overview of Writing Desk counts, daily writing streak/momentum, sync status, and cover settings.',
    mimeType: 'application/json',
  },
  {
    uri: 'writing-desk://pieces',
    name: 'All Pieces',
    description: 'Summary list of all drafted pieces (X articles and YouTube videos), newest updated first.',
    mimeType: 'application/json',
  },
  {
    uri: 'writing-desk://ideas',
    name: 'Open Prompts / Ideas',
    description: 'All open prompt ideas currently in the Prompts panel.',
    mimeType: 'application/json',
  },
];

function listResources() {
  return RESOURCES;
}

async function readResource(ctx, uri) {
  if (uri === 'writing-desk://status') return callTool(ctx, 'get_status', {});
  if (uri === 'writing-desk://pieces') return callTool(ctx, 'list_pieces', { limit: 500 });
  if (uri === 'writing-desk://ideas') return callTool(ctx, 'list_ideas', { status: 'open' });
  const pieceMatch = /^writing-desk:\/\/pieces\/([A-Za-z0-9-]+)$/.exec(String(uri || ''));
  if (pieceMatch) return callTool(ctx, 'get_piece', { id: pieceMatch[1] });
  throw new Error(`Unknown resource URI: ${uri}`);
}

module.exports = {
  SERVER_INSTRUCTIONS,
  STYLES,
  listTools,
  getTool,
  callTool,
  listResources,
  readResource,
};
