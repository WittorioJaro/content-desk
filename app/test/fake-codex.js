#!/usr/bin/env node
// Stand-in for the Codex CLI in tests. Records what it was sent, "generates" a 5:2 PNG into
// $CODEX_HOME/generated_images/<run>/ like Codex's image tool, and replies with its path.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { png } = require('./png');

const args = process.argv.slice(2);
const out = args[args.indexOf('-o') + 1];
let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, prompt, tmpdir: process.env.TMPDIR }) + '\n');
  if (process.env.FAKE_CODEX_FAIL) { process.stderr.write('ERROR: pretend failure\n'); process.exit(1); }
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const dir = path.join(home, 'generated_images', `run-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `exec-${process.pid}.png`);
  const isYT = /16:9|YouTube/.test(prompt);
  const color = /Bold geometric|High-contrast hero/.test(prompt) ? [200, 60, 30] : /Atmospheric|Cinematic curiosity/.test(prompt) ? [20, 40, 70] : [180, 160, 130];
  setTimeout(() => {
    fs.writeFileSync(file, png(isYT ? 320 : 500, isYT ? 180 : 200, color));
    fs.writeFileSync(out, process.env.FAKE_CODEX_REPLY || file);
    process.exit(0);
  }, Number(process.env.FAKE_CODEX_DELAY || 300));
});
