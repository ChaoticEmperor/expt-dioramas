import * as THREE from 'three/webgpu';
import { pass, renderOutput, Fn, vec3, vec4, float, dot, mix, clamp, smoothstep, length, screenUV, vec2 } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { BOTTOM, usePreset, preset } from './layout.js';
import { generateCanyon } from './generator.js';
import { VIEW_DIR, TARGET, FRUSTUM_H, REF_W, REF_H } from './calib.js';
import { buildGround, makeMaterial } from './terrain.js';
import { buildFlora } from './flora.js';
import { buildLedges } from './ledges.js';
import { buildWater, waterUniforms, stepRipples, simUniforms, pointerOnWater } from './water.js';
import { SUN_DIR } from './tsl.js';
let water = null;

// layout: the traced reference by default, or a generated canyon with ?seed=N
const params = new URLSearchParams(location.search);
const seed = parseInt(params.get('seed'), 10);
if (Number.isFinite(seed)) usePreset(generateCanyon(seed));
document.getElementById('layout-name').textContent = preset().traced ? 'reference layout' : `canyon #${seed}`;
document.getElementById('to-reference').hidden = !!preset().traced;
document.getElementById('new-canyon').addEventListener('click', () => {
  const next = new URLSearchParams(params);
  next.set('seed', String(1 + Math.floor(Math.random() * 99999)));
  location.search = next.toString();
});

// WebGPU where the browser has it, WebGL 2 otherwise (the same node materials compile for both); ?webgl forces it
const MAX_DPR = Math.min(window.devicePixelRatio, 2);
const renderer = new THREE.WebGPURenderer({ antialias: true, powerPreference: 'high-performance', forceWebGL: params.has('webgl') });
renderer.setPixelRatio(MAX_DPR);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color().setRGB(0.925, 0.875, 0.79, THREE.SRGBColorSpace);

// orthographic camera matched to the reference image's projection (calib.js)
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
const target = new THREE.Vector3(...TARGET);
camera.position.copy(target).addScaledVector(new THREE.Vector3(...VIEW_DIR), 120);
camera.lookAt(target);
function fitFrustum() {
  const aspect = innerWidth / innerHeight;
  // keep the reference framing fully visible whatever the window shape
  const h = aspect >= REF_W / REF_H ? FRUSTUM_H : FRUSTUM_H * (REF_W / REF_H) / aspect;
  camera.top = h / 2; camera.bottom = -h / 2;
  camera.left = -h * aspect / 2; camera.right = h * aspect / 2;
  camera.updateProjectionMatrix();
}
fitFrustum();
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(target);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.48;
controls.minZoom = 0.6; controls.maxZoom = 6;
controls.update();

// Outdoor light rig after Quilez ("Outdoors lighting"): a warm key sun with shadows, a blue sky fill,
// and a red-orange bounce from the opposite side: light reflected off the sunlit sandstone.
const sun = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.93, 0.82, THREE.SRGBColorSpace), 3.9);
sun.position.copy(SUN_DIR).multiplyScalar(50);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
Object.assign(sun.shadow.camera, { left: -24, right: 24, top: 24, bottom: -24, near: 1, far: 140 });
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.0003;
sun.shadow.normalBias = 0.025;
sun.shadow.radius = 4;
sun.shadow.autoUpdate = false;        // sun and terrain never move: the shadow map is drawn once, after the build
scene.add(sun);
// Sky light as spherical harmonics projected from an analytic sky (no texture): blue overhead, a warm pale
// horizon, and below the horizon the red-orange light the sunlit sandstone and sand throw back. Every surface
// is filled by the part of this sky it faces, so shadowed faces keep their warmth instead of going black.
function skyRadiance(d, out) {
  const lin = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
  if (d.y >= 0) out.copy(lin(0.93, 0.88, 0.80)).lerp(lin(0.55, 0.72, 0.95), Math.pow(d.y, 0.55)).multiplyScalar(1.0);
  else out.copy(lin(0.93, 0.66, 0.48)).lerp(lin(0.86, 0.48, 0.30), Math.min(1, -d.y * 2)).multiplyScalar(0.9);
  return out;
}
const sh = new THREE.SphericalHarmonics3();
{
  const basis = new Array(9).fill(0), d = new THREE.Vector3(), c = new THREE.Color(), N = 2048;
  for (let i = 0; i < N; i++) {                       // Fibonacci sphere: even directions, equal solid angle
    const y = 1 - (2 * i + 1) / N, r = Math.sqrt(1 - y * y), phi = i * Math.PI * (3 - Math.sqrt(5));
    d.set(Math.cos(phi) * r, y, Math.sin(phi) * r);
    THREE.SphericalHarmonics3.getBasisAt(d, basis);
    skyRadiance(d, c);
    for (let k = 0; k < 9; k++) sh.coefficients[k].add(new THREE.Vector3(c.r, c.g, c.b).multiplyScalar(basis[k] * 4 * Math.PI / N));
  }
}
scene.add(new THREE.LightProbe(sh, 0.42));      // a probe already carries the factor pi a hemisphere light does not
const bounce = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.55, 0.35, THREE.SRGBColorSpace), 0.3);
bounce.position.set(-SUN_DIR.x, 0.25, -SUN_DIR.z).multiplyScalar(50);
scene.add(bounce);

// The shadow map follows the view: it covers only what is on screen, so zooming in sharpens the shadows instead
// of magnifying a map spread over the whole slab. Redrawn once each time the view settles.
function fitShadow() {
  const r = Math.min(17, Math.max(camera.top, camera.right) / camera.zoom * 1.25 + 1.5);
  const c = controls.target;
  sun.position.copy(c).addScaledVector(SUN_DIR, 60);
  sun.target.position.copy(c);
  sun.updateMatrix(); sun.updateMatrixWorld(true);
  sun.target.updateMatrix(); sun.target.updateMatrixWorld(true);
  Object.assign(sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: 150 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.normalBias = 0.012 + 0.0015 * r;          // the bias scales with the texel size
  sun.shadow.needsUpdate = true;
}
let shadowTimer = 0;
controls.addEventListener('change', () => { clearTimeout(shadowTimer); shadowTimer = setTimeout(() => { if (window.__ready) fitShadow(); }, 120); });

const floor = new THREE.Mesh(new THREE.PlaneGeometry(300, 300), new THREE.ShadowNodeMaterial({ color: 0x6b4a2c, opacity: 0.28 }));
floor.rotation.x = -Math.PI / 2;
floor.position.y = BOTTOM - 0.01;
floor.receiveShadow = true;
scene.add(floor);

// finish, as one TSL pipeline: scene (4x MSAA) + a light bloom on the brightest highlights, ACES and sRGB,
// then a warm grade with gentle contrast and a soft vignette
const pipeline = new THREE.RenderPipeline(renderer);
const scenePass = pass(scene, camera);
const sceneColor = scenePass.getTextureNode('output');
const lit = sceneColor.add(bloom(sceneColor, 0.22, 0.6, 0.9));
pipeline.outputColorTransform = false;
pipeline.outputNode = Fn(() => {
  let c = renderOutput(lit, THREE.ACESFilmicToneMapping, THREE.SRGBColorSpace).rgb;
  c = c.sub(0.5).mul(1.07).add(0.5);                                         // contrast
  const l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, 0.96);                                                 // saturation
  c = c.mul(vec3(1.0, 0.98, 0.95));                                          // warm
  c = c.add(vec3(0.012, 0.008, 0.0).mul(float(1).sub(l)));                   // lifted warm shadows
  const v = smoothstep(1.25, 0.35, length(screenUV.sub(0.5).mul(vec2(1.25, 1.0))));
  c = c.mul(mix(0.9, 1.0, v));                                               // vignette
  return vec4(clamp(c, 0, 1), 1);
})();

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  fitFrustum();
}
resize();
addEventListener('resize', resize);

const status = document.getElementById('status');
requestAnimationFrame(() => setTimeout(async () => {
  const t0 = performance.now();
  await renderer.init();
  scene.add(await buildGround());
  const boulderMat = makeMaterial('boulder');
  scene.add(buildFlora(boulderMat));
  scene.add(buildLedges(boulderMat));
  water = buildWater({ ripples: renderer.backend.isWebGPUBackend });
  scene.add(water);
  // nothing but the water moves: freeze every matrix once instead of recomputing it each frame
  scene.traverse((o) => { if (o !== camera) { o.updateMatrix(); o.matrixAutoUpdate = false; } });
  scene.updateMatrixWorld(true);
  fitShadow();
  console.log(`[diorama] built in ${(performance.now() - t0).toFixed(0)} ms (${renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2'})`);
  // compile every shader before the first frame so the reveal does not hitch
  // (the water reads the scene colour behind it, which only exists inside the scene pass: it compiles on its first frame)
  water.visible = false;
  await renderer.compileAsync(scene, camera);
  water.visible = true;
  console.log(`[diorama] shaders ready at ${(performance.now() - t0).toFixed(0)} ms`);
  status.remove();
  window.__ready = true;
}, 30));

// adaptive resolution: drop the pixel ratio while frames run slow, raise it back when there is headroom
// (opt in with ?adaptive: by default the picture stays at full resolution at every zoom)
const ADAPTIVE = params.has('adaptive');
const perf = { acc: 0, n: 0, last: performance.now(), flips: 0, dir: 0 };
function adaptResolution() {
  const now = performance.now();
  perf.acc += now - perf.last; perf.last = now; perf.n++;
  if (perf.acc < 1000) return;
  const avg = perf.acc / perf.n; perf.acc = 0; perf.n = 0;
  if (!ADAPTIVE || perf.flips >= 4 || !window.__ready || window.__fixedDpr) return;   // off by default: best quality
  const dpr = renderer.getPixelRatio();
  let next = dpr;
  if (avg > 24 && dpr > 1) next = Math.max(1, dpr - 0.25);
  else if (avg < 17.5 && dpr < MAX_DPR) next = Math.min(MAX_DPR, dpr + 0.25);
  if (next === dpr) return;
  const dir = Math.sign(next - dpr);
  if (perf.dir && dir !== perf.dir) perf.flips++;
  perf.dir = dir;
  renderer.setPixelRatio(next);
  resize();
}

// the pointer stirs the water: hovering over the river drags a dip through it, strength set by the pointer's speed
// (a drag orbits the camera instead)
const stir = { x: 0, z: 0, has: false, amp: 0 };
renderer.domElement.addEventListener('pointermove', (ev) => {
  if (ev.buttons !== 0 || !window.__ready) { stir.has = false; return; }
  const hit = pointerOnWater(ev, camera, renderer.domElement);
  if (!hit) { stir.has = false; return; }
  const moved = stir.has ? Math.hypot(hit.x - stir.x, hit.z - stir.z) : 0;
  stir.amp = Math.min(0.035, stir.amp + moved * 0.12);
  stir.x = hit.x; stir.z = hit.z; stir.has = true;
  simUniforms.mouse.value.set(hit.x, hit.z);
});
renderer.domElement.addEventListener('pointerleave', () => { stir.has = false; });
window.__stir = (x, z, amp = 0.02) => { simUniforms.mouse.value.set(x, z); stir.amp = amp; };   // debug / tests

const timer = new THREE.Timer();
timer.connect(document);
renderer.setAnimationLoop((ts) => {
  timer.update(ts);
  waterUniforms.uTime.value = timer.getElapsed();
  simUniforms.mouseAmp.value = stir.amp;
  stir.amp *= 0.6;
  if (window.__ready) stepRipples(renderer);
  controls.update();
  pipeline.render();
  adaptResolution();
});

// a lost GPU device (driver reset, too many tabs) reloads instead of leaving a dead canvas
renderer.onDeviceLost = () => location.reload();

window.__camera = camera; window.__THREE = THREE; window.__sun = sun; window.__renderer = renderer; window.__pipeline = pipeline; window.__scene = scene;
window.__reset = () => { camera.position.copy(target).addScaledVector(new THREE.Vector3(...VIEW_DIR), 120); camera.zoom = 1; camera.updateProjectionMatrix(); controls.target.copy(target); controls.update(); };
window.__orbit = (azDeg, elDeg, zoom = 1) => {
  const az = THREE.MathUtils.degToRad(azDeg), el = THREE.MathUtils.degToRad(elDeg);
  camera.position.set(target.x + Math.sin(az) * Math.cos(el) * 120, target.y + Math.sin(el) * 120, target.z + Math.cos(az) * Math.cos(el) * 120);
  camera.zoom = zoom; camera.updateProjectionMatrix(); controls.update();
};
// debug: look at a world point from azimuth/elevation (degrees) at a zoom
window.__look = (x, y, z, zoom = 1, azDeg = 45, elDeg = 30.5) => {
  const az = THREE.MathUtils.degToRad(azDeg), el = THREE.MathUtils.degToRad(elDeg);
  controls.target.set(x, y, z);
  camera.position.set(x + Math.sin(az) * Math.cos(el) * 120, y + Math.sin(el) * 120, z + Math.cos(az) * Math.cos(el) * 120);
  camera.zoom = zoom; camera.updateProjectionMatrix(); controls.update();
};
