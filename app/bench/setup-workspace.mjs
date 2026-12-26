#!/usr/bin/env node
// A disposable workspace with several videos in different places, for workspace.sh. Made-up pictures and sound.
//   node app/bench/setup-workspace.mjs <out-dir>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { emptyEdit } from '../ui/shared/timeline.mjs';

const out = path.resolve(process.argv[2]);
const home = path.join(out, 'home'), root = path.join(out, 'projects');
fs.mkdirSync(home, { recursive: true });
const now = Date.now() / 1000 - 978307200;
const id = (n) => `P0000000-0000-4000-8000-00000000000${n}`;
const VIDEOS = [
  { n: 1, title: 'How I plan a week of videos', takes: 1, edited: true, short: 'the-monday-list', colors: ['#D9793F', '#2B2B60'] },
  { n: 2, title: 'The desk setup tour', takes: 1, edited: true, colors: ['#3DA68C', '#10242B'] },
  { n: 3, title: 'Three habits for clear writing', takes: 1, colors: ['#5A8CFF', '#20123A'] },
  { n: 4, title: 'Why I stopped multitasking', takes: 2, colors: ['#C9587A', '#1D1A18'] },
  { n: 5, title: 'Filming everything with a phone', takes: 1, failed: true, colors: ['#B0A040', '#1E2B14'] },
  { n: 6, title: 'Notes on pricing', takes: 0 },
  { n: 7, title: 'Last month’s video', takes: 1, edited: true, posted: true, colors: ['#777777', '#111111'] },
];
const words = 'A desk is a place where one thing happens at a time, and the rest of the room can wait. ';
const folders = {};
function timeline(dir, title, take) {
  const e = emptyEdit({ title, width: 640, height: 360 });
  e.sources.A1 = { path: `Recordings/${take}/${take}.mov`, duration: 12, width: 640, height: 360, fps: 30 };
  e.clips = [{ id: 'one', src: 'A1', in: 0.5, out: 5 }, { id: 'two', src: 'A1', in: 6, out: 11.5 }];
  e.overlays = [];
  fs.writeFileSync(path.join(dir, 'edit.json'), JSON.stringify(e, null, 2));
}
const shoot = (file, [a, b]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `gradients=s=640x360:c0=${a}:c1=${b}:d=12:r=30:speed=0.03`, '-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=12:a=0.08', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file]);
};
for (const v of VIDEOS) {
  // The one without a take gets the second one of 4 (workspace.js moves it there).
  fs.mkdirSync(path.join(out, 'agent'), { recursive: true });
  timeline(path.join(out, 'agent'), v.title, v.takes ? `TAKE_2026010${v.n}_100000` : 'TAKE_20260104_110000');
  fs.renameSync(path.join(out, 'agent/edit.json'), path.join(out, `agent/${v.title}.json`));
  if (!v.takes) continue;
  const dir = folders[id(v.n)] = path.join(root, v.title);
  const takes = Array.from({ length: v.takes }, (_, i) => `TAKE_2026010${v.n}_1${i}0000`);
  for (const t of takes) {
    shoot(path.join(dir, 'Recordings', t, `${t}.mov`), v.colors);
    fs.writeFileSync(path.join(dir, 'Recordings', t, 'notes.txt'), v.title);
  }
  const edit = path.join(dir, 'Edit');
  fs.mkdirSync(path.join(edit, 'transcripts'), { recursive: true });
  fs.writeFileSync(path.join(edit, 'transcripts/A1.json'), JSON.stringify({ words: Array.from({ length: 22 }, (_, i) => ({ w: `${v.title.split(' ')[i % 3]}`, s: i / 2, e: i / 2 + 0.4 })) }));
  if (v.edited) timeline(edit, v.title, takes[0]);
  if (v.failed) fs.writeFileSync(path.join(edit, 'job.json'), JSON.stringify({ id: 'job-1', state: 'failed', startedAt: '2026-01-01T10:00:00.000Z', endedAt: '2026-01-01T10:04:00.000Z', phase: 'transcribe', message: 'Didn’t finish. The agent isn’t signed in.', phases: [{ id: 'prepare', label: 'Reading the takes', state: 'done' }, { id: 'transcribe', label: 'Transcribing', state: 'failed' }] }));
  if (v.short) {
    const s = path.join(dir, 'Shorts', v.short);
    fs.mkdirSync(path.join(s, 'Edit'), { recursive: true });
    fs.cpSync(path.join(dir, 'Recordings', takes[0]), path.join(s, 'Recordings', takes[0]), { recursive: true });
    timeline(path.join(s, 'Edit'), 'The Monday list', takes[0]);
  }
}
fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({
  articles: VIDEOS.map((v) => ({
    id: id(v.n), title: v.title, body: words.repeat(3 + v.n * 2), created: now - v.n * 3600, updated: now - v.n * 60,
    youtube: { title: v.title, body: words.repeat(4) }, ...(v.posted ? { posted: { x: now, youtube: now } } : {}),
  })),
  ideas: [], taste: { by: 'Bench', updated: now, text: '' }, accountability: { dailyGoal: 500, byDevice: {} }, tombstones: {},
}));
const cdedit = (dir, ...args) => execFileSync('node', ['editor/bin/cdedit.mjs', ...args, '--project', dir], { env: { ...process.env, CONTENT_DESK_HOME: home }, stdio: ['ignore', 'ignore', 'inherit'] });
for (const v of VIDEOS.filter((x) => x.edited && !x.posted)) { const dir = folders[id(v.n)]; cdedit(dir, 'proxy'); cdedit(dir, 'strip'); }
fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify({ root, folders }));

// The stand-in agent: goes through the phases, puts the timeline in place and hands it over like a real one.
fs.mkdirSync(path.join(home, 'editor/bin'), { recursive: true });
fs.writeFileSync(path.join(home, 'editor/bin/claude'), `#!/bin/sh
cat > /dev/null
name=$(basename "$PWD")
say() { printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s: %s"}]}}\\n' "$1" "$name"; }
printf '{"type":"system","subtype":"init","session_id":"00000000-0000-4000-8000-000000000001"}\\n'
echo "$name" >> "${out}/agent/started"
say Reading
cdedit status --phase transcribe --message "Transcribing $name" >/dev/null; sleep "\${WD_AGENT_PACE:-2}"
cdedit status --phase cut --message "Cutting $name" >/dev/null; sleep "\${WD_AGENT_PACE:-2}"
[ -f Edit/edit.json ] || cp "${out}/agent/$name.json" Edit/edit.json
cdedit status --phase graphics --message "Making graphics for $name" --progress 0.5 >/dev/null; sleep "\${WD_AGENT_PACE:-2}"
say Finishing
cdedit finish --summary "Edited $name" >/dev/null || exit 1
printf '{"type":"result","is_error":false,"num_turns":3,"result":"Edited %s"}\\n' "$name"
`, { mode: 0o755 });
fs.writeFileSync(path.join(home, 'editor/bin/recorder'), '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
console.log(JSON.stringify({ home, root }));
