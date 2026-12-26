#!/bin/bash
# Captions in the real app on a disposable project: the timeline row, typing in place, the panel, every style.
#
#   app/bench/captions.sh [local|remote] [WIDTHxHEIGHT]
#
# remote: a second copy of the app is the Mac that has the project; the window edits on it over loopback.
# Screenshots and numbers land in build/captions-check/. Nothing here touches your projects.
set -euo pipefail
cd "$(dirname "$0")/../.."
mode="${1:-local}"; export WD_BENCH_SIZE="${2:-1440x900}"
app="${CONTENT_DESK_APP:-$PWD/app/target/debug/content-desk}"
[ -n "${CONTENT_DESK_APP:-}" ] || export CONTENT_DESK_EDITOR="$PWD/editor" # a packaged app brings its own
# Behind a locked screen every window counts as hidden, and WebKit would stop the page's timers.
export WD_WK_FEATURES="${WD_WK_FEATURES:-HiddenPageDOMTimerThrottlingEnabled=0,HiddenPageDOMTimerThrottlingAutoIncreases=0,PageVisibilityBasedProcessSuppressionEnabled=0,HiddenPageCSSAnimationSuspensionEnabled=0}"
out="$PWD/build/captions-check/$mode-$WD_BENCH_SIZE"
rm -rf "$out"; mkdir -p "$out"
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-captions-XXXXXX"); work=$(cd "$work" && pwd -P) # the media server compares real paths
host=""
clean() { if [ -n "$host" ]; then kill "$host" 2>/dev/null || true; fi; rm -rf "$work"; }
trap clean EXIT

# Twenty minutes of talk in 100 clips: enough captions to notice a slow row.
mkdir -p "$work/src/Edit/transcripts" "$work/src/Recordings/TAKE_1"
node --input-type=module - "$work/src" <<'JS'
import fs from 'node:fs';
import { emptyEdit } from './app/ui/shared/timeline.mjs';
const [, , src] = process.argv;
const e = emptyEdit({ title: 'Example', width: 1920, height: 1080 });
e.sources.A1 = { proxy: 'Edit/proxy.mp4', path: 'Recordings/TAKE_1/TAKE_1.mov', duration: 1300, width: 1920, height: 1080, fps: 30 };
e.clips = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, src: 'A1', in: i * 13, out: i * 13 + 12 }));
fs.writeFileSync(`${src}/Edit/edit.json`, JSON.stringify(e));
const text = `So I spent the whole weekend building a desk out of one sheet of plywood. The first cut went wrong, and honestly that taught me more than the plan did. If you only remember one thing: measure the room, not the drawing. I ordered the legs from Nordwick and they came in two days. Then I sanded everything twice, which took longer than the build itself.`.split(' ');
const words = [];
for (let t = 0.4, i = 0; t < 1299; i++) {
  const w = text[i % text.length], d = 0.12 + w.length * 0.035;
  words.push({ w, s: +t.toFixed(3), e: +(t + d).toFixed(3) });
  t += d + (i % 90 === 89 ? 3 : /[.:]$/.test(w) ? 0.55 : /,$/.test(w) ? 0.25 : 0.05);
}
fs.writeFileSync(`${src}/Edit/transcripts/A1.json`, JSON.stringify({ words }));
JS
node app/bench/setup-playback.mjs "$work/src" "$work/fixture" >/dev/null
project="$work/fixture/projects/Test Project"
ffmpeg -v error -y -f lavfi -i "gradients=s=640x360:r=5:d=1300:c0=#41525e:c1=#a08a70:speed=0.004" -f lavfi -i "anoisesrc=r=48000:d=1300:a=0.03" -c:v libx264 -preset ultrafast -crf 34 -g 5 -pix_fmt yuv420p -c:a aac -b:a 48k "$project/Edit/proxy.mp4"
cp "$project/Edit/proxy.mp4" "$project/Recordings/TAKE_1/TAKE_1.mov"

export WD_E2E=1 WD_TEST_PASTEBOARD="desk-test-$$" WD_REMOTE_LOOPBACK=1
client_home="$work/fixture/home"
if [ "$mode" = remote ]; then
  port=$((20000 + $$ % 20000)); token=$(openssl rand -hex 16)
  mkdir -p "$work/client/home" "$work/client/projects"
  cp "$client_home/state.json" "$work/client/home/"
  sed "s#$work/fixture#$work/client#g" "$client_home/projects.json" > "$work/client/home/projects.json"
  echo "{\"host\":{\"enabled\":true,\"port\":$port,\"token\":\"$token\"}}" > "$client_home/remote-edit.json"
  echo "{\"client\":{\"enabled\":true,\"url\":\"http://127.0.0.1:$port\",\"token\":\"$token\"}}" > "$work/client/home/remote-edit.json"
  chmod 600 "$client_home/remote-edit.json" "$work/client/home/remote-edit.json"
  CONTENT_DESK_HOME="$client_home" CONTENT_DESK_PROJECTS="$work/fixture/projects" "$app" 2> "$out/host.log" & host=$!
  for _ in $(seq 60); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.25; done
  client_home="$work/client/home"; projects="$work/client/projects"
fi
# A remote "download" goes to the real Downloads folder, so there the page only checks that the file is made.
sed "s#__MODE__#$mode#g" app/bench/captions.js > "$work/captions.js"
CONTENT_DESK_HOME="$client_home" CONTENT_DESK_PROJECTS="${projects:-$work/fixture/projects}" WD_BENCH="$out/result.json" WD_BENCH_JS="$work/captions.js" perl -e 'alarm 90; exec @ARGV' caffeinate -disu "$app" 2> "$out/app.log" || true
cat "$out/result.json"; echo
grep -q '"done":true' "$out/result.json"
ls "$project/Exports/"*.srt >/dev/null && echo "Subtitles written beside the exports."
