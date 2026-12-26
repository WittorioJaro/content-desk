// Reads what the toolkit needs to know from a TrueType/OpenType file: its family, weight(s), whether it's italic,
// and which characters it can draw. Only the tables that say so are parsed.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const cache = new Map();

/** { file, family, weight, min, max, italic, variable, axes, hash, has(codepoint) }, or null when it isn't a font. */
export function readFont(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (!cache.has(key)) {
    let font = null;
    try { font = parse(fs.readFileSync(file)); } catch { font = null; }
    cache.set(key, font && { file, ...font });
  }
  return cache.get(key);
}

function parse(b) {
  const tag = b.toString('latin1', 0, 4);
  if (!['\0\x01\0\0', 'OTTO', 'true'].includes(tag)) return null;
  const T = {};
  for (let i = 0; i < b.readUInt16BE(4); i++) { const o = 12 + i * 16; T[b.toString('latin1', o, o + 4)] = { at: b.readUInt32BE(o + 8), len: b.readUInt32BE(o + 12) }; }
  if (!T.name || !T.cmap) return null;

  const names = {};
  const n = T.name.at, strings = n + b.readUInt16BE(n + 4);
  for (let i = 0; i < b.readUInt16BE(n + 2); i++) {
    const o = n + 6 + i * 12, platform = b.readUInt16BE(o), lang = b.readUInt16BE(o + 4), id = b.readUInt16BE(o + 6);
    const at = strings + b.readUInt16BE(o + 10), raw = b.subarray(at, at + b.readUInt16BE(o + 8));
    const text = platform === 1 ? raw.toString('latin1') : Buffer.from(raw).swap16().toString('utf16le');
    if (names[id] == null || (platform === 3 && lang === 0x409)) names[id] = text;
  }
  const weight = T['OS/2'] ? b.readUInt16BE(T['OS/2'].at + 4) : 400;
  const italic = (T['OS/2'] ? !!(b.readUInt16BE(T['OS/2'].at + 62) & 1) : false) || /italic|oblique/i.test(names[17] || names[2] || '');
  const axes = {};
  if (T.fvar) {
    const f = T.fvar.at, first = f + b.readUInt16BE(f + 4), size = b.readUInt16BE(f + 10);
    for (let i = 0; i < b.readUInt16BE(f + 8); i++) { const o = first + i * size; axes[b.toString('latin1', o, o + 4)] = { min: b.readInt32BE(o + 4) / 65536, def: b.readInt32BE(o + 8) / 65536, max: b.readInt32BE(o + 12) / 65536 }; }
  }
  const w = axes.wght;
  return { family: (names[16] || names[1] || '').trim(), weight, min: w?.min ?? weight, max: w?.max ?? weight, italic, variable: !!T.fvar, axes,
    license: names[13] || '', hash: createHash('sha256').update(b).digest('hex').slice(0, 10), has: coverage(b, T.cmap.at) };
}

/** (codepoint) => can the font draw it, from its Unicode cmap (format 12 when there is one, else 4). */
function coverage(b, at) {
  let best = null;
  for (let i = 0; i < b.readUInt16BE(at + 2); i++) {
    const o = at + 4 + i * 8, platform = b.readUInt16BE(o), sub = at + b.readUInt32BE(o + 4), format = b.readUInt16BE(sub);
    if ((platform === 3 || platform === 0) && (format === 12 || format === 4) && (!best || format > best.format)) best = { sub, format };
  }
  if (!best) return () => false;
  const s = best.sub;
  if (best.format === 12) {
    const groups = Array.from({ length: b.readUInt32BE(s + 12) }, (_, i) => [b.readUInt32BE(s + 16 + i * 12), b.readUInt32BE(s + 20 + i * 12)]);
    return (cp) => groups.some(([x, y]) => cp >= x && cp <= y);
  }
  const n = b.readUInt16BE(s + 6) / 2, ends = s + 14, starts = ends + n * 2 + 2, deltas = starts + n * 2, offsets = deltas + n * 2;
  return (cp) => {
    for (let i = 0; i < n; i++) {
      if (cp > b.readUInt16BE(ends + i * 2)) continue;
      const start = b.readUInt16BE(starts + i * 2), off = b.readUInt16BE(offsets + i * 2);
      if (cp < start) return false;
      const g = off ? b.readUInt16BE(offsets + i * 2 + off + (cp - start) * 2) : cp;
      return g !== 0 && (off ? true : ((cp + b.readUInt16BE(deltas + i * 2)) & 0xffff) !== 0);
    }
    return false;
  };
}
