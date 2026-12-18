// The island body: the grass top with its rounded, drooping lip; the faceted earth cliff that tapers to a point;
// the pale crystal spikes hanging from it; the grey mountain at the back and the boulder outcrops.
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32, makeNoise2D, smoothstep } from './noise.js';
import { R, Rsmooth, H, CX, CZ, MOUNTAIN, ROCKS, CAMERA, depthAt, DEPTH_MAX, isFree, toRefPixel } from './layout.js';
import { TRACED } from './traced.js';
import { grassMaterial, rockMaterial, srgb } from './mats.js';

const rng = mulberry32(31337);
const rr = (a, b) => a + (b - a) * rng();
const nA = makeNoise2D(7), nB = makeNoise2D(8);

export const DEPTH = DEPTH_MAX;           // the deepest traced point under the rim
const LIP = 0.42;                         // the grass lip's radius

// cliff profile: radius fraction at depth fraction t (0 = rim, 1 = tip) — near-vertical walls that round into a
// tapering underside
export const WALL = 0.8;
export function profile(t) {
  // a near-vertical wall down to the traced depth (t = WALL), then a short rounded underside to the tip
  if (t < WALL) return 1 - 0.08 * t / WALL;
  const u = (t - WALL) / (1 - WALL);
  return 0.92 * Math.pow(Math.max(0, 1 - Math.pow(u, 1.3)), 0.55);
}
// vertical columns: an angular ridge pattern that slowly drifts with depth
function column(th, t) {
  return 0.055 * nA(Math.cos(th) * 7 + t * 1.2, Math.sin(th) * 7 + t * 0.8) + 0.03 * nB(th * 11, t * 3);
}
// a point on the cliff face, plus its outward direction
export function cliffPoint(th, t, out = 0) {
  const p = profile(t), r = Rsmooth(th) * 0.985 * p * (1 + column(th, t)) + out;
  // the wall follows the traced depth under each rim point; the underside converges on one tip
  // the wall reaches the traced depth under each rim point at t = WALL; the underside converges on one tip
  const dw = depthAt(th), tip = DEPTH_MAX + 3.5;
  const y = t <= WALL ? -0.28 - dw * t / WALL : -0.28 - dw - (tip - dw) * Math.pow((t - WALL) / (1 - WALL), 1.2);
  return {
    x: CX + Math.cos(th) * r, y, z: CZ + Math.sin(th) * r,
    nx: Math.cos(th), nz: Math.sin(th),
  };
}

// ---------------------------------------------------------------- grass top
function grassTop() {
  const NA = 360, NS = 48, K = 7;
  const pos = [], idx = [];
  const rows = NS + K + 2;                  // centre..edge (NS+1), the lip (K), the tuck (1)
  for (let a = 0; a < NA; a++) {
    const th = (a / NA) * Math.PI * 2;
    const c = Math.cos(th), s = Math.sin(th), Re = R(th);
    const ex = CX + c * Re, ez = CZ + s * Re, hr = H(ex, ez);
    // the grass hangs over the cliff in soft scallops
    const drip = 0.12 + 0.22 * Math.max(0, nA(c * 5 + 2, s * 5 - 1)) + 0.08 * Math.max(0, Math.sin(th * 31));
    for (let i = 0; i <= NS; i++) {
      const f = Math.pow(i / NS, 0.8) * (1 - 0.02);
      const x = CX + c * Re * f, z = CZ + s * Re * f;
      pos.push(x, H(x, z), z);
    }
    for (let k = 1; k <= K; k++) {                    // roll over the edge: a quarter-circle and a little beyond
      const ph = (k / K) * Math.PI * 0.62;
      const o = LIP * Math.sin(ph) - 0.02 * Re, dn = LIP * (1 - Math.cos(ph)) * (1 + drip * 1.8 * (k / K));
      pos.push(ex + c * o - c * 0.03, hr - dn, ez + s * o - s * 0.03);
    }
    pos.push(ex - c * 0.25, hr - 0.62 - drip, ez - s * 0.25);   // tuck under, behind the cliff top
  }
  for (let a = 0; a < NA; a++) {
    const a2 = (a + 1) % NA;
    for (let i = 0; i < rows - 1; i++) {
      const p0 = a * rows + i, p1 = a2 * rows + i;
      idx.push(p0, p1, p0 + 1, p1, p1 + 1, p0 + 1);   // counter-clockwise seen from above
    }
  }
  // centre cap
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const m = new THREE.Mesh(g, grassMaterial());
  m.userData.cls = 'grass';
  m.receiveShadow = true;
  return m;
}

// ---------------------------------------------------------------- faceted cliff
function cliff() {
  // tall vertical prism facets like the reference: columns keep their angle and their push in or out all the way
  // down (a column is a flat face), rows are few and break only slightly
  const NA = 120, NV = 12;
  const colOut = Array.from({ length: NA }, () => rr(-0.35, 0.35)), colAng = Array.from({ length: NA }, () => rr(-0.2, 0.2));
  const pts = [];
  for (let j = 0; j <= NV; j++) {
    const row = [];
    const t = Math.pow(j / NV, 1.0);
    for (let a = 0; a < NA; a++) {
      const mid = j > 0 && j < NV;
      const th = ((a + colAng[a] + (mid ? rr(-0.06, 0.06) : 0)) / NA) * Math.PI * 2;
      const p = cliffPoint(th, t, j === 0 ? 0 : (colOut[a] + rr(-0.06, 0.06)) * profile(t));
      row.push([p.x, p.y + (mid ? rr(-0.35, 0.35) : 0), p.z]);
    }
    pts.push(row);
  }
  const tip = cliffPoint(0, 1); tip.y -= 0.6;
  const pos = [], col = [];
  const brown = srgb(0.66, 0.47, 0.32), tan = srgb(0.86, 0.70, 0.52), dark = srgb(0.48, 0.33, 0.22);
  let quadK = null;
  const tri = (A, B, C) => {
    pos.push(...A, ...B, ...C);
    const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2], vx = C[0] - A[0], vy = C[1] - A[1], vz = C[2] - A[2];
    let ny = uz * vx - ux * vz; const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
    ny /= Math.hypot(nx, ny, nz) || 1;
    const k = quadK ?? rng();
    const c = brown.clone().lerp(tan, Math.max(0, ny) * 0.8 + 0.25 * k).lerp(dark, Math.max(0, -ny) * 0.5 + (k < 0.15 ? 0.3 : 0));
    for (let q = 0; q < 3; q++) col.push(c.r, c.g, c.b);
  };
  for (let j = 0; j < NV; j++) {
    for (let a = 0; a < NA; a++) {
      const a2 = (a + 1) % NA;
      const A = pts[j][a], B = pts[j][a2], C = pts[j + 1][a], D = pts[j + 1][a2];
      quadK = rng(); tri(A, B, C); tri(B, D, C); quadK = null;   // outward-facing
    }
  }
  for (let a = 0; a < NA; a++) tri(pts[NV][a], pts[NV][(a + 1) % NA], [tip.x, tip.y, tip.z]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}

// angular blocks stuck into the cliff face, so it reads as stacked chunks rather than one skin
function cliffBlocks() {
  const parts = [];
  const brown = srgb(0.68, 0.49, 0.33), tan = srgb(0.86, 0.70, 0.52);
  for (let i = 0; i < 70; i++) {
    const th = rng() * Math.PI * 2, t = 0.15 + Math.pow(rng(), 1.2) * 0.6;
    const p = cliffPoint(th, t, -0.32);
    const s = (0.35 + rng() * 0.6) * (1 - t * 0.5);
    const g = new THREE.BoxGeometry(1, 1, 1, 1, 2, 1).toNonIndexed();
    { const q = g.attributes.position, jm = new Map();
      for (let v = 0; v < q.count; v++) {
        const key = `${q.getX(v).toFixed(2)},${q.getY(v).toFixed(2)},${q.getZ(v).toFixed(2)}`;
        if (!jm.has(key)) jm.set(key, [rr(-0.18, 0.18), rr(-0.12, 0.12), rr(-0.15, 0.15)]);
        const j = jm.get(key), top = q.getY(v) > 0.4 ? 0.6 : 1;
        q.setXYZ(v, (q.getX(v) + j[0]) * top, q.getY(v) + j[1], q.getZ(v) + j[2] + (q.getZ(v) > 0 && q.getY(v) > -0.4 ? 0.12 : 0));
      } }
    g.scale(s * rr(0.8, 1.5), s * rr(1.4, 2.8), s * rr(0.45, 0.7));
    g.rotateY(-th + Math.PI / 2 + rr(-0.4, 0.4));
    g.rotateZ(rr(-0.15, 0.15));
    g.translate(p.x, Math.min(p.y, -0.9 - s * 1.4), p.z);
    const c = brown.clone().lerp(tan, rng() * 0.6);
    const n = g.attributes.position.count, cc = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) { const k = 0.9 + 0.2 * rng(); cc.set([c.r * k, c.g * k, c.b * k], v * 3); }
    g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
    g.deleteAttribute('uv'); g.deleteAttribute('normal');
    parts.push(g);
  }
  const g = mergeGeometries(parts); g.computeVertexNormals();
  return g;
}

// trial G: long vertical rock columns (prisms with a chisel tip) laid over the wall, as in the reference's strata
function prism(len, w, d, sides, r, tipLen) {
  // an irregular n-gon extruded straight down, the last `tipLen` tapering to a chisel point
  const ring = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2 + (r() - 0.5) * 0.5;
    ring.push([Math.cos(a) * w * (0.8 + 0.4 * r()), Math.sin(a) * d * (0.8 + 0.4 * r())]);
  }
  const tipOff = [(r() - 0.5) * w * 0.6, (r() - 0.5) * d * 0.4];
  const y1 = -(len - tipLen), y2 = -len;
  const pos = [];
  const quad = (A, B, C, D) => pos.push(...A, ...B, ...C, ...B, ...D, ...C);
  for (let i = 0; i < sides; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % sides];
    quad([ax, 0, az], [bx, 0, bz], [ax, y1, az], [bx, y1, bz]);
    // taper
    const T = [tipOff[0], y2, tipOff[1]];
    pos.push(ax, y1, az, bx, y1, bz, ...T);
    pos.push(0, 0, 0, bx, 0, bz, ax, 0, az);          // cap
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return g;
}
function cliffColumns() {
  const parts = [];
  const r = mulberry32(4242);
  const brown = srgb(0.66, 0.47, 0.32), tan = srgb(0.88, 0.72, 0.54), dark = srgb(0.50, 0.35, 0.24);
  const N = 260;
  for (let i = 0; i < N; i++) {
    const th = (i / N) * Math.PI * 2 + (r() - 0.5) * 0.03;
    const tier = r() < 0.55 ? 0 : 1;
    const t0 = tier === 0 ? r() * 0.12 : 0.3 + r() * 0.35;
    const t1 = Math.min(0.97, t0 + (tier === 0 ? 0.35 + r() * 0.35 : 0.3 + r() * 0.35));
    const a = cliffPoint(th, t0, 0), b = cliffPoint(th, t1, 0);
    const len = a.y - b.y;
    if (len < 0.8) continue;
    const w = 0.35 + r() * 0.45;
    const g = prism(len, w, w * (0.5 + r() * 0.3), r() < 0.5 ? 5 : 6, r, Math.min(len * 0.35, 0.6 + r() * 1.4));
    // lean with the wall: the column runs from a toward b
    const dx = b.x - a.x, dz = b.z - a.z;
    const out = (r() - 0.35) * 0.35 - 0.05;
    const m = new THREE.Matrix4();
    const yAxis = new THREE.Vector3(-dx, len, -dz).normalize();
    const nrm = new THREE.Vector3(Math.cos(th), 0, Math.sin(th));
    const xAxis = new THREE.Vector3().crossVectors(yAxis, nrm).normalize();
    const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
    m.makeBasis(xAxis, yAxis, zAxis);
    m.scale(new THREE.Vector3(1, Math.hypot(dx, len, dz) / len, 1));
    m.setPosition(a.x + nrm.x * out, a.y + (tier === 0 ? -0.2 : 0), a.z + nrm.z * out);
    g.applyMatrix4(m);
    const k = r();
    const c = brown.clone().lerp(tan, 0.2 + k * 0.6).lerp(dark, k < 0.12 ? 0.4 : 0);
    const n = g.attributes.position.count, cc = new Float32Array(n * 3);
    for (let v = 0; v < n; v += 3) { const s = 0.85 + 0.3 * r(); for (let q = 0; q < 3; q++) cc.set([c.r * s, c.g * s, c.b * s], (v + q) * 3); }
    g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
    parts.push(g);
  }
  const g = mergeGeometries(parts); g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- crystals: long pale faceted spikes
function spike(len, rad, sides = 5) {
  const g = new THREE.ConeGeometry(rad, len, sides, 2, false).toNonIndexed();
  g.rotateX(Math.PI);                                   // point down
  g.translate(0, -len / 2, 0);
  const p = g.attributes.position;
  const jit = new Map();
  for (let i = 0; i < p.count; i++) {                   // jitter shared corners the same way, keeping it watertight
    const key = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
    if (!jit.has(key)) jit.set(key, [rr(-0.12, 0.12) * rad, rr(-0.06, 0.06) * len, rr(-0.12, 0.12) * rad]);
    const j = jit.get(key), tipK = p.getY(i) < -len * 0.98 ? 0 : 1;
    p.setXYZ(i, p.getX(i) + j[0] * tipK, p.getY(i) + j[1] * tipK, p.getZ(i) + j[2] * tipK);
  }
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  const n = p.count, cc = new Float32Array(n * 3);
  const cream = srgb(0.95, 0.92, 0.84), shade = srgb(0.80, 0.80, 0.76);
  for (let i = 0; i < n; i += 3) {
    const c = cream.clone().lerp(shade, rng() * 0.5);
    for (let q = 0; q < 3; q++) cc.set([c.r, c.g, c.b], (i + q) * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
  return g;
}
function crystals() {
  const parts = [];
  const put = (g, x, y, z, tiltOut, th, spin = rng() * 6.28) => {
    g.rotateY(spin);
    g.rotateZ(tiltOut);                                    // lean the tip outward (+x before the turn below)
    g.rotateY(-th);
    g.translate(x, y, z);
    parts.push(g);
  };
  // round 3: the crystals measured in the reference (TRACED.crystalsPx: top pixel, tip pixel, width px). Each top
  // pixel is matched to the nearest projected point of the real cliff surface (search over angle x depth), then the
  // length and radius come from the pixel extents at that depth (pixels per world unit through the trace camera).
  const cand = [];
  for (let i = 0; i < 360; i++) for (let k = 1; k <= 18; k++) {
    const th = i / 360 * Math.PI * 2, t = k / 20, q = cliffPoint(th, t, 0.2);
    const [px, py] = toRefPixel(q.x, q.y, q.z);
    cand.push([px, py, th, q, t]);
  }
  for (const [[tx, ty], [bx, by], wpx] of TRACED.crystalsPx) {
    let best = null, bd = 1e9;
    for (const c of cand) { const d = (c[0] - tx) ** 2 + (c[1] - ty) ** 2; if (d < bd) { bd = d; best = c; } }
    const [, , th, q] = best;
    const pyPerUnit = toRefPixel(q.x, q.y - 1, q.z)[1] - toRefPixel(q.x, q.y, q.z)[1];
    const pxPerUnit = Math.abs(toRefPixel(q.x + 1, q.y, q.z)[0] - toRefPixel(q.x, q.y, q.z)[0]) || pyPerUnit;
    const len = (by - ty) / pyPerUnit * 1.08, rad = wpx / pxPerUnit * 0.5;
    const g = spike(len, rad, rng() < 0.5 ? 5 : 6);
    put(g, q.x, q.y + len * 0.1, q.z, rr(0.04, 0.12), th);
    // the hidden back side (inferred, not in the reference): a smaller mirror of each measured crystal
    const tb = best[4], thb = th + Math.PI + rr(-0.2, 0.2), qb = cliffPoint(thb, tb, 0.2);
    put(spike(len * 0.7, rad * 0.75, rng() < 0.5 ? 5 : 6), qb.x, qb.y + len * 0.07, qb.z, rr(0.04, 0.12), thb);
  }
  // the hanging cluster under the tip
  const tip = cliffPoint(0, 1);
  for (let i = 0; i < 4; i++) {
    const th = rng() * 6.28, d = rr(0.4, 3.0), t = 0.8 + rng() * 0.15;
    const p = cliffPoint(th, t, -0.4);
    const len = rr(4, 7.5);
    const g = spike(len, len * rr(0.15, 0.2));
    put(g, p.x * 0.6 + tip.x * 0.4 + Math.cos(th) * d * 0.2, p.y + 0.6, p.z * 0.6 + tip.z * 0.4 + Math.sin(th) * d * 0.2, rr(0.05, 0.3), th);
  }
  const g = mergeGeometries(parts); g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- mountain and outcrops: pale grey, faceted
function rockLump(radius, height, seed, sides = 7, rows = 4) {
  const g = new THREE.CylinderGeometry(0.22, 1, 1, sides, rows, false).toNonIndexed();
  const p = g.attributes.position, r = mulberry32(seed), jit = new Map();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
    if (!jit.has(key)) jit.set(key, [r() - 0.5, r() - 0.5, r() - 0.5]);
    const j = jit.get(key), u = y + 0.5;                // 0 base, 1 top
    const bulge = Math.sin(Math.PI * Math.min(1, u * 1.15)) * 0.25 + 1;
    p.setXYZ(i, (x * bulge + j[0] * 0.35 * (1 - u * 0.5)) * radius, u * height + j[1] * 0.12 * height * (u > 0.01 && u < 0.99 ? 1 : 0), (z * bulge + j[2] * 0.35 * (1 - u * 0.5)) * radius);
  }
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  const cc = new Float32Array(p.count * 3), a = srgb(0.70, 0.71, 0.69), b = srgb(0.86, 0.86, 0.83), d = srgb(0.55, 0.57, 0.56);
  for (let i = 0; i < p.count; i += 3) {
    const c = a.clone().lerp(b, r() * 0.7).lerp(d, r() < 0.2 ? 0.5 : 0);
    for (let q = 0; q < 3; q++) cc.set([c.r, c.g, c.b], (i + q) * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
  return g;
}
function boulder(s, seed) {
  const g = new THREE.IcosahedronGeometry(1, 1).toNonIndexed();
  const p = g.attributes.position, r = mulberry32(seed), jit = new Map();
  for (let i = 0; i < p.count; i++) {
    const key = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
    if (!jit.has(key)) jit.set(key, 0.8 + 0.4 * r());
    const k = jit.get(key);
    p.setXYZ(i, p.getX(i) * k * s[0], Math.max(-0.2, p.getY(i)) * k * s[1], p.getZ(i) * k * s[2]);
  }
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  const cc = new Float32Array(p.count * 3), a = srgb(0.68, 0.70, 0.68), b = srgb(0.85, 0.85, 0.82);
  for (let i = 0; i < p.count; i += 3) { const c = a.clone().lerp(b, r()); for (let q = 0; q < 3; q++) cc.set([c.r, c.g, c.b], (i + q) * 3); }
  g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
  return g;
}
function rocks() {
  const parts = [];
  const place = (g, x, z, rotY = 0, sink = 0.3) => { g.rotateY(rotY); g.translate(x, H(x, z) - sink, z); parts.push(g); };
  // the mountain: a tall main spire with a shoulder
  const ms = MOUNTAIN.span / 2, mh = MOUNTAIN.h;
  if (location.search.includes('oldspire')) {
  place(rockLump(ms * 0.95, mh * 0.9, 11, 9, 6), MOUNTAIN.x, MOUNTAIN.z, 0.3);
  place(rockLump(ms * 0.65, mh * 0.7, 12, 7, 4), MOUNTAIN.x + ms * 0.7, MOUNTAIN.z + ms * 0.3, 1.1);
  place(rockLump(ms * 0.45, mh * 0.55, 13, 6, 3), MOUNTAIN.x - ms * 0.6, MOUNTAIN.z + ms * 0.4, 2.0);
  } else {
    // trial G: the spire as a cluster of tall vertical crags (the cliff's prism kit, flipped to point up)
    const r = mulberry32(777);
    const a = srgb(0.70, 0.71, 0.69), b = srgb(0.88, 0.88, 0.85), d = srgb(0.55, 0.57, 0.56);
    const crag = (dx, dz, h, w) => {
      const g = prism(h, w, w * (0.7 + 0.3 * r()), r() < 0.5 ? 5 : 6, r, h * (0.25 + 0.2 * r()));
      g.rotateX(Math.PI);
      g.rotateZ((r() - 0.5) * 0.12); g.rotateX((r() - 0.5) * 0.12);
      g.rotateY(r() * 6.28);
      const n = g.attributes.position.count, cc = new Float32Array(n * 3);
      for (let v = 0; v < n; v += 3) { const c = a.clone().lerp(b, r() * 0.8).lerp(d, r() < 0.18 ? 0.5 : 0); for (let q = 0; q < 3; q++) cc.set([c.r, c.g, c.b], (v + q) * 3); }
      g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
      place(g, MOUNTAIN.x + dx, MOUNTAIN.z + dz, 0, 0.4);
    };
    crag(0, 0, mh * 1.0, ms * 0.5);
    crag(ms * 0.35, ms * 0.1, mh * 0.85, ms * 0.42);
    crag(-ms * 0.3, ms * 0.15, mh * 0.75, ms * 0.4);
    crag(ms * 0.75, ms * 0.35, mh * 0.62, ms * 0.38);
    crag(-ms * 0.65, ms * 0.4, mh * 0.5, ms * 0.36);
    crag(ms * 0.1, -ms * 0.35, mh * 0.55, ms * 0.4);
    crag(-ms * 0.25, -ms * 0.3, mh * 0.4, ms * 0.38);
    crag(ms * 0.5, -ms * 0.2, mh * 0.38, ms * 0.34);
  }
  // outcrops: a few big blocky boulders each
  for (const [k, o] of ROCKS.entries()) {
    const n = 4;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 6.28 + k, d = i === 0 ? 0 : o.r * rr(0.45, 0.75);
      const h = i === 0 ? o.h * 0.8 : o.h * rr(0.4, 0.65);
      place(boulder([o.r * rr(0.7, 0.9), h, o.r * rr(0.6, 0.8)], 100 + k * 10 + i), o.x + Math.cos(a) * d, o.z + Math.sin(a) * d * 0.7, rng() * 6, 0.1);
    }
  }
  // a few loose stones in the grass
  for (let i = 0, n = 0; i < 300 && n < 6; i++) {
    const x = CX + rr(-12, 12), z = CZ + rr(-12, 12), s = rr(0.3, 0.5);
    if (!isFree(x, z, s + 0.3)) continue;
    place(boulder([s * 1.2, s, s], 300 + i), x, z, rng() * 6, 0.05); n++;
  }
  const g = mergeGeometries(parts); g.computeVertexNormals();
  return g;
}

export function buildIsland() {
  const group = new THREE.Group();
  group.add(grassTop());
  const rmat = rockMaterial();
  const cl = new THREE.Mesh(mergeGeometries([cliff(), cliffBlocks()]), rmat);
  cl.castShadow = true; cl.receiveShadow = true;
  const cmat = rockMaterial(); cmat.side = THREE.DoubleSide;
  const cols = new THREE.Mesh(cliffColumns(), cmat);
  cols.castShadow = true; cols.receiveShadow = true; cols.userData.cls = 'cliff';
  group.add(cols);
  const lmat = rockMaterial('light');
  cl.userData.cls = 'cliff';
  const cr = new THREE.Mesh(crystals(), lmat);
  cr.userData.cls = 'light';
  cr.castShadow = true; cr.receiveShadow = true;
  const rk = new THREE.Mesh(rocks(), rockMaterial('rock'));
  rk.userData.cls = 'rock';
  rk.castShadow = true; rk.receiveShadow = true;
  group.add(cl, cr, rk);
  return group;
}
export { smoothstep };
