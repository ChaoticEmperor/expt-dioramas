# Problems and fixes, round by round

Each round: what Paul (or a measurement) showed was wrong, why it was wrong, and how it was solved. Screenshots
for every round are in the evidence folder (`~/Hive/Projects/ExptWorlds/recordings/2026-12-17-red-rock-diorama/`,
`history/` and `r7/`, `r8/`, `r9/` ...).

## Rebuild (round 0 to 1): match the picture

| Problem | Cause | Fix |
|---|---|---|
| The first canyon looked nothing like the reference | free-form layout and camera | measured the reference's projection from the slab's cut edges (`calib.js`); traced shorelines and rock outlines through it |
| Cliffs as stacked boxes read as pillows and covered the water | box heights not bounded by what the picture shows | height caps from the picture's skyline and per-pixel view rays (`refcap.js`) |
| An ambient-occlusion pass silently disabled every shadow and dulled colours | the post-AO pass broke the shadow path | removed it; occlusion baked per vertex instead |
| Canal-like upper river, ridges under the water | river bed and bank rules | bank slopes, bed depth rules near cliffs, thin shoreline gaps kept under water |

Mean pixel difference to the reference: 54 -> 38 / 255.

## Round 2: the 8 gaps

Rock darks and shapes, boulder pile, waterfall, water, foliage, beach, finish: all-code surfaces. Mean diff 37.

## Round 3: Megascans surfaces (dropped)

1K Fab scans on rock and sand made **no visible difference** at this scale and added 30 MB. Removed; files trashed.
Lesson: at diorama scale the shape and the light carry the look, not surface texture.

## Round 4: headless Blender + Cycles (dropped)

`blender/build.py` rebuilt the layout with procedural Cycles nodes. First pass came out pink rock and flat dark
water; the browser scene overtook it, so it was not pursued.

## Round 5: performance (19 -> 56 fps)

| Problem | Cause (measured) | Fix |
|---|---|---|
| 54 ms per frame at 1x | ~1-px ground triangles: the GPU shades 2x2 quads, so each pixel was shaded ~4 times | adaptive RTIN mesh (big triangles on flats) |
| Extra shader cost | a second height evaluation for the bump | screen-space derivative bump |
| Shadow pass every frame | sun and terrain never move | static shadow map |
| Hitch on reveal | shaders compiled on first draw | `compileAsync` before reveal |

## Round 6: three.js r187, WebGPU, TSL; the generator

| Problem | Cause | Fix |
|---|---|---|
| First TSL pass drew a "giraffe-skin" net on the walls | 3D voronoi fractures cut cells in every direction | layered joints: bedding planes split by joints re-seeded per layer (`strataBlocks`) |
| One fixed layout | presets were hard-coded | preset interface (`usePreset`) + seeded generator; the reference stays the default preset, unchanged (identical counts) |

88 fps WebGPU, 50 fps WebGL 2 fallback.

## Round 7: Paul's screenshots (blackness, lighting, floating plants, picket fence, water)

| Problem | Cause | Fix |
|---|---|---|
| Near-black patches in shadow and close-ups | stacked darkening (AO x cavity x shadow) with no fill light | a sky light probe (analytic sky in spherical harmonics) so shadowed faces keep warmth; darks capped at warm brown |
| First probe washed everything out | probes carry a factor of pi a hemisphere light does not | intensity 1.15 -> 0.42 |
| Floating plants | placements traced along view rays landed off the slab or on faces | placement re-sampled on the real surface; checks from more than the default camera |
| "Picket fence" on the river banks | per-column baked values stretched down tall wall triangles | smoothing across grid columns |
| Flat water | — | refraction, absorption, depth foam, two-phase flow, new falls, spray and mist |

Lesson (memory `feedback-3d-check-more-than-default-camera`): six rounds had only been checked from the
calibrated default view; Paul found these by orbiting. Every round since is checked from several cameras.

## Round 8: "stones and mountains not organic"

| Problem | Cause | Fix |
|---|---|---|
| Pancake ledges stuck on the walls | 70 flattened boulders used as ledges | removed |
| Knife-edge tops, thin fins | raw height field | weathering: lower each point toward a 0.32 blur of its neighbourhood, never raise |
| Vertical barcode streaks on walls | per-vertex AO/cavity changing per grid column, stretched over tall triangles; wall noises stretched 5-12x | blur across columns; noises stretched 2-3x |
| Plants on cliff faces | hero pixels landing on faces | dropped (trees exempt); ledge trees settle, lean out and root |

Limit reached: a height field can only make vertical walls: no ledges, overhangs or undercuts. Paul chose the full
3D rebuild ("Both, cleanup now").

## Round 9: 3D rock, one waterfall, interactive water, zoom quality

### 3D rock

| Problem | Cause | Fix |
|---|---|---|
| Walls only vertical | height field | distance field + surface nets in a worker (`techniques.md` section 2) |
| First result looked like melted clay | blur too wide (radius 2 cells at 0.08) for joints that shallow; strong lump noise | finer grid (0.06), blur radius 1, deeper joints, little lump noise |
| Blocks bulbous, every block a pillow | V-groove joints and a rounded bed profile | slot joints (flat floor, steep sides), flat block faces (`sin^0.15`), staggered breaks per block column, cuts capped |
| Rock tops pitted and holed | on uneven tops each height slice breaks into islands, so wall cuts landed on the tops | cuts fade out within 0.5 below the local top |
| Low terraces next to tall blocks still holed | the "local top" (a max filter) was the tall neighbour's | inside rock, use the column's **own** top; the max filter only for air beside a wall |
| Swiss-cheese sockets in the masses | the layout's height field has zero-height cells inside masses (random jitter, rounding), and its crevice grooves faked joints for the height field | morphological closing of the heights; `rockAt(..., solid)` drops the crevices and flattens the pillow domes |
| Cuts boring through thin fins | a fixed cut depth on a fin thinner than twice the cut | cuts scaled by local solidity (summed-area table per slice) |
| Old drawn brick/bed lines clashed with the real joints | shader joints from the height-field era | removed from rock and ground shaders |
| Cut faces plain layered planes | the slab cut was a flat plane after the blur | jointed rock blocks on the cut above the ground line, before the blur; soil section below. A first try was a regular brick wall; switched to a stretched voronoi with wavy beds |

### Waterfall "breaking into two"

Two separate curtains: an upper tier stopping at y 0.85 on a boulder step, a second from 1.05. Fix: one sheet
from lip to pool on a projectile curve; the step boulders removed; steep ground faces (the wall behind the falls)
shaded as rock.

### Interactive water

| Problem | Cause | Fix |
|---|---|---|
| Ripples invisible though the simulation ran (read back: heights to 0.17) | the water colour came from refraction and absorption; the normal only fed a narrow highlight and a Fresnel that is ~0 from above | slope shading toward the sun; stronger refraction offset |
| Real pointer hover hardly stirred | each move added ~0.003 (a debug stir used 0.02) | strength from pointer speed x 0.12, capped at 0.035; smaller dip radius |
| Stirring water behind a cliff | a plain plane intersection | ray march that stops at rock or bank first |

### Quality on zoom

Shadow map spread over the whole slab (blocky at 6x) -> refit to the visible area when the view settles.
Adaptive resolution dropped the pixel ratio -> off by default. Faceted boulders with bed lines -> detail 5, no
bed lines. Close-up grain added to rock.

### Process problems this round

- **Stale worker in the browser cache**: after a change the vertex count stayed identical; the module worker came
  from the HTTP cache. Fixed with a `?t=` cache-buster on the worker URL and a `version` string the worker
  reports in `__rockStats`. Always check the version before judging a change.
- **Browser windows on Paul's screen**: each Playwright context opened a window. Captures now run headless from a
  Node script (`tools/capture.mjs`, installed Chrome, WebGPU works).
