// Plants and boulders. Hero pieces are placed where they appear in the reference image: each is given as a
// reference pixel and dropped onto the surface along the calibrated view ray. Fill (grass, small plants) is scattered.
import * as THREE from 'three/webgpu';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { attribute, positionWorld, vec3, mix, smoothstep as tslSmooth } from 'three/tsl';
import { mulberry32, makeNoise2D, smoothstep } from './noise.js';
import { lin, noise } from './tsl.js';
import { S, waterDist, massAt, FALL_X, LIP_Z, preset } from './layout.js';
import { pixelHit } from './calib.js';
import { surfaceAt } from './rocks.js';
import { sampleGround } from './terrain.js';
import { waterRocks } from './water.js';

const rng = mulberry32(4242);
const R = (a, b) => a + (b - a) * rng();
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3(), _e = new THREE.Euler();
const srgb = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);

// ---------------------------------------------------------------- reference placements [px, py, size]
const YUCCAS = [
  [80, 57, 0.7], [70, 82, 0.55], [55, 112, 0.4], [230, 120, 0.5], [360, 40, 0.6], [390, 60, 0.85], [460, 95, 0.95],
  [410, 135, 0.6], [500, 160, 0.75], [480, 155, 0.6], [425, 215, 0.5], [500, 215, 0.85], [675, 90, 0.45],
  [640, 210, 0.4], [630, 270, 0.4], [600, 175, 0.4], [690, 180, 0.35], [215, 284, 0.75], [170, 384, 1.05],
  [215, 414, 0.9], [232, 420, 0.75], [258, 414, 0.6], [280, 444, 0.75], [300, 439, 0.5], [236, 436, 0.6],
  [266, 466, 0.65], [208, 408, 0.6], [510, 374, 1.0], [372, 422, 0.35], [450, 250, 0.4], [545, 245, 0.45],
  [705, 255, 0.35], [118, 190, 0.35], [170, 200, 0.3], [330, 105, 0.45], [290, 90, 0.4],
];
const BUSHES = [
  [325, 185, 1.5], [240, 210, 1.15], [215, 236, 0.6], [575, 212, 1.15], [365, 62, 0.8], [455, 165, 0.6],
  [445, 318, 1.25], [160, 344, 1.0], [148, 356, 0.8], [182, 350, 0.75], [300, 374, 0.55], [325, 364, 0.6],
  [352, 419, 0.45], [325, 390, 0.5], [270, 352, 0.5], [560, 222, 0.7], [660, 230, 0.4], [110, 228, 0.45],
  [600, 300, 0.35], [282, 156, 0.5],
];
const TREES = [
  { px: 124, py: 140, height: 3.1, spread: 1.5, lean: [0.35, -0.1], seed: 1 },
  { px: 405, py: 84, height: 2.4, spread: 1.4, lean: [0.0, 0.1], seed: 2 },
  { px: 565, py: 205, height: 3.6, spread: 1.3, lean: [-0.15, -0.05], seed: 3 },
];
const GREY = [
  [305, 230, 0.85], [330, 242, 0.75], [292, 214, 0.6], [395, 205, 0.85], [405, 240, 1.05], [386, 262, 0.75],
  [415, 286, 0.6], [336, 330, 0.7], [560, 405, 0.75], [470, 356, 0.45], [360, 262, 0.5], [318, 258, 0.45],
  [420, 262, 0.5], [530, 400, 0.4],
];
const REDS = [
  [250, 330, 0.6], [270, 340, 0.5], [255, 378, 0.7], [276, 366, 0.5], [286, 396, 0.42], [330, 386, 0.45],
  [305, 415, 0.35], [270, 430, 0.48], [346, 440, 0.3], [240, 356, 0.5], [225, 346, 0.42], [215, 266, 0.8],
  [240, 272, 0.7], [262, 282, 0.6], [310, 352, 0.35], [292, 428, 0.3], [228, 390, 0.4], [250, 300, 0.5],
];

// ---------------------------------------------------------------- geometries
function bladeGeometry() {
  const pos = [], col = [], idx = [];
  const rows = [[0, 1.0], [0.3, 0.92], [0.6, 0.62], [0.85, 0.28], [1.0, 0.0]];
  const base = srgb(0.12, 0.30, 0.15), tip = srgb(0.62, 0.76, 0.36);
  rows.forEach(([y, w], r) => {
    const hw = 0.5 * w;
    const c = base.clone().lerp(tip, Math.pow(y, 1.3));
    pos.push(-hw, y, 0, 0, y, hw * 0.6, hw, y, 0);
    for (let k = 0; k < 3; k++) col.push(c.r, c.g, c.b);
    if (r > 0) {
      const a = (r - 1) * 3, b = r * 3;
      idx.push(a, b, a + 1, a + 1, b, b + 1, a + 1, b + 1, a + 2, a + 2, b + 1, b + 2);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// a small folded leaf: two triangles creased along the midrib, darker at the stem
function leafCardGeometry() {
  const pos = [0, -0.5, 0, -0.22, 0, 0.06, 0, 0.5, 0, 0.22, 0, 0.06, 0, 0, -0.04];
  const col = [0.7, 0.7, 0.7, 1, 1, 1, 1.1, 1.1, 1.1, 1, 1, 1, 0.9, 0.9, 0.9];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex([0, 1, 4, 1, 2, 4, 0, 4, 3, 4, 2, 3]);
  g.computeVertexNormals();
  return g;
}

export function boulderGeometry(seed) {
  const n = makeNoise2D(seed), r = mulberry32(seed);
  let g = new THREE.IcosahedronGeometry(1, 4);
  g.deleteAttribute('normal'); g.deleteAttribute('uv');
  g = mergeVertices(g);
  const planes = [];
  for (let i = 0; i < 5; i++) planes.push([new THREE.Vector3(r() - 0.5, (r() - 0.2) * 0.7, r() - 0.5).normalize(), 0.7 + r() * 0.2]);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    _p.fromBufferAttribute(p, i);
    _p.multiplyScalar(1 + 0.14 * n(_p.x * 1.2 + _p.y, _p.z * 1.2 - _p.y) + 0.03 * n(_p.x * 4 + 9, _p.z * 4 + _p.y * 3));
    for (const [nv, d] of planes) { const t = _p.dot(nv); if (t > d) _p.addScaledVector(nv, (d - t) * 0.85); }
    if (_p.y < -0.3) _p.y = -0.3 + (_p.y + 0.3) * 0.3;
    p.setXYZ(i, _p.x, _p.y, _p.z);
  }
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- helpers
function dryAt(x, z) {
  return Math.abs(x) < S - 0.2 && Math.abs(z) < S - 0.2 && surfaceAt(x, z) > 0.12 && waterDist(x, z) < -0.15;
}
const onPixel = (px, py) => pixelHit(px, py, surfaceAt);

// Hero placements for a generated canyon, by rule: trees at cliff-top edges leaning out over the drop, yuccas and
// bushes on dry flats, grey boulders along the waterline, red stones on the beaches.
function generatedHeroes() {
  const g = mulberry32(preset().seed * 7 + 1);
  const G = (a, b) => a + (b - a) * g();
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]];
  const drop = (x, y, z) => {                              // the steepest fall within 0.9 units, and its direction
    let best = 0, dir = [0, 0];
    for (const [a, b] of DIRS) { const d = y - surfaceAt(x + a * 0.9, z + b * 0.9); if (d > best) { best = d; dir = [a, b]; } }
    return { d: best, dir };
  };
  const pick = (n, ok, extra = () => []) => {
    const out = [];
    for (let k = 0; k < 6000 && out.length < n; k++) {
      const x = G(-S + 0.6, S - 0.6), z = G(-S + 0.6, S - 0.6), y = surfaceAt(x, z);
      if (ok(x, y, z) && out.every((o) => Math.hypot(o[0] - x, o[2] - z) > 0.6)) out.push([x, y, z, ...extra(x, y, z)]);
    }
    return out;
  };
  const flat = (x, y, z) => drop(x, y, z).d < 0.25;
  return {
    trees: pick(3, (x, y, z) => dryAt(x, z) && y > 2.2 && Math.abs(x) < 8 && Math.abs(z) < 8 && drop(x, y, z).d > 1.2
      && 514 + 11.55 * (x - 10) + 11.75 * (z - 10) - 28 * (y + 3.8) > 8,          // the whole tree inside the default frame
      (x, y, z) => { const { dir } = drop(x, y, z); return [[dir[0] * 0.35, dir[1] * 0.35]]; }),
    yuccas: pick(36, (x, y, z) => dryAt(x, z) && y > 0.05 && flat(x, y, z), () => [G(0.35, 0.95)]),
    bushes: pick(20, (x, y, z) => dryAt(x, z) && y > 0.05 && flat(x, y, z), () => [G(0.45, 1.3)]),
    grey: pick(14, (x, y, z) => { const w = waterDist(x, z); return w > -0.9 && w < 0.05 && y < 1.0; }, () => [G(0.45, 1.05)]),
    reds: pick(18, (x, y, z) => dryAt(x, z) && y < 0.6 && !massAt(x, z), () => [G(0.3, 0.8)]),
  };
}

export function buildFlora(rockMaterial) {
  const group = new THREE.Group();
  const blades = [], leaves = [], boulders = [], barkGeos = [], soil = [];

  const yucca = (x, y, z, size) => {
    const n = Math.floor(110 + size * 110);
    const tint = new THREE.Color(R(0.85, 1.0), R(0.95, 1.08), R(0.8, 0.95));
    const r = size * 1.15;
    for (let i = 0; i < n; i++) {
      const phi = Math.acos(1 - rng() * 1.3);
      blades.push({ x: x + R(-0.03, 0.03), y: y - 0.04, z: z + R(-0.03, 0.03), yaw: R(0, 6.283), pitch: phi * 0.98,
        len: r * R(0.8, 1.15) * (1 - phi * 0.12), w: r * R(0.07, 0.095), tint });
    }
  };
  const bush = (x, y, z, size, color) => {
    const n = Math.floor(160 + size * size * 420);
    const base = color || srgb(R(0.50, 0.60), R(0.68, 0.76), R(0.22, 0.30));
    const rad = size * 0.5;
    for (let i = 0; i < n; i++) {
      const u = rng() * 6.283, v = Math.acos(1 - rng() * 1.05), rr = rad * Math.cbrt(R(0.35, 1));
      const lx = Math.sin(v) * Math.cos(u) * rr, ly = Math.cos(v) * rr * 0.85, lz = Math.sin(v) * Math.sin(u) * rr;
      const shade = 0.75 + 0.35 * (ly / rad) + R(-0.08, 0.08);
      leaves.push({ x: x + lx, y: y + ly + rad * 0.15, z: z + lz, s: R(0.07, 0.11),
        c: base.clone().multiplyScalar(shade).offsetHSL(R(-0.02, 0.02), 0, 0) });
    }
  };
  // A tapered bark segment from a to b.
  const UP = new THREE.Vector3(0, 1, 0);
  const segment = (a, b, r0, r1, sides = 7) => {
    const d = b.clone().sub(a), len = d.length();
    if (len < 1e-4) return;
    const g = new THREE.CylinderGeometry(r1, r0, len, sides, 1);
    g.translate(0, len / 2, 0);
    _q.setFromUnitVectors(UP, d.normalize());
    g.applyMatrix4(_m.compose(a, _q, _s.set(1, 1, 1)));
    barkGeos.push(g);
  };
  // Trees on canyon ledges root where sand and litter collect in a pocket on the rock: settle on the flattest spot
  // near the requested one, then lean out over the open drop and curve back up toward the light, with a flared
  // base, roots that grip the rock and drape over the ledge edge, and a pocket of darker soil, grass and pebbles.
  const tree = (x0, y0, z0, t) => {
    const local = mulberry32(t.seed * 97);
    const LR = (a, b) => a + (b - a) * local();
    const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]];
    let site = null;
    for (let k = 0; k < 48; k++) {                       // sunflower spiral of candidate spots
      const a = k * 2.39996, r = 0.7 * Math.sqrt(k / 48);
      const x = x0 + Math.cos(a) * r, z = z0 + Math.sin(a) * r, y = surfaceAt(x, z);
      let rough = 0;
      for (const [dx, dz] of DIRS) rough = Math.max(rough, Math.abs(y - surfaceAt(x + dx * 0.22, z + dz * 0.22)));
      const score = rough + Math.abs(y - y0) * 0.5 + r * 0.3;
      if (!site || score < site.score) site = { x, y, z, score };
    }
    const { x, y, z } = site;
    let drop = 0, out = [t.lean[0], t.lean[1]];              // lean toward the biggest drop nearby (the open air)
    for (const [dx, dz] of DIRS) { const d = y - surfaceAt(x + dx, z + dz); if (d > drop) { drop = d; out = [dx, dz]; } }
    const L = new THREE.Vector3(out[0], 0, out[1]).normalize();
    const H = t.height * 0.42;
    const base = new THREE.Vector3(x, y, z);
    // flared base, sunk into the pocket
    segment(base.clone().add(new THREE.Vector3(0, -0.15, 0)), base.clone().add(new THREE.Vector3(0, 0.1, 0)), 0.17, 0.11, 8);
    // trunk: out of the crack, then up
    let p = base.clone().add(new THREE.Vector3(0, 0.05, 0)), dir = null, rad = 0.11;
    for (const k of [0.95, 0.55, 0.2]) {
      dir = L.clone().multiplyScalar(k).add(UP).normalize();
      const q = p.clone().addScaledVector(dir, H * 0.42);
      segment(p, q, rad, rad * 0.85); p = q; rad *= 0.85;
    }
    // roots: follow the rock surface outward; at the ledge edge, bend down the face
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * 6.283 + LR(-0.3, 0.3);
      const ca = Math.cos(a), sa = Math.sin(a);
      let prev = base.clone().add(new THREE.Vector3(0, 0.05, 0)), r = 0.055, over = 0;
      for (let k = 0; k < 7 && r > 0.008; k++) {
        let nx = prev.x + ca * 0.12, nz = prev.z + sa * 0.12, ny = surfaceAt(nx, nz) + 0.012;
        if (ny < prev.y - 0.22 || over) { nx = prev.x + ca * 0.01; nz = prev.z + sa * 0.01; ny = prev.y - 0.08; over++; }   // short, hugging the face
        const next = new THREE.Vector3(nx, ny, nz);
        segment(prev, next, r, r * 0.72, 5);
        prev = next; r *= 0.72;
        if (over > 1) break;
      }
    }
    // soil pocket, grass and pebbles at the foot
    soil.push([x, z, 0.6]);
    (window.__trees ||= []).push([+x.toFixed(2), +y.toFixed(2), +z.toFixed(2)]);   // debug: where each tree rooted
    const tint = new THREE.Color(R(1.0, 1.2), R(0.95, 1.1), R(0.7, 0.85));
    for (let c = 0; c < 4; c++) {
      const a = LR(0, 6.283), rr = LR(0.18, 0.42), gx = x + Math.cos(a) * rr, gz = z + Math.sin(a) * rr, gy = surfaceAt(gx, gz);
      if (Math.abs(gy - y) > 0.12) continue;
      for (let i = 0; i < 9; i++) blades.push({ x: gx + LR(-0.06, 0.06), y: gy - 0.02, z: gz + LR(-0.06, 0.06), yaw: LR(0, 6.283), pitch: LR(0, 0.7), len: LR(0.1, 0.22), w: 0.024, tint });
    }
    for (let c = 0; c < 4; c++) {
      const a = LR(0, 6.283), rr = LR(0.25, 0.5), bx = x + Math.cos(a) * rr, bz = z + Math.sin(a) * rr, by = surfaceAt(bx, bz);
      if (Math.abs(by - y) < 0.12) addBoulder(bx, by, bz, LR(0.05, 0.09), srgb(0.6, 0.5, 0.42));
    }
    // crown
    const tips = [];
    const branch = (start, d, len, r0, depth) => {
      const end = start.clone().addScaledVector(d, len);
      segment(start, end, r0, r0 * 0.7);
      if (depth === 0) { tips.push(end); return; }
      const kids = depth >= 3 ? 2 : 2 + (local() < 0.5 ? 1 : 0);
      for (let k = 0; k < kids; k++) {
        const nd = d.clone().applyAxisAngle(new THREE.Vector3(LR(-1, 1), 0, LR(-1, 1)).normalize(), LR(0.35, 0.8));
        nd.y = Math.max(nd.y, 0.3); nd.normalize();
        branch(end, nd, len * LR(0.6, 0.8), r0 * 0.62, depth - 1);
      }
    };
    branch(p, dir, H * 0.6, rad, 3);
    const green = srgb(0.64, 0.72, 0.36);
    const cr = t.spread * 0.42;
    for (const tip of tips) {
      const n = Math.floor(LR(80, 120));
      for (let i = 0; i < n; i++) {
        const u = local() * 6.283, v = Math.acos(1 - local() * 1.6), rr = cr * Math.cbrt(local());
        const ly = Math.cos(v) * rr * 0.55;
        leaves.push({ x: tip.x + Math.sin(v) * Math.cos(u) * rr, y: tip.y + ly + 0.05, z: tip.z + Math.sin(v) * Math.sin(u) * rr,
          s: LR(0.06, 0.1), c: green.clone().multiplyScalar(0.78 + 0.4 * ((ly / cr) * 0.5 + 0.5) + LR(-0.06, 0.06)) });
      }
    }
  };
  // hero spots traced from the picture can land just off the slab, where the view ray grazes its edge: drop them
  const onSlab = (x, z, margin = 0.15) => Math.abs(x) < S - margin && Math.abs(z) < S - margin;
  // ... and where the ray hits a cliff face instead of a top, the plant would stick to the wall: drop those too
  const onFlat = (x, y, z, r = 0.2) => [[r, 0], [-r, 0], [0, r], [0, -r]].every(([dx, dz]) => surfaceAt(x + dx, z + dz) > y - 0.3);
  const addBoulder = (x, y, z, s, c) => {
    if (!onSlab(x, z, s * 0.6)) return;
    boulders.push({ x, y: y - s * 0.12, z, s, c: c.clone().offsetHSL(R(-0.01, 0.01), R(-0.05, 0.05), R(-0.04, 0.04)) });
    if (y < 0.15) waterRocks.push([x, z, y + s * 0.5, s]);
  };

  const grey = srgb(0.66, 0.60, 0.50), red = srgb(0.84, 0.44, 0.27);
  if (preset().traced) {                                   // the reference: hero pieces where the picture has them
    for (const t of TREES) { const [x, y, z] = onPixel(t.px, t.py); if (onSlab(x, z)) tree(x, y, z, t); }   // trees may root on a ledge at a cliff edge, as in the reference
    for (const [px, py, s] of YUCCAS) { const [x, y, z] = onPixel(px, py); if (y > 0.05 && onSlab(x, z, s * 0.5) && onFlat(x, y, z)) yucca(x, y, z, s); }
    for (const [px, py, s] of BUSHES) { const [x, y, z] = onPixel(px, py); if (y > 0.05 && onSlab(x, z, s * 0.5) && onFlat(x, y, z)) bush(x, y, z, s); }
    for (const [px, py, s] of GREY) { const [x, y, z] = onPixel(px, py); addBoulder(x, y, z, s * 0.55, grey.clone().lerp(red, 0.15)); }
    for (const [px, py, s] of REDS) { const [x, y, z] = onPixel(px, py); addBoulder(x, y, z, s * 0.5, red); }
  } else {                                                  // a generated canyon: the same cast, placed by rule
    const h = generatedHeroes();
    h.trees.forEach(([x, y, z, lean], i) => tree(x, y, z, { height: R(2.4, 3.6), spread: R(1.2, 1.5), lean, seed: i + 1 }));
    for (const [x, y, z, s] of h.yuccas) yucca(x, y, z, s);
    for (const [x, y, z, s] of h.bushes) bush(x, y, z, s);
    for (const [x, y, z, s] of h.grey) addBoulder(x, y, z, s * 0.55, grey.clone().lerp(red, 0.15));
    for (const [x, y, z, s] of h.reds) addBoulder(x, y, z, s * 0.5, red);
  }
  const tan = srgb(0.62, 0.56, 0.48);
  for (let i = -2; i <= 2; i++) {                       // rock step under the upper tier
    boulders.push({ x: FALL_X + i * 0.45 + R(-0.1, 0.1), y: 0.5 + R(0, 0.15), z: LIP_Z + 0.22, s: R(0.42, 0.55), c: tan.clone().offsetHSL(0, 0, R(-0.05, 0.05)) });
  }
  let piled = 0;
  for (let k = 0; k < 400 && piled < 46; k++) {              // heaped boulders either side of the falls, leaving the curtain clear
    const side = rng() < 0.5 ? -1 : 1;
    const x = FALL_X + side * R(1.85, 2.8), z = LIP_Z + R(-0.5, 1.1);   // clear of the main curtain (1.3 half-width at its foot, plus a boulder)
    const s = R(0.22, 0.5);
    piled++;
    const yb = sampleGround(x, z);
    if (yb > 3.2) continue;
    addBoulder(x, Math.max(yb, -0.4), z, s, (rng() < 0.75 ? tan : grey).clone().lerp(red, R(0, 0.2)));
  }

  // scattered fill on flat dry ground and rock tops
  for (let k = 0; k < 3200; k++) {
    const x = R(-S + 0.3, S - 0.3), z = R(-S + 0.3, S - 0.3);
    if (!dryAt(x, z)) continue;
    const top = surfaceAt(x, z);
    let flat = true;
    for (const [dx, dz] of [[0.25, 0], [-0.25, 0], [0, 0.25], [0, -0.25]]) if (Math.abs(surfaceAt(x + dx, z + dz) - top) > 0.08) flat = false;
    if (!flat) continue;
    if (rng() < 0.75) {
      const n = Math.floor(R(8, 16)), size = R(0.14, 0.26);
      const tint = new THREE.Color(R(1.05, 1.3), R(1.0, 1.15), R(0.7, 0.9));
      for (let i = 0; i < n; i++) blades.push({ x: x + R(-0.06, 0.06), y: top - 0.02, z: z + R(-0.06, 0.06), yaw: R(0, 6.283), pitch: R(0, 0.75), len: size * R(0.6, 1.1), w: size * 0.12, tint });
    } else if (top > 1.0 && rng() < 0.6) yucca(x, top, z, R(0.3, 0.5));
    else if (top > 1.0) bush(x, top, z, R(0.3, 0.5));
  }
  for (let k = 0; k < 260; k++) {
    const x = R(-1.5, 5), z = R(3.5, 10);
    if (!dryAt(x, z) || surfaceAt(x, z) > 0.8 || waterDist(x, z) > -0.8) continue;
    if (rng() < 0.05) bush(x, surfaceAt(x, z), z, R(0.45, 0.8));
    else if (rng() < 0.3) {                                   // grass clumps around the planting
      const tint = new THREE.Color(R(1.05, 1.3), R(1.0, 1.15), R(0.7, 0.9));
      for (let i = 0; i < 14; i++) blades.push({ x: x + R(-0.12, 0.12), y: surfaceAt(x, z) - 0.02, z: z + R(-0.12, 0.12), yaw: R(0, 6.283), pitch: R(0, 0.8), len: R(0.12, 0.3), w: 0.028, tint });
    }
    else if (rng() < 0.06) yucca(x, surfaceAt(x, z), z, R(0.4, 0.7));
  }
  for (let k = 0; k < 400; k++) {
    const x = R(-3, 9), z = R(1, 10);
    if (!dryAt(x, z) || massAt(x, z) || surfaceAt(x, z) > 0.6) continue;
    if (rng() < 0.18) addBoulder(x, surfaceAt(x, z), z, R(0.06, 0.16), red);
  }

  const bladeMesh = new THREE.InstancedMesh(bladeGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }), blades.length);
  blades.forEach((b, i) => {
    _q.setFromEuler(_e.set(b.pitch, b.yaw, 0, 'YXZ'));
    bladeMesh.setMatrixAt(i, _m.compose(_p.set(b.x, b.y, b.z), _q, _s.set(b.w, b.len, b.w)));
    bladeMesh.setColorAt(i, b.tint);
  });
  bladeMesh.castShadow = true; bladeMesh.receiveShadow = true;

  const leafMesh = new THREE.InstancedMesh(leafCardGeometry(), new THREE.MeshStandardMaterial({ roughness: 0.65, side: THREE.DoubleSide, vertexColors: true }), leaves.length);
  leaves.forEach((l, i) => {
    _q.setFromEuler(_e.set(R(0, 6), R(0, 6), R(0, 6)));
    leafMesh.setMatrixAt(i, _m.compose(_p.set(l.x, l.y, l.z), _q, _s.set(l.s, l.s, l.s)));
    leafMesh.setColorAt(i, l.c);
  });
  leafMesh.castShadow = true; leafMesh.receiveShadow = true;

  const bark = new THREE.Mesh(mergeGeometries(barkGeos), new THREE.MeshStandardMaterial({ color: srgb(0.62, 0.55, 0.47), roughness: 0.9 }));   // weathered desert bark
  bark.castShadow = true; bark.receiveShadow = true;

  [boulderGeometry(3), boulderGeometry(17), boulderGeometry(41)].forEach((geo, gi) => {
    const list = boulders.filter((_, i) => i % 3 === gi);
    const im = new THREE.InstancedMesh(geo, rockMaterial, list.length);
    list.forEach((b, i) => {
      _q.setFromEuler(_e.set(R(-0.25, 0.25), R(0, 6.3), R(-0.25, 0.25)));
      im.setMatrixAt(i, _m.compose(_p.set(b.x, b.y, b.z), _q, _s.set(b.s * R(1.0, 1.3), b.s * R(0.7, 0.95), b.s * R(0.95, 1.2))));
      im.setColorAt(i, b.c);
    });
    im.castShadow = true; im.receiveShadow = true;
    group.add(im);
  });

  group.add(bladeMesh, leafMesh, bark);
  if (soil.length) group.add(soilPockets(soil));
  console.log(`[flora] ${blades.length} blades, ${leaves.length} leaf clumps, ${boulders.length} boulders`);
  return group;
}

// Darker soil pockets draped over the rock under the trees: a small disc whose vertices follow the surface,
// fading out at its rim; triangles that would bridge a drop (a ledge edge) are left out.
function soilPockets(list) {
  const pos = [], fade = [], idx = [];
  const N = 16;
  for (const [cx, cz, R] of list) {
    const base = pos.length / 3, hs = [];
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const u = (i / N) * 2 - 1, v = (j / N) * 2 - 1, x = cx + u * R, z = cz + v * R, y = surfaceAt(x, z);
      pos.push(x, y + 0.014, z); hs.push(y);
      fade.push(1 - smoothstep(0.45, 1.0, Math.hypot(u, v)));
    }
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, b = a + 1, c = a + N + 1, d = c + 1;
      const lo = Math.min(hs[a], hs[b], hs[c], hs[d]), hi = Math.max(hs[a], hs[b], hs[c], hs[d]);
      if (hi - lo > 0.12 || Math.max(fade[base + a], fade[base + b], fade[base + c], fade[base + d]) <= 0) continue;
      idx.push(base + a, base + c, base + b, base + b, base + c, base + d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aFade', new THREE.Float32BufferAttribute(fade, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 1, metalness: 0, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
  const n = noise(positionWorld.mul(7.0));
  m.colorNode = mix(lin(0.40, 0.26, 0.16), lin(0.55, 0.40, 0.26), tslSmooth(-0.3, 0.5, n));
  m.opacityNode = attribute('aFade', 'float').mul(n.mul(0.25).add(0.8)).clamp(0, 1).mul(0.85);
  const mesh = new THREE.Mesh(g, m);
  mesh.receiveShadow = true;
  return mesh;
}
