#!/bin/sh
# One shape iteration: spec -> generated factory -> placement fit -> aligned crop -> skill Tier 1.
#   sh tools/iterate.sh <review-dir>
set -e
cd "$(dirname "$0")/.."
SKILL="${SKILL:-$HOME/.claude/skills/img2threejs}"
mkdir -p "$1"
sh tools/spec.sh >/dev/null && sh tools/build.sh blockout >/dev/null
node tools/fit_place.mjs
node tools/shoot_crop.mjs "$1/scene-crop.png" >/dev/null
python3 "$SKILL/forge/stage4_review/diagnose_render.py" --reference reference/cottage-isolated.png --render "$1/scene-crop.png" --json 2>/dev/null | sed -n '/^{/,$p' | python3 -c "import json,sys;d=json.load(sys.stdin);print('tier1',d['checks'])"
python3 -c "
from PIL import Image
a=Image.open('reference/cottage-isolated.png').convert('RGB'); b=Image.open('$1/scene-crop.png').convert('RGB')
s=Image.new('RGB',(820,370),'white'); s.paste(a,(0,0)); s.paste(b,(410,0)); s.resize((1640,740)).save('$1/side-by-side.png')"
