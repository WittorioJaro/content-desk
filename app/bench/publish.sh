#!/bin/bash
# The Publish step, project files, chat media and the archive, in the real app on a disposable project.
#
#   app/bench/publish.sh [local|remote]
#
# remote: a second copy of the app is the Mac that has the project; the window edits on it over loopback.
# Nothing here touches your projects, your clipboard, your Tailscale settings or your archive destination.
set -euo pipefail
cd "$(dirname "$0")/../.."
mode="${1:-local}"
# The development build keeps its window storage apart from the installed app's.
app="${CONTENT_DESK_APP:-$PWD/app/target/debug/content-desk}"
[ -n "${CONTENT_DESK_APP:-}" ] || export CONTENT_DESK_EDITOR="$PWD/editor" # a packaged app brings its own
out="$PWD/build/publish-check/$mode"
rm -rf "$out"; mkdir -p "$out"
# Automated: neither copy of the app opens anything in Finder or the browser (app/desktop/src/opener.rs).
export WD_E2E=1 WD_OPEN_LOG="$out/opened.log"
# Behind a locked screen every window counts as hidden, and WebKit would stop the page's timers.
export WD_WK_FEATURES="${WD_WK_FEATURES:-HiddenPageDOMTimerThrottlingEnabled=0,HiddenPageDOMTimerThrottlingAutoIncreases=0,PageVisibilityBasedProcessSuppressionEnabled=0,HiddenPageCSSAnimationSuspensionEnabled=0}"
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-publish-XXXXXX")
host="" watcher=""
clean() {
  for pid in $host $watcher; do kill "$pid" 2>/dev/null || true; done
  # The archive test really uses the Trash. Take out only what it put there.
  { grep -o '"trashed":"[^"]*"' "$out/result.jsonl" 2>/dev/null || true; } | cut -d'"' -f4 | while read -r name; do
    item="$HOME/.Trash/$name"
    if [ -f "$item/Recordings/fixture-$$" ]; then rm -rf "$item"; else echo "Left in the Trash under another name: $name" >&2; fi
  done
  rm -rf "$work"
}
trap clean EXIT
app/bench/finder-windows.sh > "$out/finder-before"

mkdir -p "$work/src/Edit/transcripts" "$work/src/Recordings/TAKE_1" "$work/archive" "$work/finder"
node --input-type=module - "$work/src" <<'JS'
import fs from 'node:fs';
import { emptyEdit } from './app/ui/shared/timeline.mjs';
const [, , src] = process.argv;
const e = emptyEdit({ title: 'Example', width: 640, height: 360 });
e.sources.A1 = { proxy: 'Edit/proxy.mp4', path: 'Recordings/TAKE_1/TAKE_1.mov', duration: 40, width: 640, height: 360, fps: 30 };
e.clips = [{ id: 'one', src: 'A1', in: 0, out: 40 }];
fs.writeFileSync(`${src}/Edit/edit.json`, JSON.stringify(e));
const words = Array.from({ length: 80 }, (_, i) => ({ w: ['We', 'build', 'a', 'desk.'][i % 4], s: i / 2, e: i / 2 + 0.4 }));
fs.writeFileSync(`${src}/Edit/transcripts/A1.json`, JSON.stringify({ words }));
JS
node app/bench/setup-playback.mjs "$work/src" "$work/fixture" >/dev/null
project="$work/fixture/projects/Test Project"
take="$project/Recordings/TAKE_1/TAKE_1.mov"
ffmpeg -v error -y -f lavfi -i testsrc2=s=640x360:r=30:d=40 -f lavfi -i "anoisesrc=r=48000:d=40:a=0.1" -c:v libx264 -preset ultrafast -c:a aac "$take"
touch "$project/Recordings/fixture-$$"
cp "$take" "$project/Edit/proxy.mp4"
cp "$take" "$work/finder/B-roll żółw.mov"
ffmpeg -v error -y -f lavfi -i "gradients=s=1280x720:c0=#FF7A3D:c1=#2B2B60:d=1" -frames:v 1 "$work/finder/thumb one.png"
ffmpeg -v error -y -f lavfi -i "gradients=s=640x360:c0=#3DD68C:c1=#101010:d=1" -frames:v 1 "$work/finder/thumb two.png"
(cd "$project" && find Recordings Edit/proxy.mp4 Edit/transcripts -type f -exec shasum {} + | sort -k2) > "$work/before"

# A stand-in agent (the draft must not depend on an account), and a Trash of its own.
client_home="$work/fixture/home"
mkdir -p "$client_home/editor/bin"
cat > "$client_home/editor/bin/claude" <<'SH'
#!/bin/sh
cat > /dev/null
printf '%s' '{"description":"How we build a desk.\nAll of it.","chapters":[{"passage":1,"title":"Start"},{"passage":4,"title":"The middle"},{"passage":7,"title":"The end"}]}'
SH
chmod +x "$client_home/editor/bin/claude"

# A pasteboard of its own. The page asks for what should be on it with { clipboard: "video" | "thumbs" | "none" }.
export WD_TEST_PASTEBOARD="desk-test-$$" WD_REMOTE_LOOPBACK=1
copy_files() {
  osascript -l JavaScript - "$WD_TEST_PASTEBOARD" "$@" >/dev/null <<'JS'
ObjC.import('AppKit');
function run([name, ...files]) {
  const pb = $.NSPasteboard.pasteboardWithName(name);
  pb.clearContents;
  if (files.length) pb.writeObjects($(files.map(f => $.NSURL.fileURLWithPath(f))));
}
JS
}
clipboard() {
  local now last=""
  while sleep 0.2; do
    now=$(grep -o '"clipboard":"[a-z]*"' "$out/result.jsonl" 2>/dev/null | tail -1 || true)
    [ "$now" != "$last" ] || continue
    last="$now"
    case "$now" in
      *video*) copy_files "$work/finder/B-roll żółw.mov" ;;
      *thumbs*) copy_files "$work/finder/thumb one.png" "$work/finder/thumb two.png" ;;
      *) copy_files ;;
    esac
  done
}
clipboard 2>/dev/null & watcher=$!; disown
if [ "$mode" = remote ]; then
  port=$((20000 + $$ % 20000))
  token=$(openssl rand -hex 16)
  # The host has the project; the client knows the piece (sync brings it) but has an empty folder.
  mkdir -p "$work/client/home" "$work/client/projects"
  cp "$client_home/state.json" "$work/client/home/"
  sed "s#$work/fixture#$work/client#g" "$client_home/projects.json" > "$work/client/home/projects.json" 2>/dev/null || true
  echo "{\"host\":{\"enabled\":true,\"port\":$port,\"token\":\"$token\"}}" > "$client_home/remote-edit.json"
  echo "{\"client\":{\"enabled\":true,\"url\":\"http://127.0.0.1:$port\",\"token\":\"$token\"}}" > "$work/client/home/remote-edit.json"
  chmod 600 "$client_home/remote-edit.json" "$work/client/home/remote-edit.json"
  CONTENT_DESK_HOME="$client_home" "$app" 2> "$out/host.log" & host=$!
  for _ in $(seq 60); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.25; done
  client_home="$work/client/home"
fi
sed "s#__WORK__#$work#g; s#__MODE__#$mode#g" app/bench/publish.js > "$work/publish.js"
CONTENT_DESK_HOME="$client_home" WD_BENCH="$out/result.json" WD_BENCH_JS="$work/publish.js" perl -e 'alarm 80; exec @ARGV' caffeinate -disu "$app" 2> "$out/app.log" || true
cat "$out/result.json"; echo
app/bench/finder-windows.sh --since "$out/finder-before"
grep -q '"done":true' "$out/result.json"
# Outside a check the export is shown in Finder, so the app must have asked for it.
if [ "$mode" = local ]; then
  grep -q -- '^-R .*/Exports/' "$out/opened.log" || { echo "The app didn't ask to show the export in Finder." >&2; exit 1; }
fi
(cd "$project" && shasum -c --quiet "$work/before") && echo "Every original file is back, unchanged."
