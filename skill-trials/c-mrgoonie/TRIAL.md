# Trial c: mrgoonie/claudekit-skills `threejs` (v2.0.0)

## Scores
- Baseline (unchanged copy, review/0): `{"iou": 0.8085, "chamfer": 7.19, "dE": 11.71, "lpips": 0.4603, "total": 2.9909}`
- Final (review/final): `{"iou": 0.8148, "chamfer": 7.48, "dE": 10.68, "lpips": 0.4509, "total": 2.924}` (delta -0.067)

The baseline render was brighter (in-silhouette L* 64.9 against the reference's 57.7) and more yellow (b* 36.4 against 28.8). The final render measures L* 59.8 and b* 29.5.

## Changes kept (all in js/main.js)
1. **Lights, sun and hemi intensity.** Sun went from 3.6 to 3.0, hemi from 1.6 to 1.3. Motivated by `05-lights.md` "Light Intensity & Units" and "use ambient + 1-2 directional lights for outdoor scenes". Total 2.991 to 2.963 (-0.028).
2. **Output grade (pipeline.outputNode), saturation.** Lowered from 1.12 to 0.97. Motivated by the colour-adjust pattern in `09-postprocessing.md` "Custom Shader Pass", applied to the TSL output node that already existed. Total 2.963 to 2.933 (-0.030).
3. **Bloom with re-balanced lights.** Added `bloom(scenePass, 0.22, 0.6, 0.75)` (TSL BloomNode) before tone mapping, then lowered the sun to 2.75 and hemi to 1.15 to make up for the added glow. Motivated by `09-postprocessing.md` "Bloom Effect". The skill only shows UnrealBloomPass on EffectComposer, so I ported it to the r187 TSL equivalent myself. Bloom alone scored 2.941 (+0.008, though LPIPS improved). With the light re-balance it scored 2.924 (-0.009 against step 2).

## Tried and reverted
- Softer key/fill (sun 2.3, hemi 1.45), from `05-lights` Hemisphere "good for outdoor": 2.950. Chamfer rose because there were fewer shadow edges.
- Harder key/fill (sun 3.0, hemi 0.95): 2.928. About equal to the kept settings and not clearly better.
- Fresnel rim glow on the clouds, from `13-node-materials` "Fresnel Effect": 2.934, worse.
- Stronger bloom (0.35 strength, 0.7 threshold): 2.968. The glow bled into the sky and IoU fell.

## Final capture
`skill-trials/c-mrgoonie/review/final/`: 9 views, errors []. The build takes about 300 ms.

## How useful the skill was
It helped only a little. SKILL.md is a table of contents, a "learning path" of 19 generic reference files plus a WebGLRenderer quick start. It says nothing about stylised scenes, colour matching, or how to compare a render against a reference.

The references also lag behind the r187 WebGPU/TSL stack this project uses:
- `13-node-materials.md` and `16-webgpu.md` import from `'three/nodes'` and `three/addons/renderers/webgpu/WebGPURenderer.js`, and use `timerLocal`, `PassNode` callbacks and `renderer.physicallyCorrectLights`. All of these are outdated or wrong for r187.
- `09-postprocessing.md` covers only EffectComposer and UnrealBloomPass, SSAOPass and BokehPass. It has no RenderPipeline, `pass()`, or TSL `bloom`/`dof`/`ao` nodes, so I had to port each idea myself.
- `05-lights.md` still recommends PCFSoftShadowMap, which is deprecated in r186+.

What it did give me was a checklist of levers: light intensities, a hemisphere fill, bloom, DOF, fresnel, flat shading. Each kept change maps to one of those sections. But every gain came from measuring against the reference, not from guidance in the skill. The more ambitious ideas it suggested (fresnel rim, stronger bloom) made the score worse. It offered nothing on the biggest remaining errors, which are geometry/silhouette mismatches on the lower-left cliff and crystals and foliage tone.
