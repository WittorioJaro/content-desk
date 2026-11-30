// The body format, shared by the main process (word counts, sync of images, Codex excerpts) and the
// editor in the window. A body is still one plain string (so the Swift server and older copies keep
// working), one block per line:
//
//   # Heading            -> heading       (X: "Heading")
//   ## Subheading        -> subheading    (X: "Subheading")
//   ---                  -> divider
//   ![alt](wd-image:<sha256>.<ext>)   -> an image stored in the app (images/<sha256>.<ext>, synced by hash)
//   anything else        -> a paragraph line (empty lines are kept exactly as typed)
//
// Plain text written before this format existed parses to paragraphs and serializes back unchanged.

export const IMAGE_EXTS = ['png', 'jpg', 'gif', 'webp'];
const IMAGE_LINE = /^!\[([^\]\n]*)\]\(wd-image:([0-9a-f]{64})\.(png|jpg|gif|webp)\)$/;
const IMAGE_ANY = /!\[[^\]\n]*\]\(wd-image:([0-9a-f]{64})\.(png|jpg|gif|webp)\)/g;

export const imageRef = (hash, ext) => `wd-image:${hash}.${ext}`;
export const imageFile = (hash, ext) => `${hash}.${ext}`;

/** One block per line. */
export function parseLine(line) {
  if (line.startsWith('## ')) return { t: 'h2', text: line.slice(3) };
  if (line.startsWith('# ')) return { t: 'h1', text: line.slice(2) };
  const trimmed = line.trim();
  if (trimmed === '---') return { t: 'hr' };
  const m = IMAGE_LINE.exec(trimmed);
  if (m) return { t: 'img', alt: m[1], hash: m[2], ext: m[3] };
  return { t: 'p', text: line };
}

export const parseBody = (text) => String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map(parseLine);

export function serializeBlock(b) {
  switch (b.t) {
    case 'h1': return `# ${b.text}`;
    case 'h2': return `## ${b.text}`;
    case 'hr': return '---';
    case 'img': return `![${(b.alt || '').replace(/[\]\n]/g, '')}](${imageRef(b.hash, b.ext)})`;
    default: return b.text;
  }
}

export const serializeBlocks = (blocks) => blocks.map(serializeBlock).join('\n');

/** The words only: markup removed, dividers and images dropped. Used for word counts, covers and search. */
export function plainText(text) {
  return parseBody(text).filter((b) => b.t !== 'hr' && b.t !== 'img').map((b) => b.text).join('\n');
}

/** Images a body refers to, once each. */
export function bodyImages(text) {
  const out = new Map();
  for (const m of String(text ?? '').matchAll(IMAGE_ANY)) out.set(m[1], { hash: m[1], ext: m[2] });
  return [...out.values()];
}

/** Image type from the first bytes, or null if it isn't one we keep. */
export function sniffImage(bytes) {
  const b = bytes;
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { ext: 'gif', mime: 'image/gif' };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { ext: 'webp', mime: 'image/webp' };
  return null;
}
export const mimeOf = (ext) => ({ png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext] || 'application/octet-stream');

// ---- Copying out ---------------------------------------------------------------------------------
// Rich editors (X's article editor, Google Docs, Notion…) space their own paragraphs, so a blank line
// pasted there becomes an extra empty paragraph. Blank lines are dropped. If the writing uses blank
// lines between paragraphs, single line breaks inside a paragraph stay soft breaks (<br>); otherwise
// every line is its own paragraph. Headings, subheadings, dividers and images keep their structure.

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');

function usesBlankLines(blocks) {
  let seenText = false, gap = false;
  for (const b of blocks) {
    const empty = b.t === 'p' && !b.text.trim();
    if (b.t !== 'p') { seenText = false; gap = false; continue; }
    if (empty) { if (seenText) gap = true; continue; }
    if (gap) return true;
    seenText = true;
  }
  return false;
}

/**
 * HTML and plain-text clipboard forms of some blocks. `imageSrc(block)` gives a data: URL for an image
 * (or null to leave it out of the HTML).
 */
export function clipboardForms(blocks, { imageSrc = () => null } = {}) {
  const soft = usesBlankLines(blocks);
  const html = [], plain = [];
  let para = [];
  const flush = () => {
    if (!para.length) return;
    if (soft) { html.push(`<p>${para.map(esc).join('<br>')}</p>`); plain.push(para.join('\n')); }
    else for (const l of para) { html.push(`<p>${esc(l)}</p>`); plain.push(l); }
    para = [];
  };
  for (const b of blocks) {
    if (b.t === 'p') {
      const line = b.text.replace(/[ \t]+$/, '');
      if (line.trim()) para.push(line); else flush();
      continue;
    }
    flush();
    if (b.t === 'h1' || b.t === 'h2') {
      if (!b.text.trim()) continue;
      html.push(`<${b.t}>${esc(b.text.trim())}</${b.t}>`);
      plain.push(b.text.trim());
    } else if (b.t === 'hr') {
      html.push('<hr>');
    } else if (b.t === 'img') {
      const src = imageSrc(b);
      if (src) html.push(`<img src="${escAttr(src)}" alt="${escAttr(b.alt || '')}">`);
    }
  }
  flush();
  return { html: html.join(''), plain: plain.join('\n') };
}

/** Text as written, for plain-text destinations (a YouTube description): markers and images removed. */
export function plainCopy(text) {
  return parseBody(text).filter((b) => b.t !== 'img').map((b) => (b.t === 'hr' ? '' : b.text.replace(/[ \t]+$/, '')))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
