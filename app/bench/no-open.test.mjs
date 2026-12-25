// Checks must never leave Finder windows (or a browser) open on the Mac they run on. Opening things goes through
// one guarded place per language; this fails when code opens something around it, or a check forgets to say
// that it is automated. publish.sh also compares the real Finder windows before and after.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../', import.meta.url));
const SKIP = new Set(['node_modules', 'target', 'build', '.build', '.git', 'Assets.xcassets']);
const files = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
  const f = path.join(dir, e.name);
  if (e.isDirectory()) return SKIP.has(e.name) ? [] : files(f);
  return /\.(rs|swift|mjs|js|py|sh)$/.test(e.name) ? [f] : [];
});
const code = ['app', 'editor', 'recorder', 'Sources', 'scripts'].flatMap(files);
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const GUARDS = {
  'app/desktop/src/opener.rs': 'if automated() {',
  'editor/lib/util.mjs': "if (process.env.WD_E2E === '1') return",
  'recorder/Engine/TakeManager.swift': 'environment["WD_E2E"] == "1" { return',
};
const OPENS = /\/usr\/bin\/open\b|\bNSWorkspace\b|activateFileViewerSelecting|\b(?:Command::new|spawn|spawnSync|execFile|execFileSync|run|must)\(\s*["'`]open["'`]|tell application "Finder"|tauri_plugin_(?:opener|shell)/;
const lines = (f) => read(f).split('\n').filter((l) => OPENS.test(l) && !/^\s*(\/\/|#|\*)/.test(l));

test('only the guarded openers open Finder, a browser or an app', () => {
  assert.ok(code.length > 80, 'found the source');
  const self = path.relative(root, fileURLToPath(import.meta.url));
  assert.deepEqual(code.filter((f) => f !== self && lines(f).length).sort(), Object.keys(GUARDS).sort());
});

test('each opener checks for an automated run first', () => {
  for (const [f, guard] of Object.entries(GUARDS)) {
    const s = read(f), first = s.indexOf(lines(f)[0]);
    assert.ok(s.includes(guard) && s.indexOf(guard) < first, `${f}: “${guard}” comes before anything is opened`);
  }
  assert.equal(lines('app/desktop/src/opener.rs').length, 1);
  assert.equal(lines('editor/lib/util.mjs').length, 1);
  // Both are in reveal(), after its guard.
  const swift = read('recorder/Engine/TakeManager.swift');
  const reveal = swift.slice(swift.indexOf('func reveal('), swift.indexOf('\n    }\n', swift.indexOf('func reveal(')));
  assert.equal(lines('recorder/Engine/TakeManager.swift').length, reveal.split('\n').filter((l) => OPENS.test(l)).length);
});

test('every script that starts the app says it is automated', () => {
  const starts = code.filter((f) => /\.(sh|py)$/.test(f) && /WD_BENCH=|WD_SHOTS=|WD_PLAYBACK=/.test(read(f)));
  assert.ok(starts.length >= 5, starts.join());
  for (const f of starts) assert.match(read(f), /WD_E2E='?1/, f);
  for (const l of read('Makefile').split('\n').filter((x) => /WD_(BENCH|SHOTS|PLAYBACK)=/.test(x))) assert.match(l, /WD_E2E=1/);
});

test('the toolkit opens nothing in an automated run', () => {
  const js = "import('./editor/lib/util.mjs').then(async (u) => console.log(JSON.stringify(await u.openWith(['/no/such/folder']))))";
  const go = (WD_E2E) => JSON.parse(spawnSync(process.execPath, ['-e', js], { cwd: root, encoding: 'utf8', env: { ...process.env, WD_E2E } }).stdout);
  assert.equal(go('1').skipped, true);
  // Otherwise it really asks macOS (which has no such folder to show).
  if (process.platform === 'darwin') assert.notEqual(go('').code, 0);
});
