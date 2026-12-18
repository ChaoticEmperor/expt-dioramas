# Notes

## Decisions (round 1)
- One reference image, not a view sheet: matched by eye at one camera (`DEFAULT` in main.js: azimuth 12, elevation 31,
  fov 30), not calibrated pixel for pixel.
- Low-poly look from flat shading plus per-face vertex colour (cliff, crystals, rocks, clouds); soft felt look for
  trees and grass from smooth normals plus a fine noise in colour and bump.
- Grass is a polar grid that rolls over the rim (quarter-circle lip with scalloped drips) and tucks under, so the edge
  overhangs the cliff like the reference.
- Cliff: jittered polar rings (faceted) plus ~240 jittered slabs sunk into it; crystals rooted inside the wall so
  only the spikes show.
- Everything is merged into a few meshes per material; the build takes ~0.3 s.

## Problems found and fixed
- Radial streaks over the whole lawn: the grass index used one row fewer than each column held, so triangles joined
  the wrong vertices (not shadow acne: still there with shadows off).
- After that fix the grass and the cliff disappeared from above/outside: both had clockwise winding (culled).
- Cliff slabs poked up through the grass at the rim: slabs now start below the lip.
- Crystal bases showed through gaps in the cliff: roots moved further into the wall.

## Open issues (after round 1)
- Trees are larger and denser on the left than in the reference; the reference's lawn is more open.
- The cliff reads as scattered slabs; the reference's are cleaner vertical facets in tan with light tops.
- The cottages are simpler than the reference's (no plank railing detail on the right porch, no lantern).
- Not a pixel match: the reference is an AI image with a cropped, slightly wider-angle framing.

## Round 2: measure, build, score, calibrate (2026-12-18)
Method from the research report (`expt-worlds/reports/Reference image to threejs diorama.md`), with Paul's rule: no 3D
generation models; all geometry stays procedural.
- Camera: the reference is an AI image and its rim corners fit no real rectangle under any pinhole camera
  (`tools/fit_camera.py`, loss stays high). So a plausible camera is fixed (fov 22, azimuth -36, elevation 28) and the
  scene is traced through it: every reference pixel maps to a ground point, so the default view matches by construction.
- Traced: grass outline (visible rim by colour, hidden back behind everything visible), cliff depth per angle (lowest
  solid pixel; columns cropped by the frame are lower bounds, x1.3), 5 path centrelines (read between curb pairs of
  the path-colour mask), 14 hand-read landmarks with heights, 24 tree crowns, sampled palette.
- Colour: per-material linear gains fitted so region means match; render classes come from an ID pass (flat colour
  per material), reference classes from colour rules. Classifying the render by colour drifted (gains fought each other).
- Look: SSAO into the ambient term only (builtinAOContext, after the official r187 example), Neutral tone mapping, a
  light contrast/saturation grade. Cliff rebuilt as tall vertical prism facets with one colour per facet.
- Score (lower total is better): round 1 total 3.96 (IoU 0.68, chamfer 9.1, LPIPS 0.56) -> round 2 total 3.19
  (IoU 0.80, chamfer 7.4, LPIPS 0.48). Region dE stays ~13.7: region means match, but the content inside regions differs.

## Open issues (after round 2)
- The reference's left cliff bulges out past the rim with a big tree; ours is straight under the rim.
- Trees: same places and heights, but ours are rounder and lighter in texture; the reference's are mossy, darker eggs.
- The cabin faces away in close-up; the reference shows its porch toward the camera's right.
- Region colour dE ~13.7 is content, not palette (verified: region means match to 0.01).

## Round 3 (2026-12-18) — threejs docs skill + measured objects
Installed the threejs documentation skill (github marceloeatworld/threejs-ai-skill, official r187 docs) at
`~/.claude/skills/threejs` and audited the scene against it:
- `PCFSoftShadowMap` is deprecated since r186 -> `PCFShadowMap` (+ `shadow.radius`).
- GTAONode (r186 quadratic ray stepping) tried behind `?gtao[=radius]`: total 3.010 vs SSAO 3.009 -> SSAO stays
  default (docs: cheaper); import map, RenderPipeline, builtinAOContext, Timer, setAnimationLoop all match the docs.
Measured fixes (each scored, total lower = better; round 2 = 3.188):
1. filler/cliff trees only where the reference shows tree green: `TRACED.treeGrid` (160x90 from trace.py) sampled
   through `toRefPixel` (layout.js, same camera as trace.py; cabin mark lands on its traced pixel exactly). 3.109
2. house facing + size fitted with the ID pass against hand-traced masks (`reference/masks/`, `tools/house_fit.mjs`,
   `tools/house_sweep.mjs`, `?rotL/?rotR/?sL/?sR`): cottage yaw 0, s 1.05 (IoU 0.743 vs 0.674); cabin yaw -3.142
   (gable left; IoU equal, chosen for structure). 3.101
3. crystals from measured top/tip/width pixels (`TRACED.crystalsPx`) matched onto the cliff surface; back side gets a
   smaller mirror of each (inferred, hidden in the reference). 3.023 -> 2.991 final
4. colour gains refit (tools/grade.py, 2 passes): foliage darker. 3.009
5. cliff trees: separate dark egg crowns pushed off the wall (`cliffTree`), spaced >= 1.5.
Final: iou 0.8085, chamfer 7.19, dE 11.71, lpips 0.4603, total 2.9909.
Open: cliff facets are small/random (reference: long vertical columns); cabin porch is on the mirrored side;
column trees around the spire are fewer than in the reference.

## Round 4 — skill trials (2026-12-18)
Four three.js skills found online were each tried by a subagent on a copy of round 3 (same scorer, same camera, no 3D generation):
A CloudAI-X/threejs-skills 2.764, B gokberknur/threejs-skills 2.914, C mrgoonie/claudekit-skills 2.924, D secondsky/claude-skills 2.945 (start 2.991).
Merged: A's main.js (sun moved to az 25 / el 35 so the left cliff is in shade like the reference; GTAO radius 0.9 default, `?ssao` for the old one;
faint bloom 0.12/0.5/0.9; cooler sun colour 1,0.98,0.94) plus B's teal height haze (`scene.fogNode`, 0.5; `?nofog`) and vignette 0.3 (`?novig`).
Combo sweep: fog .3/.5/.65 × vig .3/.45 — .65 gained only 0.004 and greys the side clouds, so .5/.3.
Final: iou 0.8099, chamfer 6.82, dE 7.68, lpips 0.4424, total 2.7118. Round-3 main.js kept in docs/round3-backup/.
Trial folders: ../skill-trials/ (TRIAL.md each; compare-trials.png). Lesson: the skills were API references; the big win (sun direction, −0.21)
came from region colour comparison against the reference, not from skill advice. Geometry gaps from round 3 remain open.

## Round 5 — second skill bake-off (2026-12-18)
Three more packs, each in its own subagent on a copy of round 4 (2.7118), same scorer and camera, no 3D generation:
F linegel/threejs-complete-set-of-skill 2.6810, G majidmanzarpour/threejs-game-skills (graphics/QA/VFX/debug only; 3D/image generators excluded) 2.6966,
H wolffe/three.js-skills 2.6721. Merged H (island.js, flora.js, mats.js; round-4 copies in docs/round4-backup/):
- cliff as 64 long two-faced vertical ridges stepping only at 2 strata breaks, colour per face per stratum; 90 tapered 5-sided prisms below for the jagged foot; tones lifted to tan
- tree crowns: mergeVertices before computeVertexNormals (r187 IcosahedronGeometry is non-indexed, so crowns were flat-faceted) + a mid-scale leaf-clump noise in colour and bump
- spire from 14 vertical columns with a domed top; column trees as one tall lime bullet crown + 1–2 side clumps; smaller cliff-face trees
Final: iou 0.8163, chamfer 6.88, dE 7.15, lpips 0.4459, total 2.6721. All three packs converged on columnar cliff + rebuilt spire + bullet column trees.
Open: the cliff keeps a slight pinkish cast (two refits scored worse); cabin porch on the mirrored side; the reference's cliff trees are fewer and rounder.

## Round 6: paths (2026-12-18)
Paul: "no one fixed the road properly at all". At 3x zoom, the reference's paths are sunken pale-tan flagstone channels.
The lawns are three raised pads with soft pillow edges: the table lawn, a wedge-shaped strip, and the cottage lawn.
Each pad is ringed by path. Round 5 had flat brick ribbons painted on flat grass, the middle band traced too low, and no link down the wedge's left side.
- tools/trace.py: PATHS_PX re-traced from 3x crops, plus PATHS_W (per-path width). traced.js now carries pathW.
- layout.js: the paths are baked into a plan-space distance field `SDF` (850², 4 cm cells, capped at 1 m; exact distance beyond the cap).
  `padDrop(d)`: the pads stand 0.2 above the floor with a 0.26 quarter-circle edge. `groundH = H + padDrop`.
- island.js: grass top grid 360×48 → 960×170, built on groundH.
- mats.js: grassMaterial(SDF) reads the field as a texture. The floor gets Worley (F2−F1) flagstones, tan, with a contact shadow at each pad's foot.
  This replaces the ribbon meshes, which z-fought where paths met. `?oldpath` restores round 5.
Iterations: a (wide, small dark cobbles) 2.6748 · b (narrow, pale large slabs) 2.6794 · c (warmer, deep 0.28) 2.6857 · d (mid width) 2.6779 · e (mid width, depth 0.2) **2.6751**.
Kept e: score flat (+0.003 against round 5's 2.6721), and the paths clearly match the reference now.

## Round 7: trace-to-shape (2026-12-19)

Breakthrough over rounds 1–6: shapes now come from the reference's outlines instead of being invented.
- `tools/seg/segment.py`: SAM 2.1 (hiera-large, transformers, MPS) point grid over 6 tiles + one global pass,
  batches of 32 prompts (128 ran out of memory on 18 GB), dedupe at IoU 0.75 -> `reference/seg/masks.pkl` (not in git).
- `tools/seg/build_scene.py`: classify by mean HSV (shaded crowns are blue-green H 64–80; rock and crystal are a
  greenish grey S~58), pick biggest compact region per object, place by foot-on-top / cliff-curtain hit / fixed
  cloud depth, drop crowns that would float off the island, sculpt, colour from the object's own pixels, trunks.
- `tools/seg/sculpt.py`: outline -> coarse Delaunay -> front/back sheets pushed along pixel rays (round or ridged
  profile). Reprojection error 0 px by construction.
- `js/sculpted.js`: `?sculpt` swaps procedural trees / rocks / clouds / crystals for `traced/sculpt.json`;
  `?sculpt&paint` shows the projected reference colours unlit.
- Score 2.675 -> 2.169. Next: houses as fitted blockouts, the island body's left side, right boulders.
