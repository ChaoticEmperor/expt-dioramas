// The two cottages: wooden walls (plank material), shingled gable roofs, windows, a porch on stilts, a chimney,
// and the right cottage's annex with a pale hipped roof. Built in a local frame (front = +z), then placed.
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './noise.js';
import { H, HOUSE_L, HOUSE_R } from './layout.js';
import { woodMaterial, vcolMaterial, srgb } from './mats.js';

const rng = mulberry32(2024);
const rr = (a, b) => a + (b - a) * rng();

// a part list: wood (plank shader) and plain (vertex colour)
class Kit {
  constructor() { this.wood = []; this.plain = []; }
  _paint(g, c, jitter = 0) {
    g = g.index ? g.toNonIndexed() : g;
    g.deleteAttribute('uv');
    const n = g.attributes.position.count, cc = new Float32Array(n * 3);
    const k = 1 + (rng() - 0.5) * jitter;
    for (let i = 0; i < n; i++) cc.set([c.r * k, c.g * k, c.b * k], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
    return g;
  }
  box(list, w, h, d, c, x, y, z, ry = 0, rx = 0, rz = 0, jitter = 0) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.rotateX(rx); g.rotateZ(rz); g.rotateY(ry); g.translate(x, y, z);
    (list === 'wood' ? this.wood : this.plain).push(this._paint(g, c, jitter));
  }
  geo(list, g, c, jitter = 0) { (list === 'wood' ? this.wood : this.plain).push(this._paint(g, c, jitter)); }
  build(x, z, rot, y, s = 1.15) {
    const m = new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rot), new THREE.Vector3(s, s, s));
    const out = new THREE.Group();
    const add = (parts, mat) => {
      if (!parts.length) return;
      const g = mergeGeometries(parts); g.applyMatrix4(m); g.computeVertexNormals();
      const mesh = new THREE.Mesh(g, mat); mesh.userData.cls = 'house'; mesh.castShadow = true; mesh.receiveShadow = true; out.add(mesh);
    };
    add(this.wood, woodMaterial());
    add(this.plain, vcolMaterial({ flat: true }));
    return out;
  }
}

// a triangular gable wall in the x-y plane (base width w at y=0, apex height h), thickness t, at z
function gableWall(w, h, t) {
  const s = new THREE.Shape();
  s.moveTo(-w / 2, 0); s.lineTo(w / 2, 0); s.lineTo(0, h); s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: false });
  g.translate(0, 0, -t / 2);
  return g;
}

// shingled gable roof: ridge along z, eaves at y=0, ridge at y=rh, half-width hw (eave), length L; shingle rows
function shingleRoof(kit, hw, rh, L, base, { y = 0, z = 0, rowH = 0.2, shW = 0.28, ridge = true } = {}) {
  const slope = Math.hypot(hw, rh), ang = Math.atan2(rh, hw);
  const rows = Math.ceil(slope / rowH);
  for (const side of [-1, 1]) {
    for (let r = 0; r < rows; r++) {
      const f = (r + 0.5) / rows;
      const cx = side * hw * (1 - f), cy = y + rh * f;
      let zz = -L / 2 + ((r % 2) * shW) / 2;
      while (zz < L / 2 - 0.02) {
        const w = Math.min(shW * rr(0.8, 1.15), L / 2 - zz);
        const c = base.clone().multiplyScalar(rr(0.82, 1.12));
        kit.box('plain', slope / rows * 1.25, 0.045, w - 0.025, c, cx, cy + 0.02, z + zz + w / 2, 0, 0, side * ang * -1 + (side < 0 ? 0 : 0), 0);
        zz += w;
      }
    }
  }
  if (ridge) kit.box('plain', 0.16, 0.1, L + 0.05, base.clone().multiplyScalar(0.7), 0, y + rh + 0.02, z);
}
// note: box() rotates around z by rz; for the left slope (side -1) the plank rises toward +x: rz = +ang;
// for the right slope (side +1) it rises toward -x: rz = -ang. Hence rz = -side * ang.

function windowPane(kit, x, y, z, w, h, ry = 0, frame = srgb(0.93, 0.88, 0.76)) {
  kit.box('plain', w + 0.1, h + 0.1, 0.05, frame, x, y, z, ry);
  const dx = Math.sin(ry) * 0.03, dz = Math.cos(ry) * 0.03;
  kit.box('plain', w, h, 0.05, srgb(0.17, 0.15, 0.14), x + dx, y, z + dz, ry);
  kit.box('plain', w, 0.035, 0.06, frame, x + dx, y, z + dz, ry);       // mullions
  kit.box('plain', 0.035, h, 0.06, frame, x + dx, y, z + dz, ry);
}

// ---------------------------------------------------------------- the left cabin: up on stilts with a front porch
function cabinLeft() {
  const k = new Kit();
  const wood = srgb(0.62, 0.44, 0.30), dkWood = srgb(0.42, 0.29, 0.20), roof = srgb(0.74, 0.47, 0.32);
  const W = 3.0, D = 2.6, WH = 1.85, RH = 1.75, Y0 = 0.75;
  // stilts and deck
  for (const [sx, sz] of [[-1.7, -1.4], [1.7, -1.4], [-1.7, 1.0], [1.7, 1.0], [-1.7, 2.6], [1.7, 2.6], [0, 2.6]])
    k.box('wood', 0.16, Y0 + 0.6, 0.16, dkWood, sx, (Y0 - 0.6) / 2, sz);
  k.box('wood', 3.7, 0.14, 4.3, wood, 0, Y0, 0.6);
  for (let i = -6; i <= 6; i++) k.box('plain', 0.24, 0.02, 1.55, wood.clone().multiplyScalar(rr(0.85, 1.1)), i * 0.27, Y0 + 0.08, 1.95);   // deck boards
  // porch railing and steps
  for (let i = -6; i <= 6; i++) if (Math.abs(i) > 1) k.box('wood', 0.06, 0.55, 0.06, dkWood, i * 0.28, Y0 + 0.35, 2.7);
  k.box('wood', 1.35, 0.07, 0.07, dkWood, -1.15, Y0 + 0.6, 2.7); k.box('wood', 1.35, 0.07, 0.07, dkWood, 1.15, Y0 + 0.6, 2.7);
  for (let s = 0; s < 4; s++) k.box('wood', 0.8, 0.1, 0.3, wood, 0, Y0 - 0.2 - s * 0.22, 2.9 + s * 0.28);
  // walls
  k.box('wood', W, WH, D, wood, 0, Y0 + WH / 2 + 0.07, -0.4);
  for (const zz of [-0.4 + D / 2, -0.4 - D / 2]) {
    const g = gableWall(W, RH, 0.12); g.translate(0, Y0 + WH + 0.07, zz);
    k.geo('wood', g, wood);
  }
  // corner posts
  for (const [sx, sz] of [[-W / 2, -0.4 - D / 2], [W / 2, -0.4 - D / 2], [-W / 2, -0.4 + D / 2], [W / 2, -0.4 + D / 2]])
    k.box('wood', 0.14, WH, 0.14, dkWood, sx, Y0 + WH / 2 + 0.07, sz);
  // windows and door
  windowPane(k, -0.85, Y0 + 1.05, -0.4 + D / 2 + 0.06, 0.55, 0.6);
  windowPane(k, 0.85, Y0 + 1.05, -0.4 + D / 2 + 0.06, 0.55, 0.6);
  windowPane(k, 0, Y0 + WH + 0.65, -0.4 + D / 2 + 0.08, 0.45, 0.45);
  k.box('plain', 0.62, 1.2, 0.06, srgb(0.36, 0.24, 0.16), 0, Y0 + 0.67, -0.4 + D / 2 + 0.05);
  for (const zz of [-1.0, 0.2]) { windowPane(k, W / 2 + 0.06, Y0 + 1.05, zz, 0.5, 0.55, Math.PI / 2); windowPane(k, -W / 2 - 0.06, Y0 + 1.05, zz, 0.5, 0.55, -Math.PI / 2); }
  // porch roof posts and a lean-to over the porch
  for (const sx of [-1.65, 1.65]) k.box('wood', 0.12, 1.5, 0.12, dkWood, sx, Y0 + 0.8, 2.6);
  // main roof (ridge front-back) with overhang
  const oh = 0.35;
  shingleRoof(k, W / 2 + oh, RH + oh * RH / (W / 2), D + 2 * 0.3, roof, { y: Y0 + WH + 0.07 - oh * RH / (W / 2), z: -0.4 });
  // porch lean-to
  const lw = 3.7, ld = 1.5, drop = 0.5;
  const ang = Math.atan2(drop, ld);
  for (let r = 0; r < 7; r++) {
    const f = (r + 0.5) / 7;
    let xx = -lw / 2;
    while (xx < lw / 2 - 0.02) {
      const w = Math.min(0.3 * rr(0.8, 1.15), lw / 2 - xx);
      k.box('plain', w - 0.02, 0.045, ld / 7 * 1.3, roof.clone().multiplyScalar(rr(0.8, 1.1)), xx + w / 2, Y0 + 1.7 - drop * f, 0.95 + ld * f, 0, ang);
      xx += w;
    }
  }
  // chimney
  k.box('plain', 0.45, 1.6, 0.45, srgb(0.62, 0.36, 0.26), 0.75, Y0 + WH + 1.4, -1.25);
  k.box('plain', 0.55, 0.12, 0.55, srgb(0.48, 0.30, 0.22), 0.75, Y0 + WH + 2.25, -1.25);
  // a small skylight on the roof
  k.box('plain', 0.3, 0.06, 0.4, srgb(0.92, 0.9, 0.84), 0.62, Y0 + WH + 0.95, 0.0, 0, 0, -0.85);
  return k;
}

// ---------------------------------------------------------------- the right cottage: red gable, long shingled
// lean-to on its left, and a small annex with a pale hipped roof on its right front
function cottageRight() {
  const k = new Kit();
  const wood = srgb(0.62, 0.45, 0.31), dkWood = srgb(0.43, 0.30, 0.21), red = srgb(0.78, 0.33, 0.22), shingle = srgb(0.62, 0.48, 0.36);
  const W = 3.0, D = 3.2, WH = 2.0, RH = 2.3, Y0 = 0.15;
  k.box('wood', W + 3.4, 0.3, D + 1.0, dkWood, -0.9, Y0, 0.2);                   // stone-ish base / floor
  k.box('wood', W, WH, D, wood, 0, Y0 + WH / 2 + 0.15, 0);
  for (const zz of [D / 2, -D / 2]) { const g = gableWall(W, RH, 0.12); g.translate(0, Y0 + WH + 0.15, zz); k.geo('wood', g, wood); }
  const oh = 0.3;
  shingleRoof(k, W / 2 + oh, RH + oh * RH / (W / 2), D + 0.6, red, { y: Y0 + WH + 0.15 - oh * RH / (W / 2), z: 0 });
  windowPane(k, 0, Y0 + WH + 0.75, D / 2 + 0.08, 0.5, 0.55);
  windowPane(k, -0.7, Y0 + 1.2, D / 2 + 0.06, 0.5, 0.6);
  k.box('plain', 0.6, 1.25, 0.06, srgb(0.38, 0.25, 0.17), 0.65, Y0 + 0.8, D / 2 + 0.05);
  windowPane(k, W / 2 + 0.06, Y0 + 1.2, 0.6, 0.5, 0.6, Math.PI / 2);
  // the lean-to on the left (-x): a long low shingled slope down from the wall, over posts
  const lw = 2.8, ldz = D + 0.8, top = Y0 + WH + 0.1, low = Y0 + 1.15;
  const ang = Math.atan2(top - low, lw);
  for (let r = 0; r < 10; r++) {
    const f = (r + 0.5) / 10;
    let zz = -ldz / 2;
    while (zz < ldz / 2 - 0.02) {
      const w = Math.min(0.3 * rr(0.8, 1.15), ldz / 2 - zz);
      k.box('plain', lw / 10 * 1.3, 0.045, w - 0.02, shingle.clone().multiplyScalar(rr(0.8, 1.12)), -W / 2 - lw * f, top - (top - low) * f, zz + w / 2, 0, 0, ang);
      zz += w;
    }
  }
  for (const zz of [-ldz / 2 + 0.2, 0, ldz / 2 - 0.2]) k.box('wood', 0.13, low - Y0, 0.13, dkWood, -W / 2 - lw + 0.2, (low + Y0) / 2, zz);
  k.box('wood', 0.12, 1.3, 1.6, wood, -W / 2 - lw + 0.25, Y0 + 0.7, -0.9);           // a half wall of planks under it
  // the annex on the right front, with its own little porch
  const ax = W / 2 + 0.9, az = D / 2 + 0.2, AW = 1.8, AD = 1.8, AH = 1.55;
  k.box('wood', AW, AH, AD, wood, ax, Y0 + AH / 2 + 0.15, az);
  windowPane(k, ax, Y0 + 0.95, az + AD / 2 + 0.06, 0.6, 0.6);
  windowPane(k, ax + AW / 2 + 0.06, Y0 + 0.95, az, 0.5, 0.55, Math.PI / 2);
  for (const [px, pz] of [[ax - AW / 2 - 0.05, az + AD / 2 + 0.55], [ax + AW / 2 + 0.05, az + AD / 2 + 0.55]]) k.box('wood', 0.1, AH, 0.1, dkWood, px, Y0 + AH / 2 + 0.15, pz);
  k.box('wood', AW + 0.4, 0.1, 0.8, wood, ax, Y0 + 0.2, az + AD / 2 + 0.35);
  const hip = new THREE.ConeGeometry((AW + 0.9) * 0.72, 1.15, 4, 1);
  hip.rotateY(Math.PI / 4); hip.translate(ax, Y0 + AH + 0.15 + 0.575, az + 0.2);
  k.geo('plain', hip, srgb(0.86, 0.85, 0.82));
  k.box('plain', 0.12, 0.35, 0.12, srgb(0.5, 0.4, 0.32), ax, Y0 + AH + 1.35, az + 0.2);   // finial
  // a little chimney on the annex side
  k.box('plain', 0.3, 0.9, 0.3, srgb(0.55, 0.40, 0.30), ax + 0.45, Y0 + AH + 0.9, az - 0.4);
  return k;
}

export function buildHouses() {
  const g = new THREE.Group();
  g.add(cabinLeft().build(HOUSE_L.x, HOUSE_L.z, HOUSE_L.rot, H(HOUSE_L.x, HOUSE_L.z), HOUSE_L.s));
  g.add(cottageRight().build(HOUSE_R.x, HOUSE_R.z, HOUSE_R.rot, H(HOUSE_R.x, HOUSE_R.z), HOUSE_R.s));
  return g;
}
