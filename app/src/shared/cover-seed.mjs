// Deterministic topic seed extracted from a piece's title and body, shared by the renderer
// (canvas cover art) and the main process / agent tools (setting drawn covers).

export const STYLES = ['Bloom', 'Horizon', 'Orbit', 'Rhythm', 'Mosaic', 'Waves'];

const STOP = new Set(`the a an and or but if then of to in on at for with by from as is are was were be been being it its this that these those
i you he she we they me my your our their not no so do does did have has had will would can could should just than too very
about into over also more most some such what which who whom when where why how all any each there here out up down only own
same other again further once while because until both few nor off under above below between through during before after
i'm it's don't can't won't didn't isn't that's there's you're we're they're i've i'd i'll get got like really thing things`.split(/\s+/));

const seg = new Intl.Segmenter(undefined, { granularity: 'word' });
const words = (text) => [...seg.segment(text)].filter((s) => s.isWordLike).map((s) => s.segment);

export function fnv32(str, h = 0x811c9dc5) {
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** Topic signal extracted from the article. */
export function seedFrom(title, body) {
  const t = String(title ?? '');
  const b = String(body ?? '');
  const text = `${t}\n${b}`;
  const freq = new Map();
  for (const w0 of words(text.toLowerCase())) {
    if (w0.length <= 2 || STOP.has(w0) || /^\d+$/.test(w0)) continue;
    freq.set(w0, (freq.get(w0) || 0) + 1);
  }
  const keywords = [...freq.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 6).map((e) => e[0]);
  const sentences = b.split(/[.!?\n]+/).map((s) => words(s).length).filter((n) => n > 0);
  const sentenceLengths = sentences.length ? sentences.slice(0, 64) : [3, 5, 2];
  const hash = fnv32(keywords.join(' ') + '|' + text);
  return { keywords, sentenceLengths, hash, wordCount: words(b).length };
}
