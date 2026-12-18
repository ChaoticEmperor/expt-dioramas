# Techniques

How each part is made, and where the idea came from. Everything is re-derived in our own code; no third-party
source is copied, and nothing new is a dependency (three.js only).

## 1. Matching the reference picture

- **Camera calibration** (`calib.js`): measured from the slab's cut edges in the reference (735 x 554 px). An
  orthographic view, azimuth 45 deg, elevation 30.5 deg, 32.5 px per unit. `pixelToWorld` / `pixelHit` turn a
  reference pixel into a world point by walking its view ray down onto a surface.
- **Traced layout** (`layout.js`): river shorelines, rock-mass outlines and the upper river's centre line were
  traced from the picture through that camera, as polygons in world space.
- **Height caps**: the picture's skyline (`SKYLINE`, one sample per 5 px column) and `refcap.js` (for each
  non-rock pixel, how tall rock may be along its view ray before hiding it) bound the rock heights, so the rock
  never covers water or sand the picture shows. Data derived from the picture is used only to bound geometry.
- **Hero placement**: trees, yuccas and boulders that the picture shows are given as reference pixels and dropped
  along the view ray (`pixelHit`). Fill plants are scattered by rule.
- **Generated canyons** (`generator.js`): the same preset interface from a seed; the height cap is computed from
  the view direction instead of a picture, so nothing in front hides the river.

## 2. The 3D rock (round 9, `rockworker.js`)

A signed density `D` (> 0 inside, about world units) on a voxel grid of 0.06 (338 x ~190 x 338, ~22M voxels), in a
web worker.

1. **Base volume.** The layout gives rock as a height field `rH(x, z)`. For each height level `y`, the slice
   `{rH > y}` gets an exact 2D Euclidean distance transform (Felzenszwalb & Huttenlocher, "Distance Transforms of
   Sampled Functions"), inside and outside. `D = min(d2 + strata, rH - y)`: horizontal distance to the wall,
   intersected with the top.
2. **Closing first.** Before slicing, `rH` gets a morphological closing (max filter, then min filter, radius 0.4):
   pits and slots narrower than ~0.8 between layout cells fill to the lower rim. Without it each zero-height cell
   inside a mass became a deep socket in 3D.
3. **Strata and blocks** (only in a band around the wall, `-0.5 < d2 < 0.7`), after Paul's asset sheet (chunky
   blocks ~1-2 units, deep joints, soft edges); the hard/soft bedding idea re-derived from glsl-studies
   `sculpt/lib/09_strata` (MIT):
   - beds 0.95 thick, each hard (juts out) or soft (recessed), gently dipping (`bedShift` noise);
   - vertical joints from a voronoi of the plan (scale 0.6), re-seeded every two beds so they stagger;
   - the horizontal breaks are staggered per block column, so blocks stack like rough masonry, not bands;
   - each block at its own depth (+-0.26); joints and breaks are **slots** (flat floor, steep sides), not
     V-grooves, which made every block a pillow;
   - cuts are capped (`maxCut 0.3`), faded out within 0.5 below the column's **own** top (`wallK`), and scaled
     down where the rock is thin (`solidity`: the share of a 0.7 box that is rock, from a summed-area table).
4. **Tops**: the same joints show as shallow cracks (0.22) within 0.5 of the top.
5. **Cut faces** (`faceCut`): within 0.7 of a slab edge and above the ground line, the face is naturally jointed
   sandstone: a stretched voronoi on the face (blocks wider than tall), wavy bed breaks, each block set back by its
   own depth with a few standing proud, slot joints. Below the ground line the cut stays flat (soil section).
6. **Weathering**: two passes of a separable 3-axis box blur (radius 1 cell = a tent of 0.12) round every arris.
7. **Slab bound** after the blur: `min(D, S + 0.004 - |x|, S + 0.004 - |z|)`, a closed bottom and top, so nothing
   stands proud of the slab and the cut planes stay exact.
8. **Surface nets** (Gibson 1998): one vertex per crossing cell at the mean of its edge crossings, one quad per
   crossing edge, split on the shorter diagonal and wound to agree with the field's gradient. Normals from the
   field's gradient (trilinear), so shading is smooth.
9. **Baked per vertex**: near occlusion by sampling `D` along the normal (Quilez-style SDF AO), far occlusion from
   horizon angles over the top surface (only toward where the face looks), cavity (neighbours more inside than the
   point), and the block tint.
10. **Top surface per column**: highest `D` crossing, returned with the mesh; placement samples
    max(ground, rock top), so plants and trees root on real ledges.

Result (reference layout): ~374k vertices, ~658k triangles, 3.8-4.0 s in the worker.

## 3. Ground and materials (`terrain.js`, `tsl.js`)

- **Ground** is a height field (sand, river bed, channel banks) drawn as an **adaptive RTIN mesh** (right-triangulated
  irregular network, as in Mapbox's Martini) over a 513^2 grid: flat sand becomes big triangles, banks keep detail.
  1-px triangles were 3/4 of the frame time (quad overshading) before this.
- **Solid texturing**: every rock and sand shader works from world position (3D noise), so nothing stretches on
  walls or overhangs.
- **Bump** without textures: surface gradient from screen-space derivatives (Mikkelsen, "Bump Mapping
  Unparametrized Surfaces on the GPU"), one height evaluation per pixel.
- **Sand**: grain, quartz specks, dark grains, wind ripples, dust near the rock, wet sand at the waterline
  (darker, more saturated, glossier, after Lagarde), glitter that flashes with the view (Journey).
- **Rock colour**: strata bands on a domain-warped height (Quilez, "Domain warping"), pale wash and desert-varnish
  streaks, per-vertex AO and cavity (joints go deep warm brown, never black), close-up grain. The drawn brick and
  bed lines were removed once the geometry carried them.
- **Cross-section**: slab sides and the base of cut faces: red beds over a tan band over dark soil
  (`sectionColor`), from Paul's four-view reference.

## 4. Light (`main.js`)

- Outdoor rig after Quilez ("Outdoors lighting"): a warm key sun with shadows, a sky fill, a red-orange bounce
  from the opposite side.
- **Sky light probe**: an analytic sky (blue overhead, pale warm horizon, warm sandstone below the horizon)
  projected to spherical harmonics on 2048 Fibonacci directions. Shadowed faces keep their warmth instead of going
  black. Probes carry a factor of pi that a hemisphere light does not: 0.42, not 1.15.
- **Shadows fit the view**: on every settled view change the sun's shadow camera covers only what is on screen
  (radius from the frustum and zoom), the bias scales with the texel size, the map is redrawn once. Crisp at 6x.
- Post: bloom on the brightest highlights, ACES, a warm grade with gentle contrast, a soft vignette.

## 5. Water (`water.js`)

- **Surface** (two levels, one grid of 341^2 for both): refraction of the real bed from the viewport textures
  (three.js `webgpu_backdrop_water` idea), Beer-Lambert RGB absorption along the view path (red first, then
  green), Schlick Fresnel to an analytic sky, a sun highlight, caustic lace faded where it gets finer than a pixel,
  shore foam bands from the depth behind the water (no holes around rocks).
- **Flow**: two-phase flow (Catlike Coding, "Texture Distortion"): patterns advected along the current by two
  clocks half a period apart and cross-faded, so they follow the river without smearing.
- **Slope shading**: each wave and ripple face turned toward the sun brightens and the far face darkens. Without
  it waves were invisible from above, where Fresnel is nearly zero.
- **Waterfall**: one sheet from the upper river's lip to the pool on a projectile curve (offset grows with the
  square root of the drop), widening as it falls; streaks scrolling at two speeds, glassy at the lip, aerating to
  white water (after Cyanilux's waterfall breakdown); ragged edges and gaps. Instanced spray (ballistic droplets)
  and mist (rising puffs), positioned in the vertex stage from their index.
- **Slab-edge water**: a translucent teal wall where the river meets the cut, with depth absorption and caustic
  shafts.

## 6. Interactive ripples (round 9)

- A height field on the water mesh's own grid, stepped every frame by a **TSL compute shader**: the discrete wave
  equation `new = (sum of 4 neighbours) / 2 - previous`, damped 0.988, ping-ponged between two storage buffers
  (re-derived from three.js `webgpu_compute_water`, MIT).
- Land cells are held at zero by a mask (built on the CPU from the placement heights), so ripples reflect off banks
  and boulders.
- Sources: the pointer (a smooth dip under the cursor, strength from the pointer's speed) and the falls (random
  drops along the curtain's foot every frame, so the pool never goes still).
- The material reads the height and its slope per vertex (`vertexIndex`), displaces the surface and adds the slope
  to the normal; crests catch a little foam.
- **Pointer to water** (`pointerOnWater`): march the view ray from above the slab down to the water; stop at any
  rock or bank first (no stirring water hidden behind a cliff).
- WebGPU only; under WebGL 2 the river keeps its flow waves without the simulation.

## 7. Flora (`flora.js`)

- Hero trees, yuccas and boulders at reference pixels; generated canyons place them by rule (trees on cliff-top
  edges leaning over the drop, yuccas and bushes on dry flats, grey boulders at the waterline).
- Ledge trees settle on the flattest spot nearby, lean out toward the open drop and curve up, with a flared base,
  roots and a soil pocket.
- Plants are dropped where they would land on a cliff face (steepness test) instead of floating.
- Boulders: icosphere (detail 5) pushed by noise and cut by random planes, instanced; shaded without sandstone bed
  lines.

## 8. Performance (round 5, kept since)

Measured, not guessed (utsubo's "100 three.js tips" as the checklist): 19 -> 56 fps in WebGL, then ~60 fps
(median 14.8 ms) in WebGPU with the 3D rock.

- adaptive RTIN ground mesh (the big win: no 1-px triangles);
- derivative bump instead of a second height evaluation per light;
- static shadow map (redrawn only when the view settles);
- matrices frozen after the build (nothing but water moves);
- `compileAsync` before the first frame (no reveal hitch);
- full pixel ratio by default; adaptive resolution only with `?adaptive` (Paul wants best quality on zoom).
