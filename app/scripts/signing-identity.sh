#!/bin/bash
# Makes the certificate that keeps macOS permissions across updates (see sign.sh). Run it once, ever: another
# certificate makes Content Desk a different app to macOS, and everyone has to allow everything once more.
#
#   app/scripts/signing-identity.sh [--github]
#
# It is self-signed, holds no name, email or team, and is trusted by nobody: it only shows that two builds come
# from the same place. It doesn't replace notarization. The key stays in ~/.config/content-desk/signing.p12
# (keep a private backup). --github also stores it as the secret CONTENT_DESK_SIGN_P12 for release builds.
set -euo pipefail
umask 077
dir="$HOME/.config/content-desk"; p12="$dir/signing.p12"
if [ -f "$p12" ]; then
  echo "Already there: $p12"
else
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  cat > "$tmp/conf" <<'CONF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Content Desk Signing
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CONF
  # The system's own openssl: `security import` can't read what newer ones write.
  /usr/bin/openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 9125 -config "$tmp/conf" -keyout "$tmp/key" -out "$tmp/cert" 2>/dev/null
  mkdir -p "$dir"
  /usr/bin/openssl pkcs12 -export -name "Content Desk Signing" -inkey "$tmp/key" -in "$tmp/cert" -out "$tmp/p12" -passout pass:content-desk
  mv "$tmp/p12" "$p12"
  echo "Made $p12"
fi
if [ "${1:-}" = --github ]; then
  base64 < "$p12" | tr -d '\n' | gh secret set CONTENT_DESK_SIGN_P12 --repo WittorioJaro/content-desk
fi
