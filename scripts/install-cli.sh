#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CLI="$REPO_DIR/app/src/cli.js"
BIN_DIR="${WRITING_DESK_BIN_DIR:-$HOME/.local/bin}"
NODE_BIN="$(command -v node)"

if [ -z "$NODE_BIN" ]; then
  echo "node not found in PATH" >&2
  exit 1
fi

mkdir -p "$BIN_DIR"

cat > "$BIN_DIR/writing-desk" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$CLI" "\$@"
EOF
chmod +x "$BIN_DIR/writing-desk"

cat > "$BIN_DIR/writing-desk-mcp" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$CLI" mcp "\$@"
EOF
chmod +x "$BIN_DIR/writing-desk-mcp"

echo "Installed:"
echo "  $BIN_DIR/writing-desk"
echo "  $BIN_DIR/writing-desk-mcp"
echo ""
"$BIN_DIR/writing-desk" setup
