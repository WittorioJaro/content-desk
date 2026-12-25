#!/bin/bash
# Replay the three-excerpt fixture from record-export.py without opening a camera.
set -euo pipefail
cd "$(dirname "$0")/../.."
src=${1:-"$PWD/recorder/build/usb-long/projects/USB Monitor Test"}
bundle="$PWD/app/target/bundle/Content Desk.app"
codesign --verify --deep --strict "$bundle"
# Automated: the app opens nothing in Finder or the browser (app/desktop/src/opener.rs).
export WD_E2E=1
mkdir -p recorder/build
run=$(mktemp -d "$PWD/recorder/build/replay-edit-XXXXXX")
# Keep small reports and screenshots only, including after a failed assertion.
trap 'rm -rf "$run"/{cut,export}/{home,projects}' EXIT
echo "Evidence in $run"
run_ui() {
  local name=$1 script=$2
  local root="$run/$name"
  node app/bench/setup-playback.mjs "$src" "$root"
  cp -c "$src"/sample-*.mov "$root/projects/Test Project/" || cp "$src"/sample-*.mov "$root/projects/Test Project/"
  CONTENT_DESK_HOME="$root/home" WD_BENCH="$root/ui.json" WD_BENCH_JS="$script" \
    /usr/bin/caffeinate -di "$bundle/Contents/MacOS/content-desk" >"$root/run.log" 2>&1
  cat "$root/ui.json"
  echo
}
app/bench/finder-windows.sh > "$run/finder-before"
run_ui cut "$PWD/app/bench/edit-one-frame.js"
python3 - "$run/cut" <<'PY'
import sys,pathlib,json
p=pathlib.Path(sys.argv[1])
r=json.loads((p/'ui.json').read_text())
assert not r.get('error'),r
d=json.loads((p/'projects/Test Project/Edit/edit.json').read_text())
assert abs(sum(c['out']-c['in'] for c in d['clips']) - r['redo'])<0.0001
print('PASS: saved timeline matches redo', d['rev'])
PY
run_ui export "$PWD/app/bench/record-export.js"
video=$(python3 - "$run/export" <<'PY'
import sys,pathlib,json
p=pathlib.Path(sys.argv[1])
r=json.loads((p/'ui.json').read_text())
assert not r.get('error') and r['duration']==18,r
video=pathlib.Path(r['output']).resolve()
assert video.is_relative_to(p)
print(video)
PY
)
python3 recorder/Tests/verify-camera.py "$video" --duration 18
ffmpeg -nostdin -v error -xerror -i "$video" -map 0:a:0 -f null -
echo 'PASS: audio decoded'
app/bench/finder-windows.sh --since "$run/finder-before"
