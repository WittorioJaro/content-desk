// Several projects are edited at the same time, each by its own agent running its own cdedit. What they share on
// this Mac (the B-roll index, motion usage, settings, compiled helpers, brand fonts, the screen itself) goes
// through here, so one never drops what another just wrote or reads a file that is only half there.
import fs from 'node:fs';
import path from 'node:path';

// macOS takes an advisory lock while opening. It's released when the descriptor closes, also after a crash.
const mac = process.platform === 'darwin';
const EXLOCK = mac ? 0x20 : 0, NONBLOCK = mac ? fs.constants.O_NONBLOCK : 0;
const FLAGS = fs.constants.O_CREAT | fs.constants.O_RDWR;

function open(lock, flags) {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  return fs.openSync(lock, FLAGS | flags, 0o600);
}

/** Reads, changes and writes `file` as one step: `fn` runs while no other cdedit can be doing the same. */
export function withLock(file, fn) {
  const fd = open(`${file}.lock`, EXLOCK);
  try { return fn(); } finally { fs.closeSync(fd); }
}

/** Runs a long async `fn` alone on this Mac (recording the screen: one window can be in front at a time). */
export async function alone(lock, fn, { onWait = () => {}, every = 500 } = {}) {
  let fd = null;
  for (let told = false; fd == null;) {
    try { fd = open(lock, EXLOCK | NONBLOCK); } catch (e) {
      if (!['EAGAIN', 'EWOULDBLOCK'].includes(e.code)) throw e;
      if (!told) { told = true; onWait(); }
      await new Promise((r) => setTimeout(r, every));
    }
  }
  try { return await fn(); } finally { fs.closeSync(fd); }
}

/** A temporary name next to `file`, with its extension, that no other process uses. */
export function partial(file) {
  const ext = path.extname(file);
  return `${file.slice(0, file.length - ext.length)}.partial-${process.pid}${ext}`;
}

/** `make(tmp)` writes a file that is only ever seen whole. Two processes may both make it: the last one wins. */
export function makeWhole(file, make) {
  const tmp = partial(file);
  const done = (r) => { if (fs.existsSync(tmp)) fs.renameSync(tmp, file); return r; };
  const drop = () => fs.rmSync(tmp, { force: true });
  let r;
  try { r = make(tmp); } catch (e) { drop(); throw e; }
  return r?.then ? r.then(done).finally(drop) : done(r);
}
