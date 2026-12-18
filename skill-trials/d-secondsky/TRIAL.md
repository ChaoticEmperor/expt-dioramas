# Trial d: secondsky/claude-skills `threejs`

## Scores
- Baseline (unchanged copy, review/0): `{"iou": 0.8085, "chamfer": 7.19, "dE": 11.71, "lpips": 0.4603, "total": 2.9909}`
- Final (review/final): `{"iou": 0.8069, "chamfer": 7.25, "dE": 10.66, "lpips": 0.4575, "total": 2.9452}` (-0.046)

## Changes kept
1. js/main.js, hemisphere light: intensity cut from 1.6 to 1.1. Less flat fill, so the shaded cliff and tree undersides get darker, closer to the reference's contrast. Source: SKILL.md "4. Lighting: Basic Lighting" / references/threejs-lighting.md (light types incl. Hemisphere). Score 2.9909 -> 2.9574 (-0.034, review/5).
2. js/main.js, hemisphere colours: sky colour changed to a stronger teal (0.62, 0.88, 0.92), ground colour to a less yellow (0.58, 0.55, 0.48), still at 1.1. The render was too yellow (Lab b +8..15) in almost every region. A teal sky fill moves the colour toward the reference. Same section. Score 2.9574 -> 2.9452 (-0.012, review/7).

## Tried and reverted
- ACESFilmic tone mapping instead of Neutral (SKILL fundamentals, renderer tone mapping): 3.1698, dE 11.7 -> 14.3 (review/1).
- Linear scene.fog with the teal colour, 50..150 (fundamentals, Scene): 3.0025; LPIPS slightly better but the far clouds turned teal (review/2).
- Bloom (SKILL "9. Postprocessing: Adding Bloom", ported to the TSL BloomNode): 3.0922; it brightened everything, dE 13.8 (review/3).
- Partly transmissive MeshPhysicalNodeMaterial crystals (SKILL "3. Materials", the glass transmission example): 2.9988. About equal on score, but it looks less like the reference, whose crystals are matte and opaque (review/4).
- Hemisphere intensity 0.7: 2.9587, no better than 1.1 (review/6).
- toneMappingExposure 0.9: 2.9547, chamfer worse (review/8).

## Final 9-view capture
skill-trials/d-secondsky/review/final/ (back, below, cabin, cottage, default, garden, houses, side, top; errors: [])

## How useful the skill was
Not very useful. SKILL.md is a generic r160-era WebGL quick start: WebGLRenderer, EffectComposer/UnrealBloomPass, ShaderMaterial with GLSL, PCFSoftShadowMap. It says nothing about WebGPURenderer, TSL node materials or the RenderPipeline/pass() post-processing this project uses, and r186+ deprecated PCFSoftShadowMap. Every idea had to be ported to TSL from my own knowledge (for example, BloomNode in place of UnrealBloomPass). Nine of the ten reference files are 5-11 line stubs that only list topics ("Full lighting documentation. Topics: ..."). threejs-fundamentals.md is the only real one, and it covers basics: renderer options, Scene.fog, Color. So the skill offered a menu of generic levers (tone mapping, fog, bloom, transmission, light types) but no guidance on stylised or diorama looks, colour matching, or AO/haze tuning. Both kept wins are plain light-balance tweaks found by measuring. The skill supplied little more than the reminder that HemisphereLight exists.
