# Trial G: majid threejs-game-skills (threejs-aaa-graphics-builder)

Baseline (review/0): `{"iou": 0.8099, "chamfer": 6.82, "dE": 7.68, "lpips": 0.4424, "total": 2.7118}`
Final (review/final, all 9 views, errors []): `{"iou": 0.8091, "chamfer": 6.73, "dE": 7.49, "lpips": 0.4426, "total": 2.6966}`
Net: -0.0152. Best single score was review/1 (2.6909). Final is +0.0057 above it because I kept two changes that look closer with a flat score (see below).

## Changes kept

| # | Change | Skill / section | Total | Delta |
|---|---|---|---|---|
| 1 | Cliff: about 260 long vertical rock-column prisms (irregular 5- and 6-gons, chisel tips, two tiers that follow the wall's lean) laid over the existing skin (`cliffColumns()` / `prism()` in js/island.js) | authoring-recipes: "Modeling principles: silhouette first", "World prop kit: rocks/cliffs from custom faceted buffers", "Procedural geometry: custom BufferGeometry" | 2.6909 (r1) | **-0.0209** |
| 2 | Rock spire: rebuilt as a cluster of 8 tall vertical crags using the same prism kit, flipped to point up (old lumps behind `?oldspire`) | same kit reused ("World prop kit", "shared roles") | 2.6917 (r12 vs r1) | +0.0008 (flat, clearly closer: vertical crag faces like the reference instead of a grey cone) |
| 3 | Tree crowns: each round crown is now a main egg plus 4 to 6 puff sub-lobes (clumped felt crowns) (js/flora.js `roundTree`) | "silhouette first" | 2.6966 (r10 vs r12) | +0.0049 (borderline; kept because it is clearly closer to the reference's clumped crowns; dE and LPIPS improved, IoU went down slightly) |

## Tried and reverted

| Run | Change | Total | Why reverted |
|---|---|---|---|
| r2 | Column colours warmer/saturated, ungraded (`rock` gain) | 2.7018 | Too orange; +0.011 |
| r3 | Column colours desaturated tan, ungraded | 2.7010 | +0.010 |
| r4 | Crowns: icosphere detail 5, less lump, fine "felt nap" noise and bump in foliageMaterial | 2.7042 | +0.013; still faceted (see r5) |
| r5 | Welded crown vertices (`mergeVertices`) for smooth normals. Bug found: IcosahedronGeometry is non-indexed, so `computeVertexNormals` gave flat facets | 2.7264 | Smoother felt look, but chamfer +0.36 (the reference's fuzzy crown edges match facet edges better). Left behind `?weld` |
| r6 | Clumped crowns + weld | 2.7126 | +0.022 |
| r7 | Clumped crowns, faceted, main egg 0.86 | 2.6991 | IoU loss; replaced by r8 (egg 0.95) |
| r9 | Big clouds lowered to the reference silhouette (atPixel y +70/+60) | 2.7349 | IoU and dE worse |
| r11 | Lime, wider, taller column trees at the back + blunter crag tips | 2.7024 | +0.006 (LPIPS) |

Scored captures: 13 default + final (9 views).

## Usefulness of the skill pack

Moderately useful as a design checklist, but weak as a technical reference for this task. It is written for arcade games: heroes, obstacles, rewards, HUD. Its 10-category scorecard is mostly about gameplay (HUD, VFX, rewards), so most categories don't apply to a static diorama. The shader cookbook targets WebGLRenderer r184 (`onBeforeCompile`, EffectComposer, GLSL), so none of it carries over directly to r187 WebGPU/TSL. Its canvas-inspector and QA scripts assume an npm game project. The part that mattered was the modelling doctrine: "silhouette first, then materials", "rocks/cliffs from custom faceted buffers", and reusing one world kit. Following it, I built an authored prism kit instead of tuning noise. That gave the single largest win (the cliff columns, -0.021), and the same kit then gave the spire vertical crags. It has nothing on stylized foliage, felt/fuzz materials, matching a reference image, or WebGPU/TSL. The most useful foliage finding came from my own debugging, not the pack: non-indexed icosphere normals were faceting the crowns. Even so, smooth crowns scored worse.

Final images: skill-trials/g-majid/review/final/ (cmp.png = scorer comparison).
