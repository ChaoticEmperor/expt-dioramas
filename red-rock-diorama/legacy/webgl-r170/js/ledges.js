// Overhanging ledges and cave recesses: the parts of the cliffs a heightfield cannot make on its own.
import * as THREE from 'three';
import { mulberry32 } from './noise.js';
import { S, signedDist, WATER_POLY } from './layout.js';
import { sampleGround } from './terrain.js';
import { pixelHit } from './calib.js';
import { boulderGeometry } from './flora.js';
import { NOISE_GLSL } from './shaders.js';

const rng = mulberry32(777);
const R = (a, b) => a + (b - a) * rng();
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3(), _e = new THREE.Euler();

// dark recesses seen in the reference, given as reference pixels on the cliff faces [px, py, width, height]
const CAVES = [[32, 222, 1.5, 1.4], [122, 312, 1.4, 1.0], [520, 308, 1.1, 1.0], [560, 262, 0.9, 0.8], [668, 214, 0.8, 1.2], [276, 214, 0.9, 0.7]];

export function buildLedges(rockMaterial) {
  const group = new THREE.Group();
  const slabs = [];
  const e = 0.12;
  for (let k = 0; k < 9000 && slabs.length < 70; k++) {
    const x = R(-S + 0.6, S - 0.6), z = R(-S + 0.6, S - 0.6);
    const gx = (sampleGround(x + e, z) - sampleGround(x - e, z)) / (2 * e);
    const gz = (sampleGround(x, z + e) - sampleGround(x, z - e)) / (2 * e);
    const slope = Math.hypot(gx, gz);
    if (slope < 3.5) continue;                                  // only on steep walls
    const nx = -gx / slope, nz = -gz / slope;                   // points out of the wall, downhill
    const top = sampleGround(x - nx * 0.45, z - nz * 0.45);
    const foot = sampleGround(x + nx * 0.45, z + nz * 0.45);
    if (top - foot < 1.0 || top < 1.4) continue;
    if (Math.abs(x) > 9.2 || Math.abs(z) > 9.2) continue;
    const y = top - R(0.5, Math.min(1.6, (top - foot) * 0.7));
    const w = R(0.9, 1.9), t = R(0.1, 0.2), d = R(0.4, 0.65);
    const yaw = Math.atan2(nx, nz);
    slabs.push({ x: x + nx * 0.1, y, z: z + nz * 0.1, w, t, d, yaw, c: new THREE.Color().setRGB(R(0.84, 0.95), R(0.44, 0.52), R(0.25, 0.31), THREE.SRGBColorSpace) });
  }
  const geo = boulderGeometry(99);
  const im = new THREE.InstancedMesh(geo, rockMaterial, slabs.length);
  slabs.forEach((s, i) => {
    _q.setFromEuler(_e.set(R(-0.06, 0.06), s.yaw, R(-0.05, 0.05), 'YXZ'));
    im.setMatrixAt(i, _m.compose(_p.set(s.x, s.y, s.z), _q, _s.set(s.w * 0.5, s.t, s.d * 0.5)));
    im.setColorAt(i, s.c);
  });
  im.castShadow = true; im.receiveShadow = true;
  group.add(im);

  // caves: a dark, soft-edged recess painted onto the wall where the reference has one
  const caveMat = new THREE.ShaderMaterial({
    vertexShader: /* glsl */`varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`
      varying vec2 vUv;
      ${NOISE_GLSL}
      void main(){
        vec2 q = (vUv - 0.5) * 2.0;
        float r = length(q * vec2(1.0, 1.15)) + 0.25 * snoise(vec3(q * 2.2, 3.0));
        float a = 1.0 - smoothstep(0.45, 0.95, r);
        vec3 c = mix(srgb(vec3(0.16, 0.05, 0.03)), srgb(vec3(0.42, 0.14, 0.07)), smoothstep(0.2, 0.9, r));
        gl_FragColor = vec4(c, a * 0.92);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4,
  });
  for (const [px, py, w, h] of CAVES) {
    const [x, y, z] = pixelHit(px, py, sampleGround);
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), caveMat);
    plane.position.set(x + 0.04, y, z + 0.04);
    plane.lookAt(x + 10, y, z + 10);          // face the viewer's side of the slab
    group.add(plane);
  }
  console.log(`[ledges] ${slabs.length} ledges, ${CAVES.length} caves`);
  return group;
}
