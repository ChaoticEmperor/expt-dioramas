// Paths, the pond, the lawn table and bench, the pale parasol tree, the low-poly clouds and the drifting petals.
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './noise.js';
import { H, PATHS, OLDPATH, POND, LAWN, TABLE, BENCH, PARASOL, SIGN, CX, CZ, CAMERA, TRACED_IMAGE } from './layout.js';
import { gain, pathMaterial, vcolMaterial, srgb, lin, positionWorld, noise, mix, smoothstep, vec3, float } from './mats.js';
import { DEPTH } from './island.js';

const rng = mulberry32(8080);
const rr = (a, b) => a + (b - a) * rng();
function paint(g, c, jit = 0) {
  g = g.index ? g.toNonIndexed() : g;
  if (g.attributes.uv) g.deleteAttribute('uv');
  const n = g.attributes.position.count, cc = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 3) {
    const k = 1 + (rng() - 0.5) * jit;
    for (let q = 0; q < 3 && i + q < n; q++) cc.set([c.r * k, c.g * k, c.b * k], (i + q) * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
  return g;
}

// ---------------------------------------------------------------- paths: ribbons draped over the ground
function pathRibbon({ curve, w }) {
  const L = curve.getLength(), N = Math.ceil(L / 0.12), M = 6;
  const pos = [], uvs = [], idx = [];
  const pts = curve.getSpacedPoints(N);
  for (let i = 0; i <= N; i++) {
    const p = pts[i], q = pts[Math.min(N, i + 1)], o = pts[Math.max(0, i - 1)];
    const tx = q.x - o.x, tz = q.z - o.z, tl = Math.hypot(tx, tz) || 1;
    const nx = -tz / tl, nzz = tx / tl;
    // ends fade into the grass: narrower at the start/end
    const endK = Math.min(1, i / 4, (N - i) / 4) * 0.25 + 0.75;
    for (let j = 0; j <= M; j++) {
      const v = (j / M) * 2 - 1;
      const x = p.x + nx * v * w / 2 * endK, z = p.z + nzz * v * w / 2 * endK;
      const bump = (1 - v * v) * 0.02;
      pos.push(x, H(x, z) + 0.025 + bump, z);
      uvs.push((i / N) * L, v);
    }
  }
  for (let i = 0; i < N; i++) for (let j = 0; j < M; j++) {
    const a = i * (M + 1) + j, b = a + M + 1;
    idx.push(a, a + 1, b, b, a + 1, b + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- the pond: a shallow pale-blue pool with a stone rim
function pond() {
  const g = new THREE.Group();
  const water = new THREE.Mesh(new THREE.CircleGeometry(POND.r, 40), new THREE.MeshStandardNodeMaterial({ roughness: 0.15, metalness: 0 }));
  water.material.colorNode = mix(lin(0.55, 0.80, 0.86), lin(0.72, 0.90, 0.92), smoothstep(0.0, 1.0, noise(positionWorld.mul(2.5)).add(0.5)));
  water.rotation.x = -Math.PI / 2;
  water.scale.set(1, 0.8, 1);
  water.position.set(POND.x, H(POND.x, POND.z) + 0.04, POND.z);
  water.receiveShadow = true;
  g.add(water);
  const st = [];
  for (let i = 0; i < 22; i++) {
    const a = (i / 22) * 6.28;
    const s = new THREE.IcosahedronGeometry(rr(0.09, 0.15), 0);
    s.scale(1.3, 0.6, 1);
    const x = POND.x + Math.cos(a) * (POND.r + 0.05), z = POND.z + Math.sin(a) * (POND.r + 0.05) * 0.8;
    s.translate(x, H(x, z) + 0.04, z);
    st.push(paint(s, srgb(0.78, 0.78, 0.74), 0.2));
  }
  const sm = new THREE.Mesh(mergeGeometries(st), vcolMaterial({ flat: true }));
  sm.castShadow = sm.receiveShadow = true;
  g.add(sm);
  return g;
}

// ---------------------------------------------------------------- lawn furniture and the parasol tree
function furniture() {
  const parts = [];
  const cream = srgb(0.93, 0.86, 0.72), wood = srgb(0.60, 0.42, 0.28);
  const add = (geo, c, x, y, z, ry = 0) => { geo.rotateY(ry); geo.translate(x, y, z); parts.push(paint(geo, c, 0.05)); };
  // the round table on the lawn
  const tx = TABLE.x, tz = TABLE.z, ty = H(tx, tz);
  add(new THREE.CylinderGeometry(0.55, 0.5, 0.1, 16), cream, tx, ty + 0.55, tz);
  add(new THREE.CylinderGeometry(0.1, 0.18, 0.5, 8), cream.clone().multiplyScalar(0.85), tx, ty + 0.25, tz);
  // the bench
  const bx = BENCH.x, bz = BENCH.z, by = H(bx, bz);
  for (const dx of [-0.35, 0.35]) add(new THREE.BoxGeometry(0.08, 0.3, 0.4), wood, bx + dx * Math.cos(0.4), by + 0.15, bz - dx * Math.sin(0.4), 0.4);
  for (const dz of [-0.12, 0, 0.12]) add(new THREE.BoxGeometry(0.95, 0.05, 0.11), wood, bx + dz * Math.sin(0.4), by + 0.32, bz + dz * Math.cos(0.4), 0.4);
  // the pale parasol tree by the pond: a slim trunk and a broad white cap
  const px = PARASOL.x, pz = PARASOL.z, py = H(px, pz);
  add(new THREE.CylinderGeometry(0.06, 0.1, 1.9, 6), srgb(0.42, 0.30, 0.2), px, py + 0.95, pz);
  const cap = new THREE.SphereGeometry(0.85, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2);
  cap.scale(1, 0.55, 1);
  add(cap, srgb(0.95, 0.94, 0.90), px, py + 1.8, pz);
  // a signpost by the right path
  const sx = SIGN.x, sz = SIGN.z, sy = H(sx, sz);
  add(new THREE.BoxGeometry(0.07, 0.8, 0.07), wood, sx, sy + 0.4, sz);
  add(new THREE.BoxGeometry(0.4, 0.18, 0.04), srgb(0.30, 0.48, 0.70), sx + 0.12, sy + 0.72, sz, 0.3);
  const m = new THREE.Mesh(mergeGeometries(parts), vcolMaterial({ flat: false, roughness: 0.7 }));
  m.castShadow = m.receiveShadow = true;
  return m;
}

// ---------------------------------------------------------------- clouds: faceted, warm white, bottoms flattened
function cloud(cx, cy, cz, size, seed) {
  const r = mulberry32(seed), parts = [];
  const n = 7 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    const a = r() * 6.28, d = r() * size * 0.7;
    const s = size * (0.35 + r() * 0.35) * (1 - d / size * 0.4);
    const g = new THREE.IcosahedronGeometry(s, 1).toNonIndexed();
    const p = g.attributes.position;
    const jit = new Map();
    for (let k = 0; k < p.count; k++) {
      const key = `${p.getX(k).toFixed(3)},${p.getY(k).toFixed(3)},${p.getZ(k).toFixed(3)}`;
      if (!jit.has(key)) jit.set(key, 0.88 + r() * 0.24);
      const j = jit.get(key);
      p.setXYZ(k, p.getX(k) * j * 1.15, Math.max(p.getY(k) * j, -s * 0.35), p.getZ(k) * j * 0.9);
    }
    g.translate(Math.cos(a) * d * 1.3, (r() - 0.2) * size * 0.35 + (1 - d / size) * size * 0.25, Math.sin(a) * d * 0.5);
    g.deleteAttribute('uv');
    parts.push(g);
  }
  const g = mergeGeometries(parts);
  g.translate(cx, cy, cz);
  g.computeVertexNormals();
  return g;
}
// world point on the trace camera's ray through reference pixel (px, py), at depth `along` from the camera
function atPixel(px, py, along) {
  const [W, H] = TRACED_IMAGE, a = CAMERA.az * Math.PI / 180, e = CAMERA.el * Math.PI / 180;
  const d = new THREE.Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
  const T = new THREE.Vector3(...CAMERA.target), C = T.clone().addScaledVector(d, CAMERA.dist);
  const f = d.clone().negate(), r = new THREE.Vector3().crossVectors(f, new THREE.Vector3(0, 1, 0)).normalize();
  const u = new THREE.Vector3().crossVectors(r, f), fy = (H / 2) / Math.tan(CAMERA.fov * Math.PI / 360);
  const ray = f.clone().addScaledVector(r, (px - W / 2) / fy).addScaledVector(u, -(py - H / 2) / fy).normalize();
  return C.addScaledVector(ray, along);
}
function clouds() {
  // the two big clouds over the back corners (reference pixels), behind the island; small far puffs
  const L = atPixel(640, 300, 76), Rr = atPixel(2060, 260, 78);
  const far = [[230, 600, 120, 2.4], [2450, 560, 120, 2.2], [380, 1080, 110, 2.0], [2350, 980, 115, 1.8], [1700, 80, 130, 2.0]];
  const geo = mergeGeometries([
    cloud(L.x, L.y, L.z, 7.0, 1), cloud(Rr.x, Rr.y, Rr.z, 7.0, 2),
    ...far.map(([x, y, d, s], i) => { const p = atPixel(x, y, d); return cloud(p.x, p.y, p.z, s, 3 + i); }),
  ]);
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 1, metalness: 0, flatShading: true });
  // warm cream on the lit side, a soft beige in the shade (a little self-light so they never go grey)
  m.colorNode = lin(0.97, 0.94, 0.86).mul(gain('light'));
  m.emissiveNode = lin(0.30, 0.28, 0.24).mul(gain('light'));
  const mesh = new THREE.Mesh(geo, m);
  mesh.userData.cls = 'light'; mesh.userData.sculptReplace = true;
  return mesh;
}

// ---------------------------------------------------------------- petals: small pale flakes drifting past
export const petals = { mesh: null, data: [] };
function petalField() {
  const N = 260;
  const g = new THREE.PlaneGeometry(0.16, 0.07);
  const m = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide, roughness: 1 });
  m.colorNode = lin(0.97, 0.96, 0.92);
  m.emissiveNode = lin(0.35, 0.35, 0.33);
  const mesh = new THREE.InstancedMesh(g, m, N);
  mesh.userData.cls = 'petal';
  for (let i = 0; i < N; i++) {
    // mostly around the sides and below, like the reference's flurries
    const side = rng() < 0.5 ? -1 : 1;
    petals.data.push({
      x: CX + side * rr(12, 24), y: rr(-DEPTH - 4, 8), z: CZ + rr(-12, 16),
      vy: rr(0.15, 0.45), ph: rng() * 6.28, sp: rr(0.5, 1.5), s: rr(0.6, 1.4),
    });
  }
  petals.mesh = mesh;
  mesh.frustumCulled = false;
  updatePetals(0);
  return mesh;
}
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(), _s = new THREE.Vector3();
export function updatePetals(t) {
  const { mesh, data } = petals;
  if (!mesh) return;
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    let y = d.y - ((t * d.vy) % (DEPTH + 14));
    if (y < -DEPTH - 6) y += DEPTH + 14;
    _p.set(d.x + Math.sin(t * 0.3 * d.sp + d.ph) * 0.8, y, d.z + Math.cos(t * 0.25 * d.sp + d.ph) * 0.6);
    _e.set(t * d.sp + d.ph, t * 0.7 * d.sp, d.ph);
    _q.setFromEuler(_e);
    _s.setScalar(d.s);
    mesh.setMatrixAt(i, _m.compose(_p, _q, _s));
  }
  mesh.instanceMatrix.needsUpdate = true;
}

export function buildProps() {
  const g = new THREE.Group();
  const pm = pathMaterial();
  if (OLDPATH) for (const p of PATHS) { const m = new THREE.Mesh(pathRibbon(p), pm); m.receiveShadow = true; m.userData.cls = 'path'; g.add(m); }
  g.add(pond(), furniture(), clouds(), petalField());
  return g;
}
