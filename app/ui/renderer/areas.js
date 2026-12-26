// The areas of the app (Write, Record, Edit, Publish) each remember the video you were on there. Working on one
// video in Edit while writing another is normal, so going from one area to the next never takes the video along.
//
// Write's video is app.js's own (`current`, as it always was); this keeps the others. An id is an article's, or
// `<article>/shorts/<slug>` for a short made from it.
import { store } from './dom.js';

export const AREAS = ['write', 'record', 'edit', 'publish'];
export const articleOf = (id) => String(id || '').split('/')[0];
export const shortOf = (id) => String(id || '').split('/')[2] || null;

const key = (area) => `current:${area}`;
const kept = Object.fromEntries(AREAS.slice(1).map((a) => [a, store.get(key(a), null)]));

export const areas = {
  get: (area) => kept[area] ?? null,
  set(area, id) {
    if (!(area in kept) || kept[area] === (id || null)) return;
    kept[area] = id || null;
    store.set(key(area), kept[area]);
  },
  /** Is this article (or a short of it) open in one of the areas? */
  uses: (article) => Object.values(kept).some((id) => id && articleOf(id) === article),
  /** Lets go of videos that are gone. `exists(article)`. */
  prune(exists) { for (const a of Object.keys(kept)) if (kept[a] && !exists(articleOf(kept[a]))) this.set(a, null); },
};

/** The one after (or before) `id` in a list of ids, going round. */
export function neighbour(ids, id, dir = 1) {
  if (!ids.length) return null;
  const at = ids.indexOf(id);
  if (at < 0) return dir > 0 ? ids[0] : ids[ids.length - 1];
  return ids[(at + dir + ids.length) % ids.length];
}
