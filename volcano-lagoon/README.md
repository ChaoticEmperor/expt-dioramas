# Volcano Lagoon

A volcano island with a ruined tower, three caves, two waterfalls into a lagoon, a golden idol and a pier,
recreated from [`reference/reference.jpg`](reference/reference.jpg).

Unlike the other dioramas, the geometry is not written in three.js. Every solid is modelled with
[Bob](https://github.com/Bndrwe/bob) (a script-driven modeller) in [`bob/island.pipe`](bob/island.pipe) and
exported as one GLB, [`models/island.glb`](models/island.glb) (36 named parts, all watertight, about 2.5 MB).
`js/main.js` loads it, lights it, and swaps animated shaders onto the parts named `lagoon_water`, `streams`,
`falls`, `lava` and `lava_pool`. The open sea and the foam are the only meshes made in the page.

![round 1](docs/round1.jpg)

## Rebuild the model

```sh
# Bob is one static Linux binary: dist/bob-linux-x86_64 in its repository (check it against dist/SHA256SUMS)
cd volcano-lagoon/bob
bob eval --scene --out ../models/island.glb island.pipe                 # the model (about 0.15 s)
bob eval --scene --out ../models/island.glb --render preview.png island.pipe   # plus a path-traced preview
```

Bob is Z-up, the GLB is Y-up: Bob `(x, y, z)` is three.js `(x, z, -y)`. The viewer stands at Bob `-Y`.

## Run and capture

```sh
python3 -m http.server 8790          # from the repository root, then open http://localhost:8790/volcano-lagoon/
node volcano-lagoon/tools/capture.mjs out-dir [ref top low back right left lagoon tower]
```

The page uses the plain WebGL renderer (three.js r187), so it does not need a WebGPU browser.

## Status

Round 1: layout and parts blocked in by eye against the reference, checked from eight cameras. Not yet traced or
scored with the repository's method (`skills/diorama-from-reference`). Known gaps against the reference: the
rock has no strata or block joints, the tower has no stonework or moss, paths on the grass are missing, and the
arched stone bridge is a plank pier.
