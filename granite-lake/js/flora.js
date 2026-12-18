// Pines, the broadleaf tree on the tall tor, bushes, grass tufts, scree slabs and the dark stones in the shallows.
// Trees the reference shows are placed from their tip pixel in the top view: the trunk is vertical, so its foot is
// the tip pixel moved down by the tree's height (S cos E px per unit), dropped onto the surface along the view ray.
import * as THREE from 'three/webgpu';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { attribute, positionWorld, normalWorldGeometry, mix, smoothstep, vec3 } from 'three/tsl';
import { mulberry32, makeNoise2D } from './noise.js';
import { lin, noise, fbm2, ONE } from './tsl.js';
import { WL, SCREE, SUNK_PX, inPoly, inLake } from './layout.js';
import { pixelHit, px2w, S as PXU, cosE } from './calib.js';
import { surfaceAt, groundHeight, grassMask } from './terrain.js';

const rng = mulberry32(777);
const R = (a, b) => a + (b - a) * rng();
const srgb = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
const _v = new THREE.Vector3(), _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler();

// ---------------------------------------------------------------- reference trees: tip pixel (top view), height
// heights from the left view, in world units
const PINES = [
  { tip: [333, 150], h: 5.2 }, { tip: [480, 178], h: 5.0 }, { tip: [512, 232], h: 4.4 }, { tip: [548, 245], h: 6.0 },
  { tip: [600, 272], h: 3.6 }, { tip: [628, 330], h: 2.8 }, { tip: [238, 305], h: 4.8 }, { tip: [818, 235], h: 5.0 },
  { tip: [876, 285], h: 5.2 }, { tip: [1097, 148], h: 7.0 }, { tip: [1118, 210], h: 4.6 }, { tip: [1088, 285], h: 5.0 },
  { tip: [1145, 305], h: 4.8 }, { tip: [893, 505], h: 3.4 }, { tip: [562, 300], h: 3.2 },
  { tip: [968, 158], h: 3.9, sparse: true },
];
const BROADLEAF = [{ tip: [410, 180], h: 2.9, w: 3.6 }];
const BUSHES = [
  [535, 432, 0.75], [552, 448, 0.6], [520, 455, 0.55], [858, 462, 0.8], [838, 425, 0.6], [880, 440, 0.6], [885, 620, 0.55],
  [893, 645, 0.45], [905, 430, 0.55], [830, 468, 0.45], [610, 430, 0.5], [580, 445, 0.5], [244, 572, 0.45], [1015, 420, 0.5],
  [770, 350, 0.6], [745, 355, 0.5], [455, 435, 0.4], [700, 345, 0.45],
];

// ---------------------------------------------------------------- geometry builders
function colorize(g, fn) {
  const p = g.attributes.position, c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) { const col = fn(p.getX(i), p.getY(i), p.getZ(i)); c.set([col.r, col.g, col.b], i * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}
function clean(g) { g.deleteAttribute('uv'); if (g.index) g = g.toNonIndexed(); return g; }
// soften foliage shading: bend each normal toward the direction out from the crown's axis (stylised trees)
function radialNormals(g, cy, k = 0.65, axis = true) {
  g.computeVertexNormals();
  const p = g.attributes.position, n = g.attributes.normal;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    _v.set(x, axis ? (y - cy) * 0.35 + 0.25 : y - cy, z).normalize();
    const nx = n.getX(i) * (1 - k) + _v.x * k, ny = n.getY(i) * (1 - k) + _v.y * k, nz = n.getZ(i) * (1 - k) + _v.z * k;
    const L = Math.hypot(nx, ny, nz) || 1;
    n.setXYZ(i, nx / L, ny / L, nz / L);
  }
  return g;
}
function trunk(h, r0, r1) {
  const g = clean(new THREE.CylinderGeometry(r1, r0, h, 7, 3));
  g.translate(0, h / 2, 0);
  g.computeVertexNormals();
  return colorize(g, () => srgb(0.30, 0.22, 0.17));
}

// A pine after the reference: a straight visible trunk, branches in distinct whorls with air between them, each
// branch a flat spray that droops toward its tip, longest at the bottom; lighter on top where the sun reaches,
// darker underneath; a thin spire. Sparse = the half-bare snag on the right tor.
function pineGeometry(seed, H, sparse = false) {
  const r = mulberry32(seed), n2 = makeNoise2D(seed);
  const parts = [trunk(H * 0.98, 0.045 + H * 0.011, 0.015)];
  const y0 = H * (sparse ? 0.3 : 0.24), Rmax = H * (sparse ? 0.14 : 0.19);
  const K = sparse ? 8 : Math.round(7 + H * 0.9);
  const sprays = [];
  for (let k = 0; k < K; k++) {
    const f = k / (K - 1), y = y0 + (H * 0.93 - y0) * f + (r() - 0.5) * 0.08;
    const len = Rmax * Math.pow(1 - f, 0.85) * (0.8 + 0.4 * r()) + 0.18;
    const m = sparse ? 2 + Math.round(r()) : 4 + Math.round(2 * r() * (1 - f));
    const a0 = r() * 6.28;
    for (let t = 0; t < m; t++) {
      if (sparse && r() < 0.3) continue;
      const a = a0 + t * 6.28 / m + (r() - 0.5) * 0.7, L = len * (0.75 + 0.45 * r());
      // a spray: a flattened, lumpy ellipsoid from the trunk out, thick near the trunk, thin and drooping at the tip
      const g = new THREE.IcosahedronGeometry(1, 2);
      const pos = g.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), yy = pos.getY(i), z = pos.getZ(i);
        const u = (x + 1) / 2;                                   // 0 at the trunk, 1 at the tip
        const w = (sparse ? 0.18 : 0.42) * L * (1 - 0.55 * u) * (1 + 0.25 * n2(x * 4 + k, z * 4 + t));
        const th = (sparse ? 0.05 : 0.09) * L * (1 - 0.6 * u) + 0.025;
        pos.setXYZ(i, u * L, yy * th - u * u * L * 0.32 + (1 - u) * 0.05, z * w);
      }
      g.rotateY(a);
      g.translate(0, y, 0);
      sprays.push(clean(g));
    }
  }
  const top = clean(new THREE.ConeGeometry(0.05 + H * 0.008, H * 0.14, 6));
  top.translate(0, H * 0.99, 0);
  sprays.push(top);
  let crown = mergeGeometries(sprays);
  crown.computeVertexNormals();
  // light, sun-facing normals: mostly up and out, so the tops of the whorls catch the sun like the reference's
  const p = crown.attributes.position, nn = crown.attributes.normal;
  for (let i = 0; i < p.count; i++) {
    _v.set(p.getX(i), 0, p.getZ(i)).normalize();
    const ux = nn.getX(i) * 0.45 + _v.x * 0.3, uy = nn.getY(i) * 0.45 + 0.55, uz = nn.getZ(i) * 0.45 + _v.z * 0.3;
    const L = Math.hypot(ux, uy, uz) || 1;
    nn.setXYZ(i, ux / L, uy / L, uz / L);
  }
  const under = srgb(0.30, 0.45, 0.28), mid = srgb(0.47, 0.63, 0.37), top2 = srgb(0.70, 0.80, 0.50);
  colorize(crown, (x, y, z) => {
    const rr = Math.hypot(x, z);
    const out = Math.min(1, rr / (Rmax + 0.2));
    const c = under.clone().lerp(mid, Math.min(1, 0.4 + out));
    return c.lerp(top2, Math.max(0, out - 0.45) * 1.4);
  });
  return mergeGeometries([parts[0], crown]);
}

function broadleafGeometry(seed, H, W) {
  const r = mulberry32(seed), n2 = makeNoise2D(seed + 3);
  const parts = [trunk(H * 0.55, 0.12, 0.07)];
  for (let b = 0; b < 4; b++) {                                     // a few limbs into the crown
    const br = trunk(H * 0.4, 0.06, 0.03);
    br.rotateZ(0.7); br.rotateY(b * 1.6 + r()); br.translate(0, H * 0.35, 0);
    parts.push(br);
  }
  const clumps = [];
  for (let i = 0; i < 16; i++) {
    const a = r() * 6.28, d = Math.sqrt(r()) * W * 0.38;
    const y = H * 0.55 + (1 - d / (W * 0.4)) * H * 0.3 + r() * H * 0.15;
    const rad = W * (0.17 + 0.08 * r());
    const g = new THREE.IcosahedronGeometry(rad, 2);
    const pos = g.attributes.position;
    for (let k = 0; k < pos.count; k++) {
      _v.fromBufferAttribute(pos, k);
      _v.multiplyScalar(1 + 0.22 * n2(_v.x * 4 + i, _v.z * 4 + _v.y * 3));
      pos.setXYZ(k, _v.x, _v.y * 0.8, _v.z);
    }
    g.translate(Math.cos(a) * d, y, Math.sin(a) * d);
    clumps.push(clean(g));
  }
  let crown = mergeGeometries(clumps);
  crown = radialNormals(crown, H * 0.7, 0.6, false);
  const dark = srgb(0.30, 0.46, 0.26), lit = srgb(0.58, 0.74, 0.40);
  colorize(crown, (x, y) => dark.clone().lerp(lit, Math.min(1, Math.max(0, (y - H * 0.5) / (H * 0.55)))));
  return mergeGeometries([...parts, crown]);
}

function bushGeometry(seed) {
  const r = mulberry32(seed), n2 = makeNoise2D(seed);
  const parts = [];
  for (let i = 0; i < 4; i++) {
    const g = new THREE.IcosahedronGeometry(0.45 + 0.2 * r(), 2);
    const pos = g.attributes.position;
    for (let k = 0; k < pos.count; k++) {
      _v.fromBufferAttribute(pos, k);
      _v.multiplyScalar(1 + 0.25 * n2(_v.x * 5 + i, _v.z * 5 + _v.y * 4));
      pos.setXYZ(k, _v.x, _v.y * 0.85, _v.z);
    }
    g.translate((r() - 0.5) * 0.6, 0.35 + r() * 0.25, (r() - 0.5) * 0.6);
    parts.push(clean(g));
  }
  let g = mergeGeometries(parts);
  g = radialNormals(g, 0.3, 0.6, false);
  return colorize(g, (x, y) => srgb(0.36, 0.54, 0.22).lerp(srgb(0.62, 0.78, 0.34), Math.min(1, y / 1.0)));
}

function tuftGeometry() {
  const parts = [];
  const r = mulberry32(5);
  for (let b = 0; b < 9; b++) {
    const h = 0.12 + 0.12 * r(), w = 0.04;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-w, 0, 0, w, 0, 0, 0.04, h, 0.02], 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute([...srgb(0.30, 0.44, 0.18).toArray(), ...srgb(0.30, 0.44, 0.18).toArray(), ...srgb(0.62, 0.74, 0.36).toArray()], 3));
    g.rotateZ((r() - 0.5) * 0.9); g.rotateY(r() * 6.28); g.translate((r() - 0.5) * 0.2, 0, (r() - 0.5) * 0.2);
    parts.push(g);
  }
  const g = mergeGeometries(parts);
  const nr = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < nr.length; i += 3) { nr[i + 1] = 1; }                  // grass lit like the ground it grows on
  g.setAttribute('normal', new THREE.BufferAttribute(nr, 3));
  return g;
}

// a loose granite slab: a rounded, lumpy box
function slabGeometry(seed) {
  const n2 = makeNoise2D(seed);
  let g = new THREE.BoxGeometry(1, 1, 1, 4, 3, 4);
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  g = mergeVertices(g);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    _v.fromBufferAttribute(p, i);
    const c = _v.clone().clampScalar(-0.38, 0.38);
    const d = _v.clone().sub(c);
    if (d.length() > 0) d.setLength(0.12);
    _v.copy(c).add(d).multiplyScalar(1 + 0.12 * n2(_v.x * 3 + _v.y, _v.z * 3 - _v.y));
    p.setXYZ(i, _v.x, _v.y, _v.z);
  }
  g.computeVertexNormals();
  return g;
}

function instanced(geo, mat, list, castShadow = true) {
  const m = new THREE.InstancedMesh(geo, mat, Math.max(1, list.length));
  list.forEach((M, i) => m.setMatrixAt(i, M));
  m.count = list.length;
  m.castShadow = castShadow; m.receiveShadow = true;
  return m;
}
function foliageMaterial() {
  const mat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
  const p = positionWorld;
  mat.colorNode = attribute('color', 'vec3').mul(noise(p.mul(6.0)).mul(0.12).add(1.0));
  return mat;
}
function stoneMaterial(dark = false) {
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0 });
  const p = positionWorld, n = normalWorldGeometry;
  const base = dark ? lin(0.10, 0.17, 0.16) : lin(0.70, 0.71, 0.71);
  let c = base.mul(fbm2(p.mul(2.0)).mul(0.14).add(1.0));
  c = c.mul(ONE.sub(smoothstep(0.55, 0.75, noise(p.mul(40.0))).mul(0.12)));
  c = c.mul(mix(0.75, 1.0, smoothstep(-0.4, 0.8, n.y)));
  mat.colorNode = c;
  return mat;
}

// ---------------------------------------------------------------- build
const surf = (x, z) => surfaceAt(x, z);
function footOf(tip, h) {
  const [px, py] = tip;
  return pixelHit(px, py + h * PXU * cosE, surf);
}

export function buildFlora() {
  const g = new THREE.Group();
  const fol = foliageMaterial();
  // pines: one geometry per tree (each has its own shape)
  PINES.forEach((t, i) => {
    const [x, y, z] = footOf(t.tip, t.h);
    const geo = pineGeometry(100 + i * 7, t.h, t.sparse);
    const m = new THREE.Mesh(geo, fol);
    m.position.set(x, y - 0.05, z);
    m.rotation.y = R(0, 6.28);
    m.castShadow = true; m.receiveShadow = true;
    g.add(m);
  });
  for (const t of BROADLEAF) {
    const [x, y, z] = footOf(t.tip, t.h);
    const m = new THREE.Mesh(broadleafGeometry(9, t.h, t.w), fol);
    m.position.set(x, y - 0.05, z);
    m.castShadow = true; m.receiveShadow = true;
    g.add(m);
  }
  // bushes
  const bushM = [];
  for (const [px, py, s] of BUSHES) {
    const [x, y, z] = pixelHit(px, py, surf);
    _m.compose(_v.set(x, y - 0.08, z), _q.setFromEuler(_e.set(0, R(0, 6.28), 0)), _s.set(s, s * R(0.8, 1.05), s));
    bushM.push(_m.clone());
  }
  g.add(instanced(bushGeometry(3), fol, bushM));
  // grass tufts wherever the grass mask is up, on ground or rock tops
  const tuftM = [];
  for (let i = 0; i < 60000 && tuftM.length < 16000; i++) {
    const x = R(-18, 18), z = R(-17, 12);
    const gm = grassMask(x, z);
    if (gm < 0.35 || rng() > gm) continue;
    const y = surf(x, z);
    if (y < WL + 0.05) continue;
    // only on near-flat spots: compare neighbours
    const sl = Math.abs(surf(x + 0.15, z) - y) + Math.abs(surf(x, z + 0.15) - y);
    if (sl > 0.12) continue;
    const s = R(0.7, 1.5);
    _m.compose(_v.set(x, y - 0.02, z), _q.setFromEuler(_e.set(0, R(0, 6.28), 0)), _s.set(s, s * R(0.8, 1.4), s));
    tuftM.push(_m.clone());
  }
  const tuftMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide });
  tuftMat.colorNode = attribute('color', 'vec3').mul(noise(positionWorld.mul(2.0)).mul(0.2).add(1));
  g.add(instanced(tuftGeometry(), tuftMat, tuftM, false));
  // scree: loose slabs on the sand and the low slopes
  const screeM = [];
  for (const P of SCREE) {
    let xs = Infinity, xe = -Infinity, zs = Infinity, ze = -Infinity;
    for (const [x, z] of P) { xs = Math.min(xs, x); xe = Math.max(xe, x); zs = Math.min(zs, z); ze = Math.max(ze, z); }
    const area = (xe - xs) * (ze - zs);
    for (let i = 0; i < area * 3.5; i++) {
      const x = R(xs, xe), z = R(zs, ze);
      if (!inPoly(x, z, P)) continue;
      const y = surf(x, z);
      if (y > groundHeight(x, z) + 0.25) continue;               // not on the outcrops
      const w = R(0.45, 1.1);
      _m.compose(_v.set(x, y + 0.02, z), _q.setFromEuler(_e.set(R(-0.2, 0.2), R(0, 6.28), R(-0.2, 0.2))), _s.set(w, w * R(0.22, 0.4), w * R(0.55, 0.9)));
      screeM.push(_m.clone());
    }
  }
  g.add(instanced(slabGeometry(8), stoneMaterial(false), screeM));
  // dark stones on the bed in the shallows
  const sunkM = [];
  for (const [px, py, s] of SUNK_PX) {
    const [x, z] = px2w(px, py, WL - 0.15);
    if (!inLake(x, z)) continue;
    const y = groundHeight(x, z);
    _m.compose(_v.set(x, Math.max(y, WL - 0.55) + s * 0.15, z), _q.setFromEuler(_e.set(R(-0.15, 0.15), R(0, 6.28), R(-0.15, 0.15))), _s.set(s, s * R(0.45, 0.7), s * R(0.7, 1)));
    sunkM.push(_m.clone());
  }
  g.add(instanced(slabGeometry(21), stoneMaterial(true), sunkM, false));
  console.log(`[flora] ${PINES.length} pines, ${bushM.length} bushes, ${tuftM.length} tufts, ${screeM.length} scree, ${sunkM.length} stones`);
  return g;
}
export { vec3 };
