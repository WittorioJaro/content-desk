// Small shared helpers: running processes, JSON files, time formatting.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class UserError extends Error {}

/** Runs a command, resolves with { code, stdout, stderr }. Rejects only if it can't start. */
export function run(cmd, args, { cwd, input, onStderr, onStdout, env } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; onStdout?.(String(d)); });
    p.stderr.on('data', (d) => { err += d; onStderr?.(String(d)); });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stdout: out, stderr: err }));
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}

/**
 * macOS `open`: an app, a folder or a server. Automated runs (WD_E2E=1, which the app hands down, see
 * app/desktop/src/opener.rs) open nothing on the Mac they run on.
 */
export async function openWith(args) {
  if (process.env.WD_E2E === '1') return { code: 0, stdout: '', stderr: '', skipped: true };
  return run('/usr/bin/open', args);
}

/** Like run, but throws with the tail of stderr on a non-zero exit. */
export async function must(cmd, args, opts) {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) {
    const tail = r.stderr.trim().split('\n').slice(-12).join('\n');
    throw new Error(`${path.basename(cmd)} failed (exit ${r.code}):\n${tail}`);
  }
  return r;
}

export function which(name) {
  const r = spawnSync('/bin/sh', ['-lc', `command -v ${name}`], { encoding: 'utf8' });
  const p = r.stdout.trim();
  if (p) return p;
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', `${process.env.HOME}/.local/bin`]) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

export const FFMPEG = () => which('ffmpeg') || 'ffmpeg';
export const FFPROBE = () => which('ffprobe') || 'ffprobe';

export function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (fallback !== undefined) return fallback;
    throw new UserError(`Can't read ${file}: ${e.message}`);
  }
}

/** Atomic JSON write (temp file + rename), pretty-printed. */
export function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** 83.456 -> "01:23.456" (or "1:02:03.456" past an hour). */
export function tc(sec, ms = true) {
  const s = Math.max(0, sec || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = s - Math.floor(s / 60) * 60;
  const ss = ms ? r.toFixed(3).padStart(6, '0') : String(Math.floor(r)).padStart(2, '0');
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m).padStart(2, '0')) + ':' + ss;
}

/** "01:23.4", "83.4", "1:02:03" -> seconds. */
export function parseTime(v) {
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?s?$/.test(s)) return parseFloat(s);
  const parts = s.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) throw new UserError(`Not a time: ${v}`);
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export const round3 = (x) => Math.round(x * 1000) / 1000;
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Short, stable id from a string (for cache keys). */
export async function hashKey(s) {
  const c = await import('node:crypto');
  return c.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

export function slug(s, max = 40) {
  return String(s).toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').slice(0, max) || 'item';
}
