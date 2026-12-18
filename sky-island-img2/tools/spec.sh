#!/bin/sh
# Rebuild the full spec: measured layout -> material evidence -> strict-quality fields.
set -e
cd "$(dirname "$0")/.."
SKILL="${SKILL:-$HOME/.claude/skills/img2threejs}"
python3 tools/build_spec.py
python3 "$SKILL/forge/stage1_intake/material_region_analysis.py" --manifest material-regions.json --out-dir material-evidence --out material-analysis.json --reference reference/reference.png >/dev/null
python3 "$SKILL/forge/stage2_spec/apply_material_analysis.py" object-sculpt-spec.json material-analysis.json --in-place >/dev/null
python3 tools/finish_spec.py
