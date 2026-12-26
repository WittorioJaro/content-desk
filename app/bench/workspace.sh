#!/bin/bash
# Several videos at once, in the real app on a disposable workspace: the areas and their lists, edits in parallel
# with a stand-in agent, switching between them, exports in line, moving a take, and quitting with work left.
#
#   app/bench/workspace.sh [local|remote]
#
# remote: a second copy of the app is the Mac that has the videos; the window works on them over loopback.
# Run one app check at a time (this or publish.sh): development builds share their window storage.
# Nothing here touches your projects, your clipboard, your camera or your agent account.
set -euo pipefail
cd "$(dirname "$0")/../.."
mode="${1:-local}"
app="${CONTENT_DESK_APP:-$PWD/app/target/debug/content-desk}"
[ -n "${CONTENT_DESK_APP:-}" ] || export CONTENT_DESK_EDITOR="$PWD/editor" # a packaged app brings its own
# Behind a locked screen every window counts as hidden, and WebKit would stop the page's timers.
export WD_WK_FEATURES="${WD_WK_FEATURES:-HiddenPageDOMTimerThrottlingEnabled=0,HiddenPageDOMTimerThrottlingAutoIncreases=0,PageVisibilityBasedProcessSuppressionEnabled=0,HiddenPageCSSAnimationSuspensionEnabled=0}"
out="$PWD/build/workspace-check/$mode"
rm -rf "$out"; mkdir -p "$out"
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-workspace-XXXXXX")
host=""
clean() { [ -z "$host" ] || kill "$host" 2>/dev/null || true; rm -rf "$work"; }
trap clean EXIT
node app/bench/setup-workspace.mjs "$work" >/dev/null
export WD_E2E=1 WD_TEST_PASTEBOARD="desk-test-$$" WD_REMOTE_LOOPBACK=1 CONTENT_DESK_RECORDER="$work/home/editor/bin/recorder"
home="$work/home"
if [ "$mode" = remote ]; then
  port=$((20000 + $$ % 20000)); token=$(openssl rand -hex 16)
  # The host has the videos; the client knows the pieces (sync brings them) but has no folders.
  mkdir -p "$work/client/home" "$work/client/projects"
  cp "$home/state.json" "$work/client/home/"
  echo "{\"root\":\"$work/client/projects\",\"folders\":{}}" > "$work/client/home/projects.json"
  echo "{\"host\":{\"enabled\":true,\"port\":$port,\"token\":\"$token\"}}" > "$home/remote-edit.json"
  echo "{\"client\":{\"enabled\":true,\"url\":\"http://127.0.0.1:$port\",\"token\":\"$token\"}}" > "$work/client/home/remote-edit.json"
  chmod 600 "$home/remote-edit.json" "$work/client/home/remote-edit.json"
  CONTENT_DESK_HOME="$home" "$app" 2> "$out/host.log" & host=$!
  for _ in $(seq 60); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.25; done
  home="$work/client/home"
fi
run() { # name, window size
  sed "s#__MODE__#$mode#g; s#__PART__#$1#g" app/bench/workspace.js > "$work/$1.js"
  mkdir -p "$out/$1"
  CONTENT_DESK_HOME="$home" WD_BENCH="$out/$1/result.json" WD_BENCH_JS="$work/$1.js" WD_BENCH_SIZE="$2" perl -e 'alarm 110; exec @ARGV' caffeinate -disu "$app" 2> "$out/$1/app.log" || true
  cat "$out/$1/result.json"; echo
  grep -q '"done":true' "$out/$1/result.json"
}
run work 1440x900
# Quit with one video being edited and one in line: neither is lost, and nothing starts by itself.
[ "$mode" = remote ] || run again 1100x760
