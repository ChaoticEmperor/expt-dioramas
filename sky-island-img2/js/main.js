// Viewer for the img2threejs-generated factory. Geometry, materials and look-dev lights all come
// from js/createObjectModel.js (generated from object-sculpt-spec.json); this file only sets up the
// renderer, the reference camera from the round-2 trace, and debug hooks for headless captures.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  createFloatingSkyIslandDioramaModel,
  createFloatingSkyIslandDioramaLookDevLights,
  createFloatingSkyIslandDioramaEnvironment,
  configureFloatingSkyIslandDioramaRenderer,
} from './createObjectModel.js';

const params = new URLSearchParams(location.search);
if (params.has('capture')) document.body.classList.add('capture');

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
configureFloatingSkyIslandDioramaRenderer(renderer);
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// ?bg=white matches reference/reference-isolated.png for the skill's Tier 1 diagnostics
scene.background = new THREE.Color(params.get('bg') === 'white' ? 0xffffff : 0x6aad9d); // reference sky centre (traced skyCentre)
scene.environment = createFloatingSkyIslandDioramaEnvironment(renderer);
const t0 = performance.now();
const model = createFloatingSkyIslandDioramaModel({ castShadow: true, receiveShadow: true });
const buildMs = Math.round(performance.now() - t0);
scene.add(model);
scene.add(createFloatingSkyIslandDioramaLookDevLights(params.get('light') || 'reference'));

// Reference camera: fixed plausible camera from the round-2 trace (spec.referenceCamera).
const CAM = { fov: 22, az: -36, el: 28, dist: 69, target: [0, 0, 0] };
const camera = new THREE.PerspectiveCamera(CAM.fov, innerWidth / innerHeight, 0.5, 600);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

function look(az = CAM.az, el = CAM.el, dist = CAM.dist, target = CAM.target) {
  const a = THREE.MathUtils.degToRad(az), e = THREE.MathUtils.degToRad(el);
  controls.target.set(...target);
  camera.position.set(target[0] + dist * Math.cos(e) * Math.sin(a), target[1] + dist * Math.sin(e),
    target[2] + dist * Math.cos(e) * Math.cos(a));
  camera.lookAt(controls.target);
  controls.update();
}
look();
document.getElementById('reset').onclick = () => { controls.autoRotate = false; look(); };
document.getElementById('spin').onclick = () => { controls.autoRotate = !controls.autoRotate; };

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });

Object.assign(window, { __look: look, __reset: () => look(), __renderer: renderer, __scene: scene, __model: model,
  __buildMs: buildMs, __ready: true });
