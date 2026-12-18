// Trees and plants in the reference's soft, felted style: rounded egg-shaped crowns, tall stacked columns at the
// back, little round trees growing out of the cliff face, bushes, a flower garden and lawn flowers.
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32, makeNoise2D } from './noise.js';
import { H, pathDist, isFree, sFrac, R, GARDENS, POND, LAWN, MOUNTAIN, TREES, CAMERA, CX, CZ, refTreeDensity } from './layout.js';
import { cliffPoint } from './island.js';
import { foliageMaterial, vcolMaterial, srgb } from './mats.js';

const rng = mulberry32(5150);
const rr = (a, b) => a + (b - a) * rng();
const nz = makeNoise2D(77);
const _v = new THREE.Vector3();

const crowns = [], trunks = [], plain = [];

function paint(g, fn) {
  const p = g.attributes.position, c = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) { const col = fn(p.getX(i), p.getY(i), p.getZ(i)); c.set([col.r, col.g, col.b], i * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

// a lumpy egg: an icosphere pushed out by low noise, widest a little below the middle
function lobe(rx, ry, rz, seed, detail = 3, taper = 0.12) {
  const g = new THREE.IcosahedronGeometry(1, detail);
  g.deleteAttribute('uv');
  const p = g.attributes.position, n = makeNoise2D(seed);
  for (let i = 0; i < p.count; i++) {
    _v.set(p.getX(i), p.getY(i), p.getZ(i));
    const lump = 1 + 0.07 * n(_v.x * 1.6 + _v.y, _v.z * 1.6 - _v.y) + 0.035 * n(_v.x * 4 + 9, _v.z * 4 + _v.y * 3);
    const egg = 1 - taper * _v.y - (taper > 0.2 ? 0.25 * Math.max(0, _v.y) ** 2 : 0);                     // narrower toward the top
    p.setXYZ(i, _v.x * rx * lump * egg, _v.y * ry * lump, _v.z * rz * lump * egg);
  }
  g.computeVertexNormals();
  return g;
}

// colour a crown: shaded and darker underneath, bright yellow-green on top
const DARK = srgb(0.22, 0.40, 0.09), MID = srgb(0.46, 0.65, 0.17), TOP = srgb(0.68, 0.81, 0.27);
// round 5: the reference's tall bullet trees are a paler lime than the round ones
const LDARK = srgb(0.36, 0.52, 0.12), LMID = srgb(0.60, 0.76, 0.22), LTOP = srgb(0.78, 0.88, 0.32);
function crownColor(g, y0, y1, tint = 1, lime = false) {
  const [D, M, T] = lime ? [LDARK, LMID, LTOP] : [DARK, MID, TOP];
  return paint(g, (x, y, z) => {
    const f = Math.min(1, Math.max(0, (y - y0) / (y1 - y0)));
    const c = D.clone().lerp(M, Math.min(1, f * 1.8)).lerp(T, Math.max(0, f - 0.55) * 1.6);
    return c.multiplyScalar(tint);
  });
}

function trunk(x, y, z, h, r0, r1, tilt = [0, 0]) {
  const g = new THREE.CylinderGeometry(r1, r0, h, 6, 1);
  g.deleteAttribute('uv');
  g.translate(0, h / 2, 0);
  g.rotateX(tilt[0]); g.rotateZ(tilt[1]);
  g.translate(x, y, z);
  trunks.push(paint(g.toNonIndexed(), () => srgb(0.40, 0.27, 0.17)));
}

// a round tree: thin trunk, one or two egg lobes
function roundTree(x, z, h, y = H(x, z), seed = rng() * 1e6 | 0, tilt = [0, 0]) {
  const cw = h * rr(0.28, 0.36), ch = h * rr(0.38, 0.46);
  const tH = h - ch * 1.6;
  trunk(x, y - 0.1, z, tH + ch * 0.6 + 0.1, 0.07 + h * 0.012, 0.04, tilt);
  const cx = x + Math.sin(tilt[1]) * -tH, cz = z + Math.sin(tilt[0]) * tH, cy = y + tH + ch;
  const tint = rr(0.9, 1.1);
  const g = lobe(cw, ch, cw * rr(0.9, 1.05), seed);
  g.translate(cx, cy, cz);
  crowns.push(crownColor(g, cy - ch, cy + ch, tint));
  if (rng() < 0.4) {                                  // a side lobe
    const a = rng() * 6.28, s = rr(0.55, 0.7);
    const g2 = lobe(cw * s, ch * s, cw * s, seed + 1);
    g2.translate(cx + Math.cos(a) * cw * 0.6, cy - ch * 0.35, cz + Math.sin(a) * cw * 0.6);
    crowns.push(crownColor(g2, cy - ch, cy + ch, tint));
  }
}

// round 3: a tree growing out of the cliff face, as in the reference: a big dark egg crown pushed out from the wall,
// its short trunk tucked behind it
function cliffTree(x, z, h, y, nx, nz) {
  const cw = h * rr(0.34, 0.4), ch = h * rr(0.46, 0.54);
  const cx = x + nx * cw * 0.9, cz = z + nz * cw * 0.9, cy = y + ch * 0.95;
  trunk(x + nx * 0.2, y - 0.3, z + nz * 0.2, ch * 0.7, 0.06 + h * 0.01, 0.04, [0, 0]);
  const g = lobe(cw, ch, cw * rr(0.9, 1.05), rng() * 1e6 | 0);
  g.translate(cx, cy, cz);
  crowns.push(crownColor(g, cy - ch, cy + ch, rr(0.78, 0.9)));
}

// a tall columnar tree. round 5 (linegel vegetation/sculptor: silhouette before micro detail): the reference's
// back trees are tall felt bullets — one long egg tapering to a rounded point, with a few smaller lobes clinging
// to its lower flanks — not a stack of separate balls
function columnTree(x, z, h, y = H(x, z)) {
  // consume the shared stream exactly as the old stacked version did, so every later placement is unchanged
  const seed = rng() * 1e6 | 0;
  const nOld = 3 + Math.floor(rng() * 3), wOld = h * rr(0.17, 0.22), tint = rr(0.92, 1.08);
  for (let i = 0; i < nOld; i++) { rr(-0.05, 0.05); rr(-0.05, 0.05); }
  const lr = mulberry32(seed), lrr = (a, b) => a + (b - a) * lr();
  trunk(x, y - 0.1, z, h * 0.25, 0.1, 0.06);
  const w = wOld * COLW, ch = h * 0.42, cy = y + h * 0.16 + ch;
  const g = lobe(w, ch, w * lrr(0.9, 1.0), seed, 3, 0.25);
  g.translate(x, cy, z);
  crowns.push(crownColor(g, y + h * 0.15, y + h, tint));
  const n = 2 + Math.floor(lr() * 3);
  for (let i = 0; i < n; i++) {
    const a = lr() * 6.28, s = lrr(0.5, 0.7), yy = cy - ch * lrr(0.1, 0.55);
    const g2 = lobe(w * s, ch * s * 0.75, w * s, seed + 1 + i, 2, 0.3);
    g2.translate(x + Math.cos(a) * w * 0.65, yy, z + Math.sin(a) * w * 0.65);
    crowns.push(crownColor(g2, y + h * 0.15, y + h, tint));
  }
}
const COLW = 1.2;

function bush(x, z, r, y = H(x, z)) {
  const g = lobe(r, r * rr(0.7, 0.9), r, rng() * 1e6 | 0, 2);
  g.translate(x, y + r * 0.45, z);
  crowns.push(crownColor(g, y, y + r * 1.6, rr(0.9, 1.1)));
}

// ---------------------------------------------------------------- the flower garden and lawn flowers
const FLOWER = [srgb(0.90, 0.50, 0.46), srgb(0.85, 0.36, 0.30), srgb(0.95, 0.66, 0.56), srgb(0.75, 0.30, 0.34), srgb(0.95, 0.80, 0.55)];
function flowerClump(x, z, r) {
  const y = H(x, z);
  bush(x, z, r * 0.8, y - r * 0.15);
  const col = FLOWER[Math.floor(rng() * FLOWER.length)];
  const n = 10 + Math.floor(r * 40);
  for (let i = 0; i < n; i++) {
    const a = rng() * 6.28, d = Math.sqrt(rng()) * r * 0.85;
    const s = rr(0.05, 0.09);
    const g = new THREE.IcosahedronGeometry(s, 0).toNonIndexed();
    g.deleteAttribute('uv');
    const hy = y + r * (0.55 + 0.5 * (1 - d / r)) * 0.9;
    g.translate(x + Math.cos(a) * d, hy, z + Math.sin(a) * d);
    plain.push(paint(g, () => col.clone().multiplyScalar(rr(0.9, 1.1))));
  }
}
function fern(x, z, s) {
  const y = H(x, z);
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * 6.28 + rng();
    const g = new THREE.ConeGeometry(0.06 * s, 0.7 * s, 4, 1).toNonIndexed();
    g.deleteAttribute('uv');
    g.scale(1, 1, 3.5);
    g.translate(0, 0.35 * s, 0);
    g.rotateX(0.7); g.rotateY(a);
    g.translate(x, y, z);
    plain.push(paint(g, () => srgb(0.30, 0.48, 0.14).multiplyScalar(rr(0.9, 1.15))));
  }
}
function lawnFlower(x, z, col) {
  const y = H(x, z);
  const g = new THREE.ConeGeometry(0.06, 0.2, 5, 1).toNonIndexed();
  g.deleteAttribute('uv'); g.rotateX(Math.PI); g.translate(x, y + 0.16, z);
  plain.push(paint(g, () => col));
  const st = new THREE.CylinderGeometry(0.012, 0.012, 0.16, 3).toNonIndexed();
  st.deleteAttribute('uv'); st.translate(x, y + 0.06, z);
  plain.push(paint(st, () => srgb(0.3, 0.5, 0.15)));
}

export function buildFlora() {
  // view-aligned plan frame of the trace camera: u to the right on screen, v away from the camera
  const az = CAMERA.az * Math.PI / 180, F = [-Math.sin(az), -Math.cos(az)], Rt = [Math.cos(az), -Math.sin(az)];
  const toW = (u, v) => [CX + u * Rt[0] + v * F[0], CZ + u * Rt[1] + v * F[1]];
  const taken = [];
  const tryPlace = (x, z, r) => { if (!isFree(x, z, r, taken)) return false; taken.push([x, z, r * 0.8]); return true; };
  // the trees the trace found, at their measured height and crown width
  for (const t of TREES) {
    if (!tryPlace(t.x, t.z, 0.5)) continue;
    const h = Math.min(6.5, Math.max(2.2, t.h));
    (h > 4.4 && t.w < 2 ? columnTree : roundTree)(t.x, t.z, h);
  }
  // round 3: a filler tree is planted only where the reference shows tree green at its crown (projected through
  // the trace camera onto TRACED.treeGrid) — measured density instead of hand-drawn regions
  const DENS = 0.12;
  const region = (n, u0, u1, v0, v1, r, make) => {
    for (let i = 0, k = 0; i < 1500 && k < n; i++) {
      const [x, z] = toW(rr(u0, u1), rr(v0, v1));
      if (refTreeDensity(x, H(x, z) + 2.4, z, r * 1.2) < DENS) continue;
      if (tryPlace(x, z, r)) { make(x, z); k++; }
    }
  };
  // the back forest behind the houses, tall columns toward the mountain
  region(13, -9, 13, 5, 16, 1.0, (x, z) => (rng() < 0.55 ? columnTree : roundTree)(x, z, rr(3.0, 4.8)));
  // the left grove around the cabin and down the left side
  region(8, -16, -6, -8, 10, 1.1, (x, z) => roundTree(x, z, rr(3.0, 4.4)));
  // the right cluster by the grey rocks
  region(5, 8, 17, -6, 8, 1.0, (x, z) => roundTree(x, z, rr(2.8, 4.2)));
  // a row down the front-left rim
  region(6, -15, -2, -17, -7, 0.9, (x, z) => { if (sFrac(x, z) > 0.7) roundTree(x, z, rr(2.6, 3.6)); else bush(x, z, rr(0.3, 0.5)); });
  // a few small ones on the front-right rim
  region(3, 2, 15, -15, -5, 0.8, (x, z) => { if (sFrac(x, z) > 0.8) roundTree(x, z, rr(1.8, 2.8)); else bush(x, z, rr(0.25, 0.45)); });
  // bushes scattered over the lawns
  for (let i = 0; i < 400; i++) {
    const [x, z] = [CX + rr(-15, 15), CZ + rr(-15, 15)];
    const r = rr(0.14, 0.3);
    if (tryPlace(x, z, r + 0.1)) bush(x, z, r);
    if (taken.length > 220) break;
  }
  // the flower garden
  for (let i = 0; i < 260; i++) {
    const G = GARDENS[i % 2], a = rng() * 6.28, d = Math.sqrt(rng()) * G.r;
    const x = G.x + Math.cos(a) * d * 1.1, z = G.z + Math.sin(a) * d * 1.1;
    if (pathDist(x, z) < 0.6) continue;
    if (rng() < 0.75) flowerClump(x, z, rr(0.25, 0.5)); else fern(x, z, rr(0.6, 1.0));
  }
  // lawn flowers: a scatter of small blue and white bells
  const blue = srgb(0.30, 0.55, 0.85), white = srgb(0.96, 0.95, 0.92), pink = srgb(0.92, 0.6, 0.65);
  for (let i = 0; i < 260; i++) {
    const x = CX + rr(-15, 15), z = CZ + rr(-15, 15);
    if (isFree(x, z, 0.05)) lawnFlower(x, z, [blue, white, pink][Math.floor(rng() * 3)]);
  }
  // near the pond: reeds
  for (let i = 0; i < 18; i++) {
    const a = rng() * 6.28, d = POND.r + rr(0.05, 0.35);
    const x = POND.x + Math.cos(a) * d, z = POND.z + Math.sin(a) * d * 0.8;
    fern(x, z, rr(0.4, 0.7));
  }
  // trees growing out of the cliff face
  const cliffPts = [];                       // round 3: keep cliff crowns apart, as separate eggs
  for (let i = 0, k = 0; i < 1500 && k < 75; i++) {
    const th = Math.atan2(Math.cos(CAMERA.az * Math.PI / 180), Math.sin(CAMERA.az * Math.PI / 180)) + rr(-1.75, 1.75), t = Math.pow(rng(), 1.2) * 0.62 + 0.04;
    const p = cliffPoint(th, t, 0.05);
    // round 3: only where the reference shows a cliff tree (crown ~1 above the root point)
    if (refTreeDensity(p.x, p.y + 0.9, p.z, 0.8) < 0.1) continue;
    if (cliffPts.some(([qx, qy, qz]) => Math.hypot(p.x - qx, (p.y - qy) * 0.8, p.z - qz) < 1.5)) continue;
    cliffPts.push([p.x, p.y, p.z]);
    k++;
    const h = rr(1.6, 2.6) * (1 - t * 0.4);
    cliffTree(p.x, p.z, h, p.y - 0.3, p.nx, p.nz);
  }

  const g = new THREE.Group();
  const cm = new THREE.Mesh(mergeGeometries(crowns), foliageMaterial());
  const tm = new THREE.Mesh(mergeGeometries(trunks), vcolMaterial({ flat: true }));
  const pm = new THREE.Mesh(mergeGeometries(plain), vcolMaterial({ flat: true, roughness: 0.7 }));
  cm.userData.cls = 'foliage';
  for (const m of [cm, tm, pm]) { m.castShadow = true; m.receiveShadow = true; g.add(m); }
  window.__floraStats = { crowns: crowns.length, trunks: trunks.length, plants: plain.length, taken: taken.length };
  return g;
}
export { sFrac, LAWN };
