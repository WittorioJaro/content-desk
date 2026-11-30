#!/bin/bash
# Copies the Electron app's window (app/src/renderer, app/src/shared) into the Rust build's rust/ui, keeping
# the files that carry WebKit patches (listed in rust/core/tests/ui_drift.rs). For a patched file that also
# changed upstream, it prints the diff to merge by hand.
set -euo pipefail
cd "$(dirname "$0")/../.."
patched="renderer/index.html renderer/styles.css renderer/covers.js renderer/desk.js"
for sub in renderer shared; do
  for f in app/src/$sub/*; do
    rel="$sub/$(basename "$f")"
    if [[ " $patched " == *" $rel "* ]]; then
      git diff --quiet HEAD -- "app/src/$rel" 2>/dev/null || echo "patched file changed upstream, merge by hand: app/src/$rel -> rust/ui/$rel"
      continue
    fi
    cp "$f" "rust/ui/$rel"
  done
done
echo "rust/ui updated; run: cd rust && cargo test"
