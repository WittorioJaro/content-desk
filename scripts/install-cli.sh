#!/usr/bin/env bash
# Installs the agent CLI and MCP server launchers: ~/.local/bin/writing-desk and writing-desk-mcp. They run
# the writing-desk-cli binary that ships inside the installed app (or this checkout's release build if the
# app isn't installed).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="${WRITING_DESK_BIN_DIR:-$HOME/.local/bin}"
CLI="/Applications/Writing Desk.app/Contents/MacOS/writing-desk-cli"
[ -x "$CLI" ] || CLI="$REPO_DIR/app/target/release/writing-desk-cli"
[ -x "$CLI" ] || { echo "Install the app first (make install), or build it (cd app && cargo build --release)" >&2; exit 1; }

mkdir -p "$BIN_DIR"

cat > "$BIN_DIR/writing-desk" <<SH
#!/bin/sh
exec "$CLI" "\$@"
SH
chmod +x "$BIN_DIR/writing-desk"

cat > "$BIN_DIR/writing-desk-mcp" <<SH
#!/bin/sh
exec "$CLI" mcp "\$@"
SH
chmod +x "$BIN_DIR/writing-desk-mcp"

echo "Installed:"
echo "  $BIN_DIR/writing-desk"
echo "  $BIN_DIR/writing-desk-mcp"
echo ""
"$BIN_DIR/writing-desk" setup
