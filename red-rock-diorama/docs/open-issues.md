# Open issues and next steps

As of 2026-12-18 (round 9 on hold for Paul's review).

## Known problems

- **Rock build time** 3.8-4.0 s in the worker (target 3 s). Ideas: mesh only the narrow band around the surface
  (skip deep interior and empty air per slab of slices), a coarser grid for flat tops, or move the distance
  transform to a compute shader.
- **A few shallow pockets** remain on the left mass's top (back view).
- **WebGL 2 fallback** (`?webgl`) has no ripple simulation (compute is WebGPU only here) and was not rechecked in
  round 9.
- **Tree canopies** sparse and twiggy.
- The upper-river banks and the wall behind the falls are still ground (height field) shaded as rock, not part of
  the 3D rock; up close they are smoother than the real rock beside them.
- Debug hooks (`__sim`, `simUniforms.debug`) are still in the shipping code (harmless, documented).

## Next, already researched (feature file sub-tasks)

**Tree canopies and flora from the r187 TSL generators** (research done 2026-12-17):
canopy = clusters of jittered icosphere clumps with normals blended toward the crown sphere, interior self-shadow,
leaf-vertex TSL wind (three.js r187 `examples/jsm/generators/city/StreetTreeGenerator.js`, `ForestGenerator.js`,
MIT); branches from `TreeGenerator.js`. Then yucca/agave by golden-angle phyllotaxis, ribbed lathe cacti, TSL grass
(matthew-kissinger/threejs-field-grass MIT or SimonDev Quick_Grass MIT), fauna (a cut-down
`webgpu_compute_birds`, river fish boids, an animated lizard), placement by Bridson Poisson discs with density
rules. Paul's asset sheet (`reference/asset-breakdown.png`) shows the target: two tree shapes, shrubs, yucca and
agave, grass tufts, cliff-hanging vines. Option that needs Paul's OK: `@casmo/tree.js` (MIT, r187 TSL) as a
dependency.

**Optional**: a path-traced still mode.
