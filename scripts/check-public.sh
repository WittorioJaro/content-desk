#!/bin/bash
# Scan exactly what git add -A would publish without changing the user's index.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
command -v gitleaks >/dev/null || { echo 'Install gitleaks first (brew install gitleaks).' >&2; exit 1; }
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export GIT_INDEX_FILE="$scratch/index"
git read-tree HEAD
git add -A
git diff --cached --check
mkdir "$scratch/source"
git checkout-index -a --prefix="$scratch/source/"
python3 - "$scratch/source" <<'PY'
from pathlib import Path
import re, sys
root = Path(sys.argv[1])
blocked = []
for p in root.rglob('*'):
    if not p.is_file(): continue
    rel = p.relative_to(root)
    if p.is_symlink() or p.name in {'editor.json','tethercam.json','bridge.json','session.json','.env','archive.json','.desk-archive.json','remote-edit.json','sync.json','projects.json','covers.json'} or p.suffix.lower() in {'.mobileprovision','.p12','.key','.mov','.mp4','.sqlite'}:
        blocked.append(str(rel))
        continue
    data = p.read_bytes()
    if b'\0' in data: continue
    if re.search(rb'(?:DEVELOPMENT_TEAM|DevelopmentTeam)\s*[:=]\s*[A-Z0-9]{10}\b|/Users/(?!(?:name|demo)/)[a-zA-Z0-9._-]+/|/Volumes/(?!NoSuchDrive-|(?:Share|Family|Video)/|<)[a-zA-Z0-9_-]+/|Documents/Projects/[a-zA-Z0-9._-]+/|(?<![a-zA-Z0-9_])/srv/[a-zA-Z0-9]|[a-z0-9-]+\.ts\.net\b',data):
        blocked.append(str(rel))
    # Tailscale addresses, except the range itself and the made-up ones in tests.
    elif 'test' not in str(rel).lower() and 'Checks' not in str(rel) and re.search(rb'\b100\.(?!64\.0\.0/)(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b',data):
        blocked.append(str(rel))
if blocked: sys.exit('Check for machine-specific files or paths in ' + ', '.join(blocked))
PY
gitleaks dir --redact --no-banner "$scratch/source"
gitleaks git --redact --no-banner .
