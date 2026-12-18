// Cave recesses painted on the cliff faces.
import * as THREE from 'three/webgpu';
import { float, vec2, vec3, uv, length, mix, smoothstep } from 'three/tsl';
import { mulberry32 } from './noise.js';
import { S, preset } from './layout.js';
import { sampleGround } from './terrain.js';
import { pixelHit } from './calib.js';
import { boulderGeometry } from './flora.js';
import { lin, noise } from './tsl.js';

const rng = mulberry32(777);
const R = (a, b) => a + (b - a) * rng();
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3(), _e = new THREE.Euler();

// dark recesses seen in the reference, given as reference pixels on the cliff faces [px, py, width, height]
const CAVES = [[32, 222, 1.5, 1.4], [122, 312, 1.4, 1.0], [520, 308, 1.1, 1.0], [560, 262, 0.9, 0.8], [668, 214, 0.8, 1.2], [276, 214, 0.9, 0.7]];

// cave positions: the reference's, from its pixels; for a generated canyon, mid-height spots on tall walls that
// face the viewer (+x, +z)
function caveSpots() {
  if (preset().traced) return CAVES.map(([px, py, w, h]) => [...pixelHit(px, py, sampleGround), w, h]);
  const out = [];
  for (let k = 0; k < 20000 && out.length < 5; k++) {
    const x = R(-S + 1, S - 1), z = R(-S + 1, S - 1);
    const e = 0.15, gx = (sampleGround(x + e, z) - sampleGround(x - e, z)) / (2 * e), gz = (sampleGround(x, z + e) - sampleGround(x, z - e)) / (2 * e);
    if (Math.hypot(gx, gz) < 4 || gx > -1 || gz > -1) continue;            // steep, and falling toward the viewer
    const top = sampleGround(x - 0.6, z - 0.6), foot = sampleGround(x + 0.6, z + 0.6);
    if (top - foot < 2.5) continue;
    if (out.some((o) => Math.hypot(o[0] - x, o[2] - z) < 3)) continue;
    out.push([x, foot + (top - foot) * R(0.3, 0.6), z, R(0.8, 1.4), R(0.7, 1.2)]);
  }
  return out;
}

export function buildLedges(rockMaterial) {
  const group = new THREE.Group();
  // (the flat 'ledge' slabs stuck onto the walls are gone: they read as pancakes. Real ledges need real rock
  // geometry, which a heightfield cannot make.)
  // caves: a dark, soft-edged recess painted onto the wall where the reference has one
  const caveMat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4 });
  const q = uv().sub(0.5).mul(2.0);
  const r = length(q.mul(vec2(1.0, 1.15))).add(noise(vec3(q.mul(2.2), 3.0)).mul(0.25));
  // a shaded recess, warm and soft-edged: not a black stain
  caveMat.colorNode = mix(lin(0.36, 0.14, 0.08), lin(0.55, 0.24, 0.13), smoothstep(0.2, 0.9, r));
  caveMat.opacityNode = float(1).sub(smoothstep(0.35, 0.95, r)).mul(0.6);
  for (const [x, y, z, w, h] of caveSpots()) {
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), caveMat);
    plane.position.set(x + 0.04, y, z + 0.04);
    plane.lookAt(x + 10, y, z + 10);          // face the viewer's side of the slab
    group.add(plane);
  }
  console.log(`[ledges] ${group.children.length} caves`);
  return group;
}
