import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { dataRoot, EDITOR_ROOT } from './config.mjs';
import { probe } from './media.mjs';
import { verifyExport } from './export-file.mjs';
import { fpsRational } from './render.mjs';
import { layout } from '../../app/ui/shared/timeline.mjs';
import { readJSON, writeJSON, UserError } from './util.mjs';

const settings = () => path.join(dataRoot(), 'archive.json');
const configured = () => readJSON(settings(), {}).destination || '';
const hostPattern = /^(?:[\w][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function destination(value) {
  const text = String(value || '').trim();
  if (!/[\x00-\x1f]/.test(text) && (/^(?:~)?\//.test(text) ||
      (hostPattern.test(text.split(':')[0]) && /^[^:]+:~?\//.test(text)))) return text;
  throw new UserError('Enter an existing folder such as /Volumes/Video or homeserver:~/backups.');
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

export async function archive(P, action, flags) {
  if (process.env.CDEDIT_AGENT) throw new UserError('Only the user can configure or send project archives.');
  if (action === 'discover') return { choices: await discover() };
  if (action === 'mount') {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.local$/i.test(flags.host)) throw new UserError('Invalid Bonjour host.');
    await new Promise((resolve, reject) => execFile('/usr/bin/open', ['smb://' + flags.host], err => err ? reject(err) : resolve()));
    return { opened: true };
  }
  if (action === 'save') {
    const config = { destination: destination(flags.destination) };
    writeJSON(settings(), config);
    return config;
  }
  const exports = await exportInfo(P, readJSON(P.timeline));
  if (action === 'status') return { destination: configured(), exports };
  if (action !== 'send') throw new UserError('Use archive status, discover, save or send.');
  if (!exports.some(e => e.final)) throw new UserError('Export the full video at timeline resolution first.');
  const target = destination(configured());
  if (target !== flags.destination) throw new UserError('Archive destination changed. Reopen Export to check it.');
  await new Promise((resolve, reject) => {
    const child = spawn('python3', [path.join(EDITOR_ROOT, 'native/archive.py'), P.root, target], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new UserError('Archive transfer failed. Local files are unchanged.')));
  });
}
