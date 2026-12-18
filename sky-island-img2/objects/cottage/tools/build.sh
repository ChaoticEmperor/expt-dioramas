#!/bin/sh
set -e
cd "$(dirname "$0")/.."
SKILL="${SKILL:-$HOME/.claude/skills/img2threejs}"
python3 "$SKILL/forge/stage3_build/generate_threejs_factory.py" object-sculpt-spec.json --out src/createObjectModel.ts --pass-id "${1:-blockout}" --force >/dev/null
npx --yes esbuild@0.25 src/createObjectModel.ts --format=esm --outfile=js/createObjectModel.js --log-level=warning
echo "built ${1:-blockout}"
