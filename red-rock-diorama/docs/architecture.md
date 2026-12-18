# Architecture

Plain ES modules, no build step. three.js 0.187 (`three/webgpu`, `three/tsl`) from jsDelivr via the import map.

## World

- The slab is the square x, z in [-10, 10] (`S = 10`), its underside at y = -1 (`BOTTOM`).
- Lower water surface at y = 0, the upper river (above the falls) at y = 2.1, beaches at ~0.26.
- The default camera is orthographic, fitted to the reference image (`js/calib.js`): azimuth 45 deg, elevation
  30.5 deg, 32.5 px per world unit, looking from the +x, +z corner.

## Modules

| Module | Role |
|---|---|
| `main.js` | renderer (WebGPU, WebGL 2 fallback), camera and OrbitControls, lights (sun, sky probe, bounce), post (bloom, grade), build order, frame loop, pointer stirring, debug hooks |
| `calib.js` | the reference camera: pixel to world, `pixelHit()` (drops a reference pixel onto a surface along the view ray) |
| `layout.js` | the map. A *preset* holds water shape, rock masses, the river lines and height caps; `groundAt()` (sand, river bed, banks), `rockAt()` / `rockHeightAt()` (rock masses as a height field), `heightAt()` (round-8 combined field) |
| `refcap.js` | data computed from the reference image: how tall rock may be at each cell before it would hide something the picture shows |
| `generator.js` | seeded canyon presets in the same style (`?seed=N`) |
| `rockworker.js` | **the 3D rock** (round 9): signed distance volume from the rock heights, strata, joints, weathering, cut faces; surface nets mesh; baked occlusion and cavity; top surface per column |
| `terrain.js` | sends the rock job to the worker, builds the ground mesh (adaptive RTIN), slab sides, all rock/sand materials, `sampleGround()` for placement |
| `water.js` | river surfaces (two levels), slab-edge water walls, the waterfall sheet, spray, mist, the GPU ripple simulation, `pointerOnWater()` |
| `flora.js` | trees, yuccas, bushes, grass, boulders: hero pieces at reference pixels, the rest scattered by rule |
| `ledges.js` | cave recesses on cliff faces (the old ledge slabs were removed in round 8) |
| `tsl.js` | shared TSL: noise and fbm, strata blocks, screen-space bump, the sun direction, the analytic sky |
| `noise.js` | CPU noise: seeded RNG, simplex, fbm, hash, voronoi |
| `rocks.js` | `surfaceAt()`: the one placement lookup everyone uses |

## Build order (main.js)

1. `renderer.init()`
2. `buildGround()` (async):
   - samples `rockHeightAt`, `groundAt` and the tint on a 0.06 grid and posts them to `rockworker.js`;
   - the worker returns the rock mesh (positions, normals, AO, cavity, tint, indices) and the rock's **top surface
     per column**;
   - placement heights `H` = max(ground, rock top), so plants land on real ledges;
   - the ground mesh (sand, river bed, banks) and the slab sides, with ground occlusion that counts the rock.
3. `buildFlora()`, `buildLedges()` (placement through `surfaceAt`)
4. `buildWater({ ripples })`: the water mask on the simulation grid, then the surfaces, the falls, spray and mist
5. freeze all matrices (nothing but water moves), fit the shadow map to the view, `compileAsync`, reveal

## Frame loop

time uniform, pointer stir amplitude (decays), one ripple simulation step (compute), controls, render pipeline.
The shadow map is redrawn only when the view settles (`fitShadow`, 120 ms after the last controls change).

## Debug hooks (window)

| Hook | Use |
|---|---|
| `__ready` | true once the first frame is ready (captures wait on it) |
| `__reset()` | the reference camera |
| `__look(x, y, z, zoom, az, el)` | look at a world point from an azimuth/elevation (degrees) |
| `__orbit(az, el, zoom)` | orbit around the slab centre |
| `__rockStats` | worker version string, voxels, vertices, triangles, build ms |
| `__stir(x, z, amp)` | inject a ripple at a world point |
| `__sim` | the ripple buffers (read back with `__renderer.getArrayBufferAsync(__sim.A.value)`) |
| `simUniforms.debug` (import `./js/water.js`) | 1 = paint the water by ripple height |
| `__renderer`, `__scene`, `__camera`, `__sun`, `__pipeline` | the live objects |
