# expt-dioramas

Live three.js dioramas recreated from single reference images, with procedural geometry only (no 3D generation
models). The reference is traced through a fixed camera and every round is scored against it.

**Gallery:** https://chaoticemperor.github.io/expt-dioramas/ (needs a WebGPU browser, e.g. recent Chrome).

| Folder | What | Status |
|---|---|---|
| [`sky-island/`](sky-island/README.md) | low-poly floating island: grass top with sunken flagstone paths, columnar cliff, hanging crystals, two cottages, trees, clouds; traced from the reference and scored against it (`docs/notes.md` has every round) | round 6 done; round 7 (trace-to-shape, `?sculpt`) in progress |
| [`granite-lake/`](granite-lake/README.md) | granite-tor island in a turquoise lake: stacked-block granite (distance field + surface nets), refraction + reflection lake, pines | round 1 |
| [`red-rock-diorama/`](red-rock-diorama/README.md) | red-rock canyon diorama: three.js r187 WebGPU + TSL, 3D distance-field rock, interactive water, seeded canyons | parked after round 9 |
| [`volcano-lagoon/`](volcano-lagoon/README.md) | volcano island with a ruined tower, caves, waterfalls and a lagoon; solids scripted in [Bob](https://github.com/Bndrwe/bob) and loaded as a GLB, water / lava / falls animated in three.js (WebGL) | round 1 |
| [`sky-island-img2/`](sky-island-img2/) | archived experiment with the img2threejs pipeline (too slow; parts reused for checks) | archived |
| [`skill-trials/`](skill-trials/THIRD_PARTY_SKILLS.md) | bake-offs of third-party three.js skill packs on copies of sky-island, same scorer | rounds 4–5 |
| [`skills/diorama-from-reference/`](skills/diorama-from-reference/SKILL.md) | **our method** as a reusable Claude Code skill: fixed camera, trace, score, crops, trace-to-shape, path SDF | living |

Run locally: `python3 -m http.server 8790` here, then open http://localhost:8790/ (each diorama opens full screen).

Tools: `npm install` (playwright-core, for headless captures) and a Python venv with numpy, opencv, scipy,
scikit-image, torch, lpips, transformers (for tracing, scoring and segmentation).

Research: [`reports/Reference image to threejs diorama.md`](reports/) (notes in `research_notes/`): how to match a
reference image without 3D generation models.

To use the skill in your own Claude Code: copy `skills/diorama-from-reference/` into `~/.claude/skills/`.
