// Round 7 (trace-to-shape): objects built from their traced outlines (tools/seg/build_scene.py -> traced/sculpt.json).
// Every object is a closed low-poly solid whose outline from the reference camera IS the traced outline.
//   ?sculpt          use the sculpted objects instead of the procedural trees / rocks / clouds / crystals
//   ?sculpt&paint    unlit, colours projected straight from the reference (matte-painting check)
import * as THREE from 'three/webgpu';
import { attribute, vec3 } from 'three/tsl';

const QS = new URLSearchParams(location.search);
export const SCULPT = QS.has('sculpt');
const PAINT = QS.has('paint');

export async function buildSculpted() {
  const data = await (await fetch('traced/sculpt.json?v=' + Date.now())).json();
  const group = new THREE.Group();
  const byCls = {};
  for (const o of data.objects) (byCls[o.cls] ||= []).push(o);
  for (const [cls, objs] of Object.entries(byCls)) {
    let nv = 0, ni = 0;
    for (const o of objs) { nv += o.pos.length / 3; ni += o.idx.length; }
    const pos = new Float32Array(nv * 3), col = new Float32Array(nv * 3), idx = new Uint32Array(ni);
    let v = 0, i = 0;
    for (const o of objs) {
      pos.set(o.pos, v * 3);
      const src = PAINT ? o.ref : o.alb;
      for (let k = 0; k < src.length; k++) col[v * 3 + k] = src[k] / 255;
      for (let k = 0; k < o.idx.length; k++) idx[i + k] = o.idx[k] + v;
      v += o.pos.length / 3; i += o.idx.length;
    }
    let g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g = g.toNonIndexed();
    g.computeVertexNormals();
    const c = new THREE.Color();
    const cs = g.getAttribute('color');
    for (let k = 0; k < cs.count; k++) { c.setRGB(cs.getX(k), cs.getY(k), cs.getZ(k), THREE.SRGBColorSpace); cs.setXYZ(k, c.r, c.g, c.b); }
    const m = PAINT ? new THREE.MeshBasicNodeMaterial() : new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0, flatShading: true });
    m.colorNode = attribute('color', 'vec3');
    if (!PAINT && (cls === 'light')) m.emissiveNode = vec3(attribute('color', 'vec3')).mul(0.25);
    const mesh = new THREE.Mesh(g, m);
    mesh.userData.cls = cls;
    mesh.castShadow = !PAINT; mesh.receiveShadow = !PAINT;
    group.add(mesh);
  }
  window.__sculptStats = Object.fromEntries(Object.entries(byCls).map(([k, v]) => [k, v.length]));
  return group;
}
