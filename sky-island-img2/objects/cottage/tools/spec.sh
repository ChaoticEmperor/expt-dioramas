#!/bin/sh
set -e
cd "$(dirname "$0")/.."
SKILL="${SKILL:-$HOME/.claude/skills/img2threejs}"
[ -f object-sculpt-spec.json ] || python3 "$SKILL/forge/stage2_spec/new_sculpt_spec.py" "Sky Island Cottage" --image reference/cottage-isolated.png --assessment assessment.json --out object-sculpt-spec.json >/dev/null
python3 tools/build_spec.py
[ -f material-analysis.json ] || python3 "$SKILL/forge/stage1_intake/material_region_analysis.py" --manifest material-regions.json --out-dir material-evidence --out material-analysis.json --reference reference/crop.png >/dev/null
python3 "$SKILL/forge/stage2_spec/apply_material_analysis.py" object-sculpt-spec.json material-analysis.json --in-place >/dev/null
python3 tools/finish_spec.py
