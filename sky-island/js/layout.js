// The island's plan, traced from the reference (tools/trace.py -> js/traced.js): outline, paths, what stands where,
// cliff depth and the sampled palette. World: y up, the top at y ~ 0; the default camera is the trace camera.
import * as THREE from 'three/webgpu';
import { makeNoise2D, makeFbm, smoothstep, clamp } from './noise.js';
import { TRACED } from './traced.js';

const n2 = makeNoise2D(4242), fbm = makeFbm(n2);
const n3 = makeNoise2D(99);
const M = TRACED.marks;

export const CX = TRACED.centre[0], CZ = TRACED.centre[1];

// ---------------------------------------------------------------- outline: radius from the centre per angle, from the
// traced polygon (ray / segment intersection), tabulated
const NT = 720;
const RAD = new Float32Array(NT);
{
  const P = TRACED.outline;
  for (let i = 0; i < NT; i++) {
    const th = (i / NT) * Math.PI * 2, dx = Math.cos(th), dz = Math.sin(th);
    let best = 0;
    for (let k = 0; k < P.length; k++) {
      const [ax, az] = P[k], [bx, bz] = P[(k + 1) % P.length];
      const ex = bx - ax, ez = bz - az, qx = ax - CX, qz = az - CZ;
      const den = dx * ez - dz * ex;
      if (Math.abs(den) < 1e-9) continue;
      const t = (qx * ez - qz * ex) / den, u = (qx * dz - qz * dx) / den;
      if (t > 0 && u >= 0 && u <= 1) best = Math.max(best, t);
    }
    RAD[i] = best;
  }
}
const lookup = (tab, th) => {
  let f = ((th / (Math.PI * 2)) % 1 + 1) % 1 * NT;
  const i = Math.floor(f) % NT, j = (i + 1) % NT; f -= Math.floor(f);
  return tab[i] * (1 - f) + tab[j] * f;
};
const SMOOTH = new Float32Array(NT);
for (let i = 0; i < NT; i++) { let s = 0; for (let k = -10; k <= 10; k++) s += RAD[(i + k + NT) % NT]; SMOOTH[i] = s / 21; }

export function Rsmooth(th) { return lookup(SMOOTH, th); }
// the grass edge: the traced outline plus soft scallops
export function R(th) {
  return lookup(RAD, th) * (1 + 0.008 * Math.sin(th * 29 + 1.3) + 0.012 * n3(Math.cos(th) * 6, Math.sin(th) * 6));
}
export const RX = 14, RZ = 14;

export function sFrac(x, z) {
  const th = Math.atan2(z - CZ, x - CX);
  return Math.hypot(x - CX, z - CZ) / R(th);
}

// ---------------------------------------------------------------- cliff depth per angle, from the traced bottom row
// under each visible rim point (cropped columns and the hidden back take the median)
const DEP = new Float32Array(NT);
{
  // a column the image crops at its bottom edge gives only a lower bound: the cliff there goes on below the frame
  const pts = TRACED.cliffDepth.filter((d) => d[2] > 2).map(([x, z, d, cropped]) => [Math.atan2(z - CZ, x - CX), cropped ? d * 1.3 : d]);
  const med = pts.map((p) => p[1]).sort((a, b) => a - b)[pts.length >> 1] || 8;
  for (let i = 0; i < NT; i++) {
    const th = (i / NT) * Math.PI * 2;
    let ws = 0, s = 0;
    for (const [a, d] of pts) {
      let da = Math.abs(a - th); da = Math.min(da, Math.PI * 2 - da);
      const w = Math.exp(-(da * da) / (2 * 0.12 * 0.12));
      ws += w; s += w * d;
    }
    const k = Math.min(1, ws / 1.5);
    DEP[i] = (ws > 0 ? s / ws : med) * k + med * (1 - k);
  }
}
export const depthAt = (th) => lookup(DEP, th);
export const DEPTH_MAX = Math.max(...DEP);

// ---------------------------------------------------------------- top height: flat lawns, a rise toward the mountain
export function H(x, z) {
  const s = sFrac(x, z);
  const dm = Math.hypot(x - M.mountain.x, z - M.mountain.z);
  const back = 0.9 * (1 - smoothstep(3, 9, dm));
  const swell = 0.12 * fbm(x * 0.12 + 5, z * 0.12 + 1, 3);
  return 0.05 + (back + swell) * (1 - smoothstep(0.82, 1.0, s));
}

// ---------------------------------------------------------------- paths
const P3 = (pts) => new THREE.CatmullRomCurve3(pts.map(([x, z]) => new THREE.Vector3(x, 0, z)), false, 'centripetal');
export const OLDPATH = QS0().has('oldpath');
function QS0() { return typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams(); }
export const PATHS = TRACED.paths.map((pts, i) => ({ curve: P3(pts), w: OLDPATH ? (i === 3 ? 0.8 : 0.95) : (TRACED.pathW?.[i] ?? 1.0) }));
export const PATH_SAMPLES = [];
for (const p of PATHS) for (let i = 0; i <= 200; i++) { const q = p.curve.getPoint(i / 200); PATH_SAMPLES.push([q.x, q.z, p.w / 2]); }
// round 6: the paths as a baked plan-space distance field (metres; < 0 on the path floor). The reference's paths are
// sunken flagstone channels between raised lawn pads, so the field drives both the ground height and the shader.
export const SDF = { x0: CX - 17, z0: CZ - 17, size: 34, n: 850, cap: 1.0 };
SDF.cell = SDF.size / SDF.n;
SDF.data = new Float32Array(SDF.n * SDF.n).fill(SDF.cap);
for (const p of PATHS) {
  const L = p.curve.getLength(), N = Math.ceil(L / 0.03), hw = p.w / 2, rc = Math.ceil((hw + SDF.cap) / SDF.cell);
  for (let i = 0; i <= N; i++) {
    const q = p.curve.getPoint(i / N);
    const ci = Math.round((q.x - SDF.x0) / SDF.cell), cj = Math.round((q.z - SDF.z0) / SDF.cell);
    for (let j = Math.max(0, cj - rc); j <= Math.min(SDF.n - 1, cj + rc); j++)
      for (let k = Math.max(0, ci - rc); k <= Math.min(SDF.n - 1, ci + rc); k++) {
        const d = Math.hypot(SDF.x0 + k * SDF.cell - q.x, SDF.z0 + j * SDF.cell - q.z) - hw;
        const o = j * SDF.n + k; if (d < SDF.data[o]) SDF.data[o] = d;
      }
  }
}
function pathDistExact(x, z) {
  let d = 1e9;
  for (const [px, pz, hw] of PATH_SAMPLES) d = Math.min(d, Math.hypot(x - px, z - pz) - hw);
  return d;
}
export function pathDist(x, z) {
  const r = pathDistRaster(x, z);
  return r >= SDF.cap - 1e-3 ? pathDistExact(x, z) : r;   // beyond the baked band (placement queries), exact
}
function pathDistRaster(x, z) {
  const fx = (x - SDF.x0) / SDF.cell, fz = (z - SDF.z0) / SDF.cell;
  if (fx < 0 || fz < 0 || fx >= SDF.n - 1 || fz >= SDF.n - 1) return SDF.cap;
  const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, D = SDF.data, n = SDF.n;
  return (D[j * n + i] * (1 - u) + D[j * n + i + 1] * u) * (1 - v) + (D[(j + 1) * n + i] * (1 - u) + D[(j + 1) * n + i + 1] * u) * v;
}
// the lawn pads stand PATH_DEPTH above the path floor and roll down to it over PATH_BEVEL with a pillow (quarter-circle) edge
export const PATH_DEPTH = 0.2, PATH_BEVEL = 0.26;
export function padDrop(d) {
  if (OLDPATH || d >= PATH_BEVEL) return 0;
  if (d <= 0) return -PATH_DEPTH;
  const t = 1 - d / PATH_BEVEL;
  return PATH_DEPTH * (Math.sqrt(Math.max(0, 1 - t * t)) - 1);
}
export const groundH = (x, z) => H(x, z) + padDrop(pathDistRaster(x, z));

// ---------------------------------------------------------------- features (ground points from the trace)
const ang = (a, b) => Math.atan2(b.x - a.x, b.z - a.z);
export const MOUNTAIN = { x: M.mountain.x, z: M.mountain.z, h: M.mountain.h, span: M.mountain.span };
// the cabin faces the path that leaves its porch; the cottage turns so its annex lands on the traced annex
const QS = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
// ?rotL= / ?rotR= override the house yaw (radians) for the facing sweep (tools/house_sweep.mjs)
export const HOUSE_L = { x: M.cabin.x, z: M.cabin.z, rot: QS.has('rotL') ? +QS.get('rotL') : -3.142,   // round 3: gable to the left (yaw sweep vs reference/masks/cabin-780-290.png)
  s: QS.has('sL') ? +QS.get('sL') : 1.15 };
export const HOUSE_R = { x: M.cottage.x, z: M.cottage.z, rot: QS.has('rotR') ? +QS.get('rotR') : 0, s: QS.has('sR') ? +QS.get('sR') : 1.05 };   // round 3: long red slope + lean-to to the camera (fit IoU 0.743 vs 0.674)
export const POND = { x: M.pond.x, z: M.pond.z, r: M.pond.span * 0.55 };
export const LAWN = { x: (M.table.x + M.bench.x) / 2, z: (M.table.z + M.bench.z) / 2, r: 1.6 };
export const TABLE = M.table, BENCH = M.bench, PARASOL = M.parasol, SIGN = M.sign;
export const GARDENS = [
  { x: M.gardenA.x, z: M.gardenA.z, r: M.gardenA.span * 0.55 },
  { x: M.gardenB.x, z: M.gardenB.z, r: M.gardenB.span * 0.55 },
];
export const GARDEN = GARDENS[0];
export const ROCKS = [
  { x: M.rockL1.x, z: M.rockL1.z, r: M.rockL1.span * 0.5, h: M.rockL1.h },
  { x: M.rockL2.x, z: M.rockL2.z, r: M.rockL2.span * 0.5, h: M.rockL2.h },
  { x: M.rockR.x, z: M.rockR.z, r: M.rockR.span * 0.5, h: M.rockR.h },
];
export const TREES = TRACED.trees.filter((t) => !t.cliff);
export const COLORS = TRACED.colors;
export const CAMERA = TRACED.camera;
export const TRACED_IMAGE = TRACED.image;

// keep-out circles (x, z, r) for scattered trees
export const BLOCKERS = [
  [HOUSE_L.x, HOUSE_L.z, 3.0], [HOUSE_R.x, HOUSE_R.z, 3.2], [M.annex.x, M.annex.z, 2.0],
  [POND.x, POND.z, POND.r + 0.5], [LAWN.x, LAWN.z, LAWN.r], [MOUNTAIN.x, MOUNTAIN.z, MOUNTAIN.span * 0.55],
  [PARASOL.x, PARASOL.z, 1.0],
  ...ROCKS.map((r) => [r.x, r.z, r.r + 0.3]),
  ...GARDENS.map((g) => [g.x, g.z, g.r]),
];
export function isFree(x, z, r, extra = []) {
  if (sFrac(x, z) > 0.94) return false;
  for (const [bx, bz, br] of BLOCKERS.concat(extra)) if (Math.hypot(x - bx, z - bz) < br + r) return false;
  return pathDist(x, z) > r + 0.25;
}
export { clamp };

// ---------------------------------------------------------------- round 3: world -> reference pixel through the trace
// camera (same basis as tools/trace.py), and the reference's tree-green density there (0..1, from TRACED.treeGrid)
const [IW, IH] = TRACED.image;
const CAMB = (() => {
  const a = TRACED.camera.az * Math.PI / 180, e = TRACED.camera.el * Math.PI / 180;
  const d = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const C = d.map((v, i) => TRACED.camera.target[i] + v * TRACED.camera.dist);
  const f = d.map((v) => -v);
  let r = [-f[2], 0, f[0]]; const rl = Math.hypot(r[0], r[2]); r = [r[0] / rl, 0, r[2] / rl];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  return { C, f, r, u, fy: (IH / 2) / Math.tan(TRACED.camera.fov * Math.PI / 360) };
})();
export function toRefPixel(x, y, z) {
  const { C, f, r, u, fy } = CAMB;
  const Y = [x - C[0], y - C[1], z - C[2]];
  const zc = Y[0] * f[0] + Y[1] * f[1] + Y[2] * f[2];
  return [IW / 2 + fy * (Y[0] * r[0] + Y[1] * r[1] + Y[2] * r[2]) / zc, IH / 2 - fy * (Y[0] * u[0] + Y[1] * u[1] + Y[2] * u[2]) / zc];
}
const TG = TRACED.treeGrid, GW = TG[0].length, GH = TG.length;
// mean tree-green density over a pixel disc (crown footprint); points off the image count as unknown (0.5)
export function refTreeDensity(x, y, z, radiusWorld) {
  const [px, py] = toRefPixel(x, y, z);
  const [qx] = toRefPixel(x + radiusWorld, y, z);
  const rp = Math.max(1, Math.abs(qx - px) * GW / IW);
  const gx = px * GW / IW, gy = py * GH / IH;
  if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) return 0.5;
  let s = 0, n = 0;
  for (let j = Math.floor(gy - rp); j <= gy + rp; j++) for (let i = Math.floor(gx - rp); i <= gx + rp; i++) {
    if (j < 0 || j >= GH || i < 0 || i >= GW || (i - gx) ** 2 + (j - gy) ** 2 > rp * rp) continue;
    s += +TG[j][i] / 9; n++;
  }
  return n ? s / n : 0;
}
