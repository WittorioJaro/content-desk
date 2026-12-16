// Minimal ISO-BMFF (MP4) demuxer and block-cached byte reader for WebCodecs playback.
// Parses the moov sample tables (H.264 video + AAC audio, including elst priming offsets) so the player can
// seek to any frame or clip boundary in O(log n) and feed VideoDecoder / AudioDecoder directly.

const BLOCK_SIZE = 1 << 20; // 1 MB aligned reads (~2.3 s of 3.5 Mbps proxy media per fetch)
const MAX_BLOCKS = 24;      // LRU cap per source (~24 MB)
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function fourcc(u8, off) {
  return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
}

function readBox(dv, u8, off, end) {
  if (off + 8 > end) return null;
  let size = dv.getUint32(off);
  const type = fourcc(u8, off + 4);
  let hdr = 8;
  if (size === 1) {
    if (off + 16 > end) return null;
    size = Number(dv.getBigUint64(off + 8));
    hdr = 16;
  } else if (size === 0) {
    size = end - off;
  }
  if (size < hdr || off + size > end) return null;
  return { type, start: off, data: off + hdr, end: off + size, size };
}

function findBoxes(dv, u8, start, end, wanted) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    const b = readBox(dv, u8, off, end);
    if (!b) break;
    if (!wanted || b.type === wanted) out.push(b);
    off = b.end;
  }
  return out;
}

function findBox(dv, u8, start, end, wanted) {
  let off = start;
  while (off + 8 <= end) {
    const b = readBox(dv, u8, off, end);
    if (!b) break;
    if (b.type === wanted) return b;
    off = b.end;
  }
  return null;
}

/** Reads an MP4 descriptor header (tag + expandable 7-bit length) inside esds. */
function readDesc(u8, off, end) {
  if (off + 2 > end) return null;
  const tag = u8[off++];
  let len = 0;
  for (let i = 0; i < 4 && off < end; i++) {
    const b = u8[off++];
    len = (len << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) break;
  }
  return { tag, start: off, end: Math.min(end, off + len) };
}

function parseEsds(u8, start, end) {
  // FullBox: 4 bytes version/flags, then ES_Descriptor (tag 0x03).
  let off = start + 4;
  const es = readDesc(u8, off, end);
  if (!es || es.tag !== 0x03) return null;
  off = es.start + 2; // ES_ID
  const flags = u8[off++];
  if (flags & 0x80) off += 2;
  if (flags & 0x40) off += 1 + u8[off];
  if (flags & 0x20) off += 2;
  while (off < es.end) {
    const d = readDesc(u8, off, es.end);
    if (!d) break;
    if (d.tag === 0x04) {
      // DecoderConfigDescriptor: objectTypeIndication (1) + streamType/buf/bitrate (12) + children
      const oti = u8[d.start];
      let c = d.start + 13;
      while (c < d.end) {
        const sub = readDesc(u8, c, d.end);
        if (!sub) break;
        if (sub.tag === 0x05) {
          const asc = u8.slice(sub.start, sub.end);
          const aot = asc.length ? (asc[0] >> 3) : 2;
          const rateIdx = asc.length >= 2 ? ((asc[0] & 0x07) << 1) | (asc[1] >> 7) : -1;
          const chans = asc.length >= 2 ? (asc[1] >> 3) & 0x0f : 0;
          const codec = oti === 0x40 ? `mp4a.40.${aot}` : `mp4a.${oti.toString(16)}`;
          return { codec, description: asc, sampleRate: AAC_RATES[rateIdx] || 0, channels: chans };
        }
        c = sub.end;
      }
    }
    off = d.end;
  }
  return null;
}

function parseStsd(dv, u8, box, kind) {
  const count = dv.getUint32(box.data + 4);
  if (!count) return null;
  const entry = readBox(dv, u8, box.data + 8, box.end);
  if (!entry) return null;
  if (kind === 'vide') {
    const width = dv.getUint16(entry.data + 24);
    const height = dv.getUint16(entry.data + 26);
    const avcC = findBox(dv, u8, entry.data + 78, entry.end, 'avcC');
    if (avcC) {
      const desc = u8.slice(avcC.data, avcC.end);
      const hex = (b) => b.toString(16).padStart(2, '0');
      const codec = `avc1.${hex(desc[1])}${hex(desc[2])}${hex(desc[3])}`;
      return { codec, description: desc, width, height };
    }
    return null;
  }
  if (kind === 'soun') {
    const channels = dv.getUint16(entry.data + 16);
    const sampleRate = dv.getUint32(entry.data + 24) >>> 16;
    const esds = findBox(dv, u8, entry.data + 28, entry.end, 'esds');
    if (esds) {
      const info = parseEsds(u8, esds.data, esds.end);
      if (info) {
        return {
          codec: info.codec,
          description: info.description,
          sampleRate: info.sampleRate || sampleRate,
          channels: info.channels || channels,
        };
      }
    }
    return null;
  }
  return null;
}

function parseElst(dv, box, movieScale, trackScale) {
  const ver = dv.getUint8(box.data);
  const count = dv.getUint32(box.data + 4);
  let off = box.data + 8;
  let emptyShift = 0;
  for (let i = 0; i < count; i++) {
    let segDur, mediaTime;
    if (ver === 1) {
      segDur = Number(dv.getBigUint64(off));
      mediaTime = Number(dv.getBigInt64(off + 8));
      off += 20;
    } else {
      segDur = dv.getUint32(off);
      mediaTime = dv.getInt32(off + 4);
      off += 12;
    }
    if (mediaTime === -1) {
      emptyShift += segDur / movieScale;
    } else {
      return emptyShift - mediaTime / trackScale;
    }
  }
  return 0;
}

function parseTrack(dv, u8, trak, movieScale) {
  const mdia = findBox(dv, u8, trak.data, trak.end, 'mdia');
  if (!mdia) return null;
  const hdlr = findBox(dv, u8, mdia.data, mdia.end, 'hdlr');
  if (!hdlr) return null;
  const kind = fourcc(u8, hdlr.data + 8);
  if (kind !== 'vide' && kind !== 'soun') return null;

  const mdhd = findBox(dv, u8, mdia.data, mdia.end, 'mdhd');
  if (!mdhd) return null;
  const ver = dv.getUint8(mdhd.data);
  const timescale = ver === 1 ? dv.getUint32(mdhd.data + 20) : dv.getUint32(mdhd.data + 12);
  const rawDur = ver === 1 ? Number(dv.getBigUint64(mdhd.data + 24)) : dv.getUint32(mdhd.data + 16);

  let ptsShift = 0;
  const edts = findBox(dv, u8, trak.data, trak.end, 'edts');
  if (edts) {
    const elst = findBox(dv, u8, edts.data, edts.end, 'elst');
    if (elst) ptsShift = parseElst(dv, elst, movieScale, timescale);
  }

  const minf = findBox(dv, u8, mdia.data, mdia.end, 'minf');
  const stbl = minf && findBox(dv, u8, minf.data, minf.end, 'stbl');
  if (!stbl) return null;

  const stsd = findBox(dv, u8, stbl.data, stbl.end, 'stsd');
  const stts = findBox(dv, u8, stbl.data, stbl.end, 'stts');
  const stsc = findBox(dv, u8, stbl.data, stbl.end, 'stsc');
  const stsz = findBox(dv, u8, stbl.data, stbl.end, 'stsz');
  const stco = findBox(dv, u8, stbl.data, stbl.end, 'stco');
  const co64 = findBox(dv, u8, stbl.data, stbl.end, 'co64');
  if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) return null;

  const cfg = parseStsd(dv, u8, stsd, kind);
  if (!cfg) return null;

  // Sample sizes (stsz)
  const fixedSize = dv.getUint32(stsz.data + 4);
  const n = dv.getUint32(stsz.data + 8);
  const sizes = new Uint32Array(n);
  if (fixedSize) {
    sizes.fill(fixedSize);
  } else {
    let o = stsz.data + 12;
    for (let i = 0; i < n; i++, o += 4) sizes[i] = dv.getUint32(o);
  }

  // Chunk offsets (stco / co64)
  const chunkBox = stco || co64;
  const nChunks = dv.getUint32(chunkBox.data + 4);
  const chunkOff = new Float64Array(nChunks);
  if (stco) {
    let o = stco.data + 8;
    for (let i = 0; i < nChunks; i++, o += 4) chunkOff[i] = dv.getUint32(o);
  } else {
    let o = co64.data + 8;
    for (let i = 0; i < nChunks; i++, o += 8) chunkOff[i] = Number(dv.getBigUint64(o));
  }

  // Sample-to-chunk -> byte offset of every sample
  const offsets = new Float64Array(n);
  const stscN = dv.getUint32(stsc.data + 4);
  const stscFirst = new Uint32Array(stscN);
  const stscCount = new Uint32Array(stscN);
  for (let i = 0, o = stsc.data + 8; i < stscN; i++, o += 12) {
    stscFirst[i] = dv.getUint32(o);
    stscCount[i] = dv.getUint32(o + 4);
  }
  let sIdx = 0;
  for (let r = 0; r < stscN && sIdx < n; r++) {
    const firstChunk = stscFirst[r] - 1;
    const nextChunk = r + 1 < stscN ? stscFirst[r + 1] - 1 : nChunks;
    const perChunk = stscCount[r];
    for (let c = firstChunk; c < nextChunk && sIdx < n; c++) {
      let bytePos = chunkOff[c];
      for (let k = 0; k < perChunk && sIdx < n; k++, sIdx++) {
        offsets[sIdx] = bytePos;
        bytePos += sizes[sIdx];
      }
    }
  }

  // Decode times & durations (stts)
  const dts = new Float64Array(n);
  const dur = new Float32Array(n);
  const sttsN = dv.getUint32(stts.data + 4);
  let curTicks = 0;
  let si = 0;
  for (let i = 0, o = stts.data + 8; i < sttsN && si < n; i++, o += 8) {
    const cnt = dv.getUint32(o);
    const delta = dv.getUint32(o + 4);
    const dSec = delta / timescale;
    for (let k = 0; k < cnt && si < n; k++, si++) {
      dts[si] = curTicks / timescale + ptsShift;
      dur[si] = dSec;
      curTicks += delta;
    }
  }

  // Composition offsets (ctts, if B-frames are present)
  const pts = new Float64Array(dts);
  const ctts = findBox(dv, u8, stbl.data, stbl.end, 'ctts');
  if (ctts) {
    const cVer = dv.getUint8(ctts.data);
    const cN = dv.getUint32(ctts.data + 4);
    let ci = 0;
    for (let i = 0, o = ctts.data + 8; i < cN && ci < n; i++, o += 8) {
      const cnt = dv.getUint32(o);
      const offTicks = cVer === 1 ? dv.getInt32(o + 4) : dv.getUint32(o + 4);
      const offSec = offTicks / timescale;
      for (let k = 0; k < cnt && ci < n; k++, ci++) pts[ci] += offSec;
    }
  }

  // Sync samples (stss): keyframes
  const isKey = new Uint8Array(n);
  const stss = findBox(dv, u8, stbl.data, stbl.end, 'stss');
  if (stss) {
    const kN = dv.getUint32(stss.data + 4);
    for (let i = 0, o = stss.data + 8; i < kN; i++, o += 4) {
      const idx = dv.getUint32(o) - 1;
      if (idx >= 0 && idx < n) isKey[idx] = 1;
    }
  } else {
    isKey.fill(1);
  }
  const keyIdx = new Int32Array(n);
  let lastKey = 0;
  for (let i = 0; i < n; i++) {
    if (isKey[i]) lastKey = i;
    keyIdx[i] = lastKey;
  }

  return { kind, ...cfg, timescale, duration: rawDur / timescale, ptsShift, count: n, dts, pts, dur, offsets, sizes, isKey, keyIdx };
}

/** Parses a buffer containing a `moov` box (starts at offset 0 of `moov` box header). */
export function parseMoov(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const moov = readBox(dv, u8, 0, u8.byteLength);
  if (!moov || moov.type !== 'moov') throw new Error('expected moov box');
  const mvhd = findBox(dv, u8, moov.data, moov.end, 'mvhd');
  if (!mvhd) throw new Error('missing mvhd');
  const mVer = dv.getUint8(mvhd.data);
  const movieScale = mVer === 1 ? dv.getUint32(mvhd.data + 20) : dv.getUint32(mvhd.data + 12);
  const movieDur = (mVer === 1 ? Number(dv.getBigUint64(mvhd.data + 24)) : dv.getUint32(mvhd.data + 16)) / movieScale;
  let video = null, audio = null;
  for (const trak of findBoxes(dv, u8, moov.data, moov.end, 'trak')) {
    const t = parseTrack(dv, u8, trak, movieScale);
    if (!t) continue;
    if (t.kind === 'vide' && !video) video = t;
    if (t.kind === 'soun' && !audio) audio = t;
  }
  return { duration: movieDur, video, audio };
}

/** Latest sample index with pts[i] <= t + eps (or 0 if before first sample). */
export function sampleAt(track, t, eps = 1e-4) {
  const n = track.count;
  if (!n) return -1;
  const pts = track.pts;
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (pts[m] <= t + eps) lo = m;
    else hi = m - 1;
  }
  return lo;
}

/** Block-cached HTTP Range reader for an MP4 file. */
export async function openMp4(url) {
  const blocks = new Map(); // blockIndex -> Uint8Array (insertion order = LRU)
  const inflight = new Map();
  let fileSize = 0;

  async function fetchRange(start, endInclusive) {
    const r = await fetch(url, { headers: { Range: `bytes=${start}-${endInclusive}` } });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(r.headers.get('Content-Range') || '');
    const total = Number(match?.[3]);
    const end = Math.min(endInclusive, total - 1);
    const whole = r.status === 200 && start === 0 && !fileSize;
    if (whole ? Number(r.headers.get('Content-Length')) > endInclusive + 1 :
        r.status !== 206 || !Number.isSafeInteger(total) || total <= start ||
        Number(match[1]) !== start || Number(match[2]) !== end || (fileSize && total !== fileSize)) {
      await r.body?.cancel();
      throw new Error('Invalid media range or changed file size');
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    if (whole ? buf.length > endInclusive + 1 : buf.length !== end - start + 1) {
      throw new Error('Incomplete or oversized media range');
    }
    fileSize = whole ? buf.length : total;
    return buf;
  }

  function putBlock(idx, data) {
    if (blocks.has(idx)) blocks.delete(idx);
    blocks.set(idx, data);
    while (blocks.size > MAX_BLOCKS) {
      const oldest = blocks.keys().next().value;
      blocks.delete(oldest);
    }
  }

  function getBlock(idx) {
    if (blocks.has(idx)) {
      const d = blocks.get(idx);
      blocks.delete(idx);
      blocks.set(idx, d);
      return Promise.resolve(d);
    }
    if (inflight.has(idx)) return inflight.get(idx);
    const start = idx * BLOCK_SIZE;
    if (fileSize && start >= fileSize) return Promise.resolve(new Uint8Array(0));
    const end = fileSize ? Math.min(fileSize - 1, start + BLOCK_SIZE - 1) : start + BLOCK_SIZE - 1;
    const p = fetchRange(start, end).then((buf) => {
      inflight.delete(idx);
      putBlock(idx, buf);
      return buf;
    }, (e) => {
      inflight.delete(idx);
      throw e;
    });
    inflight.set(idx, p);
    return p;
  }

  // Locate and parse the moov box (faststart files have it right at the front, usually < 256 KB).
  const head = await getBlock(0);
  const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let off = 0, moovBuf = null;
  while (off + 8 <= head.byteLength) {
    let size = hdv.getUint32(off);
    const type = fourcc(head, off + 4);
    if (size === 1 && off + 16 <= head.byteLength) size = Number(hdv.getBigUint64(off + 8));
    else if (size === 0 && fileSize) size = fileSize - off;
    if (size < 8) break;
    if (type === 'moov') {
      if (off + size <= head.byteLength) {
        moovBuf = head.subarray(off, off + size);
      } else {
        moovBuf = await fetchRange(off, off + size - 1);
      }
      break;
    }
    off += size;
  }
  // Fallback for non-faststart MP4s where moov sits at the end of the file.
  if (!moovBuf && fileSize > off) {
    let pos = off;
    while (pos + 8 <= fileSize) {
      const hdr = await fetchRange(pos, Math.min(fileSize - 1, pos + 15));
      const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
      let size = dv.getUint32(0);
      const type = fourcc(hdr, 4);
      if (size === 1 && hdr.byteLength >= 16) size = Number(dv.getBigUint64(8));
      else if (size === 0) size = fileSize - pos;
      if (size < 8) break;
      if (type === 'moov') {
        moovBuf = await fetchRange(pos, pos + size - 1);
        break;
      }
      pos += size;
    }
  }
  if (!moovBuf) throw new Error(`no moov box in ${url}`);
  const info = parseMoov(moovBuf);

  async function read(offset, size) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) ||
        offset < 0 || size < 0 || offset + size > fileSize) throw new RangeError('Sample outside media file');
    if (!size) return new Uint8Array(0);
    const b0 = Math.floor(offset / BLOCK_SIZE);
    const b1 = Math.floor((offset + size - 1) / BLOCK_SIZE);
    if (b0 === b1) {
      const blk = await getBlock(b0);
      const rel = offset - b0 * BLOCK_SIZE;
      return blk.subarray(rel, rel + size);
    }
    const out = new Uint8Array(size);
    let wrote = 0;
    for (let b = b0; b <= b1; b++) {
      const blk = await getBlock(b);
      const bStart = b * BLOCK_SIZE;
      const from = Math.max(0, offset - bStart);
      const take = Math.min(blk.byteLength - from, size - wrote);
      out.set(blk.subarray(from, from + take), wrote);
      wrote += take;
    }
    return out;
  }

  function prefetch(offset) {
    const b = Math.floor(offset / BLOCK_SIZE);
    if (!blocks.has(b) && !inflight.has(b) && (!fileSize || b * BLOCK_SIZE < fileSize)) {
      getBlock(b).catch(() => {});
    }
  }

  function clearCache() { blocks.clear(); }

  return { url, fileSize, ...info, read, prefetch, clearCache };
}
