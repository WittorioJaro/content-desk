#!/bin/bash
# Vertical shorts in the real app on a disposable project: moments from a stand-in agent, making shorts from them
# and from a marked part, framing, and the export, whose picture is compared with the recording.
#
#   app/bench/shorts.sh [local|remote] [WIDTHxHEIGHT]
#
# remote: a second copy of the app is the Mac that has the video; the window works on it over loopback.
# Run one app check at a time. Screenshots land in build/shorts-check/. Nothing here touches your projects.
set -euo pipefail
cd "$(dirname "$0")/../.."
mode="${1:-local}"; export WD_BENCH_SIZE="${2:-1440x900}" WD_E2E=1
app="${CONTENT_DESK_APP:-$PWD/app/target/debug/content-desk}"
[ -n "${CONTENT_DESK_APP:-}" ] || export CONTENT_DESK_EDITOR="$PWD/editor" # a packaged app brings its own
# Behind a locked screen every window counts as hidden, and WebKit would stop the page's timers.
export WD_WK_FEATURES="${WD_WK_FEATURES:-HiddenPageDOMTimerThrottlingEnabled=0,HiddenPageDOMTimerThrottlingAutoIncreases=0,PageVisibilityBasedProcessSuppressionEnabled=0,HiddenPageCSSAnimationSuspensionEnabled=0}"
out="$PWD/build/shorts-check/$mode-$WD_BENCH_SIZE"
rm -rf "$out"; mkdir -p "$out"
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-shorts-XXXXXX"); work=$(cd "$work" && pwd -P) # the media server compares real paths
host=""
clean() { [ -z "$host" ] || kill "$host" 2>/dev/null || true; rm -rf "$work"; }
trap clean EXIT
node app/bench/setup-shorts.mjs "$work" >/dev/null
export WD_TEST_PASTEBOARD="desk-test-$$" WD_REMOTE_LOOPBACK=1 CONTENT_DESK_RECORDER="$work/home/editor/bin/recorder"
home="$work/home"; projects="$work/projects"; project="$projects/Desk build"
before=$(cd "$project" && find Recordings Edit/edit.json Edit/transcripts -type f -exec shasum {} + | sort)
if [ "$mode" = remote ]; then
  port=$((20000 + $$ % 20000)); token=$(openssl rand -hex 16)
  mkdir -p "$work/client/home" "$work/client/projects"
  cp "$home/state.json" "$work/client/home/"
  echo "{\"root\":\"$work/client/projects\",\"folders\":{}}" > "$work/client/home/projects.json"
  echo "{\"host\":{\"enabled\":true,\"port\":$port,\"token\":\"$token\"}}" > "$home/remote-edit.json"
  echo "{\"client\":{\"enabled\":true,\"url\":\"http://127.0.0.1:$port\",\"token\":\"$token\"}}" > "$work/client/home/remote-edit.json"
  chmod 600 "$home/remote-edit.json" "$work/client/home/remote-edit.json"
  CONTENT_DESK_HOME="$home" CONTENT_DESK_PROJECTS="$projects" "$app" 2> "$out/host.log" & host=$!
  for _ in $(seq 60); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.25; done
  home="$work/client/home"; projects="$work/client/projects"
fi
sed "s#__MODE__#$mode#g" app/bench/shorts.js > "$work/shorts.js"
CONTENT_DESK_HOME="$home" CONTENT_DESK_PROJECTS="$projects" WD_BENCH="$out/result.json" WD_BENCH_JS="$work/shorts.js" perl -e 'alarm 100; exec @ARGV' caffeinate -disu "$app" 2> "$out/app.log" || true
cat "$out/result.json"; echo
grep -q '"done":true' "$out/result.json"
# Making and changing shorts never writes to the video.
[ "$before" = "$(cd "$project" && find Recordings Edit/edit.json Edit/transcripts -type f -exec shasum {} + | sort)" ] && echo "The video is as it was."
movie=$(ls "$project"/Shorts/*/Exports/*.mp4 | head -1)
ffprobe -v error -select_streams v -show_entries stream=width,height,sample_aspect_ratio,nb_frames:format=duration -of compact "$movie" | tee "$out/export.txt"
grep -q 'width=1080|height=1920|sample_aspect_ratio=1:1' "$out/export.txt"
ffmpeg -v error -y -ss 5 -i "$movie" -frames:v 1 "$out/exported.png"
