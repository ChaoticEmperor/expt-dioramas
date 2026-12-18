---
name: diorama-from-reference
description: Recreate a single stylized reference image (a low-poly diorama, floating island, game scene) as a live procedural three.js scene that matches it, without any 3D generation models. Use when asked to rebuild a picture in three.js, match a reference image, score a render against a reference, trace a layout from an image, or fix a diorama that "doesn't look like the picture".
---

# Diorama from a reference image (procedural three.js, no 3D generation)

All geometry is hand-written, procedural three.js (r187, WebGPURenderer + TSL). No image-to-3D, text-to-3D,
splats or generated meshes. 2D tools (segmentation, colour masks) may be used to *read* the image.

Worked example: `sky-island/` (rounds 1–7, notes in `sky-island/docs/notes.md`).

## The loop

1. **Fix a camera, don't solve one.** AI images have inconsistent perspective; a solved camera fails. Pick a
   plausible fov / azimuth / elevation / distance that frames the subject, and use the *same* camera in Python
   (tracing) and in the page (default view). `sky-island/tools/seg/cam.py` is the shared pixel <-> world mapping.
2. **Trace, then build from the trace.** Back-project image pixels through that camera onto known surfaces
   (the ground plane, a cliff curtain) and write the result as data (`tools/trace.py` -> `js/traced.js`): outline,
   cliff depth, path centrelines, landmarks, object feet and heights, palette. The default view then matches by
   construction.
3. **Score every render.** `tools/score.py` = silhouette IoU + edge chamfer + region colour dE + LPIPS, lower is
   better. Never "looks close".
4. **But check features in 3× crops.** The total barely moves for small defining features (paths, a house turned
   the wrong way). After each round, crop each feature from the reference and the render side by side.
5. **Check other cameras.** Default view hides floating objects and holes. Capture 9 views every round
   (`tools/capture.mjs`, headless Chrome with WebGPU, never a visible browser).

## Techniques that worked

- **Trace-to-shape (round 7).** Segment the reference into one region per object (SAM 2, 2D only:
  `tools/seg/segment.py`). Give each object a view depth from where it touches something known (foot on the top,
  ray hitting the cliff curtain, fixed depth for clouds). Then `tools/seg/sculpt.py` triangulates the outline
  coarsely and pushes every vertex toward/away from the camera **along its own pixel ray** by a thickness from the
  distance transform (round for foliage, ridged for rock). The solid's outline from the reference camera is exactly
  the traced outline (reprojection error 0 px), and it is a plausible closed body from every other view.
- **Blockout before detail.** Lock each object's footprint, height and facing as grey primitives over the
  reference before shingles, planks and windows. Fit parametric primitives to traced *lines* (Façade-style) rather
  than placing points one by one.
- **Paths as a plan SDF.** Bake a signed-distance raster of the path centrelines; drive both the ground height
  (sunken channel, rounded pad edges) and the grass shader's floor (Worley flagstones + contact shadow). No ribbon
  meshes, no z-fighting at junctions.
- **Density grids from the image.** Sample a reference colour mask through the camera to decide where scattered
  things go (tree density), instead of random scatter.
- **ID pass.** `?ids` renders every class in a flat colour; fit yaw/scale of an object against a traced crop mask,
  and calibrate colours per class. When IoU ties, choose by structure (is the gable visible?), not by IoU alone.
- **Light direction first.** Match the lit and shaded faces of the reference early; a wrong sun cost three rounds.
- **Skill bake-offs.** Try several three.js skill packs in parallel copies of the scene with the same scorer, merge
  the best, re-score combinations. Skills supply method, not shapes; the shapes come from reading the reference.

## three.js r187 gotchas met here

- `IcosahedronGeometry` is non-indexed: `mergeVertices` before `computeVertexNormals` for smooth crowns.
- TSL exports `mx_worley_noise_vec2/vec3/float` and `mx_cell_noise_float` for cell patterns.
- `PCFSoftShadowMap` is deprecated (r186+): use `PCFShadowMap` + `shadow.radius`.
- `RenderPipeline` + `builtinAOContext` applies GTAO to ambient light only.

## Tools (in `sky-island/tools/`)

| Tool | What |
|---|---|
| `capture.mjs <outdir> [url] [view]` | headless WebGPU captures of the 9 standard views, JSON with errors and build time |
| `score.py <png> [--out cmp.png]` | score a default-view capture against the reference |
| `trace.py` | trace the reference into `js/traced.js` |
| `seg/segment.py` | SAM 2 regions of the reference (2D) |
| `seg/sculpt.py`, `seg/build_scene.py` | trace-to-shape objects -> `traced/sculpt.json` (`?sculpt` in the page) |
| `house_fit.mjs`, `house_sweep.mjs` | yaw/scale fits of a house against a traced mask via the ID pass |

Python tools run from the diorama folder with a venv that has numpy, opencv, scipy, scikit-image, torch, lpips,
transformers. Node tools need `npm install` at the repo root (playwright-core) and Chrome installed.
