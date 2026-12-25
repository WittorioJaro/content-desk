#!/bin/bash
# Benchmarks the app on a large seeded workspace (needs node and a release build).
#
#   app/bench/run.sh <outdir> [pieces]
#
# (1) the in-page benchmark (typing round trips, animation frames, opening the library, launch to first
# paint), then (2) an idle run: memory footprint of every process the app uses (including the system WebKit
# processes it starts) and CPU used over 20 s of idling.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="$(mkdir -p "$1" && cd "$1" && pwd)"
pieces="${2:-200}"
rust_bin="$repo/app/target/release/content-desk"
[ -x "$rust_bin" ] || { echo "need a release build (cd app && cargo build --release)"; exit 1; }

scratch=$(mktemp -d "$out/.desk-bench-XXXXXX")
trap 'rm -rf "$scratch"' EXIT
# Automated: the app opens nothing in Finder or the browser (app/desktop/src/opener.rs).
export WD_E2E=1
export CONTENT_DESK_PROJECTS="$scratch/projects"
template="$scratch/seed-template"
node "$here/bigseed.js" "$template" "$pieces"
fresh() { cp -R "$template" "$scratch/home-$1"; echo "$scratch/home-$1"; }
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

run_app() { # <name> <env...>   (execs, so a background call's $! is the app itself)
  shift; exec env "$@" "$rust_bin"
}

descendants() { local p; for p in $(pgrep -P "$1" 2>/dev/null); do echo "$p"; descendants "$p"; done; }

measure_idle() { # <name>
  local name="$1" home; home="$(fresh "idle-$name")"
  local before; before="$(pgrep -f 'com.apple.WebKit' | sort || true)"
  (run_app "$name" CONTENT_DESK_HOME="$home" WD_COVER_DEBOUNCE=600000 >/dev/null 2>&1) &
  local pid=$!
  sleep 20
  local after; after="$(pgrep -f 'com.apple.WebKit' | sort || true)"
  local pids="$pid $(descendants "$pid") $(comm -13 <(echo "$before") <(echo "$after") | tr '\n' ' ')"
  footprint -f bytes $pids 2>/dev/null | grep -E 'Footprint: [0-9]+' | sed -E 's/: 64-bit +Footprint: ([0-9]+) B.*/ \1/' | awk '{printf "    %-40s %6.1f MB\n", $1" "$2, $3/1048576}' > "$out/$name-processes.txt"
  # footprint prints both per-process rows and their total. Count the summary once.
  local foot; foot="$(awk '/Summary Footprint:/ {print $(NF-1)}' "$out/$name-processes.txt")"
  test -n "$foot" || { echo "Missing footprint summary" >&2; kill "$pid" || true; return 1; }
  local cpu0; cpu0="$(ps -o cputime= -p "$(echo $pids | tr ' ' ',')" | python3 -c 'import sys; print(sum(sum(float(x)*60**i for i,x in enumerate(reversed(l.strip().split(":")))) for l in sys.stdin if l.strip()))')"
  sleep 20
  local cpu1; cpu1="$(ps -o cputime= -p "$(echo $pids | tr ' ' ',')" | python3 -c 'import sys; print(sum(sum(float(x)*60**i for i,x in enumerate(reversed(l.strip().split(":")))) for l in sys.stdin if l.strip()))')"
  local nproc; nproc="$(echo $pids | wc -w | tr -d ' ')"
  local all="$pid $(descendants "$pid")"
  kill $all 2>/dev/null || true; sleep 2; kill -9 $all 2>/dev/null || true
  python3 -c "import json; print(json.dumps({'processes': $nproc, 'footprintMB': round($foot,1), 'idleCpuPercent': round(($cpu1-$cpu0)/20*100, 2)}))" > "$out/$name-idle.json"
}

for name in app; do
  echo "== $name: page benchmark"
  home="$(fresh "bench-$name")"
  t0="$(now_ms)"
  (run_app "$name" CONTENT_DESK_HOME="$home" WD_BENCH="$out/$name-bench.json" WD_T0="$t0" WD_COVER_DEBOUNCE=600000 >/dev/null 2>&1) || true
  cat "$out/$name-bench.json"; echo
  echo "== $name: idle memory and CPU"
  measure_idle "$name"
  cat "$out/$name-idle.json"; cat "$out/$name-processes.txt"
done
