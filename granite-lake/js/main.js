import * as THREE from 'three/webgpu';
import { pass, renderOutput, Fn, vec3, vec4, float, dot, mix, clamp } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { S as PXU, VIEWS, px2w } from './calib.js';
import { buildGround } from './terrain.js';
import { buildFlora } from './flora.js';
import { buildWater, waterUniforms } from './water.js';
import { SUN_DIR } from './tsl.js';

const params = new URLSearchParams(location.search);
const renderer = new THREE.WebGPURenderer({ antialias: true, forceWebGL: params.has('webgl') });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const BG = new THREE.Color().setRGB(0.95, 0.96, 0.97, THREE.SRGBColorSpace);
scene.background = BG;

// ---------------------------------------------------------------- cameras
const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 500);
const persp = new THREE.PerspectiveCamera(26, innerWidth / innerHeight, 1, 600);
let camera = ortho;
const rad = THREE.MathUtils.degToRad;
const dirOf = (az, el) => new THREE.Vector3(Math.sin(rad(az)) * Math.cos(rad(el)), Math.sin(rad(el)), Math.cos(rad(az)) * Math.cos(rad(el)));
function fitOrtho(pxPerUnit = PXU) {
  // one world unit = pxPerUnit CSS px, so a canvas the size of a reference panel matches it pixel for pixel
  const hw = innerWidth / pxPerUnit / 2, hh = innerHeight / pxPerUnit / 2;
  Object.assign(ortho, { left: -hw, right: hw, top: hh, bottom: -hh });
  ortho.updateProjectionMatrix();
}
const controls = new OrbitControls(ortho, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;
controls.minZoom = 0.5; controls.maxZoom = 8;

// place a camera as one of the reference views (calib.js VIEWS)
function setView(name) {
  const v = VIEWS[name];
  if (v.ortho) {
    camera = ortho;
    controls.object = ortho; controls.enabled = true;
    fitOrtho();
    const d = dirOf(v.az, v.el), right = new THREE.Vector3(Math.cos(rad(v.az)), 0, -Math.sin(rad(v.az)));
    const up = new THREE.Vector3().crossVectors(d, right);
    const T = new THREE.Vector3();
    if (v.center) {                                          // the panel centre's world point on the floor
      const [x, z] = px2w(v.center[0], v.center[1], 0); T.set(x, 0, z);
    } else {                                                  // world origin at a given panel pixel
      T.addScaledVector(right, (innerWidth / 2 - v.origin[0]) / PXU).addScaledVector(up, (v.origin[1] - innerHeight / 2) / PXU);
    }
    ortho.zoom = 1;
    ortho.position.copy(T).addScaledVector(d, 150);
    ortho.up.set(0, 1, 0);
    ortho.lookAt(T);
    ortho.updateProjectionMatrix();
    controls.target.copy(T);
  } else {
    camera = persp;
    controls.object = persp; controls.enabled = true;
    persp.fov = v.fov; persp.aspect = innerWidth / innerHeight; persp.updateProjectionMatrix();
    const T = new THREE.Vector3(...v.target);
    persp.position.copy(T).addScaledVector(dirOf(v.az, v.el), v.dist);
    persp.lookAt(T);
    controls.target.copy(T);
  }
  controls.update();
  currentView = name;
}
let currentView = 'top';

// ---------------------------------------------------------------- light
// a neutral-warm sun with soft shadows, a pale blue sky, and the white floor bouncing light back up into the rock
const sun = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.97, 0.92, THREE.SRGBColorSpace), 3.8);
sun.position.copy(SUN_DIR).multiplyScalar(60);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
Object.assign(sun.shadow.camera, { left: -26, right: 26, top: 26, bottom: -26, near: 1, far: 160 });
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
sun.shadow.radius = 5;
sun.shadow.autoUpdate = false;
scene.add(sun, sun.target);
function skyRadiance(d, out) {
  const c = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
  if (d.y >= 0) out.copy(c(0.92, 0.94, 0.96)).lerp(c(0.60, 0.74, 0.93), Math.pow(d.y, 0.6));
  else out.copy(c(0.90, 0.91, 0.92)).multiplyScalar(0.85);              // the white floor
  return out;
}
const sh = new THREE.SphericalHarmonics3();
{
  const basis = new Array(9).fill(0), d = new THREE.Vector3(), c = new THREE.Color(), N = 2048;
  for (let i = 0; i < N; i++) {
    const y = 1 - (2 * i + 1) / N, r = Math.sqrt(1 - y * y), phi = i * Math.PI * (3 - Math.sqrt(5));
    d.set(Math.cos(phi) * r, y, Math.sin(phi) * r);
    THREE.SphericalHarmonics3.getBasisAt(d, basis);
    skyRadiance(d, c);
    for (let k = 0; k < 9; k++) sh.coefficients[k].add(new THREE.Vector3(c.r, c.g, c.b).multiplyScalar(basis[k] * 4 * Math.PI / N));
  }
}
scene.add(new THREE.LightProbe(sh, 0.42));

// ---------------------------------------------------------------- finish: Khronos PBR Neutral tone mapping keeps
// the floor white and the turquoise true, then a touch of contrast and saturation
function makePipeline(cam) {
  const p = new THREE.RenderPipeline(renderer);
  const scenePass = pass(scene, cam);
  const col = scenePass.getTextureNode('output');
  p.outputColorTransform = false;
  p.outputNode = Fn(() => {
    let c = renderOutput(col, THREE.NeutralToneMapping, THREE.SRGBColorSpace).rgb;
    c = c.sub(0.5).mul(1.04).add(0.5);
    const l = dot(c, vec3(0.299, 0.587, 0.114));
    c = mix(vec3(l), c, 1.08);
    return vec4(clamp(c, 0, 1), 1);
  })();
  return p;
}
renderer.toneMappingExposure = 1.0;
const pipes = new Map();
const pipeFor = (cam) => { if (!pipes.has(cam)) pipes.set(cam, makePipeline(cam)); return pipes.get(cam); };

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  persp.aspect = innerWidth / innerHeight; persp.updateProjectionMatrix();
  setView(currentView);
}
addEventListener('resize', resize);
setView(params.get('view') || 'top');

const status = document.getElementById('status');
requestAnimationFrame(() => setTimeout(async () => {
  const t0 = performance.now();
  await renderer.init();
  console.log(`[time] renderer init ${(performance.now() - t0).toFixed(0)} ms`);
  scene.add(await buildGround());
  const tfl = performance.now();
  scene.add(buildFlora());
  console.log(`[time] flora ${(performance.now() - tfl).toFixed(0)} ms`);
  const water = buildWater();
  scene.add(water);
  scene.traverse((o) => { if (o !== ortho && o !== persp) { o.updateMatrix(); o.matrixAutoUpdate = false; } });
  scene.updateMatrixWorld(true);
  sun.shadow.needsUpdate = true;
  console.log(`[granite] built in ${(performance.now() - t0).toFixed(0)} ms (${renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2'})`);
  status.remove();
  window.__ready = true;
}, 30));

const timer = new THREE.Timer();
timer.connect(document);
renderer.setAnimationLoop((ts) => {
  timer.update(ts);
  waterUniforms.uTime.value = timer.getElapsed();
  controls.update();
  pipeFor(camera).render();
});
renderer.onDeviceLost = () => location.reload();

// UI: the four reference views
document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

// debug hooks
Object.assign(window, { __renderer: renderer, __scene: scene, __sun: sun, __THREE: THREE, __view: setView, __camera: () => camera });
window.__orbit = (az, el, zoom = 1, target = [0, 1, -2]) => {
  camera = ortho; controls.object = ortho; fitOrtho();
  const T = new THREE.Vector3(...target);
  ortho.position.copy(T).addScaledVector(dirOf(az, el), 150);
  ortho.zoom = zoom; ortho.lookAt(T); ortho.updateProjectionMatrix();
  controls.target.copy(T); controls.update();
};
