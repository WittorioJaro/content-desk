import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { dataRoot, EDITOR_ROOT } from './config.mjs';
import { probe } from './media.mjs';
import { verifyExport } from './export-file.mjs';
import { fpsRational } from './render.mjs';
import { layout } from '../../app/ui/shared/timeline.mjs';
import { openWith, readJSON, writeJSON, UserError } from './util.mjs';

const settings = () => path.join(dataRoot(), 'archive.json');
const config = () => readJSON(settings(), {});
/** What marking the video posted does: nothing unless you ask for it. */
export const ON_POSTED = ['off', 'archive', 'offload'];
const onPosted = () => (ON_POSTED.includes(config().onPosted) ? config().onPosted : 'off');
const hostPattern = /^(?:[\w][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function destination(value) {
  const text = String(value || '').trim();
  if (!/[\x00-\x1f]/.test(text) && (/^(?:~)?\//.test(text) ||
      (hostPattern.test(text.split(':')[0]) && /^[^:]+:~?\//.test(text)))) return text;
  throw new UserError('Enter an existing folder such as /Volumes/Video or my-server:~/backups.');
}

// Bonjour browse and lookup stay open until stopped. Bound both the wait and fan-out.
function dns(args, timeout) {
  return new Promise(resolve => execFile('/usr/bin/dns-sd', args, { timeout }, (_, stdout) => resolve(stdout)));
}

async function browse(type) {
  const lines = await dns(['-B', type, 'local.'], 2300);
  const names = new Set([...lines.matchAll(/\bAdd\s+\d+\s+\d+\s+local\.\s+\S+\s+(.+)$/gm)].map(m => m[1].trim()));
  return Promise.all([...names].slice(0, 20).map(async name => {
    const lookup = await dns(['-L', name, type, 'local.'], 1300);
    const match = /can be reached at ([\w.-]+)\.:(\d+)/.exec(lookup);
    if (!match || !hostPattern.test(match[1])) return null;
    const host = match[1];
    if (type === '_smb._tcp') return { label: name + ' · SMB', smb: host };
    if (match[2] === '22') return { label: name + ' · SSH', value: host + ':~/' };
  }));
}

export async function discover() {
  const choices = [];
  if (fs.existsSync('/Volumes')) {
    for (const dir of fs.readdirSync('/Volumes', { withFileTypes: true })) {
      if (dir.isDirectory() && dir.name !== 'Recovery' && !dir.name.startsWith('.')) choices.push({ label: dir.name + ' · Mounted', value: '/Volumes/' + dir.name });
    }
  }
  const config = path.join(os.homedir(), '.ssh/config');
  if (fs.existsSync(config)) {
    for (const [, names] of fs.readFileSync(config, 'utf8').matchAll(/^\s*Host[ \t]+([^#\n]+)/gmi)) {
      for (const host of names.trim().split(/\s+/).filter(h => hostPattern.test(h))) {
        choices.push({ label: host + ' · SSH alias', value: host + ':~/' });
      }
    }
  }
  const found = await Promise.all(['_ssh._tcp', '_smb._tcp'].map(browse));
  return choices.concat(found.flat().filter(Boolean));
}

export async function exportInfo(P, edit) {
  if (!fs.existsSync(P.exports)) return [];
  const duration = layout(edit).duration;
  const [num, den = 1] = fpsRational(edit.fps).split('/').map(Number);
  const fps = num / den;
  const entries = fs.readdirSync(P.exports, {withFileTypes:true})
    .filter(e => e.isFile() && /\.(mp4|mov)$/i.test(e.name))
    .map(e => ({ name:e.name, file:path.join(P.exports, e.name) }))
    .map(e => ({ ...e, time:fs.statSync(e.file).mtimeMs })).sort((a,b) => b.time - a.time);
  const results = [];
  for (const {name, file} of entries) {
    try {
      const { video } = await probe(file);
      if (!video) continue;
      const item = { name, width: video.width, height: video.height, final: false };
      results.push(item);
      if (video.width !== edit.width || video.height !== edit.height || /\(draft\)/i.test(name)) continue;
      await verifyExport(file, Math.round(duration * fps), fps);
      item.final = true;
    } catch { /* An incomplete or unreadable movie cannot enable archiving. */ }
  }
  return results;
}

// The project's own record of its last snapshot. It travels with the folder and stays out of snapshots.
const recordFile = P => path.join(P.root, '.desk-archive.json');
export const archiveRecord = P => readJSON(recordFile(P), null);

/** Puts back media a killed offload had gathered but not moved to the Trash yet. */
export function recoverOffload(root) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const pid = /^\.desk-offload-([1-9]\d{0,9})-/.exec(entry.name)?.[1];
    if (!pid || !entry.isDirectory()) continue;
    try { process.kill(Number(pid), 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
    const staging = path.join(root, entry.name);
    for (const bundle of fs.readdirSync(staging)) {
      const from = path.join(staging, bundle);
      for (const name of fs.readdirSync(from)) {
        if (!fs.existsSync(path.join(root, name))) fs.renameSync(path.join(from, name), path.join(root, name));
      }
      try { fs.rmdirSync(from); } catch { /* Something is still inside. Leave it for the person. */ }
    }
    try { fs.rmdirSync(staging); } catch {}
  }
}

/** Runs archive.py, passing its progress on. Resolves with its last line. */
function transfer(args, failure) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [path.join(EDITOR_ROOT, 'native/archive.py'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let rest = '', last = '', err = '';
    child.stdout.setEncoding('utf8').on('data', data => {
      const lines = (rest + data).split('\n');
      rest = lines.pop();
      for (const line of lines) { last = line; if (line.includes('"percent"')) console.log(line); }
    });
    child.stderr.setEncoding('utf8').on('data', data => { err += data; });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal));
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) try { return resolve(JSON.parse(last)); } catch {}
      reject(new UserError(err.trim().split('\n').pop() || failure));
    });
  });
}

async function send(P, target) {
  const result = await transfer(['send', P.root, target], 'Archive transfer failed. Local files are unchanged.');
  writeJSON(recordFile(P), { destination: target, path: result.path, count: result.count, bytes: result.bytes, at: new Date().toISOString(), offloaded: null });
  return result;
}

async function offload(P) {
  const record = archiveRecord(P);
  if (!record?.path) throw new UserError('Archive the project first.');
  const result = await transfer(['offload', P.root, record.destination, record.path], 'Local files are unchanged.');
  if (result.moved) writeJSON(recordFile(P), { ...record, offloaded: { at: new Date().toISOString(), freed: result.freed } });
  return result;
}

export async function archive(P, action, flags) {
  if (process.env.CDEDIT_AGENT) throw new UserError('Only the user can configure or send project archives.');
  if (action === 'discover') return { choices: await discover() };
  if (action === 'mount') {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.local$/i.test(flags.host)) throw new UserError('Invalid Bonjour host.');
    const opened = await openWith(['smb://' + flags.host]);
    if (opened.code !== 0) throw new UserError(opened.stderr.trim() || 'Finder could not open that server.');
    return { opened: true };
  }
  if (action === 'save') {
    const next = config();
    if (flags.destination != null) next.destination = destination(flags.destination);
    if (flags['on-posted'] != null) {
      if (!ON_POSTED.includes(flags['on-posted'])) throw new UserError('--on-posted is off, archive or offload.');
      if (flags['on-posted'] !== 'off' && !next.destination) throw new UserError('Set an archive destination first.');
      next.onPosted = flags['on-posted'];
    }
    writeJSON(settings(), next);
    return { destination: next.destination || '', onPosted: onPosted() };
  }
  recoverOffload(P.root);
  if (action === 'offload') return offload(P);
  if (action === 'restore') {
    const record = archiveRecord(P);
    if (!record?.path) throw new UserError('This project has no archive on record.');
    const result = await transfer(['restore', P.root, record.destination, record.path], 'Restore failed. The archive is unchanged.');
    writeJSON(recordFile(P), { ...record, offloaded: null });
    return result;
  }
  const edit = readJSON(P.timeline, null);
  const exports = edit ? await exportInfo(P, edit) : [];
  if (action === 'status') return { destination: config().destination || '', onPosted: onPosted(), record: archiveRecord(P), exports };
  if (action !== 'send' && action !== 'posted') throw new UserError('Use archive status, discover, save, send, offload, restore or posted.');
  if (action === 'posted') {
    if (onPosted() === 'off' || !config().destination) return { skipped: 'off' };
    if (archiveRecord(P)?.offloaded) return { skipped: 'offloaded' };
    // Marking it posted is always allowed. Without a finished export there is just nothing to archive yet.
    if (!exports.some(e => e.final)) return { skipped: 'no-export' };
  }
  if (!exports.some(e => e.final)) throw new UserError('Export the full video at timeline resolution first.');
  const target = destination(config().destination);
  if (action === 'send' && target !== flags.destination) throw new UserError('Archive destination changed. Reopen the project archive to check it.');
  const result = await send(P, target);
  if (action === 'posted' && onPosted() === 'offload') return { ...result, ...await offload(P) };
  return result;
}
