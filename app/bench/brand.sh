#!/bin/bash
# The Brand page in the real app on a disposable workspace: among the other areas, and in the briefs of videos.
#
#   app/bench/brand.sh [WIDTHxHEIGHT]
#
# Every run gets a new folder in build/brand-check/ and a new workspace in the temporary folder; it deletes nothing.
# Run one app check at a time: development builds share their window storage. No agent runs, only the fonts of the style it adds are fetched.
set -euo pipefail
cd "$(dirname "$0")/../.."
size="${1:-1440x900}"
app="${CONTENT_DESK_APP:-$PWD/app/target/debug/content-desk}"
[ -n "${CONTENT_DESK_APP:-}" ] || export CONTENT_DESK_EDITOR="$PWD/editor" # a packaged app brings its own
# Behind a locked screen every window counts as hidden, and WebKit would stop the page's timers.
export WD_WK_FEATURES="${WD_WK_FEATURES:-HiddenPageDOMTimerThrottlingEnabled=0,HiddenPageDOMTimerThrottlingAutoIncreases=0,PageVisibilityBasedProcessSuppressionEnabled=0,HiddenPageCSSAnimationSuspensionEnabled=0}"
out="$PWD/build/brand-check/$(date +%H%M%S)-$size"
mkdir -p "$out"
work=$(mktemp -d "${TMPDIR:-/tmp}/desk-brand-XXXXXX"); work=$(cd "$work" && pwd -P) # the media server compares real paths
node app/bench/setup-workspace.mjs "$work" >/dev/null
export WD_E2E=1 WD_TEST_PASTEBOARD="desk-test-$$" CONTENT_DESK_RECORDER="$work/home/editor/bin/recorder"
CONTENT_DESK_HOME="$work/home" WD_BENCH="$out/result.json" WD_BENCH_JS="$PWD/app/bench/brand.js" WD_BENCH_SIZE="$size" perl -e 'alarm 75; exec @ARGV' caffeinate -disu "$app" 2> "$out/app.log" || true
echo "$out"
cat "$out/result.json"; echo
grep -q '"done":true' "$out/result.json"
