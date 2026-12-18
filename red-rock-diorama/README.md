# Red Rock River — procedural diorama

A live 3D recreation of Paul's reference image (`reference/reference.jpg`, an isometric red-rock canyon diorama
with a river and a waterfall), built entirely in code: three.js r187 with the WebGPU renderer, every material a
TSL node shader, no textures, no models. A seeded generator also makes new canyons in the same style.

Status (2026-12-18): round 9 done and on hold for Paul's review; the project is parked here while the hive moves
to another target. Evidence and the review page: `~/Hive/Projects/ExptWorlds/recordings/2026-12-17-red-rock-diorama/`
(feature: `~/Hive/Projects/ExptWorlds/features/red-rock-diorama.json`).

## Run it

```sh
cd red-rock-diorama
python3 -m http.server 8793
# open http://localhost:8793/            the reference layout
#      http://localhost:8793/?seed=3     a generated canyon (or press "New canyon")
#      ?webgl                            force the WebGL 2 fallback      ?adaptive   adaptive resolution
```

Needs a browser with WebGPU (Chrome); three.js loads from jsDelivr (import map in `index.html`), so the first
load needs the network. The rock is built in a worker: about 4 s before the first frame.

Controls: drag to orbit, scroll to zoom, right-drag to pan, hover the river to stir it.

## Folder

| Path | What |
|---|---|
| `index.html` | page, import map, UI |
| `js/` | the scene (see `docs/architecture.md`) |
| `js/rockworker.js` | the 3D rock: distance field + surface nets, in a web worker |
| `legacy/heightfield-r8/` | round 8 frozen (height-field rock), the "before" of round 9 |
| `legacy/webgl-r170/` | the last WebGL / three r170 version (before the TSL port) |
| `blender/` | headless Blender + Cycles render of the round-4 layout (`build.py`, `diorama.blend`); dropped |
| `reference/` | the target image and Paul's two extra references (asset sheet, four views) |
| `tools/capture.mjs` | headless screenshots at the standard cameras (no browser window) |
| `docs/` | the knowledge base |

## Knowledge base

- [`docs/architecture.md`](docs/architecture.md): modules, data flow, the build pipeline, debug hooks
- [`docs/techniques.md`](docs/techniques.md): how each part works (rock, water, ripples, lighting, flora, perf) and where each technique came from
- [`docs/problems-and-fixes.md`](docs/problems-and-fixes.md): round by round, what was wrong, why, and how it was solved
- [`docs/verification.md`](docs/verification.md): how a round is checked: cameras, captures, measurements, pitfalls
- [`docs/open-issues.md`](docs/open-issues.md): what is still wrong or unfinished, and the next steps already researched
