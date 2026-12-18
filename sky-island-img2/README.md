# img2threejs skill run — sky island (2026-12-18)

Skill: https://github.com/img2threejs/img2threejs v2.5.0 (commit 6717911), installed for Claude Code with
`npx img2threejs install --host claude`. Lane: standalone `procedural-generic` (no mesh providers, no 3D generation).
Run folder: `~/GameProjects/expt-worlds/sky-island-img2/` (served at http://localhost:8790/sky-island-img2/).

## What happened, step by step
1. preflight: exit 1, only optional plugins missing (character/cs2/interior/pixi2d) — not blocking for this lane.
2. image analysis (8 layers) + suitability: CONDITIONAL — rubric lists "photo is a scene, not an object" as reject;
   treated the island as one composite prop.
3. reference admission: original REJECTED (teal sky = 99.6% "foreground"). Sky-isolated copy ADMITTED (`reference-isolated.png`).
4. local spec search: corpus has nothing on terrain/foliage/dioramas (hard-surface + CS2 focus); 2 method hits used.
5. assessment + 18-detail inventory, projection skipped (would bake one AI view), spec authored (106 components,
   positions from the round-2 trace of this image), 17 material crops -> material analysis (`material-crops*.png`), strict validation PASS.
6. generated factory (5,018 lines TS, WebGL, MeshPhysicalMaterial) -> blockout pass:
   - `blockout-1/`: root frame wrong (rotated plate root tipped every child) -> refine-spec.
   - `blockout-2/`: frame fixed; cliff shallow, crystals outside rim, roofs off-axis.
   - `blockout-3/`: measured front keel, crystals + clouds from pixels, roofs fixed.
7. Tier 1 hard gate needs silhouette IoU >= 0.85 before ANY later pass can be generated.
   blockout-3 = 0.586. Round 2 (traced + fitted) on the same gate = 0.790. Gate not reachable for this AI image
   (perspective fits no single camera). Recorded review: `request-input`.

## Scores (round-2 scorer, default view vs reference)
| build | IoU | chamfer | dE | LPIPS | total (lower better) |
|---|---|---|---|---|---|
| round 1 | 0.68 | 9.1 | 13.1 | 0.56 | 3.96 |
| round 2 | 0.80 | 7.4 | 13.7 | 0.48 | 3.19 |
| img2threejs blockout-3 (grey, no materials) | 0.60 | 10.8 | 23.7 | 0.58 | 5.03 |

Look first: `compare-ref-round2-img2threejs.png`.

## Status (2026-12-18): skill removed
Paul asked to uninstall img2threejs (too slow per iteration). Removed `~/.claude/skills/img2threejs` and
`~/.img2threejs`. The generated factories in `js/` and `objects/cottage/js/` still run (they only need three.js);
`tools/spec.sh` / `tools/build.sh` here no longer work because they called the skill's generator.
Cottage pilot reached Tier-1 IoU 0.864 (skill gate 0.85) but only by hiding the gable window; the best
identity-correct pose found was yaw -1.9 (IoU ~0.79-0.83). Ideas kept for our own loop: per-object crops +
traced masks, in-page IoU, bounded placement/shape fitting, identity checks next to IoU, per-round review notes.
