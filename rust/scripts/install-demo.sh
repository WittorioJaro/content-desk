#!/bin/bash
# Installs the experimental Rust build next to the Electron app, on a *copy* of your data:
#
#   /Applications/Writing Desk RS.app
#   ~/Library/Application Support/WritingDesk-RS/     (copied from WritingDesk/ the first time)
#   ~/.local/bin/writing-desk-rs                      (agent CLI / MCP server, pointed at the same copy)
#
# Your real data folder and the Electron app are never touched. Sync starts off in the copy (it gets its
# own device id), so the experiment can't push anything to your server until you turn sync on in it.
#
#   rust/scripts/install-demo.sh           install or update (keeps the copy you've been testing with)
#   rust/scripts/install-demo.sh --fresh   re-copy your current data first
set -euo pipefail
cd "$(dirname "$0")/.."
src="$HOME/Library/Application Support/WritingDesk"
demo="$HOME/Library/Application Support/WritingDesk-RS"

if [ "${1:-}" = "--fresh" ] && [ -d "$demo" ]; then
  mv "$demo" "$demo.old-$(date +%Y%m%d-%H%M%S)"
fi
if [ ! -d "$demo" ]; then
  mkdir -p "$demo"
  if [ -d "$src" ]; then
    # Everything but this Mac's identity, sync settings and live-app files.
    rsync -a --exclude 'device-id' --exclude 'sync.json' --exclude 'sync-state.json' --exclude 'bridge.json' \
      --exclude '.agent.lock' --exclude '*.tmp' "$src/" "$demo/"
    echo "Copied your writing to $demo"
  fi
fi

./scripts/bundle.sh --home "$demo" >/dev/null
osascript -e 'quit app "Writing Desk RS"' 2>/dev/null || true
sleep 1
rm -rf "/Applications/Writing Desk RS.app"
ditto "target/bundle/Writing Desk RS.app" "/Applications/Writing Desk RS.app"

mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/writing-desk-rs" <<EOF
#!/bin/sh
# Writing Desk RS agent CLI / MCP server (uses the demo's data copy unless WRITING_DESK_HOME is set).
export WRITING_DESK_HOME="\${WRITING_DESK_HOME:-$demo}"
exec "/Applications/Writing Desk RS.app/Contents/MacOS/writing-desk-rs" "\$@"
EOF
chmod +x "$HOME/.local/bin/writing-desk-rs"

echo "Installed /Applications/Writing Desk RS.app ($(du -sh "/Applications/Writing Desk RS.app" | cut -f1)), data: $demo"
open "/Applications/Writing Desk RS.app"
