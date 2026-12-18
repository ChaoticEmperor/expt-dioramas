import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { vec2, fog, positionWorld, color, smoothstep, pass, mrt, normalView, packNormalToRGB, unpackRGBToNormal, sample, screenUV, builtinAOContext, renderOutput, Fn, vec3, vec4, dot, mix, clamp } from 'three/tsl';
import { ssao } from 'three/addons/tsl/display/SSAONode.js';
import { ao as gtao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { skyBackground } from './mats.js';
import { CAMERA, CX, CZ } from './layout.js';
import * as LAYOUT from './layout.js';
import { cliffPoint } from './island.js';
import { buildIsland } from './island.js';
import { buildHouses } from './houses.js';
import { buildFlora } from './flora.js';
import { buildProps, updatePetals } from './props.js';
import { SCULPT, buildSculpted } from './sculpted.js';

const params = new URLSearchParams(location.search);
const renderer = new THREE.WebGPURenderer({ antialias: true, forceWebGL: params.has('webgl') });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = !params.has("noshadow");
renderer.shadowMap.type = THREE.PCFShadowMap;   // r186+: PCFSoftShadowMap is deprecated; softness comes from shadow.radius
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.backgroundNode = skyBackground();
// round 4 (from trial B, gokberknur threejs-visual-quality): teal height haze, thicker low
const FOG = params.has('nofog') ? 0 : +(params.get('fog') || 0.5);
if (FOG > 0) scene.fogNode = fog(color(new THREE.Color().setRGB(0.36, 0.62, 0.62, THREE.SRGBColorSpace)), smoothstep(-3.0, -(+(params.get('fogh') || 22)), positionWorld.y).mul(FOG));

// ---------------------------------------------------------------- camera: the reference's three-quarter view
const camera = new THREE.PerspectiveCamera(CAMERA.fov, innerWidth / innerHeight, 1, 600);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.minDistance = 12; controls.maxDistance = 120;
const rad = THREE.MathUtils.degToRad;
const dirOf = (az, el) => new THREE.Vector3(Math.sin(rad(az)) * Math.cos(rad(el)), Math.sin(rad(el)), Math.cos(rad(az)) * Math.cos(rad(el)));
// the camera the reference was traced with (tools/trace.py): the default view matches the reference by construction
export const DEFAULT = { az: CAMERA.az, el: CAMERA.el, dist: CAMERA.dist, target: CAMERA.target };
function look(az, el, dist, target) {
  const T = new THREE.Vector3(...target);
  camera.position.copy(T).addScaledVector(dirOf(az, el), dist);
  camera.lookAt(T);
  controls.target.copy(T);
  controls.update();
}
const reset = () => look(DEFAULT.az, DEFAULT.el, DEFAULT.dist, DEFAULT.target);
reset();

// ---------------------------------------------------------------- light: a warm sun from the upper left, a teal
// sky fill and a warm bounce from below
const P0 = new URLSearchParams(location.search);
// trial (threejs-lighting skill, DirectionalLight / Common Setups "key light"): the reference's key comes from the
// camera's right and lower (its left cliff face and left crystals sit in shade, the right cliff is lit), so the sun
// moved from az -53 / el 46 (front-left) to az 25 / el 35 (front-right) — score 2.99 -> 2.78
const SUN = dirOf(+(P0.get('sunaz') ?? 25), +(P0.get('sunel') ?? 35));
const sun = new THREE.DirectionalLight(new THREE.Color().setRGB(...(P0.get('sunc') || '1.0,0.98,0.94').split(',').map(Number), THREE.SRGBColorSpace), 3.6);
sun.target.position.set(CX, -4, CZ);
sun.position.copy(SUN).multiplyScalar(70).add(sun.target.position);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
Object.assign(sun.shadow.camera, { left: -28, right: 28, top: 28, bottom: -28, near: 10, far: 150 });
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.06;
sun.shadow.radius = 4;
sun.shadow.autoUpdate = false;
scene.add(sun, sun.target);
const hemi = new THREE.HemisphereLight(new THREE.Color().setRGB(0.78, 0.92, 0.90, THREE.SRGBColorSpace), new THREE.Color().setRGB(0.70, 0.60, 0.42, THREE.SRGBColorSpace), 1.6);
scene.add(hemi);
// trial knobs (threejs-lighting skill): shadow.intensity lightens shadows without extra fill; an IBL from a
// RoomEnvironment (PMREMGenerator.fromScene) adds soft studio fill to the Standard materials
const knob = (k, d) => (params.has(k) ? +params.get(k) : d);
sun.shadow.intensity = knob('shi', 1);
hemi.intensity = knob('hemi', 1.6);
sun.intensity = knob('sun', 3.6);

// ---------------------------------------------------------------- finish (after the official r187 AO example):
// a normal pre-pass feeds SSAO, which darkens only the ambient light through builtinAOContext (contact shadows under
// trees, in the cliff's folds, round the houses); then Neutral tone mapping and a light saturation/contrast grade
let pipeline = null;
if (!params.has('ids') && !params.has('noao')) {
  pipeline = new THREE.RenderPipeline(renderer);
  const prePass = pass(scene, camera);
  prePass.transparent = false;
  prePass.setMRT(mrt({ output: packNormalToRGB(normalView) }));
  prePass.getTexture('output').type = THREE.UnsignedByteType;
  const preNormal = sample((uv) => unpackRGBToNormal(prePass.getTextureNode().sample(uv)));
  const scenePass = pass(scene, camera);
  scenePass.options.samples = 4;
  // ?gtao: the docs' "ground truth" AO (GTAONode, r186 quadratic ray stepping) instead of the faster SSAO
  let aoPass;
  // trial (threejs-postprocessing skill, WebGPU "ao() ... tune radius and scale"): GTAO is now the default (?ssao for
  // the old SSAO) — 2.782 -> 2.772, firmer contact shading under trees and round the houses
  if (!params.has('ssao')) {
    aoPass = gtao(prePass.getTextureNode('depth'), preNormal, camera);
    aoPass.radius.value = +(params.get('gtao') || 0.9); aoPass.scale.value = 1.0; aoPass.thickness.value = 1.0;
  } else {
    aoPass = ssao(prePass.getTextureNode('depth'), preNormal, camera);
    Object.assign(aoPass, { resolutionScale: 1, blurEnabled: true });
    aoPass.radius.value = 0.9; aoPass.intensity.value = 2.0; aoPass.bias.value = 0.025; aoPass.blurSharpness.value = 2;
  }
  scenePass.contextNode = builtinAOContext(aoPass.getTextureNode().sample(screenUV).r);
  pipeline.outputColorTransform = false;
  // trial knobs (threejs-postprocessing skill, WebGPU and TSL): bloom() returns only the glow -> add it; dof()
  // returns the finished image -> replace
  let hdr = scenePass.getTextureNode('output');
  if (knob('dof', 0) > 0) hdr = dof(hdr, scenePass.getViewZNode(), knob('focus', 62), knob('flen', 18), knob('dof', 0));
  // kept: a faint bloom (strength 0.12, threshold 0.9) gives the clouds and crystals the reference's soft halo — 2.772 -> 2.770
  if (knob('bloom', 0.12) > 0) hdr = hdr.add(bloom(hdr, knob('bloom', 0.12), knob('brad', 0.5), knob('bth', 0.9)));
  pipeline.outputNode = Fn(() => {
    let c = renderOutput(hdr, THREE.NeutralToneMapping, THREE.SRGBColorSpace).rgb;
    c = c.sub(0.5).mul(1.05).add(0.5);
    c = mix(vec3(dot(c, vec3(0.299, 0.587, 0.114))), c, 1.12);
    // round 4 (from trial B): light vignette after tone mapping
    const VIG = params.has('novig') ? 0 : +(params.get('vig') || 0.3);
    if (VIG > 0) c = c.mul(smoothstep(1.25, 0.35, screenUV.sub(0.5).mul(vec2(1.6, 1.0)).length()).mul(VIG).add(1 - VIG));
    return vec4(clamp(c, 0, 1), 1);
  })();
}

addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
});

const status = document.getElementById('status');
requestAnimationFrame(() => setTimeout(async () => {
  const t0 = performance.now();
  await renderer.init();
  if (knob('env', 0) > 0) {   // PMREMGenerator.fromScene needs an initialised backend
    const pmrem = new THREE.PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    scene.environment = pmrem.fromScene(room, 0.04).texture;
    scene.environmentIntensity = knob('env', 0);
    room.dispose(); pmrem.dispose();
  }
  const lap = (name, f) => { const a = performance.now(); const r = f(); console.log(`[time] ${name} ${(performance.now() - a).toFixed(0)} ms`); return r; };
  scene.add(lap('island', buildIsland));
  scene.add(lap('houses', buildHouses));
  if (!SCULPT) scene.add(lap('flora', buildFlora));
  scene.add(lap('props', buildProps));
  if (SCULPT) {   // round 7: trace-to-shape objects replace the procedural trees, rocks, clouds and crystals
    scene.traverse((o) => { if (o.userData.sculptReplace) o.visible = false; });
    scene.add(await buildSculpted());
  }
  if (params.has('ids')) {
    // an ID pass for tools/grade.py: every mesh in a flat colour per material class, black sky, no tone mapping
    const ID = { grass: 0x00ff00, cliff: 0xff0000, light: 0xffffff, rock: 0x808080, foliage: 0x0000ff, path: 0xffff00, house: 0x00ffff };
    scene.backgroundNode = null; scene.background = new THREE.Color(0x000000);
    renderer.toneMapping = THREE.NoToneMapping;
    scene.traverse((o) => {
      if (!o.isMesh) return;
      if (o.userData.cls === 'petal') { o.visible = false; return; }
      const c = new THREE.Color(ID[o.userData.cls] ?? 0xff00ff);
      o.material = new THREE.MeshBasicNodeMaterial(); o.material.color = c; o.material.colorNode = null;
    });
  }
  scene.traverse((o) => { if (o !== camera && !o.isInstancedMesh) { o.updateMatrix(); o.matrixAutoUpdate = false; } });
  scene.updateMatrixWorld(true);
  sun.shadow.needsUpdate = true;
  console.log(`[sky-island] built in ${(performance.now() - t0).toFixed(0)} ms (${renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL 2'})`);
  status.remove();
  window.__ready = true;
}, 30));

// ---------------------------------------------------------------- loop
const timer = new THREE.Timer();
timer.connect(document);
let spin = false;
renderer.setAnimationLoop((ts) => {
  timer.update(ts);
  const t = params.has('capture') ? 4 : timer.getElapsed();
  updatePetals(t);
  if (spin) { controls.autoRotate = true; controls.autoRotateSpeed = 0.6; } else controls.autoRotate = false;
  controls.update();
  if (pipeline) pipeline.render(); else renderer.render(scene, camera);
});
renderer.onDeviceLost = () => location.reload();

document.getElementById('reset').addEventListener('click', reset);
document.getElementById('spin').addEventListener('click', (e) => { spin = !spin; e.target.textContent = spin ? 'Stop' : 'Turntable'; });

Object.assign(window, { __renderer: renderer, __scene: scene, __sun: sun, __camera: camera, __THREE: THREE });
window.__look = (az, el, dist, target = DEFAULT.target) => look(az, el, dist, target);
window.__reset = reset;
window.__layout = { ...LAYOUT, cliffPoint };
