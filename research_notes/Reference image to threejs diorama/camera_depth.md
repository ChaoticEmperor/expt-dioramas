# Single-image camera calibration and monocular depth/normals for matching a three.js camera and layout to one AI-generated diorama image (as of Dec 2026)

**Scope note (user constraint, set mid-task):** No 3D generation models (no image-to-3D, text-to-3D or single-image-to-splat). All geometry stays hand-written procedural three.js code. Depth, normal and camera estimation are in scope only as **measuring tools**: to calibrate the camera and to read positions, heights and outlines that drive procedural code. Mesh-reconstruction and splat pipelines are listed only so the writer knows to leave them out.

**Verification note:** Items marked "[verified this session]" were read from primary READMEs or model cards on 2026-12-18. Items marked "[prior knowledge, not re-fetched]" are standard facts I did not re-check in this session. The report should treat them as lower confidence.

---

## Q1. Which models give FOV/focal length and camera pitch/roll, and do they run on Apple Silicon?

### Takeaway
Use **GeoCalib** for focal length plus gravity (which gives pitch and roll). It has Apache-2.0 code and CC-BY-4.0 weights and is a light PyTorch model that runs on CPU. Cross-check the focal length with **MoGe-2** (intrinsics plus point map) or **Depth Pro** (`focallength_px`). **Depth Anything 3** also returns intrinsics and extrinsics, but its best checkpoints are non-commercial. On a stylized AI image, treat every FOV estimate as a starting value to tune by eye against an overlay.

### Cited Findings
- **GeoCalib (ECCV 2024, cvg/ETH):** estimates camera intrinsics and the gravity direction from a single image. Install with `python -m pip install -e "git+https://github.com/cvg/geocalib#egg=geocalib"`; there is no PyPI package. Python 3.9 or later. [verified this session] — [GeoCalib GitHub](https://github.com/cvg/GeoCalib); [arXiv 2409.06704](https://arxiv.org/abs/2409.06704)
- GeoCalib usage: `from geocalib import GeoCalib; model = GeoCalib().to(device); image = model.load_image(path).to(device); result = model.calibrate(image)`, which returns `result["camera"]` and `result["gravity"]`. Also loadable with `torch.hub.load("cvg/GeoCalib","GeoCalib",trust_repo=True)`. Camera models: `pinhole` (default), `simple_radial`, `radial`, `simple_divisional`. The principal point is fixed at the image centre. Known values can be passed as priors: `priors={"focal": ...}` or `priors={"gravity": ...}`. [verified] — [GeoCalib README](https://raw.githubusercontent.com/cvg/GeoCalib/main/README.md)
- GeoCalib licence: code Apache-2.0, weights (`geocalib-pinhole`, `geocalib-distorted`) CC-BY-4.0, so commercial use is allowed. The README's device example is CUDA or CPU; MPS is not mentioned. [verified] — [GeoCalib README](https://raw.githubusercontent.com/cvg/GeoCalib/main/README.md)
- GeoCalib's README documents only the `camera` and `gravity` keys. Getting roll, pitch and vFOV means reading the attributes of the returned camera and gravity objects. A hosted demo and the code are on the [veichta/GeoCalib HF Space](https://huggingface.co/spaces/veichta/GeoCalib/blob/main/README.md). Replicate also hosts it: [replicate visionaix/geocalib](https://replicate.com/visionaix/geocalib).
- **Perspective Fields (Jin et al., CVPR 2023):** predicts a per-pixel Up-vector and Latitude, then recovers roll, pitch and FOV with "ParamNet". It is trained to work on both scene-level and object-centric images. [verified, paper] — [arXiv 2212.03239](https://arxiv.org/abs/2212.03239); [CVPR paper](https://openaccess.thecvf.com/content/CVPR2023/html/Jin_Perspective_Fields_for_Single_Image_Camera_Calibration_CVPR_2023_paper.html). GeoCalib includes a `perspective_fields.py` utility for computing up-vector and latitude fields — [HF Space file](https://huggingface.co/spaces/veichta/GeoCalib/blob/main/geocalib/perspective_fields.py)
- Calibration research continues: CalibAnyView (arXiv 2605.14615, 2026) builds on Perspective Fields and GeoCalib. [search snippet only] — [arXiv 2605.14615](https://arxiv.org/pdf/2605.14615)
- **Depth Pro (Apple):** produces metric depth plus a focal-length estimate with no metadata needed. Usage: `model, transform = depth_pro.create_model_and_transforms(); image,_,f_px = depth_pro.load_rgb(path); pred = model.infer(transform(image), f_px=f_px)`, giving `pred["depth"]` in metres and `pred["focallength_px"]`. Install with `pip install -e .` in a Python 3.9 conda env, then `source get_pretrained_models.sh`; CLI is `depth-pro-run -i img.jpg`. The README notes the repo model is a re-trained reference implementation, close to but not identical to the paper's model, and cites 0.3 s per 2.25 MP on a "standard GPU". [verified] — [apple/ml-depth-pro README](https://raw.githubusercontent.com/apple/ml-depth-pro/main/README.md)
- Depth Pro is also in Hugging Face transformers (`DepthProForDepthEstimation`, checkpoint `apple/DepthPro-hf`). Its FOV head predicts the **horizontal** FOV; post-processing returns `field_of_view` and `focal_length` alongside depth. The FOV encoder is toggled by `use_fov_model` (the docs are inconsistent across versions about the default, so set it explicitly to `True`). [verified] — [transformers DepthPro docs](https://huggingface.co/docs/transformers/model_doc/depth_pro)
- Depth Pro has community Apple ports: an MLX port ([ntoan199/DepthPro-mlx](https://huggingface.co/ntoan199/DepthPro-mlx)) and an ONNX export ([onnx-community/DepthPro-ONNX](https://huggingface.co/onnx-community/DepthPro-ONNX)). [search snippet]
- **MoGe-2** returns normalized `intrinsics` (3×3) from one image. A known horizontal FOV can also be forced with `--fov_x`. [verified] — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)
- **UniDepthV2** predicts metric depth and a 3×3 intrinsics matrix from RGB alone, and accepts known K. Its licence is CC BY-NC 4.0 (non-commercial). [verified via search of official README] — [lpiccinelli-eth/UniDepth](https://github.com/lpiccinelli-eth/UniDepth); [arXiv 2502.20110](https://arxiv.org/abs/2502.20110)
- **Depth Anything 3** returns per-view `intrinsics` [N,3,3] and `extrinsics` [N,3,4] (OpenCV world-to-camera) even for one image; `use_ray_pose` is slower but more accurate. [verified] — [DA3 README](https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md)
- **VGGT** accepts a single image and outputs depth, camera pose and point maps. The original `facebook/VGGT-1B` weights are CC-BY-NC-4.0; a separate `facebook/VGGT-1B-Commercial` checkpoint exists under a custom acceptable-use licence. A community MPS port (`vggt-mps`, MIT code) loads the non-commercial weights. [search snippets; mirrors, not Meta's page] — [HF VGGT-1B-Commercial](https://huggingface.co/facebook/VGGT-1B-Commercial); [arXiv 2503.11651](https://arxiv.org/html/2503.11651v1)

### Inferences
- Recommended order: (1) GeoCalib for vFOV, roll and pitch; (2) MoGe-2 and Depth Pro FOV as two independent checks; (3) if the three disagree a lot, the image probably has inconsistent perspective, so set the FOV by hand-tuning against an overlay of the image.
- Stylized isometric-looking dioramas usually read as long focal length or narrow FOV. Learned calibrators trained on photos may push toward typical phone FOVs (around 50–70°). Expect to correct downward.

### Gaps
- No source found with a FOV or pitch accuracy benchmark on stylized, rendered or AI-generated images, for any of these models.
- **WildCamera** (in-the-wild monocular intrinsics) was not checked this session. I found no up-to-date README or licence info.
- Whether GeoCalib runs on `mps` without op fallbacks is unconfirmed. It is small, so CPU is a safe fallback.

---

## Q2. Which models give relative or metric depth, and which give point maps?

### Takeaway
For a measuring tool on a Mac, the strongest options are **MoGe-2** (metric point map, depth, mask, normals and intrinsics in one call; MIT code, but see the weights-licence warning) and **Depth Anything 3** (Apache-2.0 for `DA3-BASE`, `DA3-SMALL`, `DA3METRIC-LARGE` and `DA3MONO-LARGE`, with MPS, MLX and CoreML community ports). Depth Anything V2 Small is still the easiest choice in the browser through transformers.js.

### Cited Findings
- **MoGe family (Microsoft)** checkpoints [verified]: `microsoft/moge-vitl` (MoGe-1, 314M, no metric scale), `microsoft/moge-2-vitl` (326M, metric, no normals), `microsoft/moge-2-vitl-normal` (331M, metric plus normals), `microsoft/moge-2-vitb-normal` (104M), `microsoft/moge-2-vits-normal` (35M), `microsoft/moge-3-vitl` (370M), `microsoft/moge-3-vitg` (1.25B). MoGe-3 was released 2026-08-18. — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)
- MoGe output dict: `points` (H,W,3) metric point map in **OpenCV camera coordinates (x right, y down, z forward)**, plus `depth` (H,W), `mask` (H,W), `normal` (H,W,3) on the normal variants, and `intrinsics` (3×3, normalized). Install with `pip install git+https://github.com/microsoft/MoGe.git` (Python 3.10 or later). CLI: `moge infer -i IMG --o OUT --maps --glb --ply`, with options `--fov_x`, `--fp16`, `--device cpu`, `--resolution_level`. Speed is about 60 ms per image on an A100 or RTX3090 (ViT-L, FP16). [verified] — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)
- **MoGe on macOS:** the README states macOS is **not supported for MoGe-3**, because it depends on FlexGEMM, which builds on Triton, and Triton has no macOS wheels. MoGe-2 does not have that stated dependency. A community CoreML conversion of MoGe-2 ViT-S-normal exists (Apple Silicon only, fixed 512×768 input, numpy post-processing). ONNX export is documented in `docs/onnx.md`. [verified] — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md); [ebowwa/moge-2-vits-normal-coreml](https://huggingface.co/ebowwa/moge-2-vits-normal-coreml); [Heliosoph/moge-2-vitb-normal-onnx](https://huggingface.co/Heliosoph/moge-2-vitb-normal-onnx)
- **MoGe licence:** the current README says code is MIT, but **model weights are CC BY-NC-SA 4.0 (non-commercial)**. Earlier HF cards described the weights as MIT; the current README is authoritative. [verified; the conflict is with older cards] — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)
- **Depth Anything 3 (ByteDance Seed, arXiv 2511.10647, ICLR 2026)** checkpoints [verified]: `depth-anything/DA3NESTED-GIANT-LARGE-1.1` (1.40B, CC BY-NC 4.0, outputs metric metres), `DA3-GIANT-1.1` (1.15B, NC), `DA3-LARGE-1.1` (0.35B, NC), `DA3-BASE` (0.12B, Apache-2.0), `DA3-SMALL` (0.08B, Apache-2.0), `DA3METRIC-LARGE` (0.35B, Apache-2.0; metric depth = `focal * net_output / 300`), `DA3MONO-LARGE` (0.35B, Apache-2.0; monocular relative depth). The non-1.1 versions are deprecated. — [DA3 README](https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md); [arXiv 2511.10647](https://arxiv.org/abs/2511.10647v1)
- DA3 API: `DepthAnything3.from_pretrained("depth-anything/DA3-BASE").to(device); pred = model.inference([img])`. It returns `depth` [N,H,W], `conf`, `extrinsics`, `intrinsics` and `processed_images`. Exports: `glb`, `npz`, `ply`, depth images. Install with `pip install xformers torch>=2 torchvision && pip install -e .` (also on PyPI as `depth-anything-3`). [verified] — [DA3 README](https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md); [PyPI depth-anything-3](https://pypi.org/project/depth-anything-3/)
- **DA3 on Apple Silicon:** the official README only shows CUDA, but the official API code falls back to MPS, then CPU. The community fork `awesome-depth-anything-3` (PyPI) reports, on PyTorch 2.9.0, DA3-Large at about 3.8 img/s on MPS versus 0.3 img/s on CPU, DA3-Small at about 22 img/s and DA3-Giant at about 1.6 img/s. These are single-source community benchmarks. There are also an MLX port of DA3MONO-LARGE and CoreML ports of Small, Base, Large and Giant. [search snippets] — [awesome-depth-anything-3 PyPI](https://pypi.org/project/awesome-depth-anything-3/); [DA3Mono-LARGE-MLX](https://huggingface.co/Jup33QE/DA3Mono-LARGE-MLX); [DA3-Base CoreML](https://huggingface.co/mlboydaisuke/Depth-Anything-3-Base-CoreML)
- **Depth Pro:** metric depth in metres plus focal length (see Q1). Licence is the Apple sample-code LICENSE file covering code and weights. [verified that the LICENSE file exists; terms not re-read] — [ml-depth-pro](https://github.com/apple/ml-depth-pro)
- **Depth Anything V2 in the browser:** `onnx-community/depth-anything-v2-small`, `-base` and `-large` provide ONNX weights for transformers.js. A real-time WebGPU demo exists, demo code falls back to WASM if WebGPU fails, and one project uses `dtype: "q4f16"` on WebGPU. [verified via search] — [onnx-community/depth-anything-v2-small](https://huggingface.co/onnx-community/depth-anything-v2-small); [Xenova realtime depth Space](https://huggingface.co/spaces/Xenova/webgpu-realtime-depth-estimation/blob/main/index.html); [dev.to DA-V2 WebGPU](https://dev.to/martindelophy/building-cinematic-depth-in-the-browser-with-depth-anything-v2-small-and-webgpu-1k07)
- DA V2 licence: Small is Apache-2.0; Base, Large and Giant are CC-BY-NC-4.0. [prior knowledge, not re-fetched] — [DepthAnything/Depth-Anything-V2](https://github.com/DepthAnything/Depth-Anything-V2)
- In Python transformers, DA V2 runs with `pipeline("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf", device="mps")`. Setting `PYTORCH_ENABLE_MPS_FALLBACK=1` lets ops that are unsupported on MPS fall back to CPU. [fallback env var verified in HF Apple Silicon docs] — [transformers Apple Silicon docs](https://huggingface.co/docs/transformers/main/perf_train_special)

### Inferences
- If the user is fine with non-commercial weights for an internal measuring step, MoGe-2 ViT-L-normal gives the most useful single output: points, normals, mask and FOV together. If commercial cleanliness matters, use DA3-BASE or DA3METRIC-LARGE (Apache-2.0), with GeoCalib for the camera.
- Run MoGe-2 with `--device cpu` or `mps` on the Mac. Avoid MoGe-3 on macOS because of the Triton dependency.

### Gaps
- **Metric3D v2**, **DUSt3R/MASt3R** and **WildCamera** were not re-checked this session. From prior knowledge, DUSt3R/MASt3R (Naver) weights are CC BY-NC-SA, and they are designed for image pairs (a single image is duplicated). They add little over MoGe-2 or DA3 for one image. Treat this as unverified.
- I found no MPS speed numbers for MoGe-2 or Depth Pro, and no GitHub issue confirming that either works on MPS or that MoGe-2 is blocked there.

---

## Q3. Which models give surface normals?

### Takeaway
Use the MoGe-2 `*-normal` checkpoints (normals in the same camera frame as the point map) or Marigold Normals v1-1 through diffusers. Use normals only to classify surfaces: top faces versus cliff walls versus water plane.

### Cited Findings
- MoGe-2 `vitl-normal`, `vitb-normal` and `vits-normal` return `normal` (H,W,3) in OpenCV camera coordinates. [verified] — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)
- Marigold: the current checkpoint for `MarigoldNormalsPipeline` in diffusers is `prs-eth/marigold-normals-v1-1`, which supersedes v0-1. There is also `MarigoldDepthPipeline` (affine-invariant depth). [verified via diffusers docs] — [diffusers Marigold docs](https://huggingface.co/docs/diffusers/api/pipelines/marigold); [marigold-normals-v1-1 card](https://huggingface.co/prs-eth/marigold-normals-v1-1)
- Diffusers supports the `mps` device (see the Diffusers MPS guide). [verified that the doc exists] — [diffusers MPS docs](https://huggingface.co/docs/diffusers/optimization/mps)

### Inferences
- Marigold is diffusion-based (several denoising steps), so it is slower than MoGe on a Mac but often gives clean normals on synthetic or "clean" imagery. Use it as a second opinion.

### Gaps
- No source compared normal accuracy on stylized or AI images.
- Marigold v1-1 licence and MPS speed were not verified this session.

---

## Q4. How do you convert the outputs into a three.js PerspectiveCamera and a procedural layout?

### Takeaway
three.js `PerspectiveCamera.fov` is the **vertical** FOV in degrees. Convert from the focal length in pixels with `vfov = 2·atan(H / (2·fy))`. Convert OpenCV camera coordinates to three.js by flipping y and z. Pitch and roll come from the gravity vector. Then fit planes and project mask centroids from the point map to get numbers for the procedural code.

### Cited Findings
- `PerspectiveCamera(fov, aspect, near, far)`: `fov` is the vertical field of view in degrees. [prior knowledge, standard API] — [three.js PerspectiveCamera docs](https://threejs.org/docs/#api/en/cameras/PerspectiveCamera)
- Depth Pro and transformers return a **horizontal** FOV, so convert it to vertical: `vfov = 2·atan(tan(hfov/2) · H/W)`. [HFOV fact verified] — [transformers DepthPro docs](https://huggingface.co/docs/transformers/model_doc/depth_pro)
- MoGe intrinsics are **normalized**: fx and fy are divided by image width and height respectively, so `vfov = 2·atan(0.5 / fy_norm)`. Its point map uses OpenCV axes (x right, y down, z forward). [axes verified; the normalization detail is from MoGe's code and not re-read this session] — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)
- DA3 extrinsics are OpenCV world-to-camera [3×4]. [verified] — [DA3 README](https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md)
- GeoCalib fixes the principal point at the image centre, which matches three.js's default symmetric frustum (no `setViewOffset` needed). [verified] — [GeoCalib README](https://raw.githubusercontent.com/cvg/GeoCalib/main/README.md)

### Inferences (recipe, derived from the cited conventions)
1. **FOV:** `camera.fov = THREE.MathUtils.radToDeg(2*Math.atan(H/(2*fy_px)))`; `camera.aspect = W/H` (the canvas must have the image's aspect ratio).
2. **Axes:** OpenCV to three.js camera space: `(x, y, z)_three = (x, -y, -z)_cv`. Apply this to every point and normal.
3. **Pitch/roll from gravity:** take gravity `g` in camera coordinates and convert it to three.js axes. Define world up as `-g`. Build the world frame so up is +Y, then place the camera at its height `h`. The point-map distance from the camera to the fitted ground plane gives `h` directly in model units.
4. **Ground or island-top plane:** select points inside the island-top segmentation mask (from SAM or similar, or hand-drawn) whose normals are near world-up, fit a plane with RANSAC, then rotate the world so that plane is y=0. Its normal also gives an independent estimate of camera pitch and roll to compare with GeoCalib.
5. **Object placement:** for each object mask, take the median of its 3D points to get the anchor position. The min-to-max world-Y span gives the height and the XZ convex hull gives the footprint. Feed these numbers into procedural constructors; do not use the points as geometry.
6. **Outlines/heightfield as data:** rasterize the top-plane points into an XZ grid of max heights, then fit simple curves or levels (terraces) from the grid. The heightfield is a measurement used to choose parameters, not a mesh to ship.
7. **Scale:** set one known dimension (for example island diameter equals N units) and scale everything by that ratio. Metric scale from the models is meaningless for a miniature diorama.
8. **Verification:** render the three.js scene with the solved camera and overlay the reference image at 50% opacity. Adjust FOV and pitch by hand until the horizon and plane edges line up.

### Gaps
- I found no primary-source tutorial that does "MoGe/GeoCalib to three.js PerspectiveCamera" end to end. The recipe above is derived from the conventions, not copied from a tested source.

---

## Q5. What are the known pitfalls?

### Takeaway
Stylized and AI-generated images are out of distribution for every model here. Depth is often affine-ambiguous, metric scale is meaningless for a miniature, and AI images can have perspective that is not physically consistent. So use the models for relative layout and camera initialisation, and set final values by overlay.

### Cited Findings
- Models trained on natural images "fail to predict the depth of comics images accurately" (comics-domain study, which released a 450-image benchmark). — [Estimating Image Depth in the Comics Domain, arXiv 2110.03575](https://arxiv.org/abs/2110.03575v2)
- RoboDepth evaluated 42 monocular depth models under corruptions, including style shifts (AdaIN cartoon, digital art, sketch, watercolor) on KITTI-S, and found robustness gaps. — [RoboDepth arXiv 2310.15171](https://arxiv.org/abs/2310.15171)
- **Affine-invariant versus metric:** `DA3MONO-LARGE` and Marigold depth are relative. `DA3METRIC-LARGE` needs focal length to scale its output (`focal*out/300`). Only the nested and metric models, MoGe-2, Depth Pro and UniDepth claim metric output. [verified for DA3 and MoGe] — [DA3 README](https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md)
- Disparity versus depth: DA3MONO predicts depth directly, whereas DA V2 relative models output inverse-depth-like disparity. Do not treat the latter as linear depth. [DA3 note verified; the DA V2 disparity point is prior knowledge] — [DA3 README](https://raw.githubusercontent.com/ByteDance-Seed/Depth-Anything-3/main/README.md)
- MPS caveats: tensors larger than 2^32 elements are unsupported, and `PYTORCH_ENABLE_MPS_FALLBACK=1` is needed for missing ops. — [transformers Apple Silicon docs](https://huggingface.co/docs/transformers/main/perf_train_special)

### Inferences
- **Near-orthographic renders:** a very narrow FOV makes depth and FOV estimates unstable (depth range compresses). Consider matching with a long-lens PerspectiveCamera (fov 15–30°, camera far away) instead of an OrthographicCamera. That keeps the procedural code identical and makes the overlay easy.
- **Inconsistent AI perspective:** different parts of the image may imply different horizons. Calibrate on the dominant structure (the island top plane), not the whole frame, for example by cropping or masking before GeoCalib, or by using plane-fit normals.
- **Scale ambiguity:** ignore absolute metres; normalize to one reference dimension.
- **Licensing:** the strongest single-image geometry checkpoints (MoGe weights per the current README, DA3 Large/Giant, UniDepth, VGGT-1B) are non-commercial. That is fine for a local measuring step, but flag it if outputs feed a commercial product.

### Gaps
- I found no benchmark of single-image FOV or depth estimation specifically on AI-generated (diffusion) images or isometric diorama art.

---

## Q6. Are there existing image-to-depth/point-map-to-scene pipelines usable in the browser?

### Takeaway
**Out of scope per the user's constraint** (no image-to-3D or splats). What stays relevant is browser **depth inference** as a live measuring aid (transformers.js plus DA V2 Small). Reconstruction pipelines are listed only so they can be explicitly excluded.

### Cited Findings
- Browser depth for measurement: transformers.js `depth-estimation` pipeline with `onnx-community/depth-anything-v2-small` on WebGPU, falling back to WASM. — [onnx-community/depth-anything-v2-small](https://huggingface.co/onnx-community/depth-anything-v2-small); [Xenova WebGPU demo](https://huggingface.co/spaces/Xenova/webgpu-realtime-depth-estimation/blob/main/index.html)
- A DA3-Small ONNX export exists (community). — [en970/depth-anything-v3-small-onnx](https://huggingface.co/en970/depth-anything-v3-small-onnx)
- **Excluded (3D generation):** Apple **SHARP** (arXiv 2512.10685, Dec 2025) predicts a metric 3DGS `.ply` from one image in under a second, runs on CPU, CUDA and MPS (`sharp predict -i in -o out`), and is licensed apple-amlr. It is listed only for completeness; do not use it under this scope. — [apple/ml-sharp](https://github.com/apple/ml-sharp); [arXiv 2512.10685](https://arxiv.org/pdf/2512.10685v2)
- **Excluded:** the MoGe and DA3 `--glb`/`--ply` mesh and point-cloud exports. PLY point clouds can still be viewed offline (for example in a debug three.js `Points` view) to check measurements, but they should not ship as geometry. — [MoGe README](https://raw.githubusercontent.com/microsoft/MoGe/main/README.md)

### Inferences
- A practical in-scope tool: a small local Python script (GeoCalib plus MoGe-2 or DA3-BASE on MPS or CPU) that writes a JSON file of `{vfov, pitch, roll, camHeight, planeY, objects:[{name, center, height, footprint}]}` for the procedural three.js code to read.

### Gaps
- I did not search for a browser-side single-image calibrator (a GeoCalib ONNX or WebGPU port). I found none incidentally.
