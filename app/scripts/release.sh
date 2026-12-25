#!/bin/bash
# Package the tested arm64 bundle. Only the signing step needs the updater key.
set -euo pipefail
cd "$(dirname "$0")/../.."
out="$PWD/app/target/release-assets"
bundle="app/target/bundle/Content Desk.app"
asset=Content-Desk-arm64.app.tar.gz
version="$(node -p "require('./app/desktop/tauri.conf.json').version")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
if [[ "${GITHUB_REF_TYPE:-}" == tag && "$GITHUB_REF_NAME" != "v$version" ]]; then
  echo "Tag does not match app version $version" >&2
  exit 1
fi
case "${1:-}" in
  package)
    test "$(uname -m)" = arm64
    test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$bundle/Contents/Info.plist")" = "$version"
    grep -Fxq "version = \"$version\"" app/Cargo.toml
    codesign --verify --deep --strict "$bundle"
    # An Apple Development certificate holds its owner's email address.
    for code in "$bundle" "$bundle"/Contents/MacOS/* "$bundle"/Contents/Resources/editor/node_modules/@napi-rs/canvas-darwin-*/*.node; do
      signer="$(codesign -dvv "$code" 2>&1 | sed -n 's/^Authority=//p' | head -1)"
      case "$signer" in
        'Content Desk Signing') ;;
        '') # Ad-hoc: fine for trying a build, but every update would reset the macOS permissions.
          if [[ "${GITHUB_REF_TYPE:-}" == tag ]]; then
            echo 'A release must be signed with the lasting certificate. Set the secret CONTENT_DESK_SIGN_P12 (app/scripts/signing-identity.sh --github).' >&2
            exit 1
          fi ;;
        *) echo 'Signed with a personal identity. Not packaging it.' >&2; exit 1 ;;
      esac
    done
    # Settings belong to a person's Mac, never to a release (archive destination, paired Macs, tokens, data folder).
    if find "$bundle" -path '*/node_modules' -prune -o \( -name archive.json -o -name .desk-archive.json -o -name remote-edit.json -o -name sync.json \
        -o -name projects.json -o -name editor.json -o -name bridge.json -o -name '.env' \) -print | grep . \
        || /usr/libexec/PlistBuddy -c 'Print :LSEnvironment' "$bundle/Contents/Info.plist" >/dev/null 2>&1; then
      echo 'The bundle carries local settings. Not packaging it.' >&2
      exit 1
    fi
    mkdir -p "$out"
    ditto -c -k --keepParent --norsrc "$bundle" "$out/Content-Desk-arm64.zip"
    COPYFILE_DISABLE=1 tar -czf "$out/$asset" -C app/target/bundle 'Content Desk.app'
    (cd "$out" && shasum -a 256 Content-Desk-arm64.zip "$asset" > SHA256SUMS)
    ;;
  sign)
    "${TAURI_CLI:-tauri}" signer sign --app-version "$version" "$out/$asset" >/dev/null
    node - "$out" "$version" "$asset" <<'JS'
const fs = require('node:fs');
const [out,version,name] = process.argv.slice(2);
const signature = fs.readFileSync(out+'/'+name+'.sig','utf8').trim();
const url = 'https://github.com/WittorioJaro/content-desk/releases/download/v'+version+'/'+name;
fs.writeFileSync(out+'/latest.json', JSON.stringify({version, pub_date:new Date().toISOString(), platforms:{'darwin-aarch64':{url,signature}}},null,2)+'\n');
JS
    ;;
  *) echo 'Usage: release.sh package|sign' >&2; exit 2 ;;
esac
