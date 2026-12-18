# Trial H: wolffe/three.js-skills

Baseline (review/0): `{"iou": 0.8099, "chamfer": 6.82, "dE": 7.68, "lpips": 0.4424, "total": 2.7118}`
Final (review/final, all 9 views, errors []): `{"iou": 0.8163, "chamfer": 6.88, "dE": 7.15, "lpips": 0.4459, "total": 2.6721}`. That is -0.0397 overall.

Scored captures: 13 (review/0 to review/12), plus one `?ids` pass for grade.py (review/ids9).

## Changes kept

| # | What | Skill / section | Total (delta vs previous kept) |
|---|---|---|---|
| 1-3 | Cliff rebuilt as vertical rock columns. Each of 64 columns is a V-ridge (two flat faces meeting at a ridge pushed outward) that keeps its push all the way down. Columns step in or out only at 2 strata breaks. Colour is held per face per stratum instead of per random triangle. The random box `cliffBlocks` were replaced by 90 long tapered 5-sided prisms that stand proud of the wall and hang below it, giving the jagged lower edge. The tones were lifted toward tan (iteration 3). | procedural-geometry: "Quality Priority" (proportion and silhouette first), "flat shading where the surface is faceted"; tsl-materials "Physical plausibility" (one block, one tone) | 2.7118 -> 2.6918 (-0.0200). Iterations 1 and 2 on their own scored worse: 2.7205 and 2.7233, because the cliff came out too dark. |
| 4-5 | The tree crowns now shade smooth. `IcosahedronGeometry` in r187 is non-indexed, so `computeVertexNormals()` gave flat facets. `mergeVertices` welds the vertices first. Added a meso "leaf clump" noise layer (colour and bump) on top of the micro felt grain. | procedural-geometry: "smooth shading where the physical surface is smooth"; tsl-materials "Scale: macro / meso / micro" | 2.6942 (+0.0024, kept as flat-and-visually-closer: the felt eggs now match the reference). Smoothing alone was 2.7259: chamfer rose because facet edges disappeared. The meso clump layer brought that back. |
| 6 | Mountain spire is now `columnSpire`: 14 angular columns, each with one radial push and tone along its whole height, a near-vertical body and a dome top (was a jittered random-facet cone). | procedural-geometry: silhouette / large-scale curvature | 2.6945 (+0.0003, flat; visually closer) |
| 7-8 | Column trees are now a single smooth bullet-shaped crown with 1-2 flank clumps (was a stack of 3-5 lobes). They are 1.35x taller, narrower and brighter lime, like the reference's cypress forms around the spire. | procedural-geometry: silhouette over detail | 2.6842 -> 2.6734 (-0.0211 from 2.6945) |
| 11 | Cliff-face trees made smaller (h 1.6-2.6 -> 1.3-2.2), so more of the column rock shows | (reference reading, not a skill) | 2.6719 (-0.0015) |

## Tried and reverted

| What | Total | Why reverted |
|---|---|---|
| Re-ran `tools/grade.py` on the new geometry (all gains) | 2.6895 | Brighter sky fails the scorer's sky mask (IoU 0.8126), and dE went up |
| Only the refitted cliff gain (removes the pinkish cast) | 2.6827 | dE 7.37 -> 7.60 |
| Warmer orange-tan cliff vertex colours | 2.6800 | dE 7.15 -> 7.39, even though it looked a little closer to the reference's warm tan |

## Output

`skill-trials/h-wolffe/review/final/` holds 9 views plus `cmp.png`.

## How useful was the pack

It was accurate for the stack. Every skill targets three.js 0.187, `three/webgpu` and TSL, and the TSL snippets (`MeshPhysicalNodeMaterial`, `mx_fractal_noise_float`, uniforms) are valid r187 code. But the pack is written for engineered, realistic environments: trains, stations, megacities, pipes, rust, glass. Of the skills the brief listed, far-shade is a streamed-terrain shadow atlas, card-grass is for roadside meadows, and photo-sky and lighting deal with sun, sky and real fixtures. None of them address a stylised diorama, and lighting was already tuned anyway.

What actually transferred were general principles:
- procedural-geometry's priority order (proportion, then silhouette, then large curvature, before any detail)
- its "flat shading where faceted, smooth where smooth; don't hide bad topology". This led straight to finding the real bug: PolyhedronGeometry is non-indexed, so the crowns were faceted.
- tsl-materials' macro / meso / micro split and "variation needs a physical cause". These led to per-stratum cliff colour instead of per-triangle noise, and the clump layer on the felt.

It has nothing on organic or stylised shapes: no rock strata or columnar-cliff recipe, no tree or crown construction, no low-poly or stylised art direction. Its "avoid low-poly abstraction" advice even runs against this target. So the concrete constructions (V-ridge columns, hanging prisms, the bullet crown, the column spire) came from reading the reference, not from the pack.

In short, the pack is a good rulebook for code correctness and API accuracy on r187 WebGPU, and a weak source of geometry ideas for this kind of scene.
