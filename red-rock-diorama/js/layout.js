// The diorama's map. Two kinds of layout share one terrain builder:
//   - the reference preset (default), traced from the reference image through the calibrated camera (calib.js)
//   - generated canyons (generator.js, ?seed=N), made from a seed
// A layout is a preset object; usePreset() makes it current. Everything else reads it through the functions
// below (waterDist, massDist, massAt, riverFlow, inUpperZone) and the live bindings LIP_Z, FALL_X, FALL_BASE, UPPER.
// World: square slab x,z in [-S, S]; water surface at y = 0; the view looks from the +x,+z corner.
import { makeNoise2D, makeFbm, smoothstep, lerp, voronoi, hash2 } from './noise.js';
import { refCap } from './refcap.js';

export const S = 10;
export const BOTTOM = -1.0;      // slab underside (the reference slab is ~1 unit thick)
export const WATER_LOW = 0.0;
export const WATER_UP = 2.1;     // upper river, above the falls
export const SAND = 0.26;        // beach level
export let LIP_Z, FALL_X, FALL_BASE, UPPER;   // waterfall lip line, falls x, plunge point, upper river centreline

const n2 = makeNoise2D(7);
const fbm = makeFbm(n2);

// ---------------------------------------------------------------- the reference preset (traced)
// lower river + pool + side channel (traced shorelines)
const WATER_POLY = [
  [10.8, 10.8], [10.8, 2.19], [7.67, 1.23], [5.29, 0.59], [2.59, -0.59], [0.79, -1.29], [-0.39, -1.6],
  [-0.7, -1.55], [-1.6, -1.55], [-1.91, -1.3], [-1.82, 0.0], [-3.34, -0.21], [-5.83, -0.31], [-6.7, -0.31],
  [-8.31, -1.7], [-9.92, -5.05], [-10.8, -5.1], [-10.8, -1.35], [-9.08, -0.95], [-4.66, 1.95], [-2.59, 1.19],
  [-0.65, 2.26], [0.74, 3.44], [1.93, 2.45], [3.36, 2.57], [6.06, 3.32], [7.09, 4.26], [7.07, 5.73],
  [6.5, 7.15], [6.89, 8.72], [7.13, 10.8],
];

// upper river centreline [x, z, halfWidth], from the lip back to the far edge
const REF_UPPER = [
  [-1.15, -1.3, 1.05], [-1.6, -3.7, 1.0], [-1.6, -5.4, 1.1], [-1.24, -6.8, 1.05], [-0.95, -7.6, 1.0], [-0.9, -10.8, 1.0],
];

// rock masses: footprint polygon + a height rule (d = distance inside from the non-slab-edge outline)
const MASSES = [
  {
    name: 'left',
    poly: [[-10.8, 10.8], [0.9, 10.8], [0.6, 9.6], [-0.4, 7.9], [-0.85, 6.3], [-0.6, 5.0], [-0.8, 3.6], [-1.4, 2.3],
      [-2.59, 1.45], [-4.66, 2.15], [-9.08, -0.75], [-10.8, -1.15]],
    height(x, z, d) {
      if (d < 0.8) return 1.6;
      if (d < 1.7) return 3.0;
      if (d < 2.6) return 5.4;
      if (Math.hypot(x + 2.75, z - 7.2) < 1.35) return 8.4;   // the tall pillar with the tree
      if (x > -3.4 || z < 3.2) return 6.6;
      return 10.0;
    },
  },
  {
    name: 'centre',
    poly: [[-10.8, -10.8], [-2.65, -10.8], [-2.55, -7.5], [-2.5, -4.0], [-2.3, -2.2], [-1.98, -1.7], [-1.88, -0.12],
      [-3.34, -0.36], [-5.83, -0.46], [-6.7, -0.46], [-8.31, -1.85], [-9.92, -5.2], [-10.8, -5.3]],
    height(x, z, d) {
      if (x > -3.6 && z < -1.4) return d < 1.1 ? 3.0 : 4.2;      // upper-river bank
      if (d < 1.2) return 3.0;
      return z < -6 ? 4.7 : 4.3;
    },
  },
  {
    name: 'right',
    poly: [[10.8, 2.05], [7.67, 1.1], [5.29, 0.45], [2.59, -0.72], [0.79, -1.42], [-0.3, -1.95], [-0.55, -2.6],
      [-0.7, -4.0], [-0.45, -6.0], [-0.2, -8.0], [-0.1, -10.8], [10.8, -10.8]],
    height(x, z, d) {
      if (d < 1.3) return 3.2;
      if (d < 3.0) return 5.0;
      if (x > 5.2 && z < -2.4) return 9.8;
      if (x > 2.0 && z < -3.6) return 7.4;
      return 6.0;
    },
  },
];

// The reference image's skyline (top of the rocks, trees removed), one sample per 5 px column.
// A rock top at (x, z) cannot rise above it, so this caps the masses to the silhouette in the image.
const SKYLINE = [32, 34, 36, 39, 39, 35, 35, 36, 36, 37, 39, 41, 44, 48, 51, 53, 49, 57, 60, 60, 60, 60, 60, 60, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 88, 91, 97, 136, 133, 130, 128, 125, 122, 120, 118, 115, 112, 111, 108, 94, 82, 74, 69, 68, 68, 68, 70, 69, 67, 64, 57, 50, 48, 46, 43, 41, 37, 36, 35, 37, 35, 36, 40, 45, 44, 50, 50, 50, 50, 50, 50, 50, 72, 72, 72, 72, 72, 72, 72, 72, 72, 82, 84, 85, 90, 96, 98, 109, 110, 122, 124, 124, 145, 145, 145, 145, 145, 145, 145, 145, 145, 145, 120, 120, 120, 120, 120, 120, 120, 120, 109, 72, 70, 70, 69, 69, 68, 68, 71, 72, 48, 45, 41, 41, 42, 43, 44, 45, 47, 50, 48, 51, 49, 46, 43, 41];
export function skylineCap(x, z) {
  const px = 352 + 23 * (x - 10) - 23 * (z - 10);
  const pyGround = 514 + 11.55 * (x - 10) + 11.75 * (z - 10);
  const f = Math.max(0, Math.min(SKYLINE.length - 1.001, px / 5));
  const i = Math.floor(f), t = f - i;
  const sky = SKYLINE[i] * (1 - t) + SKYLINE[i + 1] * t;
  return (pyGround - sky) / 28;
}

// ---------------------------------------------------------------- polygon helpers
export function insidePoly(x, z, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}
const onEdge = (p) => Math.abs(p[0]) > 10.5 || Math.abs(p[1]) > 10.5;
function segDist(x, z, a, b) {
  const ex = b[0] - a[0], ez = b[1] - a[1];
  let t = ((x - a[0]) * ex + (z - a[1]) * ez) / (ex * ex + ez * ez);
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - a[0] - ex * t, z - a[1] - ez * t);
}
// distance to the outline, skipping segments that run along (outside) the slab edge
export function edgeDist(x, z, poly, skipSlab = true) {
  let best = 1e9;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    if (skipSlab && onEdge(poly[i]) && onEdge(poly[j])) continue;
    const d = segDist(x, z, poly[j], poly[i]);
    if (d < best) best = d;
  }
  return best;
}
export function signedDist(x, z, poly, skipSlab = true) {
  const d = edgeDist(x, z, poly, skipSlab);
  return insidePoly(x, z, poly) ? d : -d;
}

export function polyDist(x, z, line) {
  let best = 1e9, bx = 0, bz = 1;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1];
    const ex = b[0] - a[0], ez = b[1] - a[1];
    const L2 = ex * ex + ez * ez;
    let t = ((x - a[0]) * ex + (z - a[1]) * ez) / L2;
    t = Math.max(0, Math.min(1, t));
    const w = lerp(a[2], b[2], t);
    const d = Math.hypot(x - a[0] - ex * t, z - a[1] - ez * t) / w;
    if (d < best) { best = d; const L = Math.sqrt(L2); bx = ex / L; bz = ez / L; }
  }
  return { d: best, fx: bx, fz: bz };
}


// ---------------------------------------------------------------- ground (sand, river bed, upper channel)
export function groundAt(x, z) {
  let g = SAND + 0.05 * fbm(x * 0.4, z * 0.4, 3) + 0.015 * n2(x * 3, z * 3);
  if (massAt(x, z)) {
    // under the cliffs: solid, except where the cliff meets the river, so the water runs right up to the rock
    const sw = waterDist(x, z);
    g = sw > -1.6 ? lerp(-0.75, 0.5, smoothstep(-0.1, -1.6, sw)) : Math.max(g, 0.5);
  }

  if (z < LIP_Z) {                     // banks that hold the upper river, fading out into the rock
    const u = polyDist(x, z, UPPER);
    if (u.d < 4.5) {
      const bank = lerp(SAND, 2.6 + 0.15 * fbm(x * 0.9, z * 0.9, 2), smoothstep(4.5, 3.2, u.d));
      g = Math.max(g, lerp(1.6 + 0.05 * n2(x * 2, z * 2), bank, smoothstep(0.45, 1.25, u.d)));
    }
  }

  const sd = waterDist(x, z);
  if (sd > 0) {
    const bed = -0.86 + 0.06 * fbm(x * 0.7, z * 0.7, 2);
    let edgeH = 0.0;
    // where the river runs along a cliff, its edge is as deep as the cliff foot (no ridge at the outline)
    const nearMass = -massDist(x, z);
    if (nearMass < 1.0) edgeH = lerp(-0.75, 0.0, smoothstep(0.0, 1.0, nearMass));
    g = lerp(Math.min(g, edgeH), bed, smoothstep(0.0, 0.8, sd));
  } else if (sd > -0.9 && !massAt(x, z) && z > LIP_Z) {
    g = Math.min(g, lerp(0.0, g, smoothstep(0.0, 0.9, -sd))); // gentle beach slope into the water
    // the thin gaps between a traced shoreline and a traced cliff outline stay under water
    const nearMass = -massDist(x, z);
    if (nearMass < 0.6 && sd > -0.6) g = Math.min(g, -0.75);
  }
  return g;
}

// ---------------------------------------------------------------- sandstone: blocky columns on a voronoi cell grid
const VS = 0.7;                  // cell scale (cells ~1.4 units)
const VS2 = 1.25;                // sub-cells that step the tops into ledges
const cellCache = new Map();
const fbmB = makeFbm(makeNoise2D(29));
const capAt = (x, z) => P.cap(x, z);
function cell(id, cx, cz) {
  let c = cellCache.get(id);
  if (c) return c;
  const wx = cx / VS, wz = cz / VS;
  const r1 = hash2(id, 3, 5), r2 = hash2(id, 7, 9), r3 = hash2(id, 13, 2), r4 = hash2(id, 1, 17);
  let h = 0;
  const m = massAt(wx, wz);
  if (m && waterDist(wx, wz) < 0.1) {
    const d = P.massDepth(wx, wz, m);
    h = Math.min(m.height(wx, wz, d) + (r1 - 0.5) * 0.9 * (P.jitter ?? 1), capAt(wx, wz) - 0.1) - hash2(id, 41, 3) * 1.1 * (P.jitter ?? 1) * smoothstep(0.6, 2.2, d);
    h = Math.round(h / 0.45) * 0.45;
    if (h < 0.8 || (h < 1.4 && waterDist(wx, wz) > -1.2)) h = 0;   // no thin shelves at the water's edge
    if (P.cellVeto(wx, wz)) h = 0;
  }
  c = { h, wx, wz, tx: (r2 - 0.5) * 0.12, tz: (r3 - 0.5) * 0.12, tint: r4 };
  cellCache.set(id, c);
  return c;
}
const subCache = new Map();
function subStep(id) {
  let s = subCache.get(id);
  if (s === undefined) { const r = hash2(id, 31, 7); s = r < 0.55 ? 0 : r < 0.85 ? -0.4 : -0.85; subCache.set(id, s); }
  return s;
}
export const OUT = { rock: 0, tint: 0.5 };
const wA = makeNoise2D(61), wB = makeNoise2D(62), wC = makeNoise2D(63), wD = makeNoise2D(64);
function rockAt(x0, z0, solid = false) {   // solid: for the 3D rock, which makes its own joints and edges
  // domain warp: broken, wandering block edges plus fine vertical fluting on the walls
  const x = x0 + 0.14 * wA(x0 * 1.6, z0 * 1.6) + 0.022 * wC(x0 * 4.0, z0 * 4.0);
  const z = z0 + 0.14 * wB(x0 * 1.6, z0 * 1.6) + 0.022 * wD(x0 * 4.0, z0 * 4.0);
  const v = voronoi(x * VS, z * VS);
  const c1 = cell(v.id1, v.c1x, v.c1y), c2 = cell(v.id2, v.c2x, v.c2y);
  const h1 = c1.h > 0 ? c1.h + c1.tx * (x - c1.wx) + c1.tz * (z - c1.wz) : 0;
  const h2 = c2.h > 0 ? c2.h + c2.tx * (x - c2.wx) + c2.tz * (z - c2.wz) : 0;
  const e = v.f2 - v.f1;
  let rock = lerp((h1 + h2) * 0.5, h1, smoothstep(0.0, 0.1, e));
  if (rock <= 0) { OUT.tint = 0.5; return -99; }
  // ledges: sub-cells step down, never below the next layer
  if (rock > 1.6) {
    const s = voronoi(x * VS2, z * VS2, 3);
    const a = subStep(s.id1), b = subStep(s.id2);
    rock += lerp((a + b) * 0.5, a, smoothstep(0.0, 0.08, s.f2 - s.f1));
  }
  // pillowy tops: each block domes up in the middle and rolls over at its edges
  rock -= solid ? 0.18 * v.f1 * v.f1 : 0.55 * v.f1 * v.f1 + (1 - smoothstep(0.0, 0.32, e)) * 0.35;
  rock += (solid ? 0.04 : 0.07) * fbmB(x * 1.3, z * 1.3, 3);
  // crevices: a narrow, deep gap along every block joint (the baked occlusion turns these near-black);
  // the 3D rock cuts real joints instead
  if (!solid) {
    const groove = 1 - smoothstep(0.0, 0.045, e);
    rock -= groove * Math.min(1.1, 0.35 * Math.max(0, rock));
  }
  // never poke through what the reference shows in front of / above it
  rock = Math.min(rock, capAt(x, z) + 1.3);
  OUT.tint = c1.tint;
  return rock;
}

// the rock masses alone (no ground), with the upper channel and the falls pool cut out; -99 where there is none.
// OUT.tint carries the block's tint.
export function rockHeightAt(x, z) {
  let r = rockAt(x, z, true);
  if (z < LIP_Z) {
    const u = polyDist(x, z, UPPER);
    r = Math.min(r, 1.6 + Math.max(0, u.d - 0.55) * 2.2);
  }
  if (x > FALL_X - 1.55 && x < FALL_X + 1.5 && z >= LIP_Z && z < LIP_Z + 1.95) r = Math.min(r, 0.0);
  return r;
}

export function heightAt(x, z) {
  let g = groundAt(x, z);
  let r = rockAt(x, z);
  if (z < LIP_Z) {                   // the channel is cut through the rock
    const u = polyDist(x, z, UPPER);
    const ch = 1.6 + Math.max(0, u.d - 0.55) * 2.2;     // sloping banks, not walls
    r = Math.min(r, ch);
  }
  if (x > FALL_X - 1.55 && x < FALL_X + 1.5 && z >= LIP_Z && z < LIP_Z + 1.95) r = Math.min(r, 0.0);   // open the pool under the falls
  OUT.rock = r > g + 0.05 ? 1 : 0;
  return Math.max(g, r);
}

// ---------------------------------------------------------------- presets
export const REFERENCE = {
  name: 'reference',
  LIP_Z: -1.55, FALL_X: -1.15, FALL_BASE: [-1.12, -1.25], UPPER: REF_UPPER,
  upperZone: (x, z) => x > -3.2 && x < 0.6 && z < -1.55,
  waterDist: (x, z) => signedDist(x, z, WATER_POLY),                       // > 0 inside the lower river
  massDist(x, z) { let d = -1e9; for (const m of MASSES) d = Math.max(d, signedDist(x, z, m.poly)); return d; },   // > 0 inside rock
  massAt(x, z) { for (const m of MASSES) if (insidePoly(x, z, m.poly)) return m; return null; },
  massDepth: (x, z, m) => edgeDist(x, z, m.poly),
  cap: (x, z) => Math.min(skylineCap(x, z), refCap(x, z)),                 // never taller than the picture shows
  cellVeto: (x, z) => z > 9.3 && x < 1.0,          // the left cliff stands just back from the front-left cut
  flow: refFlow,
  traced: true,                                    // plants, boulders and caves are placed from reference pixels
};
function refFlow(x, z) {
  if (inUpperZone(x, z)) { const r = polyDist(x, z, REF_UPPER); return [-r.fx, -r.fz]; }
  const dx = x - FALL_BASE[0], dz = z - FALL_BASE[1];
  const L = Math.hypot(dx, dz) || 1;
  // side channel drains to the back-left; blend smoothly into the main current (no seam in the water)
  const k = smoothstep(-1.4, -3.2, x) * (1 - smoothstep(2.0, 3.0, z));
  const fx = lerp(dx / L, -0.92, k), fz = lerp(dz / L, -0.38, k);
  const n = Math.hypot(fx, fz) || 1;
  return [fx / n, fz / n];
}


let P = null;
const cellCache2 = () => { cellCache.clear(); subCache.clear(); };
export function usePreset(p) {
  P = p;
  ({ LIP_Z, FALL_X, FALL_BASE, UPPER } = p);
  cellCache2();
}
export const preset = () => P;
export const inUpperZone = (x, z) => P.upperZone(x, z);
export const waterDist = (x, z) => P.waterDist(x, z);
export const massDist = (x, z) => P.massDist(x, z);
export const massAt = (x, z) => P.massAt(x, z);
export const riverFlow = (x, z) => P.flow(x, z);
usePreset(REFERENCE);
