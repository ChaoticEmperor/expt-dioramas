# Automated visual comparison and optimisation loops: making a three.js render match a reference image (as of Dec 2026)

**Scope note (per user constraint update):** 3D generation models (image-to-3D, text-to-3D) are out of scope. All geometry stays hand-written procedural three.js code. These notes cover only (1) metrics for scoring a render against the reference, (2) render-compare-refine agent loops, and (3) fitting parameters: camera, lights, colours and procedural parameters.

Research budget note: about 16 tool calls. Some library facts (API names in the code sketches) come from the libraries' documented public APIs and are linked to docs. They were not re-verified line by line this session. Test the code before relying on it.

## Q1. Which image-similarity metrics to use, and how to run them locally (Python, Apple Silicon)

### Takeaway
No single metric scores "same scene, same layout" against a *stylised* reference. Use a stack:
- **DreamSim**, an embedding metric trained on human judgements of layout, pose and object similarity. It tolerates small misalignment.
- **Structural metrics on edges or masks**: edge chamfer, edge IoU, and mask IoU per region via SAM2. These catch fine spatial errors that embedding metrics and VLM judges miss.
- **Colour or palette distance**: CIEDE2000 on dominant colours or region means.

Use pixel metrics (SSIM/MS-SSIM, LPIPS, DISTS) only after alignment, and only as fine-tuning signals. A stylised reference never matches a render pixel-for-pixel.

### Cited Findings
- DreamSim's authors argue that PSNR/SSIM and learned perceptual metrics such as LPIPS and DISTS work "at the pixel or patch level" and miss higher-level similarity. They built NIGHTS, 20k synthetic image triplets with human labels that vary object appearance, viewing angle, camera pose and overall layout. The tuned metric reaches 96.16% agreement with human judgements on NIGHTS. Features from large pretrained vision models (CLIP, DINO) beat standard perceptual metrics on this mid-level task. — [DreamSim, NeurIPS 2023 (arXiv 2306.09344)](https://arxiv.org/html/2306.09344v3)
- The paper reports that DreamSim "focuses heavily on foreground objects and semantic content while also being sensitive to color and layout". — [DreamSim paper](https://arxiv.org/html/2306.09344v3)
- DreamSim package facts:
  - Install with `pip install dreamsim`. Usage: `model, preprocess = dreamsim(pretrained=True, device=...)`, then `distance = model(img1, img2)`, where higher means more different.
  - `model.embed(img)` returns embeddings for cosine distance.
  - Variants: the default ensemble (CLIP + OpenCLIP + DINO, ViT-B/16); single-branch `dino_vitb16`, `open_clip_vitb32` and `clip_vitb32` (about 3x faster); and, added 2024-10-14, `dinov2_vitb14`, `synclr_vitb16` and patch-feature variants (`use_patch_model=True`).
  - NIGHTS test accuracy: ensemble 96.2%, synclr 95.9%, open_clip 95.3%, dinov2 95.0%, dino 94.8%.
  - The README targets Linux with `device="cuda"`. MPS (Apple Silicon) is not mentioned. MIT licence.
  - Source: [DreamSim GitHub](https://github.com/ssundaram21/dreamsim)
- **piq** (`pip install piq`) has 38 metrics, 21 of them full-reference, including MS-SSIM, LPIPS and DISTS. Each has a functional interface and a module form usable as a loss, and most are differentiable. — [piq GitHub](https://github.com/photosynthesis-team/piq), [piq paper arXiv 2208.14818](https://arxiv.org/pdf/2208.14818v1.pdf). The piq docs do not mention MPS. (Search found nothing either way.)
- BlenderGym, a CVPR 2025 benchmark for graphics editing, deliberately uses *quantitative image and 3D metrics* instead of human or AI judges: photometric loss (PL), N-CLIP (1 − CLIP score) and Chamfer distance. The metric set varies by task: material and lighting use PL + N-CLIP; geometry, blend shape and placement add CD. — [BlenderGym arXiv 2504.01786](https://arxiv.org/html/2504.01786v1)
- The img2threejs agent skill (image → procedural three.js, the closest prior art to this project) uses SAM2 with "one positive point inside the visible subject or component". It outputs a binary PNG mask plus JSON provenance and uses *separate masks per identity component* rather than one global foreground mask. Depth Anything V2 gives a relative-depth prior only ("not used for metric dimensions"). It sets no numeric similarity threshold; acceptance comes from a "named-camera fidelity gate" plus a VLM-style review. — [img2threejs reference_fidelity_tooling.md](https://raw.githubusercontent.com/hoainho/img2threejs/master/docs/integrations/reference_fidelity_tooling.md)
- The same doc warns that matching the reference projection "cannot stand in for thickness, attachment, component coverage, or multi-angle 3D truth". In other words, a single-view metric can be gamed by flat or cheated geometry. — [img2threejs doc](https://raw.githubusercontent.com/hoainho/img2threejs/master/docs/integrations/reference_fidelity_tooling.md)
- Standard local APIs (from library docs):
  - scikit-image: `skimage.metrics.structural_similarity`, `skimage.color.deltaE_ciede2000` (operates on Lab arrays), `skimage.color.rgb2lab`, `skimage.feature.canny` and `skimage.exposure.match_histograms`. — [scikit-image API docs](https://scikit-image.org/docs/stable/api/api.html)
  - torchmetrics: `MultiScaleStructuralSimilarityIndexMeasure`, `LearnedPerceptualImagePatchSimilarity` and CLIP score. — [torchmetrics docs](https://lightning.ai/docs/torchmetrics/stable/)
  - lpips: `pip install lpips`; `lpips.LPIPS(net='alex')` expects inputs in [-1, 1]. — [lpips GitHub](https://github.com/richzhang/PerceptualSimilarity)

### Inferences
- **Robustness to small misalignment.** Embedding metrics (DreamSim, DINOv2/CLIP cosine) tolerate it best. Pixel metrics (PL, SSIM) tolerate it worst. LPIPS and DISTS sit in between; DISTS was designed to tolerate texture resampling. Edge chamfer distance degrades smoothly with offset (unlike edge IoU), so it gives an optimiser a usable gradient-like signal for camera fitting. Blur edges or dilate masks before computing IoU.
- **Stylised references** (flat-shaded, painterly, low-poly dioramas) defeat photometric losses, because lighting and texture never match exactly. Score in this order:
  1. silhouette and region-mask IoU (layout),
  2. edge chamfer (structure),
  3. per-region mean-colour ΔE2000 (palette),
  4. DreamSim (global gestalt).

  Each term is interpretable, so the agent can tell *what* is wrong: "the left tree mask IoU is 0.4" is actionable; "LPIPS 0.31" is not.
- **Apple Silicon.** All of these are plain PyTorch or numpy and should run on CPU. MPS usually works for ViT-B models via `device="mps"`, but the DreamSim and piq docs don't confirm it. Fall back to CPU, which is fast enough at 224–512 px for a few images per second.
- **Region-wise diffs.** Compute every metric per SAM2 region of the *reference* as well as globally. Report a ranked table of the worst regions to the agent.

### Gaps
- I found no published head-to-head table of DreamSim, LPIPS, DISTS and SSIM specifically on *stylised art vs 3D render* pairs. The NIGHTS LPIPS and DISTS accuracies are in the DreamSim paper tables, which were not fetched.
- MPS support is unconfirmed for dreamsim, piq and lpips (not documented).
- I found no source on standard thresholds (for example "DreamSim < 0.2 = same scene"). Calibrate them on your own pairs.

## Q2. Evidence that render-compare-refine loops improve LLM/VLM agents on 3D and graphics code

### Takeaway
Render feedback helps, but mostly when paired with a **verifier that selects among candidates** (best-of-n or tree search) and with objective metrics. VLM self-critique on its own is unreliable for fine spatial detail. In BlenderGym, VLM verifiers agree with humans only 0.66 of the time (humans agree with each other 0.79), and generators "hallucinate differences that aren't there". Evaluator studies from 2026 find pairwise comparison more reliable than single-image scoring. They also find that frontier judges miss more than 50% of injected errors in some settings.

### Cited Findings
- **BlenderGym (CVPR 2025, Stanford).**
  - Setup: 245 start-goal Blender scene pairs over five tasks (object placement, lighting, procedural materials, blend shapes, procedural geometry). The agent edits Python. — [BlenderGym](https://arxiv.org/html/2504.01786v1), [project page / leaderboard](https://blendergym.github.io)
  - Loop (BlenderAlchemy-style): generate b=4 candidate scripts; a VLM verifier does pairwise comparisons against the goal render to pick the winner; repeat for d=3 iterations. — [BlenderGym](https://arxiv.org/html/2504.01786v1)
  - Verifier scaling: rerunning the verifier k times on shuffled candidates and picking the final winner improves metrics as k goes 1→64. A scaled open InternVL2-8B verifier beats *unscaled* GPT-4o and Claude 3.5 Sonnet. — [BlenderGym](https://arxiv.org/html/2504.01786v1)
  - Compute split: at low compute, spend more on generation; as total queries grow, a higher verification share (up to ~0.73) wins. The paper calls this a "Goldilocks" ratio. — [BlenderGym](https://arxiv.org/html/2504.01786v1)
  - Gap to humans remains large. Placement PL: human 0.423e-3 vs best VLM (GPT-4o) 11.89e-3. Blend-shape PL: 0.934e-3 vs 9.140e-3. — [BlenderGym](https://arxiv.org/html/2504.01786v1)
  - Failure modes: verifier-human alignment is 0.66 at best (Claude 3.5 Sonnet) vs 0.79 inter-human (random = 0.5). Some models (Qwen) always prefer the second candidate, a position bias. Subtle, continuous changes (blend shapes) are hardest to detect. Generators miss subtle differences and hallucinate ones that aren't there. — [BlenderGym](https://arxiv.org/html/2504.01786v1), [supplement](https://openaccess.thecvf.com/content/CVPR2025/supplemental/Gu_BlenderGym_Benchmarking_Foundational_CVPR_2025_supplemental.pdf)
  - These numbers are older-generation models (2025).
- **BlenderWorld (arXiv 2610.23986, Oct 2026).**
  - 223 tasks building Blender content from real-world references (text, image, video, specs). Scored by multi-view renders against 2,651 binary rubrics plus holistic visual quality.
  - Top fused scores: GPT-6-Astra 79.9, Opus-5 73.0, GPT-5.6-Sol 67.7.
  - Main bottleneck: "fine-grained 3D spatial coherence and accurate structural reproduction".
  - Only the abstract was read. Whether iterative render feedback was ablated is unknown.
  - Source: [BlenderWorld abstract](https://arxiv.org/abs/2610.23986)
- **SceneCraft (ICML 2024).**
  - Text → Blender Python for scenes of up to ~100 assets. Inner loop: scene graph → constraints → render → GPT-V critiques the render and the code is refined. Outer loop: a learned library of reusable spatial functions.
  - Reports a ~40–45% CLIP-score gain over BlenderGPT.
  - Code was not released at the time.
  - Source: [SceneCraft arXiv 2403.01248](https://arxiv.org/pdf/2403.01248), [PMLR](https://proceedings.mlr.press/v235/hu24g.html)
- **LL3M (arXiv 2508.08228, Aug 2025).**
  - Multi-agent Blender code generation: planner → retrieval over Blender API docs → coder.
  - An "auto-refinement phase" adds a critic agent that reviews renders, followed by a *verification agent* that checks whether the critic's fixes were applied correctly. Users can give high-level feedback afterwards.
  - Open source.
  - Source: [LL3M arXiv](https://arxiv.org/abs/2508.08228), [project page](https://threedle.github.io/ll3m), [GitHub](https://github.com/threedle/ll3m)
- **3DCodeBench (arXiv 2606.01057, 2026)** benchmarks VLM agents on procedural Blender code. It evaluates execution-error feedback, retries, visual self-critique and API-doc augmentation as separate factors. Only a search snippet was seen, so effect sizes were not retrieved. — [3DCodeBench](https://huggingface.co/papers/2606.01057.md)
- **SVG and vector-graphics analogues.** None of these evaluate TikZ or CAD yet; the authors list them as future targets.
  - Render-in-the-Loop (arXiv 2604.20730, 2026): feeds rendered intermediate output back at each step. Adds an inference-time Render-and-Verify step. — [arXiv 2604.20730](https://arxiv.org/pdf/2604.20730)
  - IntroSVG (arXiv 2603.09312, 2026): one VLM acts as generator and critic over the rendered PNG. — [arXiv 2603.09312](https://arxiv.org/html/2603.09312)
  - RLRF (NeurIPS 2025): RL with rewards computed by comparing the rendered SVG to the target image. — [arXiv 2505.20793](https://arxiv.org/pdf/2505.20793)
  - Details come from search snippets only.
- **VLM-as-judge reliability ("Seeing Isn't Believing", arXiv 2604.21523, 2026).**
  - Benchmark: 4,000+ perturbed instances over 40 perturbation dimensions. Judges: gemini-3.1-pro, gpt-5.4, claude-Opus-4.6 and Qwen3.5-397B.
  - Judges often miss quality-degrading perturbations (>50% failure in some configurations). They struggle most with fine-grained compositional and spatial errors.
  - **Pairwise comparison is the most reliable mode; single-answer scoring the least.** Reference-guided scoring falls in between. Best pairwise failure rate is about 12% (gemini-3.1-pro, i2t).
  - claude-Opus-4.6 had relatively high pairwise failure rates.
  - Higher reasoning budget did not reliably help and sometimes hurt.
  - Recommendation: for fine-grained grounding or spatial checks, treat the VLM as a limited signal and add task-specific metrics.
  - Source: [Seeing Isn't Believing](https://huggingface.co/papers/2604.21523)
- **Spatial reasoning baselines.**
  - TableTest: the best VLM got table-top spatial relations right on only 48% of images, and results were prompt-sensitive. — [arXiv 2504.16061](https://arxiv.org/pdf/2504.16061)
  - "Lost in Space?": VLMs reason inconsistently over image pairs (best 59.7%) and break symmetry when source and target are swapped. This bears directly on "compare render vs reference". — [arXiv 2601.22228](https://arxiv.org/html/2601.22228)
- **Directly relevant tooling.**
  - img2threejs (agent skill: image → procedural three.js TypeScript). Stages: reference admission → optional SAM2/depth/landmark evidence → camera solve and de-light → strict spec → staged three.js generation → deterministic capture → review and refinement. Captures run in headless Chromium/Playwright at 1600×900 after `window.__IMG2THREEJS_READY__` with controls disabled and a named review camera. Records `renderer.info`. — [img2threejs doc](https://raw.githubusercontent.com/hoainho/img2threejs/master/docs/integrations/reference_fidelity_tooling.md), [blog](https://wavect.io/blog/img2threejs-image-to-editable-3d/)
  - paprika3D: Claude Code plugin and MCP server for three.js, R3F and WebGL pages, so the agent can "open, look at, play, measure and fix" them. Needs Chrome and Node ≥ 20.11. — [mcpmarket listing](https://mcpmarket.com/server/paprika3d)
  - I could not confirm that paprika3D has a reference-image comparison tool; the socket.dev page returned 403.

### Inferences
- **Design for Claude Code.** Don't ask the model "does this match?" on a single image. Instead:
  - (a) compute objective metrics and give the agent a numeric, per-region report;
  - (b) when using the VLM, show a **side-by-side or overlaid composite** (reference | render | difference or edge overlay) and ask *pairwise* questions ("which of A/B is closer to R in the position of the bridge?");
  - (c) shuffle A/B order to cancel position bias;
  - (d) accept a code change only if the objective score doesn't regress (a metric-gated hill-climb).

  This mirrors BlenderGym's verifier-selected tree search and LL3M's critic + verifier split.
- **Split the work.** The VLM is good at coarse, semantic fixes ("missing windmill", "roof should be red"). Continuous parameters (camera, FOV, light angle, colours) should go to a numeric optimiser (Q3) and not be tuned by VLM trial and error. Fine, continuous differences are exactly where BlenderGym's VLMs fail.
- **Iteration budget.** BlenderGym used 4 candidates × 3 rounds. Gains came from more verification, not from longer single-chain self-critique.

### Gaps
- I found no paper that reports a controlled ablation specifically for three.js or WebGL code with render feedback. The evidence comes from Blender and SVG analogues.
- I did not see BlenderWorld's full paper, including any ablation of feedback loops.
- Code-as-Room and 3D-GPT were not checked in this pass. Nothing about them is reported here.

## Q3. Optimisation and inverse rendering: fitting camera, lighting, colours and procedural parameters to the target

### Takeaway
For a three.js scene, the practical path is **black-box optimisation (CMA-ES via Optuna or `cmaes`) over a small parameter vector, rendering in a headless browser**. Work in stages: camera first on silhouette/edge loss, then lights and exposure, then per-material colours. Many colour parameters can be solved in closed form instead of searched.

Differentiable rendering is mostly impractical on a Mac:
- nvdiffrast is CUDA-only.
- Mitsuba 3.9 (June 2026) added Metal variants, but using it means re-creating the scene outside three.js.

### Cited Findings
- **Optuna `CmaEsSampler`.**
  - Continuous search spaces only. For categorical parameters, use `CatCmawmSampler` from OptunaHub.
  - From Optuna v4.4.0, `inc_popsize` and `restart_strategy` (IPOP/BIPOP restarts) moved to OptunaHub.
  - `optuna_integration.PyCmaSampler` wraps the `cma` library.
  - Source: [Optuna CmaEsSampler docs](https://optuna.readthedocs.io/en/stable/reference/samplers/generated/optuna.samplers.CmaEsSampler.html)
- **Precedent for black-box camera fitting.** A 2024 paper on 3D view optimisation used Optuna and searched camera translation, rotation and vertical FOV. It chose CMA-ES as "the best among algorithms implemented in Optuna", and CMA-ES beat Adam in its ablation. Its objective was aesthetic, not reference-matching. — [arXiv 2405.16443](https://arxiv.org/pdf/2405.16443)
- **nvdiffrast** offers rasterisation, interpolation, texture and antialias primitives for PyTorch/TF. It needs CUDA and does not run on Apple Silicon; a TRELLIS.2 Mac port had to replace it. — [nvdiffrast](https://nvlabs.github.io/nvdiffrast), [HN Show HN on TRELLIS.2 Mac port](https://hn.svelte.dev/item/47828896)
- **Mitsuba 3.9.0** (release notes dated 2026-06-26) ships `metal_*` and `metal_ad_*` variants for Apple Silicon GPUs, with Dr.Jit JIT and hardware ray tracing. `llvm_ad_rgb` is the CPU differentiable variant. I did not verify that pip wheels include the Metal variants. — [Mitsuba release notes](https://mitsuba.readthedocs.io/en/v3.9.1/release_notes.html), [variants doc](https://mitsuba.readthedocs.io/en/stable/src/key_topics/variants.html)
- **img2threejs** puts "camera solve, de-lighting, and projection bake" *before* writing the strict geometry spec. It uses depth only for camera hypotheses and front/back ordering. — [img2threejs doc](https://raw.githubusercontent.com/hoainho/img2threejs/master/docs/integrations/reference_fidelity_tooling.md)
- **Headless capture throughput** (no authoritative current benchmark found):
  - A 2022 headless-dev thread measured ~8 screenshots/s on a static page and ~1/s on a Shadertoy page with `page.screenshot()`. — [Chromium headless-dev](https://groups.google.com/a/chromium.org/g/headless-dev/c/aVZw00nzxTU)
  - Chrome's guide: headless disables the GPU by default and needs flags such as `--enable-unsafe-webgpu` plus ANGLE/Vulkan flags (Linux). — [Chrome blog: WebGPU in headless Chrome](https://developer.chrome.com/blog/supercharge-web-ai-testing)
  - agent-browser reports that screenshots can miss a presenting WebGPU canvas (Windows/Linux). It also says to wait for a ready signal or a couple of rAFs to avoid blank captures. — [agent-browser WebGPU notes](https://agent-browser.dev/webgpu)
  - A three.js forum thread discusses the state of headless WebGPU rendering. — [three.js forum](https://discourse.threejs.org/t/what-is-the-current-state-of-headless-rendering-with-webgpu/82600)

### Inferences
These are recommendations built from the sources above. Treat them as design, not as measured results.

- **Keep one browser page alive and avoid `page.screenshot()` in the loop.** Expose `window.setParams(json)` plus `window.renderOnce()`. The page renders synchronously to a small render target, e.g. 256×256 or 512×512. Read pixels back via `renderer.readRenderTargetPixels` (WebGL) or `readRenderTargetPixelsAsync` (WebGPURenderer). Return them as base64 or a typed array through `page.evaluate`, or score in-page. This should comfortably beat the ~1–8 fps screenshot figures; tens of evaluations per second is plausible for a small diorama. Benchmark it yourself.
- **Batch evaluations.** CMA-ES with popsize 8–16 can evaluate a whole generation per `evaluate` call. With ~10 continuous params, expect a few hundred to ~1–2k evaluations. That means minutes, not hours, at 10+ renders/s.
- **On macOS, prefer the WebGL renderer** (or headed Chrome) for fitting if WebGPU capture is flaky. The fitted parameters transfer, because they are scene parameters, not pixels.

**Staged fit (robust ordering):**
1. **Camera** (position/orbit angles, target, FOV; 5–7 params). Loss: (1 − silhouette IoU of the whole diorama mask) + λ·edge chamfer. Render the mask with an unlit flat-white override material on black, and get the reference mask from SAM2. Initialise from the agent's or VLM's coarse guess. Use a coarse-to-fine image pyramid (64 → 128 → 256 px).
2. **Lighting and exposure** (sun azimuth/elevation, intensity, ambient/hemisphere colour and intensity, `toneMappingExposure`). Loss: SSIM or MS-SSIM on luminance in Lab L*, inside the mask. Optionally add a shadow-region overlap term (threshold dark regions in both images).
3. **Material colours.** Often closed-form, no search needed. For flat/unlit or toon materials, the rendered colour ≈ albedo × lighting factor. For each region k, set the albedo to reference mean colour ÷ the region's mean shading under a white-albedo render. Check the result with ΔE2000 per region (`skimage.color.deltaE_ciede2000`). Fall back to CMA-ES over Lab colours when needed.
4. **Procedural parameters** (counts, heights, scales). These are often integer or categorical. Use `CatCmawmSampler`, TPE, or let the agent change code and gate the change on the metric.

**Palette and colour transfer:**
- Global grading: `skimage.exposure.match_histograms(render, ref, channel_axis=-1)` shows what the target grading looks like, but don't bake it into textures.
- Palette: k-means (k = 6–12) in Lab on reference pixels inside each SAM region gives target swatches. Match them to materials by Hungarian assignment on ΔE2000.
- Alternatively, fit a 3×3 colour matrix plus offset (least squares, linear RGB) between render and reference over the mask, then fold it into light colours or tone mapping.

**Alignment before metrics:**
- Same aspect ratio and crop. Resize both images to the same size.
- If the camera isn't fitted yet, run an ECC or phase-correlation pre-alignment (OpenCV `findTransformECC`, affine) of the render to the reference. Report the residual transform to the agent as a camera hint, and score only *after* alignment.
- Mask the background: the sky or void in a diorama reference is often flat colour that dominates pixel metrics.
- Weight regions by importance (focal subject > ground > background). Normalise each term to roughly [0, 1] before summing.

**Code sketch (Python driver; untested, based on documented APIs):**
```python
# pip install optuna cmaes playwright dreamsim scikit-image numpy pillow
import numpy as np, optuna, base64, io
from PIL import Image
from playwright.sync_api import sync_playwright
from skimage.color import rgb2lab, deltaE_ciede2000
from skimage.feature import canny
from scipy.ndimage import distance_transform_edt

REF = np.asarray(Image.open("ref_256.png").convert("RGB")) / 255.0
REF_MASK = np.asarray(Image.open("ref_mask_256.png")) > 127   # from SAM2
REF_EDT = distance_transform_edt(~canny(rgb2lab(REF)[..., 0] / 100, sigma=2))

def chamfer(img):
    e = canny(rgb2lab(img)[..., 0] / 100, sigma=2)
    return REF_EDT[e].mean() if e.any() else 99.0          # one-sided edge chamfer (px)

def iou(a, b): return (a & b).sum() / max((a | b).sum(), 1)

with sync_playwright() as p:
    page = p.chromium.launch(headless=True, args=["--use-angle=metal"]).new_page()
    page.goto("http://localhost:5173/?fit=1"); page.wait_for_function("window.__READY__")
    def render(params, mode="color"):
        b64 = page.evaluate("([p,m]) => window.renderOnce(p, m)", [params, mode])  # returns PNG base64 of 256x256 RT
        return np.asarray(Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")) / 255.0

    def objective(t):
        cam = dict(az=t.suggest_float("az", -180, 180), el=t.suggest_float("el", 5, 80),
                   dist=t.suggest_float("dist", 5, 40), fov=t.suggest_float("fov", 15, 70),
                   tx=t.suggest_float("tx", -3, 3), tz=t.suggest_float("tz", -3, 3))
        sil = render(cam, "mask")[..., 0] > 0.5
        img = render(cam, "color")
        return (1 - iou(sil, REF_MASK)) + 0.02 * chamfer(img)

    study = optuna.create_study(sampler=optuna.samplers.CmaEsSampler(seed=0))
    study.optimize(objective, n_trials=400)
    print(study.best_params)

# per-region colour check
def region_de(img, masks):  # masks: dict name -> bool array from SAM2
    L1, L2 = rgb2lab(img), rgb2lab(REF)
    return {k: float(deltaE_ciede2000(L1[m].mean(0), L2[m].mean(0))) for k, m in masks.items()}
```
- For the global gestalt term, add a DreamSim distance (`dreamsim(pretrained=True, device="cpu")`; try `"mps"`) at lower weight, or only as a final acceptance check. It is slower than the other terms and flatter near the optimum.
- **Agent integration.** Wrap the above as a CLI (`fit_camera`, `fit_lights`, `score --regions`) that writes JSON plus a composite PNG (ref | render | edge overlay | per-region ΔE heat-map). Claude Code then reads the numbers and views one composite per iteration, instead of judging raw renders.

### Gaps
- I found no measured renders-per-second figure for 2026 headless Chrome + WebGPU on Apple Silicon with render-target readback. Benchmark locally.
- I found no Apple-Silicon-native nvdiffrast replacement (an HN post mentions an unnamed port). PyTorch3D and Kaolin Mac practicality were not checked this pass. Both are primarily CUDA-oriented, which is unverified here.
- Not verified: whether Mitsuba 3.9 pip wheels include `metal_ad_rgb`.
- I found no published study comparing CMA-ES, Nelder-Mead and TPE on render-to-reference camera fitting specifically. The only evidence is arXiv 2405.16443's in-Optuna comparison on an aesthetic objective.
