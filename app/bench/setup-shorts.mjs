#!/usr/bin/env node
// A disposable workspace with one finished wide video, for trying shorts:  node app/bench/setup-shorts.mjs <out-dir>
// The picture has a ruler across it and a figure at 70 %, so you can see which part a vertical frame shows.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { emptyEdit } from '../ui/shared/timeline.mjs';

const editor = path.resolve(import.meta.dirname, '../../editor');
const { createCanvas } = createRequire(path.join(editor, 'package.json'))('@napi-rs/canvas');
const out = path.resolve(process.argv[2]), dir = path.join(out, 'projects', 'Desk build'), id = 'P0000000-0000-4000-8000-000000000001';
const put = (f, x) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof x === 'string' ? x : JSON.stringify(x)); };

const c = createCanvas(1920, 1080), x = c.getContext('2d');
const g = x.createLinearGradient(0, 0, 1920, 1080); g.addColorStop(0, '#33454f'); g.addColorStop(1, '#8a7457');
x.fillStyle = g; x.fillRect(0, 0, 1920, 1080);
x.textAlign = 'center'; x.font = '44px sans-serif';
for (let k = 1; k < 20; k++) { x.fillStyle = 'rgba(255,255,255,.25)'; x.fillRect(k * 96, 0, 2, 1080); x.fillStyle = '#fff'; x.fillText(String(k * 5), k * 96, 70); }
x.fillStyle = '#2d2a33'; x.beginPath(); x.ellipse(1344, 1010, 300, 400, 0, 0, 7); x.fill();
x.fillStyle = '#e0b08c'; x.beginPath(); x.ellipse(1344, 440, 120, 160, 0, 0, 7); x.fill();
x.fillStyle = '#222'; for (const e of [1300, 1388]) { x.beginPath(); x.arc(e, 420, 12, 0, 7); x.fill(); }
put(path.join(out, 'still.png'), ''); fs.writeFileSync(path.join(out, 'still.png'), c.toBuffer('image/png'));
const take = path.join(dir, 'Recordings/TAKE_1/TAKE_1.mov');
fs.mkdirSync(path.dirname(take), { recursive: true });
execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '30', '-i', path.join(out, 'still.png'), '-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*180*t)*(0.5+0.5*sin(2*PI*3*t))':s=48000:d=90",
  '-vf', "drawbox=x='mod(t*200,1920)':y=1040:w=60:h=30:color=orange:t=fill", '-t', '90', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'pcm_s16le', take]);

const e = emptyEdit({ title: 'Desk build' });
e.sources.A1 = { path: 'Recordings/TAKE_1/TAKE_1.mov', duration: 90, width: 1920, height: 1080, fps: 30, face: { x: 0.7, y: 0.41, h: 0.3 } };
e.clips = [[1, 21], [24, 46], [50, 88]].map(([a, b], i) => ({ id: `c${i + 1}`, src: 'A1', in: a, out: b }));
e.zooms = [{ id: 'z1', at: { src: 'A1', t: 30 }, dur: 4, to: 1.25, style: 'punch', focus: [0.7, 0.41] }];
put(path.join(dir, 'Edit/edit.json'), e);
const text = 'So I spent the whole weekend building a desk out of one sheet of plywood. The first cut went wrong, and honestly that taught me more than the plan did. If you only remember one thing: measure the room, not the drawing.'.split(' ');
const words = [];
for (let t = 1.2, i = 0; t < 88; i++) { const w = text[i % text.length], d = 0.12 + w.length * 0.035; words.push({ w, s: +t.toFixed(3), e: +(t + d).toFixed(3) }); t += d + (/[.:]$/.test(w) ? 0.5 : 0.05); }
put(path.join(dir, 'Edit/transcripts/A1.json'), { words });

const home = path.join(out, 'home'), now = Date.now() / 1000 - 978307200;
put(path.join(home, 'state.json'), { articles: [{ id, title: 'Desk build', created: now - 3600, updated: now, body: 'Example.', youtube: { title: 'Desk build', body: 'Example.' } }], ideas: [], taste: { by: 'Bench', updated: now, text: '' }, accountability: { dailyGoal: 500, byDevice: {} }, tombstones: {} });
put(path.join(home, 'projects.json'), { root: path.join(out, 'projects'), folders: { [id]: dir } });
execFileSync('node', [path.join(editor, 'bin/cdedit.mjs'), 'proxy', '--project', dir], { env: { ...process.env, CONTENT_DESK_HOME: home }, stdio: ['ignore', 'ignore', 'inherit'] });

// The stand-in agent proposes three moments the way the real one is asked to.
put(path.join(home, 'editor/bin/recorder'), '#!/bin/sh\ncat > /dev/null\n');
put(path.join(home, 'editor/bin/claude'), `#!/bin/sh
cat > /dev/null
printf '{"type":"system","subtype":"init","session_id":"00000000-0000-4000-8000-000000000001"}\\n'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"Reading the script"}]}}\\n'
sleep 3
cat > "$CDEDIT_WORK/moments.json" <<'JSON'
[{"from": 2, "to": 23, "title": "One sheet of plywood", "reason": "The whole project in one line, with a surprise at the end."},
 {"from": 24, "to": 46, "title": "The first cut went wrong", "reason": "A mistake and what it taught, without needing the rest."},
 {"from": 48, "to": 76, "title": "Measure the room, not the drawing", "reason": "One rule people can use right away."}]
JSON
cdedit shorts propose --file "$CDEDIT_WORK/moments.json" >&2 || exit 1
cdedit finish --no-changes --summary "Found three moments" >&2 || exit 1
printf '{"type":"result","is_error":false,"num_turns":2,"result":"Found three moments"}\\n'
`);
for (const f of ['recorder', 'claude']) fs.chmodSync(path.join(home, 'editor/bin', f), 0o755);
console.log(JSON.stringify({ home, project: dir, id }));
