// Object review viewer for the generated cottage factory: scene camera direction (az -36, el 28, fov 22),
// framed on the object. ?bg=teal for a scene-coloured background. __look(az, el, margin) for orbit views.
import * as THREE from 'three';
import { createSkyIslandCottageModel, createSkyIslandCottageLookDevLights, createSkyIslandCottageEnvironment,
  configureSkyIslandCottageRenderer, frameSkyIslandCottageCamera } from './createObjectModel.js';
const params = new URLSearchParams(location.search);
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1); renderer.setSize(innerWidth, innerHeight); renderer.shadowMap.enabled = true;
configureSkyIslandCottageRenderer(renderer);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(params.get('bg') === 'teal' ? 0x6aad9d : 0xffffff);
scene.environment = createSkyIslandCottageEnvironment(renderer);
const model = createSkyIslandCottageModel({ castShadow: true, receiveShadow: true });
scene.add(model);
scene.add(createSkyIslandCottageLookDevLights(params.get('light') || 'reference'));
const camera = new THREE.PerspectiveCamera(22, innerWidth / innerHeight, 0.1, 500);
function look(az = -36, el = 28, margin = 1.02) { frameSkyIslandCottageCamera(camera, model, { azimuthDeg: az, elevationDeg: el, margin }); }
// ?scene: the island's scene camera at full reference size; the review crop is (1530,470)-(1940,840).
const SCENE = params.has('scene');
const place = { x: 4.951, z: 4.735, yaw: 0, s: 1 };   // traced cottage mark (scene world), extra yaw, scale
function applyPlace() { model.position.set(place.x, 0, place.z); model.rotation.y = place.yaw; model.scale.setScalar(place.s); }
function sceneCam() {
  const a = THREE.MathUtils.degToRad(-36), e = THREE.MathUtils.degToRad(28), d = 69;
  camera.fov = 22; camera.aspect = innerWidth / innerHeight; camera.near = 1; camera.far = 300;
  camera.position.set(d * Math.cos(e) * Math.sin(a), d * Math.sin(e), d * Math.cos(e) * Math.cos(a));
  camera.lookAt(0, 0, 0); camera.updateProjectionMatrix();
}
if (SCENE) { applyPlace(); sceneCam(); } else look();
// IoU of the render (non-background) vs the reference mask inside the crop window, computed in-page.
const CROP = [1530, 470, 410, 370];
let refMask = null;
async function loadMask() {
  const img = new Image(); img.src = 'reference/mask.png'; await img.decode();
  const c = new OffscreenCanvas(CROP[2], CROP[3]); const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, CROP[2], CROP[3]).data; refMask = new Uint8Array(CROP[2] * CROP[3]);
  for (let i = 0; i < refMask.length; i++) refMask[i] = d[i * 4] > 127 ? 1 : 0;
}
function iou() {
  renderer.render(scene, camera);
  const gl = renderer.getContext(); const [x, y, w, h] = CROP;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(x, innerHeight - y - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let inter = 0, uni = 0;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const k = ((h - 1 - j) * w + i) * 4; const fg = (px[k] + px[k + 1] + px[k + 2]) < 740 ? 1 : 0;
    const r = refMask[j * w + i]; inter += fg & r; uni += fg | r;
  }
  return inter / uni;
}
renderer.setAnimationLoop(() => renderer.render(scene, camera));
await loadMask();
Object.assign(window, { __place: (p) => { Object.assign(place, p); applyPlace(); return iou(); }, __iou: iou, __look: look, __scene: scene, __model: model, __ready: true });
