import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { BOTTOM } from './layout.js';
import { VIEW_DIR, TARGET, FRUSTUM_H, REF_W, REF_H } from './calib.js';
import { buildGround, makeMaterial } from './terrain.js';
import { buildFlora } from './flora.js';
import { buildLedges } from './ledges.js';
import { buildWater, waterUniforms } from './water.js';
let water = null;

// the composer renders into its own 4x MSAA target, so the canvas needs no antialiasing or depth/stencil of its own
const renderer = new THREE.WebGLRenderer({ antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
const MAX_DPR = Math.min(window.devicePixelRatio, 2);
renderer.setPixelRatio(MAX_DPR);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;   // PCF honours shadow.radius: softer, longer floor shadow
renderer.shadowMap.autoUpdate = false;          // sun and terrain never move: the shadow map is drawn once, after the build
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

// warm sun from the upper left, bright sky fill
const sun = new THREE.DirectionalLight(new THREE.Color().setRGB(1.0, 0.93, 0.82, THREE.SRGBColorSpace), 3.9);
sun.position.copy(waterUniforms.uSun.value).multiplyScalar(50);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
Object.assign(sun.shadow.camera, { left: -24, right: 24, top: 24, bottom: -24, near: 1, far: 140 });
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.0003;
sun.shadow.normalBias = 0.025;
sun.shadow.radius = 4;
sun.shadow.blurSamples = 16;
scene.add(sun);
scene.add(new THREE.HemisphereLight(
  new THREE.Color().setRGB(0.86, 0.92, 1.0, THREE.SRGBColorSpace),
  new THREE.Color().setRGB(1.0, 0.66, 0.45, THREE.SRGBColorSpace), 1.2));

const floor = new THREE.Mesh(new THREE.PlaneGeometry(300, 300), new THREE.ShadowMaterial({ color: 0x6b4a2c, opacity: 0.28 }));
floor.rotation.x = -Math.PI / 2;
floor.position.y = BOTTOM - 0.01;
floor.receiveShadow = true;
scene.add(floor);

// finish: a light bloom on the brightest highlights, then a warm grade with gentle contrast and a soft vignette
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType }));
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.22, 0.6, 0.9);
composer.addPass(bloom);
composer.addPass(new OutputPass());
composer.addPass(new ShaderPass({
  uniforms: { tDiffuse: { value: null } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `
    uniform sampler2D tDiffuse; varying vec2 vUv;
    void main(){
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      c = (c - 0.5) * 1.07 + 0.5;                               // contrast
      float l = dot(c, vec3(0.299, 0.587, 0.114));
      c = mix(vec3(l), c, 0.96);                                // saturation
      c *= vec3(1.0, 0.98, 0.95);                               // warm
      c += vec3(0.012, 0.008, 0.0) * (1.0 - l);                 // lifted warm shadows
      float v = smoothstep(1.25, 0.35, length((vUv - 0.5) * vec2(1.25, 1.0)));
      c *= mix(0.9, 1.0, v);                                    // vignette
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }`,
}));
function resize() {
  renderer.setSize(innerWidth, innerHeight);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(innerWidth, innerHeight);
  fitFrustum();
}
resize();
addEventListener('resize', resize);

const status = document.getElementById('status');
requestAnimationFrame(() => setTimeout(() => {
  const t0 = performance.now();
  scene.add(buildGround());
  const boulderMat = makeMaterial('boulder');
  scene.add(buildFlora(boulderMat));
  scene.add(buildLedges(boulderMat));
  water = buildWater();
  scene.add(water);
  // nothing but the water moves: freeze every matrix once instead of recomputing it each frame
  scene.traverse((o) => { if (o !== camera) { o.updateMatrix(); o.matrixAutoUpdate = false; } });
  scene.updateMatrixWorld(true);
  renderer.shadowMap.needsUpdate = true;
  console.log(`[diorama] built in ${(performance.now() - t0).toFixed(0)} ms`);
  // compile every shader before the first frame so the reveal does not hitch
  renderer.compileAsync(scene, camera).then(() => {
    console.log(`[diorama] shaders ready at ${(performance.now() - t0).toFixed(0)} ms`);
    status.remove();
    window.__ready = true;
  });
}, 30));

// adaptive resolution: drop the pixel ratio while frames run slow, raise it back when there is headroom
const perf = { acc: 0, n: 0, last: performance.now(), flips: 0, dir: 0 };
function adaptResolution() {
  const now = performance.now();
  perf.acc += now - perf.last; perf.last = now; perf.n++;
  if (perf.acc < 1000) return;
  const avg = perf.acc / perf.n; perf.acc = 0; perf.n = 0;
  if (perf.flips >= 4 || !window.__ready || window.__fixedDpr) return;   // settled, or still building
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

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  waterUniforms.uTime.value = clock.getElapsedTime();
  controls.update();
  if (water) water.userData.spray.userData.scaleUniform.value = renderer.getPixelRatio() * camera.zoom * (innerHeight / REF_H);
  composer.render();
  adaptResolution();
});

// a lost GPU context (driver reset, too many tabs) restores instead of leaving a dead canvas
renderer.domElement.addEventListener('webglcontextlost', (e) => { e.preventDefault(); renderer.setAnimationLoop(null); });
renderer.domElement.addEventListener('webglcontextrestored', () => location.reload());

window.__camera = camera; window.__THREE = THREE; window.__sun = sun; window.__renderer = renderer; window.__composer = composer; window.__scene = scene;
window.__reset = () => { camera.position.copy(target).addScaledVector(new THREE.Vector3(...VIEW_DIR), 120); camera.zoom = 1; camera.updateProjectionMatrix(); controls.target.copy(target); controls.update(); };
window.__orbit = (azDeg, elDeg, zoom = 1) => {
  const az = THREE.MathUtils.degToRad(azDeg), el = THREE.MathUtils.degToRad(elDeg);
  camera.position.set(target.x + Math.sin(az) * Math.cos(el) * 120, target.y + Math.sin(el) * 120, target.z + Math.cos(az) * Math.cos(el) * 120);
  camera.zoom = zoom; camera.updateProjectionMatrix(); controls.update();
};
