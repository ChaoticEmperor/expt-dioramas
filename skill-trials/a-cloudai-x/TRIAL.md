# Trial A — CloudAI-X/threejs-skills

Skill read: threejs-lighting, threejs-postprocessing, threejs-materials, threejs-shaders (TSL + Fresnel sections),
threejs-geometry (headings / WebGPU section). Every change is behind a URL knob in `js/main.js` / `js/mats.js` so it
could be swept without editing; the kept values are the defaults.

## 1. Scores

- Baseline (unchanged copy, `review/0`): `{"iou": 0.8085, "chamfer": 7.19, "dE": 11.71, "lpips": 0.4603, "total": 2.9909}`
- Final (`review/final`): `{"iou": 0.8098, "chamfer": 6.83, "dE": 8.68, "lpips": 0.4428, "total": 2.7636}` (−0.227)

## 2. Changes kept

| # | File / function | Change | SKILL.md section | Δ total |
|---|---|---|---|---|
| 1 | `js/main.js`, sun setup (`SUN`) | Moved the key light from front-left (az −53°, el 46°) to front-right and lower (az 25°, el 35°), matching the reference (its left cliff face and left crystals are in shade, right cliff lit). Swept az 0/25/50, el 25/35/50. | threejs-lighting: DirectionalLight, Common Setups (key/fill) | 2.991 → 2.782 (−0.209) |
| 2 | `js/main.js`, RenderPipeline AO | GTAO (`ao()` from GTAONode, radius 0.9) is now the default AO instead of SSAO (`?ssao` gets the old one). Firmer contact shading under trees and round the houses. | threejs-postprocessing: WebGPU and TSL, `ao()` pre-pass; Common Mistakes "tune radius and scale" | 2.782 → 2.772 (−0.010) |
| 3 | `js/main.js`, pipeline outputNode | Faint bloom (`bloom(hdr, 0.12, 0.5, 0.9)`, added to the HDR scene colour before tone mapping) gives clouds and crystals a soft halo like the reference. | threejs-postprocessing: WebGPU and TSL ("bloom() returns only the glow, so add it") | 2.772 → 2.770 (−0.003, about equal; kept for the look) |
| 4 | `js/main.js`, sun colour | Sun less warm: sRGB (1.0, 0.95, 0.86) → (1.0, 0.98, 0.94); the render was too yellow (Lab b too high in most regions). | threejs-lighting: Light Types / DirectionalLight colour | 2.770 → 2.764 (−0.006) |

## 3. Tried and reverted (knob left at "off")

- Bloom 0.15 / th 0.8 on the old lighting: 3.00 (+0.004, dE up); bloom 0.35 / th 0.6: 3.21.
- `sun.shadow.intensity` 0.7 (old lighting): 3.01; 0.75 (new lighting): 2.780 vs 2.782, equal, no visible gain.
- RoomEnvironment IBL via `PMREMGenerator.fromScene` (env 0.4): 3.36; env 0.35 with hemi 0.8 / sun 3.2: 3.17 — washes out colour. (First attempt crashed: fromScene before `renderer.init()` — the skill's own warning.)
- Depth of field `dof(…, 62, 18, 1.5)`: 3.07 — tilt-shift look, petals turn into bokeh dots; the reference is sharp.
- MeshPhysicalNodeMaterial sheen (felt) on foliage 0.6: 3.06; foliage + grass 0.6/0.5: 3.06.
- Sun az 50 / el 45: 2.846; az 25 / el 25: 2.821; az 0 / el 50: 2.843.
- Hemisphere 1.2: 2.832; hemisphere 2.0 with sun 3.0: 2.800.
- GTAO radius 2.0: 2.779; 1.2: 2.779 (0.9 kept).

Iterations: 8 rounds (review/1 … review/8), several knob values per round — 23 scored captures besides the baseline (over the ~8 budget if each capture counts).

## 4. Final 9-view capture

`skill-trials/a-cloudai-x/review/final/` (errors: [], WebGPU, build ≈ 0.3 s).

## 5. How useful the skill was

Moderately useful, mostly as an accurate API reference, not as art direction. The parts that mattered were correct and
current for r187 WebGPU: the postprocessing skill's WebGPU/TSL section (RenderPipeline, `bloom()` returns only the
glow, `dof()` replaces the image, `ao()` from GTAONode with `radius`) let bloom, DOF and GTAO go in first time, and
the lighting skill's "await renderer.init() before any other use" explained the one crash (PMREM `fromScene`). But
the skill has no guidance on matching a reference image or on stylised looks: no advice on reading light direction
from a picture, on colour grading, on toon/felt shading for low-poly dioramas, or on when bloom, IBL or DOF help
versus hurt. Most of what it offers (IBL, sheen, DOF, more fill light) made this already-graded scene brighter or
softer and scored worse. The one big win (sun direction, −0.21) came from comparing per-region colours with the
reference; the skill only supplied the DirectionalLight mechanics. Geometry and shaders skills were not used: their
content (BufferGeometry, InstancedMesh, GLSL ShaderMaterial patterns, a GLSL Fresnel) is generic, and none of it
addresses the remaining gaps (crystal and cloud silhouettes, foliage texture).
