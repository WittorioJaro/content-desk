#!/bin/sh
# Stops and removes the sync server LaunchAgent. The database and backups are kept.
for LABEL in local.contentdesk.server local.writingdesk.server; do
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
done
TS="$(command -v tailscale || echo /Applications/Tailscale.app/Contents/MacOS/Tailscale)"
"$TS" serve --tcp "${WD_PORT:-8765}" off 2>/dev/null || true
echo "Stopped. The database and backups are unchanged."
