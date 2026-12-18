# Reproducing an offline-rendered stylized low-poly / "clay" diorama look in three.js r187 (WebGPURenderer + TSL)

Method note: the primary source for almost every API below is the three.js source **at tag r187** (released 2026-10-30 per the GitHub releases API), cloned and grepped directly. Links point at the r187 tag on GitHub. Base URL abbreviations:
- `EX` = https://github.com/mrdoob/three.js/blob/r187/examples/
- `SRC` = https://github.com/mrdoob/three.js/blob/r187/src/

Release dates (from `gh api repos/mrdoob/three.js/releases`): r182 2025-12-10, r183 2026-02-20, r184 2026-04-16, r185 2026-07-01, r186 2026-09-24, r187 2026-10-30.

Coordinator constraint applied: all geometry is hand-written procedural three.js code (no 3D generation models), so procedural techniques (vertex AO in JS, bevels, sphere-normal foliage, creased normals) are covered in section 3.

---

## 1. Ambient occlusion and global illumination in WebGPU/TSL (what exists in r187)

### Takeaway
r187 has a full ladder of GI/AO options, from cheapest to most accurate: hemisphere light + environment, GTAO (`ao()`) or SSAO, SSGI (`ssgi()`, gives AO + one-bounce colour bleed), a baked `LightProbeGrid` (an L2 SH probe volume that is a `Light` you `scene.add()`), voxel cone traced GI (`vxgi()`, new), and `LightMapper`, which bakes probe or VXGI irradiance into a `uv1` lightmap at load time. For a static diorama, the best quality per millisecond is to bake once at startup (LightMapper + VXGI, or LightProbeGrid) and then add only cheap GTAO for contact darkening.

### Cited Findings
**GTAO / SSAO (screen-space AO)**
- `import { ao } from 'three/addons/tsl/display/GTAONode.js'`; signature `ao( depthNode, normalNode, camera )`. Uniforms (defaults): `radius` 0.25, `thickness` 1, `distanceExponent` 1, `distanceFallOff` 1, `scale` 1, `samples` 16. Plain properties: `resolutionScale = 1` (render AO at reduced resolution) and `useTemporalFiltering = false`. — [GTAONode.js r187](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/GTAONode.js)
- The documented r187 way to apply AO is to feed it into the lighting, not to multiply the final image: `scenePass.contextNode = builtinAOContext( aoPass.getTextureNode().sample( screenUV ).r )`. AO therefore attenuates only indirect/ambient light, which is what a path tracer does. It uses a separate normal **pre-pass** (`prePass.setMRT( mrt({ output: packNormalToRGB(normalView), velocity }) )`, normal texture set to `UnsignedByteType` to save bandwidth). — [GTAONode.js doc comment](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/GTAONode.js); [webgpu_postprocessing_ao.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ao.html)
- The same example offers classic `ssao( depth, normal, camera )` from `three/addons/tsl/display/SSAONode.js` as an alternative. With GTAO it uses TRAA (`traa( scenePass, prePassDepth, prePassVelocity, camera )`) and sets `scenePass.options.samples = 0`. Without TRAA it uses `samples = 4` (MSAA). The example's tone mapping is `THREE.NeutralToneMapping`, and its demo geometry is `RoundedBoxGeometry`. — [webgpu_postprocessing_ao.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ao.html)

**SSGI (screen-space GI: AO + colour bleeding)**
- `import { ssgi } from 'three/addons/tsl/display/SSGINode.js'`; `ssgi( beautyNode, depthNode, normalNode, camera )`. Uniforms: `sliceCount` 1, `stepCount` 12, `aoIntensity` 1, `giIntensity` 10, `radius` 12, `useScreenSpaceSampling` true, `expFactor` 2, `thickness` 1, `useLinearThickness` false, `backfaceLighting` 0. — [SSGINode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/SSGINode.js)
- Cost scales with `sliceCount * stepCount * 2` samples per pixel. Official presets **with** temporal filtering (recommended): Low 1/12, Medium 2/8, High 3/16. **Without** temporal filtering: Low 2/6, Medium 3/8, High 4/12. — [SSGINode.js doc comment](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/SSGINode.js)
- Example composite: MRT outputs `output`, `diffuseColor`, `normal`, `velocity`. Then `giPass.getAONode()` and `giPass.getGINode()` are combined as `vec4( scenePassColor.rgb.mul(ao).add( scenePassDiffuse.rgb.mul(gi.rgb) ), a )`, followed by `traa(...)`. The example uses sliceCount 2, stepCount 8 and `renderer.shadowMap.enabled = true`. — [webgpu_postprocessing_ssgi.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ssgi.html)

**VXGI (voxel cone traced GI)**
- `import { vxgi } from 'three/addons/lighting/vxgi/VXGINode.js'`; `vxgi( depthNode, normalNode, scene, camera, resolution=128 )` (resolution ≤ 256). The file describes it as "a middle path between SSGI and Light Probe Grids". It has no screen-space artifacts, and off-screen surfaces and thin occluders contribute. The cost: geometry must stay static (`needsUpdate = true` re-voxelizes, "too expensive for per-frame animation"), and it is "more expensive" than probes. Lights and their shadow maps are picked up automatically, and only direct lights are injected. **WebGPU backend only.** — [VXGINode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/vxgi/VXGINode.js)
- It is applied the same way as AO: `scenePass.contextNode = builtinGIContext( ao.sample(screenUV).r, gi.sample(screenUV).rgb )`; the example uses resolution 64. — [webgpu_vxgi.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_vxgi.html)

**Light probe volume (baked, position-dependent irradiance)**
- `import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js'` is a 3D grid of L2 spherical-harmonic irradiance probes. "The grid is a Light, so adding it to the scene applies its baked irradiance to every lit node material automatically." Baking is fully GPU-resident. A separate `LightProbeGridWebGL.js` exists for WebGLRenderer. — [LightProbeGrid.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/LightProbeGrid.js)
- Example usage: `probes = new LightProbeGrid( 6, 5, 6, res, res, res ); probes.bake( renderer, scene, { cubemapSize: 32, near: 0.05, far: 20, bounces } ); scene.add( probes );`, plus `LightProbeGridHelper` for debugging. Related examples: `webgpu_lightprobes_complex`, `webgpu_lightprobes_sponza`, `webgpu_lightprobe_cubecamera`. — [webgpu_lightprobes.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_lightprobes.html)

**Lightmap baking inside the browser**
- `import { LightMapper } from 'three/addons/lighting/LightMapper.js'` "Bakes indirect diffuse irradiance into a light map". The source can be any TSL irradiance function, e.g. `lightProbeGridIrradiance( probes, position, normal )` or `vxgiIrradiance()`. Meshes need `uv1`, which `unwrapUVs` (`three/addons/utils/unwrapUVs.js`) can generate. Usage: `new LightMapper( renderer, size, fn, { lights } ); lightMapper.addObjects( meshes ); lightMapper.update( 16 ); material.lightMap = lightMapper.texture;`. Rules: at most 256 samples (half-float accumulation), atlas charts need ≥3 texels of padding, don't bake material AO/base colour/exposure into it, and keep baked contributions out of runtime lighting to avoid double counting. WebGPURenderer only. Author: Ben Houston. — [LightMapper.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/LightMapper.js); [webgpu_lightmap_baking.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_lightmap_baking.html)
- The example's defaults are 16 samples for the Light Probe source and 64 for VXGI ("VXGI cones are rotated per sample and converge over more samples"), with the light set to `shadow.mapSize 256, shadow.radius 10`. — [webgpu_lightmap_baking.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_lightmap_baking.html)
- An older alternative: `ProgressiveLightMap` from `three/addons/misc/ProgressiveLightMapGPU.js` accumulates soft shadows/AO from many jittered directional lights into a lightmap. The example uses shadowMapRes 1024, lightMapRes 1024, 4 lights, and calls `progressiveSurfacemap.update( camera, blendWindow, blurEdges )`. — [webgpu_shadowmap_progressive.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_shadowmap_progressive.html)
- Also present in r187: `webgpu_materials_lightmap.html` for using a pre-baked (e.g. Blender) lightmap. — example list at [r187 examples/](https://github.com/mrdoob/three.js/tree/r187/examples)

**Other addons in r187's `examples/jsm/tsl/display/`** (confirmed by directory listing): BilateralBlurNode, BloomNode, DenoiseNode, RecurrentDenoiseNode, DepthOfFieldNode, FXAANode, SMAANode, TRAANode, TAAUNode, FSR1Node, SSAAPassNode, GaussianBlurNode, GTAONode, SSAONode, SSGINode, SSRNode, SSSNode (screen-space shadows), Lut3DNode, OutlineNode, SharpenNode, TemporalReprojectNode, plus `boxBlur.js`, `hashBlur.js`, `depthAwareBlur.js`, `depthAwareBlend.js`, `lensDirt.js`, `CRT.js`. — [tsl/display r187](https://github.com/mrdoob/three.js/tree/r187/examples/jsm/tsl/display)

### Inferences
- For a **static** procedural diorama, the most path-tracer-like approach is a startup bake: `unwrapUVs` → `VXGIVolume`/`vxgiIrradiance` or `LightProbeGrid` → `LightMapper.update(64)` → `material.lightMap`. Then turn off runtime VXGI/SSGI and keep only GTAO at `resolutionScale 0.5` for small-scale contact darkening. That gives multi-bounce, colour-bled, off-screen-aware GI for zero per-frame cost.
- If unwrapping procedural meshes is awkward, `scene.add( lightProbeGrid )` is the lowest-effort GI. Probe-grid bleeding (light leaking through thin walls) matters less on an open-air diorama than in rooms.
- SSGI is the right choice only if the scene animates (water, wind). Its colour bleed disappears at screen edges, which is a visible tell next to an offline reference.
- A hemisphere light (sky colour / warm ground colour) plus `scene.environment` from `RoomEnvironment` via PMREM (as in the AO example, `environmentIntensity 0.3`) remains the baseline fill. The local project `sky-island` already uses sun + hemisphere + Neutral tone mapping (`sky-island/README.md`).

### Gaps
- No published ms timings for GTAO/SSGI/VXGI on laptop GPUs were found. The examples include the `Inspector` (`renderer.inspector = new Inspector()`), which shows per-pass timings, so measure locally.
- I did not verify which three.js release first shipped VXGI/LightMapper/LightProbeGrid (they exist in r187; the exact introduction release was not checked).

---

## 2. Soft shadows, tone mapping, grading, bloom, DOF, vignette, and the post chain

### Takeaway
In WebGPURenderer, **`PCFSoftShadowMap` is removed** (it falls back to PCF with a warning). Soft shadows come from `PCFShadowMap` + `shadow.radius` (a 5-tap Vogel disk) or `VSMShadowMap` + `radius`/`blurSamples`, and a blurred-depth contact-shadow plane is an official example. `PostProcessing` was renamed **`RenderPipeline` in r183**. Grading uses `renderOutput()` → `lut3D()` / TSL `saturation`/`vibrance`/`cdl`/`hue` → `vignette()`. DOF is `dof()` (bokeh) or a cheap `boxBlur`+`smoothstep` tilt-shift.

### Cited Findings
**Shadows**
- `_shadowFilterLib = [ BasicShadowFilter, PCFShadowFilter, null /* PCFSoftShadowMap, removed */, VSMShadowFilter ]`. Renderer.js warns: "WebGPURenderer: PCFSoftShadowMap has been removed. Using PCFShadowMap instead." — [ShadowNode.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/lighting/ShadowNode.js); [Renderer.js](https://github.com/mrdoob/three.js/blob/r187/src/renderers/common/Renderer.js)
- The PCF filter reads `shadow.radius` and takes 5 Vogel-disk samples scaled by `radius * texelSize`. A larger radius gives softer but noisier shadows (it is rotated per pixel, so TRAA cleans it up). — [ShadowFilterNode.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/lighting/ShadowFilterNode.js)
- VSM example: `renderer.shadowMap.type = THREE.VSMShadowMap`, `shadow.radius = 4`, `shadow.blurSamples` adjustable, dirLight mapSize 512 with bias −0.0005. The PCF example uses mapSize 2048, radius 4. — [webgpu_shadowmap_vsm.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_shadowmap_vsm.html); [webgpu_shadowmap.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_shadowmap.html)
- Contact shadows (`webgpu_shadow_contact.html`): an orthographic camera renders a depth-as-alpha texture from below. A `NodeMaterial` plane uses `opacityNode = gaussianBlur( texture(rt.texture), uBlur, 4, { premultipliedAlpha:false } ).a.mul( opacity )`, with defaults blur 3.5, darkness 1, opacity 1. `gaussianBlur` comes from `three/addons/tsl/display/GaussianBlurNode.js`. — [webgpu_shadow_contact.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_shadow_contact.html)
- Other shadow examples in r187: `webgpu_shadowmap_csm`, `webgpu_shadowmap_array`, `webgpu_shadowmap_opacity`, and `TileShadowNode` in `tsl/shadows/`. Screen-space contact shadows are available as `SSSNode` (`webgpu_postprocessing_sss.html`). — [r187 examples](https://github.com/mrdoob/three.js/tree/r187/examples)

**RenderPipeline (renamed API) and output transform**
- `PostProcessing` is "@deprecated since r183. Use RenderPipeline instead". It is now a thin subclass that `warnOnce`s: "PostProcessing has been renamed to RenderPipeline". — [PostProcessing.js](https://github.com/mrdoob/three.js/blob/r187/src/renderers/common/PostProcessing.js)
- `new THREE.RenderPipeline( renderer, outputNode? )`. Properties: `outputNode`, `needsUpdate`, `outputColorTransform` (default true; "must be disabled for effects that expect to be executed after tone mapping and color space conversion. A typical example is FXAA which requires sRGB input". When false, call `renderOutput( node )` yourself). Methods: `render()` (use this instead of `renderer.render`), and `renderAsync()`, which is **deprecated**. WebGPURenderer only. — [RenderPipeline docs](https://threejs.org/docs/pages/RenderPipeline.html.md)
- Tone mapping constants in r187: `LinearToneMapping`, `ReinhardToneMapping`, `CineonToneMapping`, `ACESFilmicToneMapping`, `CustomToneMapping`, `AgXToneMapping` (6), `NeutralToneMapping` (7). — [constants.js](https://github.com/mrdoob/three.js/blob/r187/src/constants.js). The AO and DOF examples both use `NeutralToneMapping`. — [webgpu_postprocessing_ao.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ao.html), [webgpu_postprocessing_dof_basic.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_dof_basic.html)

**Colour grading**
- `import { lut3D } from 'three/addons/tsl/display/Lut3DNode.js'`; `lut3D( node, lut, size, intensity )`. The example applies it **after** `renderOutput( scenePass )` with `outputColorTransform = false`: `lutPass = lut3D( outputPass, texture3D( lut.texture3D ), lut.texture3D.image.width, intensity )`. It is adjustable at runtime via `lutPass.intensityNode.value` / `lutPass.lutNode.value`. Loaders: `LUTCubeLoader` (.cube), `LUT3dlLoader` (.3dl), `LUTImageLoader` (PNG strip). — [webgpu_postprocessing_3dlut.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_3dlut.html); [Lut3DNode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/Lut3DNode.js)
- Built-in TSL grading functions in core (`three/tsl`): `saturation( color, adj=1 )`, `vibrance( color, adj=0 )`, `hue( color, adj )`, `grayscale`, `luminance`, `cdl( color, slope, offset, power, saturation, ... )` (ASC CDL lift/gamma/gain-style grade), and `posterize`. — [ColorAdjustment.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/display/ColorAdjustment.js)
- `vignette( color, intensity=0.4, smoothness=0.5, coord=uv() )` is exported from `three/addons/tsl/display/CRT.js`. — [CRT.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/CRT.js)

**Bloom**
- `import { bloom } from 'three/addons/tsl/display/BloomNode.js'`; `bloom( node, strength=1, radius=0, threshold=0 )`, plus a `smoothWidth` uniform (0.01). Examples: `webgpu_postprocessing_bloom`, `_bloom_emissive`, `_bloom_selective`. — [BloomNode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/BloomNode.js)

**Depth of field / tilt-shift**
- Physically motivated bokeh: `import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js'`; `dof( colorNode, viewZNode, focusDistance, focalLength, bokehScale )`, where the inputs can be `uniform()`s (example: 500/200/10 in scene units). The viewZ comes from `scenePass.getViewZNode()`. — [webgpu_postprocessing_dof.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_dof.html); [DepthOfFieldNode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/DepthOfFieldNode.js)
- Cheap DOF (`webgpu_postprocessing_dof_basic.html`): `blurred = boxBlur( color, { size: uniform(2), separation: uniform(4) } )`; `blur = smoothstep( minDistance, maxDistance, viewZ.sub( focusPointView.z ).abs() )`; `mix( color, blurred, blur )` → `renderOutput()` → `fxaa()`, with `outputColorTransform = false`. The focus point is updated per frame by raycast + tween. — [webgpu_postprocessing_dof_basic.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_dof_basic.html)

**Anti-aliasing with post**
- `pass()` render targets take MSAA from `options.samples` (falling back to the renderer's sample count). The AO example switches between `samples = 4` (no TRAA) and `0` (with TRAA). — [PassNode.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/display/PassNode.js); [webgpu_postprocessing_ao.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ao.html)
- A forum thread (2025) reports that MSAA buffers in passes broke depth-based nodes (viewZ/linear depth reading empty buffers) and that only the resolve was implemented then. — [discourse: post-processing + MSAA in WebGPU](https://discourse.threejs.org/t/add-post-processing-in-the-context-of-web-gpu-and-use-msaa-anti-aliasing/78274). Post-AA alternatives in r187: `fxaa()`, `smaa()`, `traa()`, `TAAUNode`, `SSAAPassNode`. — [tsl/display r187](https://github.com/mrdoob/three.js/tree/r187/examples/jsm/tsl/display)

### Inferences
- **Recommended chain for the clay look** (all r187 APIs):
  1. Normal + velocity prepass.
  2. `ao()` at `resolutionScale 0.5` → `scenePass.contextNode = builtinAOContext(...)`.
  3. `scenePass` (samples 0) → `traa()`.
  4. Optionally `bloom( ..., 0.15–0.3, 0.4, 0.9 )` added in linear space.
  5. `renderOutput()` (Neutral or AgX).
  6. `cdl()`/`saturation()`/`vibrance()` or `lut3D()`.
  7. Tilt-shift: a `boxBlur`/`dof` mix keyed on screen-space Y or viewZ.
  8. `vignette()`.
  9. Set `outputColorTransform = false` because grading runs post-tonemap.
- Tone mapping choice: **Neutral** (Khronos PBR Neutral) preserves base-colour hue and saturation best, so pastel albedos stay as authored. **AgX** desaturates highlights toward white and gives the soft "filmic render" roll-off common in Blender/Cycles output (Blender's default view transform is AgX since 4.0). **ACES** shifts hues and adds contrast, which is usually wrong for pastel clay. Match the reference by testing Neutral vs AgX plus a light warm CDL (slope e.g. (1.05,1.0,0.92)).
- Tilt-shift miniature: a screen-space band (blur amount = `smoothstep` on `|screenUV.y - focusY|`) mixed with a viewZ term reads more "miniature" than true camera DOF, and costs one `boxBlur`.
- Soft sun shadows: PCF with radius 3–6 on a 2048 map plus TRAA gives a penumbra close to a path-traced area light. VSM gives smoother large penumbrae but can light-bleed. A static scene can render the shadow map once: `light.shadow.autoUpdate = false; light.shadow.needsUpdate = true` when needed. The local red-rock project already redraws its shadow map only when the view settles (`red-rock-diorama/docs/architecture.md`).

### Gaps
- I did not confirm whether the 2025 MSAA + depth-node issue is fixed in r187. The r187 AO example does use `samples = 4` together with a depth prepass (from a separate non-MSAA prePass), which suggests the safe pattern is to take depth/normals from a separate non-MSAA prepass.
- No r187-specific tilt-shift example exists; the band-mask formula above is my inference.

---

## 3. Stylized materials and procedural-geometry techniques (felt foliage, faceted rock, clay softness)

### Takeaway
The "clay/felt" read comes mostly from (a) rounded silhouettes with soft, wrapped diffuse light, (b) a low-intensity **sheen** or fresnel rim on foliage, (c) sphere-projected normals on canopy clusters so a lumpy procedural blob shades like one soft ball, (d) baked per-vertex AO in crevices, and (e) flat/creased normals on rock. It does not come from toon ramps. Stay PBR (`MeshStandardNodeMaterial`/`MeshPhysicalNodeMaterial`) with high roughness, so GI/AO and tone mapping behave like the offline render.

### Cited Findings
- `MeshPhysicalMaterial` sheen is supported in the node system (`sheen`, `sheenColor`, `sheenColorMap`, `sheenRoughness` → `sheenNode`). This is the physically based fabric/fuzz lobe, suitable for felt and moss. — [MaterialNode.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/accessors/MaterialNode.js)
- `MeshSSSNodeMaterial` provides cheap translucency (subsurface-like back-lighting) via `thicknessColorNode`, `thicknessDistortionNode` (0.1), `thicknessAmbientNode` (0.4), `thicknessAttenuationNode` (0.8), `thicknessPowerNode` (2.0), `thicknessScaleNode` (16.0). — [webgpu_materials_sss.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_materials_sss.html)
- Bevels and rounding: `RoundedBoxGeometry` (`three/addons/geometries/RoundedBoxGeometry.js`, used in the r187 AO example). `BufferGeometryUtils.toCreasedNormals( geometry, creaseAngle = Math.PI/3 )` smooths normals below the crease angle and keeps hard edges above it, and `mergeVertices( geometry, tolerance=1e-4 )` welds vertices so normals can be smoothed. — [BufferGeometryUtils.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/utils/BufferGeometryUtils.js); [RoundedBoxGeometry.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/geometries/RoundedBoxGeometry.js)
- "Fluffy tree" technique: split the canopy into clusters/tufts and give each the foliage material — [three.js forum: fluffy tree anime style](https://discourse.threejs.org/t/fluffy-tree-anime-style/86626). The shading relies on vertex normals **transferred from a sphere** onto the foliage mesh so the canopy shades as one soft volume — [Anime foliage pipeline (Substack)](https://trungduyng.substack.com/p/tutorial-blender-anime-foliage-pipeline); same idea at [Roblox DevForum](https://devforum.roblox.com/t/trying-to-make-stylized-trees-correctly/1359589). A three.js port of the Unity fluffy-tree tutorial is by Michael Dougall (douges.dev) — [Creating fluffy trees with Three.js](https://javascriptweekly.com/link/131623/web). A rim colour via fresnel `pow( 1 - dot(N,V), p )` blended into foliage — [Godot stylized fluffy leaves shader](https://godotshaders.com/shader/stylized-fluffy-tree-leaves/).
- Procedural noise in TSL is built in: `mx_fractal_noise_float`, `mx_fractal_noise_vec3` (MaterialX noise), used in the r187 shadow-map example for procedural displacement/colour. — [webgpu_shadowmap.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_shadowmap.html)
- `toonOutlinePass( scene, camera, color, thickness=0.003, alpha=1 )` exists in core for inverted-hull outlines. It is not part of a clay look; skip it. — [ToonOutlinePassNode.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/display/ToonOutlinePassNode.js)

### Inferences (practical recipes; not from a single source)
- **Felt/moss on rounded trees (TSL):** use `MeshPhysicalNodeMaterial({ roughness: 0.9–1, sheen: 0.5–1, sheenRoughness: 0.6–0.8, sheenColor: lighter/warmer version of albedo })`. Add `normalNode` = sphere normal (`normalize( positionLocal - clusterCenter )`, passed as an attribute or computed from a per-instance centre) mixed 60–90% with the true normal, which gives the soft-ball shading. Add fine fuzz by perturbing the colour (not the normal) with high-frequency `mx_fractal_noise_float( positionLocal * 40 )` at ±5–8% value, which reads as felt fibres under TRAA without shimmering. Optionally use `colorNode` wrap lighting or `MeshSSSNodeMaterial` with low thickness for the backlit-canopy glow.
- **Faceted rock:** `geometry.toNonIndexed(); geometry.computeVertexNormals()` (or `material.flatShading = true`) for hard facets, with `roughness 0.85`. Gradient albedo by height/slope in `colorNode`. To keep a "clay" feel, use `toCreasedNormals( g, ~35° )` so big planes stay flat but tiny facets soften.
- **Bevel/rounding for code-built shapes:** prefer `RoundedBoxGeometry` / lathe profiles with rounded ends / subdivided icospheres displaced by low-frequency noise, then `mergeVertices` + `computeVertexNormals`. Sharp 90° edges with no bevel highlight are the biggest "CG" tell versus a clay render.
- **Vertex AO baked in JS (startup):** for each vertex, cast N (16–64) cosine-weighted hemisphere rays against the scene's merged geometry, using `three-mesh-bvh` for fast raycasts (it is already a dependency of three-gpu-pathtracer). Store `1 - hits/N` as an `ao` attribute and apply it via `material.aoNode = attribute('ao')` (MeshStandardNodeMaterial exposes `aoNode`) so it only affects indirect light, consistent with `builtinAOContext`. This gives large-scale soft occlusion (tree bases, rock crevices, ground under overhangs) that screen-space GTAO cannot. It needs adequate vertex density in crevices. A cheaper alternative is the GPU `LightMapper` bake (section 1).
- **Ground plane:** a large-radius softened falloff (contact-shadow plane or a baked radial AO texture) under the diorama base sells the "object on a table" product-shot look.

### Gaps
- No authoritative r187 sheen-on-foliage example was found; the values above are starting points to tune.
- I did not verify that `aoNode` is the exact property name on `MeshStandardNodeMaterial` in r187 (the `src/materials/nodes` folder was not checked out). Verify before relying on it; the fallback is `material.aoMap` + `uv1`, or multiplying into `colorNode`.

---

## 4. Browser path tracing as reference or final-still renderer

### Takeaway
As of r187 **three-gpu-pathtracer has moved to WebGPU** (`WebGPUPathTracer` from `three-gpu-pathtracer/webgpu`, v0.0.31, peer `three >=0.187.0`, flagged "not yet stable"). Rayzee is a second MIT WebGPU path tracer on three.js with OIDN denoising. Either can render ground-truth stills of the *same* procedural scene, to tune the real-time grade against or to export final images.

### Cited Findings
- three-gpu-pathtracer README: "Path tracing project using three-mesh-bvh and WebGPU compute shaders"; "The project requires WebGPU"; "The WebGPU path tracer is not yet stable and relies on three-mesh-bvh APIs that may change between releases. Lock the three-mesh-bvh version for now." Usage: `new WebGPUPathTracer( renderer )`, `pathTracer.setScene( scene, camera )`, `pathTracer.renderSample()` per frame; also `BlurredEnvMapGenerator`; a "Denoising and Upscaling" demo. "Only MeshStandardMaterial and MeshPhysicalMaterial are supported." package.json: version 0.0.31, `three >=0.187.0`, `three-mesh-bvh >=0.10.1`. — [three-gpu-pathtracer GitHub](https://github.com/gkjohnson/three-gpu-pathtracer) (README and package.json read via the GitHub API, Dec 2026)
- Older (WebGL-era) descriptions call it a WebGL 2 path tracer (`WebGLPathTracer`), so docs and tutorials disagree depending on date. — [npm three-gpu-pathtracer](https://www.npmjs.com/package/three-gpu-pathtracer)
- Rayzee 6.2.0: "A real-time WebGPU path tracing engine built on Three.js", peer `three >=0.183.0`, `new PathTracerApp(canvas)`. Denoisers: `'asvgf' | 'ssrc' | 'edgeaware'`, plus optional OIDN (`oidn-web`, fast/balance/high) and an ONNX 2x/4x upscaler. Includes DOF, adaptive sampling, auto-exposure, `screenshot()` → Blob. MIT. — [Rayzee README](https://cdn.jsdelivr.net/npm/rayzee@6.2.0/README.md)

### Inferences
- Workflow: build the procedural scene once and render it (a) with the real-time chain and (b) with `WebGPUPathTracer` at ~500–2000 spp with the same camera, lights and an equivalent environment. Diff them (the granite-lake project already has `tools/compare.py`) to tune AO radius, hemisphere/probe intensity, tone mapping and CDL until the real-time frame matches. This closes the gap more rigorously than eyeballing an AI image.
- Custom TSL `colorNode`/`normalNode` tricks (sphere normals, noise fuzz) will **not** carry into the path tracer, which only understands standard/physical material parameters. Keep the "look" in standard parameters (sheen, roughness, vertex colours) where possible so both renderers agree.

### Gaps
- No spp/time figures for these path tracers on laptop GPUs were found.
- I couldn't fetch the three-gpu-pathtracer commit history (the date of the WebGPU switch is unknown).

---

## 5. Performance budgets and pitfalls on a laptop

### Takeaway
No authoritative per-pass ms budgets exist publicly. The official guidance is the quality knobs in each node (SSGI slice/step presets, GTAO `samples`/`resolutionScale`, VXGI resolution) plus the built-in `Inspector` for timing. Baking GI/AO once and running only GTAO (half-res) + TRAA + a cheap grading chain is the realistic 60 fps laptop configuration.

### Cited Findings
- The SSGI cost formula and presets are in section 1. VXGI quality/perf "mainly depend on the voxel resolution, the number of cones traced per pixel as well as the aperture of the cones", and it is "more expensive" than probe grids. — [SSGINode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/SSGINode.js); [VXGINode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/vxgi/VXGINode.js)
- Examples attach `renderer.inspector = new Inspector()` (`three/addons/inspector/Inspector.js`) and `.toInspector('name')` on passes to view intermediate buffers and timings. — [webgpu_postprocessing_ao.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ao.html)
- Bandwidth savings used in the official examples: normal/diffuse MRT textures set to `THREE.UnsignedByteType` with `packNormalToRGB`. — [webgpu_postprocessing_ssgi.html](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_postprocessing_ssgi.html)
- Local measured data point (this project): red-rock diorama ran at a 14.8 ms median / 16.0 ms p95 frame time in WebGPU. Tiny (~1 px) ground triangles caused 4x overshading (54 ms → fixed with an adaptive RTIN mesh). — `red-rock-diorama/docs/verification.md`, `red-rock-diorama/docs/problems-and-fixes.md`

### Pitfalls checklist (r187)
- `PostProcessing` → `RenderPipeline` (r183). The old name still works but warns. `renderAsync()` is deprecated, so use `renderPipeline.render()`. — [PostProcessing.js](https://github.com/mrdoob/three.js/blob/r187/src/renderers/common/PostProcessing.js); [RenderPipeline docs](https://threejs.org/docs/pages/RenderPipeline.html.md)
- `PCFSoftShadowMap` was removed in WebGPURenderer and silently falls back to PCF (with a warning); use `shadow.radius`. — [Renderer.js](https://github.com/mrdoob/three.js/blob/r187/src/renderers/common/Renderer.js)
- FXAA/SMAA/LUT/vignette need sRGB, post-tonemap input. Set `outputColorTransform = false` and insert `renderOutput()` before them. — [RenderPipeline docs](https://threejs.org/docs/pages/RenderPipeline.html.md)
- `renderer({ antialias:true })` MSAA doesn't automatically carry over to `pass()` targets. Set `pass.options.samples` or use TRAA/FXAA/SMAA. Don't feed an MSAA pass's depth into depth-based effects; use a separate prepass, as the AO example does. — [PassNode.js](https://github.com/mrdoob/three.js/blob/r187/src/nodes/display/PassNode.js); [forum thread](https://discourse.threejs.org/t/add-post-processing-in-the-context-of-web-gpu-and-use-msaa-anti-aliasing/78274)
- WebGPU-backend-only features (no WebGL2 fallback): `vxgi()`, `LightMapper`, `three-gpu-pathtracer`'s WebGPU tracer. `LightProbeGrid` has a separate WebGL version (`LightProbeGridWebGL.js`). — [VXGINode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/vxgi/VXGINode.js); [LightMapper.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/LightMapper.js); [LightProbeGrid.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/LightProbeGrid.js)
- Applying AO by multiplying the final image (old EffectComposer habit) darkens direct sunlight too and looks dirty. Use `builtinAOContext`/`builtinGIContext`. — [GTAONode.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/GTAONode.js)
- A lightmap bake must exclude whatever is also lit at runtime (double counting), and uses at most 256 samples. — [LightMapper.js](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/lighting/LightMapper.js)

### Inferences
- Suggested laptop budget (16.6 ms frame, integrated/entry GPU, ~1080p at DPR ≤1.5):
  - scene pass incl. PCF shadows: 4–7 ms
  - normal prepass: ~1–2 ms
  - GTAO at half-res, 8–16 samples: ~1–2 ms
  - TRAA: <1 ms
  - bloom: ~1 ms
  - boxBlur DOF: ~0.5–1 ms
  - grading/vignette: negligible
  - SSGI Medium preset: likely several ms; reserve it for when nothing is baked
  - runtime VXGI: avoid on laptops; use it as a bake source instead

  These are estimates, not measurements; verify with the Inspector.
- Cap `renderer.setPixelRatio( Math.min( devicePixelRatio, 1.5 ) )`. Post passes scale with pixel count, and TRAA recovers most of the sharpness.

### Gaps
- No public benchmark numbers for r187 GTAO/SSGI/VXGI/DOF/bloom passes on laptop GPUs were found; every ms figure above is an unverified estimate.
