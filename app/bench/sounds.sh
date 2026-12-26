#!/bin/bash
# Music and sound effects in the real app on a disposable project: the row, the library, the inspector, playback,
# then a real export, measured.
#
#   app/bench/sounds.sh [local|remote] [WIDTHxHEIGHT]
#
# remote: a second copy of the app is the Mac that has the project; the window edits on it over loopback.
# SOUNDS_SRC: a project sounds-fixture.mjs made earlier (saves making it again). It plays a few seconds out loud.
# Screenshots and numbers land in build/sounds-check/. Nothing here touches your projects or your sound library.
set -euo pipefail
cd "$(dirname "$0")/../.."
export WD_E2E=1 # nothing opens Finder or a browser
mode="${1:-local}"; export WD_BENCH_SIZE="${2:-1440x900}"
app="${CONTENT_DESK_APP:-$PWD/app/target/debug/content-desk}"
[ -n "${CONTENT_DESK_APP:-}" ] || export CONTENT_DESK_EDITOR="$PWD/editor" # a packaged app brings its own
export WD_WK_FEATURES="${WD_WK_FEATURES:-HiddenPageDOMTimerThrottlingEnabled=0,HiddenPageDOMTimerThrottlingAutoIncreases=0,PageVisibilityBasedProcessSuppressionEnabled=0,HiddenPageCSSAnimationSuspensionEnabled=0}"
out="$PWD/build/sounds-check/$mode-$WD_BENCH_SIZE"
rm -rf "$out"; mkdir -p "$out"
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-sounds-XXXXXX"); work=$(cd "$work" && pwd -P)
host=""
clean() { if [ -n "$host" ]; then kill "$host" 2>/dev/null || true; fi; rm -rf "$work"; }
trap clean EXIT

src="${SOUNDS_SRC:-$work/src}"
[ -d "$src/Edit" ] || CONTENT_DESK_HOME="$work/make" node app/bench/sounds-fixture.mjs "$src" >/dev/null
node app/bench/setup-playback.mjs "$src" "$work/fixture" >/dev/null
project="$work/fixture/projects/Test Project"; home="$work/fixture/home"
cp -R "$src/Media" "$project/"; cp -R "$src/Recordings/." "$project/Recordings/"

export WD_TEST_PASTEBOARD="desk-test-$$" WD_REMOTE_LOOPBACK=1
client_home="$home"
if [ "$mode" = remote ]; then
  port=$((20000 + $$ % 20000)); token=$(openssl rand -hex 16)
  mkdir -p "$work/client/home" "$work/client/projects"
  cp "$home/state.json" "$work/client/home/"
  sed "s#$work/fixture#$work/client#g" "$home/projects.json" > "$work/client/home/projects.json"
  echo "{\"host\":{\"enabled\":true,\"port\":$port,\"token\":\"$token\"}}" > "$home/remote-edit.json"
  echo "{\"client\":{\"enabled\":true,\"url\":\"http://127.0.0.1:$port\",\"token\":\"$token\"}}" > "$work/client/home/remote-edit.json"
  chmod 600 "$home/remote-edit.json" "$work/client/home/remote-edit.json"
  CONTENT_DESK_HOME="$home" CONTENT_DESK_PROJECTS="$work/fixture/projects" "$app" 2> "$out/host.log" & host=$!
  for _ in $(seq 60); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.25; done
  client_home="$work/client/home"; projects="$work/client/projects"
fi
sed "s#__MODE__#$mode#g" app/bench/sounds.js > "$work/sounds.js"
CONTENT_DESK_HOME="$client_home" CONTENT_DESK_PROJECTS="${projects:-$work/fixture/projects}" WD_BENCH="$out/result.json" WD_BENCH_JS="$work/sounds.js" perl -e 'alarm 80; exec @ARGV' caffeinate -disu "$app" 2> "$out/app.log" || true
cat "$out/result.json"; echo
cp "$project/Edit/edit.json" "$out/edit.json"
grep -q '"done":true' "$out/result.json"

# The same timeline exported: the mix is on target, and the voice stays on top.
export CONTENT_DESK_HOME="$home" CONTENT_DESK_PROJECTS="$work/fixture/projects"
node editor/bin/cdedit.mjs sound preview --project "$project"
node editor/bin/cdedit.mjs render --project "$project" --codec h264 --out "$out/export.mp4" | tail -3
ffmpeg -hide_banner -nostats -i "$out/export.mp4" -af ebur128=peak=true -f null - 2>&1 | grep -E "^ +(I|Peak):"
