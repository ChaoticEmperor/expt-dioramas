# Verification

How a round is checked before it goes to Paul. The evidence of every round lives in
`~/Hive/Projects/ExptWorlds/recordings/2026-12-17-red-rock-diorama/` (README there lists every file), with a
review page built by `~/.hive/bin/hive-reviews build <folder>`.

## Before and after

- "Before" is what ships (the last round Paul saw), never an earlier build of the current work. Freeze it first:
  `legacy/heightfield-r8/` is round 8, the before of round 9. Copy the whole `js/` + `index.html`; relative
  imports keep working from the subfolder.
- Same viewport (1200 x 818), same pixel ratio (1x), same cameras, same seed. Side-by-side images
  `compare-<view>.png` (PIL: left before, right after, labelled).

## Cameras

From the default view alone the scene hides most problems (placements off the slab, black creases, holes behind
masses). Every round is checked from all of these (`tools/capture.mjs` knows them):

| View | Call |
|---|---|
| default (reference camera) | `__reset()` |
| falls | `__look(-1.2, 0.4, -0.6, 3.0)` |
| top-down | `__look(0, 0, 0, 1, 45, 85)` |
| Paul's cliff angle | `__look(-4.6, 3.2, 4.6, 2.3)` |
| zoom 6x | `__look(2.6, 3.0, -1.0, 6)` |
| back | `__orbit(225, 30, 1)` |
| side / cut face | `__orbit(135, 30, 1)`, `__look(10, 2.5, -2, 3, 90, 15)` |
| pool (ripples) | `__look(0.5, 0.0, 0.8, 2.2)` |
| a generated canyon | `?seed=3` |

## Captures: headless, no windows

```sh
python3 -m http.server 8793          # in red-rock-diorama/
node tools/capture.mjs /tmp/after                            # all views, current build
node tools/capture.mjs /tmp/before http://localhost:8793/legacy/heightfield-r8/index.html
```

The script prints the rock stats (with the worker's version string) and any console errors. Do not use the
Playwright MCP for captures: its browser is a visible window. If it was used anyway, close it.

## Video

For moving things (water, ripples, falls) record a real interaction: Playwright `recordVideo` on a headless
context, real `page.mouse.move` calls (not the debug stir), then `ffmpeg -sseof -15 ... -c:v libx264 -pix_fmt
yuv420p` to cut the loading part. Check stills from the mp4 before calling it done.

## Measurements

- Frame time: 300 `requestAnimationFrame` deltas at the default view, median and p95, 1x. Round 9: 14.8 / 16.0 ms.
- Rock: `__rockStats` (voxels, vertices, triangles, worker ms).
- Water simulation: read the buffers back (`__renderer.getArrayBufferAsync(__sim.A.value)`) to prove it runs;
  `simUniforms.debug.value = 1` paints the ripple height to prove the material reads the right cells.

## Pitfalls met

- The browser caches the module worker: after editing `rockworker.js`, confirm `__rockStats.version` changed
  (bump it with each change). A fresh headless browser has an empty cache.
- Re-reading the same screenshot path can show a stale image: use a new file name per capture.
- Look at the pixels before saying something is fixed; a number (pixel diff, triangle count) is not the picture.
- Prove the thing ran before theorising why it looks wrong (read back the buffer, check the version).
