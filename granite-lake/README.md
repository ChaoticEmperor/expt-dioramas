# Granite Lake — procedural diorama

A live 3D recreation of Paul's four-view reference sheet (`reference/reference.png`): two jointed granite tors
with pines, a sandy saddle with scree, a spit of flat slabs, four boulders and a clear turquoise lake on a white
floor. three.js r187 (WebGPU, TSL node materials), no textures, no models.

Status (2026-12-18): round 2, on hold for Paul's review (round 1 frozen in `legacy/round1/`). Evidence and the review page:
`~/Hive/Projects/ExptWorlds/recordings/2026-12-18-granite-lake/` (feature: `~/Hive/Projects/ExptWorlds/features/granite-lake.json`).

## Run it

```sh
cd expt-worlds && python3 -m http.server 8790
# http://localhost:8790/                 the gallery (both dioramas)
# http://localhost:8790/granite-lake/    this one; ?view=top|persp|left|right opens a reference camera
```

## Folder

| Path | What |
|---|---|
| `js/calib.js` | the camera fit to the sheet (top view: orthographic, azimuth 0, elevation 55 deg, 30 px per unit) and the four reference cameras |
| `js/layout.js` | the map traced from the top view: lake, island, granite tiers (top-face outline + height from the left view), grass, scree, sunk stones, deep holes |
| `js/rockworker.js` | the granite: tors as one weathered mass (per-level distance transform + blur) split by thin rounded joints; boulders and slabs as faceted, cracked blocks; surface nets; baked AO, cavity, per-block tint |
| `js/terrain.js` | ground and lake bed (signed-distance grids from the outlines), the white floor (opaque base, shadow catcher, contact AO), rock and ground materials |
| `js/water.js` | lake surface: refraction, Beer-Lambert absorption, planar reflection, rim |
| `js/flora.js` | pines and the broadleaf placed from their tip pixels, bushes, grass tufts, scree slabs, dark stones |
| `js/main.js` | renderer, cameras and view switching, lights (sun, sky probe), Neutral tone mapping |
| `tools/capture.mjs` | headless captures at the reference views (+ back, side, close-ups) |
| `tools/compare3.py` | reference \| before \| after per view |
| `tools/compare.py` | reference vs ours side by side, and 50/50 overlays (`/opt/homebrew/bin/python3.11`, it has numpy/PIL) |
| `tools/trace_lake.py` | rays from the lake centre to trace its outline in the top view |
| `docs/notes.md` | what the sheet allows, decisions, open issues |
