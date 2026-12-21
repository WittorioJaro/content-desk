#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-archive-XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/src/Edit" "$work/src/Recordings/TAKE_1" "$work/destination" build/archive-check
node --input-type=module - "$work/src/Edit/edit.json" <<'JS'
import fs from 'node:fs';
import {emptyEdit} from './app/ui/shared/timeline.mjs';
const e=emptyEdit({title:'Example', width:640, height:360});
e.sources.A1={proxy:'Exports/review.mp4',path:'Recordings/TAKE_1/TAKE_1.mov',duration:3,width:640,height:360,fps:30};
e.clips=[{id:'one',src:'A1',in:0,out:3}];
fs.writeFileSync(process.argv[2], JSON.stringify(e));
JS
node app/bench/setup-playback.mjs "$work/src" "$work/fixture"
project="$work/fixture/projects/Test Project"
mkdir -p "$project/Exports"
ffmpeg -v error -y -f lavfi -i testsrc2=s=640x360:r=30:d=3 -f lavfi -i anoisesrc=r=48000:d=3 -c:v libx264 -c:a aac "$project/Recordings/TAKE_1/TAKE_1.mov"
ffmpeg -v error -i "$project/Recordings/TAKE_1/TAKE_1.mov" -vf scale=320:180 "$project/Exports/review.mp4"
report="$PWD/build/archive-check/result.json"
rm -f "$report"
CONTENT_DESK_HOME="$work/fixture/home" WD_BENCH="$report" WD_BENCH_JS="$PWD/app/bench/archive.js" \
  "app/target/bundle/Content Desk.app/Contents/MacOS/content-desk"
cat "$report"
grep -q '"verified":true' "$report"
cmp "$project/Exports/Example.mp4" "$work/destination"/*/Project/Exports/Example.mp4
