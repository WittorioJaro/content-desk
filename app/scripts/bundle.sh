#!/bin/bash
# Builds "Writing Desk.app" (release, arm64) into app/target/bundle/. Ad-hoc signed, not notarized.
#
#   app/scripts/bundle.sh [--home <data folder>]
#
# --home bakes WRITING_DESK_HOME into the app (Info.plist LSEnvironment), so the app uses that data folder
# instead of the default ~/Library/Application Support/WritingDesk (for trying a build on a copy of your data).
set -euo pipefail
cd "$(dirname "$0")/.."
home=""
[ "${1:-}" = "--home" ] && home="$2"

source "$HOME/.cargo/env" 2>/dev/null || true
cargo build --release -p writing-desk-app -p wd-core

name="Writing Desk"
app="target/bundle/$name.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp target/release/writing-desk "$app/Contents/MacOS/writing-desk"
cp target/release/writing-desk-cli "$app/Contents/MacOS/writing-desk-cli"
cp desktop/icons/icon.icns "$app/Contents/Resources/icon.icns"
version="$(grep -m1 '"version"' desktop/tauri.conf.json | sed -E 's/.*"([0-9.]+)".*/\1/')"
env_block=""
if [ -n "$home" ]; then
  env_block="<key>LSEnvironment</key><dict><key>WRITING_DESK_HOME</key><string>$home</string></dict>"
fi
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$name</string>
  <key>CFBundleDisplayName</key><string>$name</string>
  <key>CFBundleIdentifier</key><string>local.writingdesk</string>
  <key>CFBundleExecutable</key><string>writing-desk</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  $env_block
</dict>
</plist>
PLIST
codesign --force --deep --sign - "$app" >/dev/null 2>&1
echo "$PWD/$app ($(du -sh "$app" | cut -f1))"
