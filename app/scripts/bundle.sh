#!/bin/bash
# Builds "Content Desk.app" (release, arm64) into app/target/bundle/: the Rust app, its agent CLI and the
# recorder helper (Swift, recorder/; needs Xcode's command-line tools and macOS 26 for the Record step).
# Signed with your "Apple Development" identity when there is one (so macOS remembers the microphone
# permission across rebuilds), ad-hoc otherwise. Not notarized.
#
#   app/scripts/bundle.sh [--home <data folder>]
#
# --home bakes CONTENT_DESK_HOME into the app (Info.plist LSEnvironment), so the app uses that data folder
# instead of the default ~/Library/Application Support/ContentDesk (for trying a build on a copy of your data).
set -euo pipefail
cd "$(dirname "$0")/.."
home=""
[ "${1:-}" = "--home" ] && home="$2"

if [ -r "$HOME/.cargo/env" ]; then source "$HOME/.cargo/env"; fi
cargo build --locked --release -p content-desk-app -p wd-core
(cd ../recorder && swift build -c release --product content-desk-recorder 2>&1 | awk '/error|warning: unre|Compiling|Build/')
recorder="../recorder/.build/release/content-desk-recorder"
[ -x "$recorder" ] || { echo "The recorder didn't build (cd recorder && swift build -c release)" >&2; exit 1; }
# Include the toolkit and native canvas dependency for this architecture.
if command -v npm >/dev/null && [ ! -d ../editor/node_modules/@napi-rs/canvas ]; then
  (cd ../editor && npm ci --no-audit --no-fund)
fi

name="Content Desk"
app="target/bundle/$name.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp target/release/content-desk "$app/Contents/MacOS/content-desk"
cp target/release/content-desk-cli "$app/Contents/MacOS/content-desk-cli"
cp "$recorder" "$app/Contents/MacOS/content-desk-recorder"
cp desktop/icons/icon.icns "$app/Contents/Resources/icon.icns"
resources="$app/Contents/Resources"
mkdir -p "$resources/editor" "$resources/app/ui" "$resources/agents" "$resources/recorder"
rsync -a --exclude=.DS_Store --exclude=__pycache__ --exclude=.bin ../editor/{bin,kit,lib,native,scenes,node_modules,package.json} "$resources/editor/"
rsync -a ui/shared "$resources/app/ui/"
rsync -a ../agents/content-desk-edit "$resources/agents/"
rsync -a --exclude=xcuserdata --exclude=.DS_Store ../recorder/{iOS,Shared,TetherCam.xcodeproj} "$resources/recorder/"
node "$resources/editor/bin/cdedit.mjs" help >/dev/null
(cd "$resources/editor" && node -e 'require("@napi-rs/canvas").createCanvas(2,2)')
version="$(grep -m1 '"version"' desktop/tauri.conf.json | sed -E 's/.*"([0-9.]+)".*/\1/')"
env_block=""
if [ -n "$home" ]; then
  env_block="<key>LSEnvironment</key><dict><key>CONTENT_DESK_HOME</key><string>$home</string></dict>"
fi
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$name</string>
  <key>CFBundleDisplayName</key><string>$name</string>
  <key>CFBundleIdentifier</key><string>local.contentdesk</string>
  <key>CFBundleExecutable</key><string>content-desk</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSLocalNetworkUsageDescription</key><string>Find nearby file servers when you choose an archive destination.</string>
  <key>NSBonjourServices</key><array><string>_smb._tcp</string><string>_ssh._tcp</string></array>
  <key>NSMicrophoneUsageDescription</key><string>Content Desk records your microphone (e.g. a DJI Mic 2 receiver) in sync with the iPhone while you film.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>Content Desk transcribes your takes on this Mac (on-device) so you can follow what you’ve said and cut faster.</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  $env_block
</dict>
</plist>
PLIST
identity="$(security find-identity -v -p codesigning 2>/dev/null | grep -m1 -o '"Apple Development[^"]*"' | tr -d '"' || true)"
[ -n "$identity" ] || identity="-"
# Inside out: helpers first, then the app. Over SSH the login keychain is locked and signing with your identity
# fails; then it's signed ad-hoc (macOS asks for the microphone again after each such rebuild).
sign() {
  for native in "$resources"/editor/node_modules/@napi-rs/canvas-darwin-*/*.node; do
    codesign --force --sign "$1" "$native" >/dev/null 2>&1 || return 1
  done
  for bin in content-desk-recorder content-desk-cli; do
    codesign --force --sign "$1" --identifier "local.contentdesk.${bin#content-desk-}" "$app/Contents/MacOS/$bin" >/dev/null 2>&1 || return 1
  done
  codesign --force --sign "$1" "$app" >/dev/null 2>&1
}
if ! sign "$identity"; then
  [ "$identity" != "-" ] && echo "Couldn't sign with \"$identity\" (keychain locked?): signing ad-hoc" >&2
  identity="-"
  sign - || { echo "codesign failed" >&2; exit 1; }
fi
echo "signed: $identity"
echo "$PWD/$app ($(du -sh "$app" | cut -f1))"
