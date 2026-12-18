# Trial b: gokberknur/threejs-skills (r187)

## Scores
- Baseline (unchanged copy, review/0): `{"iou": 0.8085, "chamfer": 7.19, "dE": 11.71, "lpips": 0.4603, "total": 2.9909}`
- Final (review/final/default.png): `{"iou": 0.8114, "chamfer": 7.24, "dE": 10.59, "lpips": 0.4527, "total": 2.9136}`  (delta -0.077)

## Changes kept (all in js/main.js; each has a URL switch to turn it off or tune it)
1. **Sky-coloured environment map**: `envScene()` (BackSide sphere with a teal-sky / pale-horizon / warm-ground gradient) goes through `PMREMGenerator.fromScene` into `scene.environment`, `environmentIntensity` 0.25, and the hemisphere light drops to 35%. Motivation: visual-quality SKILL.md, "The ten things... #1 No environment map", plus pbr-materials-and-environment.md (the `fromScene(skyOnly)` pattern). At the skill's typical intensity (0.9) the scene washed out (total 3.27), because the grade gains were fitted to the old lighting. 0.45 scored 3.04 and 0.25 scored 2.9774. **Delta -0.0135.** (`?env=`, `?noenv`)
2. **Soft bloom** before tone mapping: `bloom(beauty, 0.1, 0.6, 0.8)` added to the scene pass, then fed into `renderOutput`. Motivation: tsl-webgpu SKILL.md "Post-processing in one screen" and the visual-quality bloom row (the "dreamy" low-threshold look). Strength 0.25 or 0.5 with threshold 0.55 brightened everything (3.13 / 3.49). **Delta -0.0048** (2.9726). (`?bloom= &bthresh= &bradius=`, `?nobloom`)
3. **Height haze**: `scene.fogNode = fog(teal, smoothstep(-3, -22, positionWorld.y) * 0.5)`. It fades the cliff base, the underside and the low side clouds into the backdrop. Motivation: post-processing-and-atmosphere.md "Fog" (TSL `scene.fogNode`, height fog) and cinematic checklist #7 "fog colored like the horizon". 0.3 scored 2.9547, 0.5 scored 2.9316, 0.75 scored 2.9011. I chose 0.5 because at 0.75 the small clouds turn dull grey, so the extra gain came from hiding them. **Delta -0.041.** (`?fog= &fogh=`, `?nofog`)
4. **Vignette** (display-referred, after Neutral tone mapping and the existing grade): corners at 70%. Motivation: post-processing-and-atmosphere.md checklist #10 "vignette 0.3" and the ordering rule that grain/vignette go after tone mapping. 0.15 scored 2.9187, 0.3 scored 2.9136. **Delta -0.018.** (`?vig=`, `?novig`)

## Tried and reverted
- `sun.shadow.intensity` 0.8 / 0.65 (shadows-and-antialiasing.md, "outdoor shadows are never black"): 2.984 / 2.995, dE worse.
- AgX tone mapping, exposure 1.3: 3.94 (shifts the sky, so the silhouette mask breaks). ACES, exposure 0.8: 2.967, worse than Neutral (2.932).
- GTAO instead of SSAO (radius 0.9 / 1.5): 2.9347 / 2.9342 vs 2.9316, no visible difference.
- Stronger bloom (0.25 or 0.5, threshold 0.55): 3.13 / 3.49.
- Fog 0.75: better score (2.90) but it greys out the side clouds; not taken.

## Final capture
`skill-trials/b-gokberknur/review/final/` (9 views, errors [], build 309 ms, WebGPU). Per-iteration captures are in `review/0..8`. `review/js_base` is a copy of the starting js/.

## How useful the skill was
Moderately useful as a checklist, weak as a guide to matching a reference. Its main strength for this task is that it is accurate for r187 WebGPU: `RenderPipeline`, `bloom()` from `tsl/display/BloomNode.js`, `scene.fogNode = fog(color, factor)`, `renderOutput` with `outputColorTransform = false` for post-tone-map effects, and the ordering rules (bloom in linear HDR, vignette after tone mapping). Every snippet I used ran first time with no errors. Its ordered pipeline (environment, then shadows, then post, then atmosphere) gave a sensible list of things to try, and two of its suggestions paid off: the atmosphere/height-fog section (the largest gain) and the vignette. But it is written for "make it look realistic/cinematic" from a flat start. This build already had Neutral tone mapping, SSAO, soft PCF shadows and fitted colour gains, so most of the skill's top items (#1 env map, GTAO, shadow intensity, AgX/ACES) were already covered or made things worse. Its recommended values (env intensity 1, bloom 0.3–1, shadow intensity 0.6–0.85) all overshot here because they ignore an existing colour calibration. The skill says nothing about matching a target image, stylized low-poly diorama looks beyond a generic "Stack B" (outlines plus strong bloom, which is wrong for this reference), or procedural geometry and silhouette, where the remaining error mostly sits (IoU 0.81, chamfer 7.2). The net gain was small (2.99 to 2.91), and all of it came from lighting and post rather than content.
