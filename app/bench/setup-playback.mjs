#!/usr/bin/env node
// Prepares an isolated Content Desk home + project copy for playback benchmarking so real user data is never touched.
//
//   node app/bench/setup-playback.mjs <source-project-dir> <out-dir>
//
// Creates <out-dir>/home (CONTENT_DESK_HOME) and <out-dir>/projects/Test Project (copied Edit/ + stub Recordings/).
import fs from 'node:fs';
import path from 'node:path';

const src = process.argv[2] || path.join(process.env.HOME, 'Movies/Content Desk/Test Project');
const out = path.resolve(process.argv[3] || '/tmp/wd-playback-fixture');
if (!fs.existsSync(path.join(src, 'Edit/edit.json'))) {
  console.error(`Missing Edit/edit.json in ${src}`);
  process.exit(1);
}

const homeDir = path.join(out, 'home');
const projDir = path.join(out, 'projects', 'Test Project');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.mkdirSync(out, { mode: 0o700 });
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });

// Playback needs proxies and scene assets. Never bring over render chunks or links to live media.
const edit = path.join(src, 'Edit');
fs.cpSync(edit, path.join(projDir, 'Edit'), {
  recursive: true, mode: fs.constants.COPYFILE_FICLONE,
  filter: file => file !== path.join(edit, 'work') && !fs.lstatSync(file).isSymbolicLink(),
});
if (fs.existsSync(path.join(src, 'Video.md'))) {
  fs.copyFileSync(path.join(src, 'Video.md'), path.join(projDir, 'Video.md'));
}

// Create lightweight stubs for Recordings/TAKE_*/TAKE_*.mov so editjob.rs sees the takes without copying multi-GB raw files.
const recSrc = path.join(src, 'Recordings');
if (fs.existsSync(recSrc)) {
  for (const name of fs.readdirSync(recSrc)) {
    if (!name.startsWith('TAKE_')) continue;
    const dstTake = path.join(projDir, 'Recordings', name);
    fs.mkdirSync(dstTake, { recursive: true });
    fs.writeFileSync(path.join(dstTake, `${name}.mov`), '');
  }
}

const pieceId = 'P0000000-0000-4000-8000-000000000001';
const refNow = Date.now() / 1000 - 978307200;
fs.writeFileSync(path.join(homeDir, 'state.json'), JSON.stringify({
  articles: [{
    id: pieceId,
    title: 'Test Project',
    created: refNow - 3600,
    updated: refNow,
    body: 'Playback benchmark fixture.',
    youtube: { title: 'Test Project', body: 'Playback benchmark fixture.' },
  }],
  ideas: [],
  taste: { by: 'Bench', updated: refNow, text: '' },
  accountability: { dailyGoal: 500, byDevice: {} },
  tombstones: {},
}, null, 2));

fs.writeFileSync(path.join(homeDir, 'projects.json'), JSON.stringify({
  root: path.join(out, 'projects'),
  folders: { [pieceId]: projDir },
}, null, 2));

console.log(JSON.stringify({ home: homeDir, project: projDir, pieceId }));
