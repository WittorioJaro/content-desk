// What `edit.captions` may hold, and the check for it. No imports, so timeline.mjs can use it.
//
//   captions: {
//     style,                    one of CAPTION_STYLES
//     on?: false,               off, but the changes below are kept
//     position?,                "bottom" (default) | "middle" | "top" | 0.06–0.94 (middle of the line, share of the frame's height)
//     size?,                    1 = the style's own size
//     color?, accent?,          "#rrggbb" (default: the brand's text and accent)
//     words?,                   most words per caption (default: the style's)
//     upper?,                   uppercase (default: the style's)
//     cues?: [{                 captions changed or added by hand, anchored to source time so they survive recuts
//       id, src, in, out,       the source range whose automatic words it replaces
//       text,
//       hidden?: true,          deleted: nothing shows there (and it can be brought back)
//       parts?: [{ src, in, out }],   more of the range, when it runs across a cut
//       pre?, post?,            timing set by hand: opens `pre` s before its first word, closes `post` s after its last
//       free?: true,            a caption of its own, where nobody speaks: shows exactly in–out, also over graphics
//       style?, position?, size?, color?, accent?, upper?     only this one looks different
//     }],
//     fix?: { "misheard": "Right" },   corrections wherever the word (or words) are said
//   }

export const CAPTION_STYLES = ['pop', 'karaoke', 'clean', 'boxed', 'punch', 'build'];
export const CAPTION_POSITIONS = ['bottom', 'middle', 'top'];
export const CAPTION_LIMITS = { position: [0.06, 0.94], size: [0.5, 2], words: [1, 12] };
/** The settings a single caption can have of its own. */
export const CUE_LOOK = ['style', 'position', 'size', 'color', 'accent', 'upper'];

const HEX = /^#[0-9a-f]{6}$/i;
const num = (v, [a, b]) => typeof v === 'number' && v >= a && v <= b;

function lookErrors(c, at) {
  const bad = [];
  if (c.position != null && !CAPTION_POSITIONS.includes(c.position) && !num(c.position, CAPTION_LIMITS.position)) bad.push(`${at}position must be ${CAPTION_POSITIONS.join(', ')} or a number from ${CAPTION_LIMITS.position.join(' to ')}`);
  if (c.size != null && !num(c.size, CAPTION_LIMITS.size)) bad.push(`${at}size must be between ${CAPTION_LIMITS.size.join(' and ')}`);
  for (const k of ['color', 'accent']) if (c[k] != null && !HEX.test(c[k])) bad.push(`${at}${k} must be a color like #ff7a3c`);
  if (c.upper != null && typeof c.upper !== 'boolean') bad.push(`${at}upper must be true or false`);
  return bad;
}

/** What's wrong with edit.captions: [message], empty when it's fine (or absent). */
export function captionErrors(edit) {
  const c = edit?.captions;
  if (c == null) return [];
  if (typeof c !== 'object' || !CAPTION_STYLES.includes(c.style)) return [`captions.style must be one of ${CAPTION_STYLES.join(', ')} (cdedit captions on --style …)`];
  const bad = lookErrors(c, 'captions.');
  if (c.on != null && typeof c.on !== 'boolean') bad.push('captions.on must be true or false');
  if (c.words != null && !(Number.isInteger(c.words) && num(c.words, CAPTION_LIMITS.words))) bad.push(`captions.words must be a whole number from ${CAPTION_LIMITS.words.join(' to ')}`);
  if (c.fix != null) {
    if (typeof c.fix !== 'object' || Array.isArray(c.fix)) bad.push('captions.fix must be { "misheard": "Right" }');
    else for (const [k, v] of Object.entries(c.fix)) if (!k.trim() || typeof v !== 'string' || !v.trim()) bad.push(`captions.fix: "${k}" needs the right word (cdedit captions fix "misheard"="Right")`);
  }
  if (c.cues == null) return bad;
  if (!Array.isArray(c.cues)) return [...bad, 'captions.cues must be a list'];
  const ids = new Set(), sources = edit.sources || {};
  for (const q of c.cues) {
    if (!q || typeof q !== 'object' || typeof q.id !== 'string' || !q.id) { bad.push('every changed caption needs a string id'); continue; }
    const at = `caption ${q.id}: `;
    if (ids.has(q.id)) bad.push(`${at}duplicate id`);
    ids.add(q.id);
    for (const p of [q, ...(Array.isArray(q.parts) ? q.parts : [])]) {
      if (!sources[p?.src]) bad.push(`${at}unknown source "${p?.src}"`);
      else if (!(Number.isFinite(p.in) && Number.isFinite(p.out) && p.in >= 0 && p.out > p.in)) bad.push(`${at}in and out must be source seconds, out after in`);
    }
    if (q.parts != null && !Array.isArray(q.parts)) bad.push(`${at}parts must be a list`);
    if (!q.hidden && (typeof q.text !== 'string' || !q.text.trim())) bad.push(`${at}needs text (or hide it)`);
    for (const k of ['pre', 'post']) if (q[k] != null && !Number.isFinite(q[k])) bad.push(`${at}${k} must be seconds`);
    if (q.style != null && !CAPTION_STYLES.includes(q.style)) bad.push(`${at}style must be one of ${CAPTION_STYLES.join(', ')}`);
    bad.push(...lookErrors(q, at));
  }
  return bad;
}
