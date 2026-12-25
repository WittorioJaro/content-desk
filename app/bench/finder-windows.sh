#!/bin/bash
# Prints the id of every Finder window, one per line. The window server answers, so this never asks for
# permission to control Finder. Checks compare it before and after: they must not leave a window behind.
#
#   app/bench/finder-windows.sh                 the ids now
#   app/bench/finder-windows.sh --since <file>  fails if there is a window that <file> doesn't list
set -euo pipefail
ids() {
  osascript -l JavaScript <<'JS'
ObjC.import('CoreGraphics');
const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0)));
all.filter((w) => w.kCGWindowOwnerName === 'Finder' && w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0
  && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100).map((w) => w.kCGWindowNumber).sort((a, b) => a - b).join('\n');
JS
}
if [ "${1:-}" != --since ]; then ids; exit; fi
now=$(ids)
new=$(grep -vxF -f "$2" <<< "$now" | grep . || true)
echo "Finder windows: $(grep -c . "$2" || true) before, $(grep -c . <<< "$now" || true) after."
if [ -n "$new" ]; then
  echo "A Finder window opened during this check (id $(echo $new)). Checks must not open any, see app/desktop/src/opener.rs. If you opened it yourself, run the check again." >&2
  exit 1
fi
