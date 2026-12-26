#!/bin/bash
# Signs "Content Desk.app", helpers first.
#
#   app/scripts/sign.sh "<path to Content Desk.app>"
#
# macOS ties permissions (microphone, folders, …) to an app's signature. An ad-hoc signature is new with every
# build, so after every update macOS asks for all of them again. Signed with the same certificate each time,
# the app stays the same app. In order of preference:
#   1. "Content Desk Signing", the release certificate (signing-identity.sh). It names no person, so it can be
#      public. From $CONTENT_DESK_SIGN_P12 (base64, on GitHub) or ~/.config/content-desk/signing.p12.
#   2. Your "Apple Development" identity: fine on your own Mac, but it carries your email address, so
#      release.sh refuses to package it.
#   3. Ad-hoc.
set -euo pipefail
app="$1"
[ -d "$app/Contents/MacOS" ] || { echo "No app at $app" >&2; exit 1; }

# Inside out: helpers first, then the app.
sign() { # <identity> [codesign options]
  local id="$1"; shift
  for native in "$app"/Contents/Resources/editor/node_modules/@napi-rs/canvas-darwin-*/*.node; do
    codesign --force --sign "$id" "$@" "$native" || return 1
  done
  for bin in content-desk-recorder content-desk-cli; do
    codesign --force --sign "$id" "$@" --identifier "local.contentdesk.${bin#content-desk-}" "$app/Contents/MacOS/$bin" || return 1
  done
  codesign --force --sign "$id" "$@" "$app"
}

p12="$HOME/.config/content-desk/signing.p12"
if [ -n "${CONTENT_DESK_SIGN_P12:-}" ] || [ -f "$p12" ]; then
  # A keychain of its own, so this works over SSH, where the login keychain is locked.
  tmp=$(mktemp -d); chain="$tmp/signing.keychain-db"; pass=$(openssl rand -hex 16)
  trap 'security delete-keychain "$chain" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
  if [ -n "${CONTENT_DESK_SIGN_P12:-}" ]; then
    p12="$tmp/signing.p12"
    (umask 077; base64 --decode <<< "$CONTENT_DESK_SIGN_P12" > "$p12")
  fi
  security create-keychain -p "$pass" "$chain"
  security unlock-keychain -p "$pass" "$chain"
  security import "$p12" -k "$chain" -P content-desk -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$chain" >/dev/null
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    # There codesign only finds an identity in a keychain of the search list, whatever --keychain says. The machine is
    # thrown away afterwards; on your own Mac the list stays as it is.
    security list-keychains -d user -s "$chain" $(security list-keychains -d user | tr -d '"')
  fi
  # Never fall back from here: an ad-hoc build would quietly bring the permission prompts back.
  sign "Content Desk Signing" --keychain "$chain" 2> "$tmp/log" || { cat "$tmp/log" >&2; exit 1; }
  echo "signed: Content Desk Signing"
  exit
fi

identity="$(security find-identity -v -p codesigning 2>/dev/null | grep -m1 -o '"Apple Development[^"]*"' | tr -d '"' || true)"
if [ -n "$identity" ]; then
  if sign "$identity" 2>/dev/null; then echo "signed: $identity"; exit; fi
  echo "Couldn't sign with \"$identity\" (over SSH the keychain is locked)." >&2
fi
sign - 2>/dev/null || { echo "codesign failed" >&2; exit 1; }
echo "signed: ad-hoc. macOS will ask for permissions again after each build. app/scripts/signing-identity.sh fixes that."
