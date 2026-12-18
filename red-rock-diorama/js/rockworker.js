// 3D sandstone rock, built off the main thread.
// In: the rock height field (rH, the layout's rock masses with caps and the channel cut), the ground height and
// a per-column tint, all on one x/z grid of spacing h. Out: a closed rock mesh with smooth normals, baked
// occlusion and cavity, and the top surface per column (for placing plants and trees on real ledges).
//
// The rock is a signed density D (> 0 inside, ~world units) on a voxel grid:
//   - base volume: for each height level, the 2D signed distance to that level's slice of the height field
//     (exact Euclidean distance transform, Felzenszwalb & Huttenlocher, "Distance Transforms of Sampled
//     Functions", 2012), intersected with the height field's own top: D = min(d2 + strata, rH - y)
//   - strata (re-derived from the hard/soft bedding idea in glsl-studies sculpt/lib/09_strata, MIT): every bed
//     ~0.45 tall is hard (juts out as a rounded ledge) or soft (erodes back into a recess), beds dip gently,
//     and vertical joints split each bed into blocks that sit at their own depth, with a groove at every joint
//   - weathering: a two-pass box blur of D rounds every arris and shoulder
//   - the slab's cut faces are planes applied after the blur, so the diorama's sides stay crisp
// Meshed with naive surface nets (Gibson, "Constrained Elastic SurfaceNets", 1998): one vertex per crossing cell
// at the mean of its edge crossings, one quad per crossing edge.
import { makeNoise2D, voronoi, hash2 } from './noise.js';

self.onmessage = (e) => {
  const t0 = performance.now();
  const out = build(e.data);
  out.ms = performance.now() - t0;
  out.version = "faces-7";
  self.postMessage(out, [out.pos.buffer, out.nrm.buffer, out.ao.buffer, out.cav.buffer, out.tint.buffer, out.idx.buffer, out.top.buffer]);
};

const INF = 1e20;
function edt1d(f, n, d, v, z) {          // squared distance to the nearest zero of f, in cells
  let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s;
    for (;;) {
      const p = v[k];
      s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
      if (s <= z[k]) { k--; if (k < 0) { k = 0; break; } } else break;
    }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) + f[p];
  }
}
function edt2d(grid, NX, NZ, tmpF, tmpD, v, z) {   // in place: grid holds 0 at targets, INF elsewhere
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) tmpF[i] = grid[j * NX + i];
    edt1d(tmpF, NX, tmpD, v, z);
    for (let i = 0; i < NX; i++) grid[j * NX + i] = tmpD[i];
  }
  for (let i = 0; i < NX; i++) {
    for (let j = 0; j < NZ; j++) tmpF[j] = grid[j * NX + i];
    edt1d(tmpF, NZ, tmpD, v, z);
    for (let j = 0; j < NZ; j++) grid[j * NX + i] = tmpD[j];
  }
}

function boxBlurAxis(src, dst, NX, NZ, NY, axis, r) {
  const stride = axis === 0 ? 1 : axis === 1 ? NX : NX * NZ;
  const n = axis === 0 ? NX : axis === 1 ? NZ : NY;
  const w = 2 * r + 1;
  const lines = (NX * NZ * NY) / n;
  for (let l = 0; l < lines; l++) {
    let base;
    if (axis === 0) base = l * NX;
    else if (axis === 1) base = (Math.floor(l / NX) * NZ) * NX + (l % NX);
    else base = l;
    let s = 0;
    for (let t = -r; t <= r; t++) s += src[base + Math.max(0, Math.min(n - 1, t)) * stride];
    for (let t = 0; t < n; t++) {
      dst[base + t * stride] = s / w;
      s += src[base + Math.min(n - 1, t + r + 1) * stride] - src[base + Math.max(0, t - r) * stride];
    }
  }
}

function build({ rH, ground, tint2, NX, NZ, x0, z0, h, y0, S, seed, params = {} }) {
  const P = {
    // tuned to Paul's reference sheets (2026-12-17): chunky stacked blocks ~1-2 units, deep joints, soft edges
    bed: 0.95, hard: 0.08, soft: 0.06, block: 0.26, joint: 0.3, jointW: 0.1, jointScale: 0.6, stagger: 0.35,
    lump: 0.01, maxCut: 0.3, blurR: 1, clampD: 1.0, ...params,
  };
  // close the height field (max filter, then min filter): pits and slots narrower than ~0.8 between blocks fill
  // up to the lower rim, so a mass reads as one solid outcrop; walls, tops, the channel and the pool keep their shape
  {
    const CR = Math.round(0.4 / h), N2c = NX * NZ;
    const filt = (src, op) => {
      const a = new Float32Array(N2c), b = new Float32Array(N2c);
      for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
        let m = src[j * NX + i];
        for (let t = Math.max(0, i - CR); t <= Math.min(NX - 1, i + CR); t++) m = op(m, src[j * NX + t]);
        a[j * NX + i] = m;
      }
      for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
        let m = a[j * NX + i];
        for (let t = Math.max(0, j - CR); t <= Math.min(NZ - 1, j + CR); t++) m = op(m, a[t * NX + i]);
        b[j * NX + i] = m;
      }
      return b;
    };
    const closed = filt(filt(rH, Math.max), Math.min);
    for (let q = 0; q < N2c; q++) if (closed[q] > rH[q] && (closed[q] > ground[q] + 0.3)) rH[q] = closed[q];
  }
  let yTop = -1e9;
  for (let k = 0; k < rH.length; k++) if (rH[k] > yTop) yTop = rH[k];
  const NY = Math.max(4, Math.ceil((yTop + 0.6 - y0) / h) + 1);
  const N2 = NX * NZ, N3 = N2 * NY;
  const D = new Float32Array(N3);
  const n2 = makeNoise2D(seed * 7 + 101), dip = makeNoise2D(seed * 7 + 102), lumpN = makeNoise2D(seed * 7 + 103);
  // gentle dip of the beds, per column
  const bedShift = new Float32Array(N2);
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    const x = x0 + i * h, z = z0 + j * h;
    bedShift[j * NX + i] = 0.22 * dip(x * 0.09, z * 0.09) + 0.06 * dip(x * 0.4 + 9, z * 0.4);
  }
  const bedAmp = (L) => {                // per-bed character: hard beds jut out, soft beds recess
    const r = hash2(L, 77, seed);
    return r < 0.45 ? P.hard * (0.6 + 0.8 * hash2(L, 5, seed)) : -P.soft * (0.5 + 0.9 * hash2(L, 9, seed));
  };
  // the local top: the highest rock within ~0.5 units (a separable max filter), so the wall cuts can fade out
  // below the top of the wall they belong to and leave the tops whole
  const R = Math.round(0.5 / h);
  const tmpMax = new Float32Array(N2), rTop = new Float32Array(N2);
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    let m = -99; for (let t = Math.max(0, i - R); t <= Math.min(NX - 1, i + R); t++) m = Math.max(m, rH[j * NX + t]);
    tmpMax[j * NX + i] = m;
  }
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    let m = -99; for (let t = Math.max(0, j - R); t <= Math.min(NZ - 1, j + R); t++) m = Math.max(m, tmpMax[t * NX + i]);
    rTop[j * NX + i] = m;
  }
  const amps = new Float32Array(512);
  for (let L = 0; L < 512; L++) amps[L] = bedAmp(L - 64);

  const din = new Float64Array(N2), dout = new Float64Array(N2);
  const nmax = Math.max(NX, NZ);
  const tmpF = new Float64Array(nmax), tmpD = new Float64Array(nmax), vv = new Int32Array(nmax), zz = new Float64Array(nmax + 1);
  const C = P.clampD;
  const cutX = S + 0.004;
  // A cut face as rough masonry, after Paul's four-view reference: courses ~0.95 tall, blocks ~1.5 long and
  // staggered course to course, each set back by its own depth, with slotted joints. Recessed only, never proud
  // of the slab, and only above the ground line: below it the cut is the flat soil section.
  const faceCut = (d, u, y, g, face) => {
    if (d > 0.7) return d;
    const k = Math.min(1, Math.max(0, (y - (g + 0.15)) / 0.35));
    if (k <= 0) return d;
    // naturally jointed, not brickwork: blocks are cells of a stretched voronoi (wider than tall) on the face,
    // re-seeded per face; bed breaks follow a wavy line; each block sits at its own depth, a few stand proud
    const slot = (e, w) => { const t = Math.min(1, Math.max(0, (e - 0.45 * w) / (0.55 * w))); return 1 - t * t * (3 - 2 * t); };
    const yw = y + 0.22 * n2(u * 0.35 + face * 5.1, 3.7) + 0.31 * face;
    const vo = voronoi(u * 0.62 + face * 17.3, yw * 1.0, 20 + face);
    const ej = (vo.f2 - vo.f1) / 0.8;                                                  // ~world distance to a joint
    const bed = 1.0, tb = yw / bed - Math.floor(yw / bed);
    let r = 0.12 - 0.32 * hash2(vo.id1 & 0xffffff, face, seed);                       // own depth: -0.2 .. +0.12
    r -= 0.2 * Math.max(slot(ej, 0.12), 0.8 * slot(Math.min(tb, 1 - tb) * bed, 0.1)); // joints and bed breaks
    // the base sets back 0.12 (room for blocks to stand proud), fading in with the blocks above the ground line
    return d + (Math.max(r, -0.4) - 0.12) * k;
  };
  const sat = new Float64Array((NX + 1) * (NZ + 1));
  const SR = Math.round(0.7 / h);
  const solidity = (i, j) => {
    const a = Math.max(0, i - SR), b = Math.min(NX, i + SR + 1), c = Math.max(0, j - SR), d = Math.min(NZ, j + SR + 1);
    return (sat[d * (NX + 1) + b] - sat[c * (NX + 1) + b] - sat[d * (NX + 1) + a] + sat[c * (NX + 1) + a]) / ((b - a) * (d - c));
  };
  for (let k = 0; k < NY; k++) {
    const y = y0 + k * h, off = k * N2;
    let any = false;
    for (let q = 0; q < N2; q++) { const occ = rH[q] > y; din[q] = occ ? INF : 0; dout[q] = occ ? 0 : INF; if (occ) any = true; }
    if (!any) { D.fill(-C, off, off + N2); continue; }
    // how solid the rock is around each column at this level: the share of a ~0.7 box that is rock (summed-area
    // table). A straight wall is ~0.5, a thin fin or a small tower much less: cuts there are scaled down, so they
    // shape the fin instead of boring through it.
    for (let j = 0; j < NZ; j++) {
      let row = 0;
      for (let i = 0; i < NX; i++) { row += dout[j * NX + i] === 0 ? 1 : 0; sat[(j + 1) * (NX + 1) + i + 1] = sat[j * (NX + 1) + i + 1] + row; }
    }
    edt2d(din, NX, NZ, tmpF, tmpD, vv, zz);
    edt2d(dout, NX, NZ, tmpF, tmpD, vv, zz);
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
      const q = j * NX + i;
      let d2 = rH[q] > y ? (Math.sqrt(din[q]) - 0.5) * h : -(Math.sqrt(dout[q]) - 0.5) * h;
      // 0 near the top of the wall, 1 below it. Inside the rock the top is the column's own (a low terrace beside
      // a tall block must not be carved as if it were the tall block's wall); in the air beside a wall, the wall's
      let d2pre = rH[q] > y ? 1 : -1;
      const topRef = d2pre > 0 ? rH[q] : rTop[q];
      const wallK = Math.min(1, Math.max(0, (topRef - 0.15 - y) / 0.5));
      if (d2 > -0.5 && d2 < 0.7 && wallK > 0) {            // the wall band: strata, blocks, joints, lumps
        const x = x0 + i * h, z = z0 + j * h;
        // vertical joints first: the block column this point belongs to (re-seeded every couple of beds below)
        const vc = voronoi(x * P.jointScale, z * P.jointScale, 0);
        // horizontal breaks are staggered per column, so blocks stack like rough masonry, not continuous bands
        const yb = y + bedShift[q] + (hash2(vc.id1 & 0xffffff, 3, seed) - 0.5) * 2 * P.stagger;
        const Lf = yb / P.bed, L = Math.floor(Lf), t = Lf - L;
        const prof = Math.pow(Math.sin(Math.PI * t), 0.15);           // flat block face; the blur rounds top and foot
        let s = amps[(L + 64) & 511] * prof;
        const g = Math.floor(L / 2);
        const vo = g & 1 ? voronoi(x * P.jointScale + g * 3.7, z * P.jointScale - g * 2.3, g & 7) : vc;
        const e = (vo.f2 - vo.f1) / P.jointScale;                      // world distance to the joint, roughly
        s += (hash2(vo.id1 & 0xffffff, L, seed) - 0.5) * 2 * P.block * prof;   // each block at its own depth
        // joints and breaks are narrow slots (flat floor, steep sides), not V-grooves that make every block a pillow
        const slot = (d) => { const u = Math.min(1, Math.max(0, (d - 0.5 * P.jointW) / (0.5 * P.jointW))); return 1 - u * u * (3 - 2 * u); };
        s -= P.joint * slot(e);
        s += P.lump * lumpN(x * 1.2 + y * 0.41, z * 1.2 - y * 0.33) + 0.5 * P.lump * n2(x * 3.1 - y * 0.9, z * 3.1 + y * 0.7);
        s -= 0.8 * P.joint * slot(Math.min(t, 1 - t) * P.bed);          // the horizontal break between stacked blocks
        if (s < 0) { const f = solidity(i, j); const u = Math.min(1, Math.max(0, (f - 0.22) / 0.24)); s *= u * u * (3 - 2 * u); }
        s = Math.max(s, -P.maxCut);                                    // cuts add up at corners: no holes through
        d2 += s * wallK;
      }
      let tp = rH[q] - y;
      if (tp > -0.3 && tp < 0.5 && rH[q] > 0) {       // block tops: the vertical joints show as shallow cracks
        const x = x0 + i * h, z = z0 + j * h;
        const vt = voronoi(x * P.jointScale, z * P.jointScale, 0);
        const et = (vt.f2 - vt.f1) / P.jointScale;
        const u = Math.min(1, Math.max(0, (et - 0.5 * P.jointW) / (0.5 * P.jointW)));
        tp -= 0.22 * (1 - u * u * (3 - 2 * u));
      }
      // the slab's cut faces, before the blur so their blocks round like the rest of the rock
      const xw = x0 + i * h, zw = z0 + j * h;
      const fx = faceCut(cutX - Math.abs(xw), zw * Math.sign(xw) + 37.1 * (xw > 0), y, ground[q], xw > 0 ? 1 : 2);
      const fz = faceCut(cutX - Math.abs(zw), xw * Math.sign(zw) + 11.3 * (zw > 0), y, ground[q], zw > 0 ? 3 : 4);
      D[off + q] = Math.max(-C, Math.min(C, Math.min(d2, tp, fx, fz)));
    }
  }
  // weathering: round every edge (two box passes = a tent of radius 2r cells)
  const T = new Float32Array(N3);
  for (let pass = 0; pass < 2; pass++) {
    boxBlurAxis(D, T, NX, NZ, NY, 0, P.blurR);
    boxBlurAxis(T, D, NX, NZ, NY, 1, P.blurR);
    boxBlurAxis(D, T, NX, NZ, NY, 2, P.blurR);
    D.set(T);
  }
  // slab cut faces and the closed bottom, after the blur so they stay flat
  // the outer bound of the slab, after the blur: nothing stands proud of the cut planes
  for (let k = 0; k < NY; k++) {
    const y = y0 + k * h, off = k * N2;
    const bot = y - (y0 + 0.5 * h);
    for (let j = 0; j < NZ; j++) {
      const z = z0 + j * h, cz = cutX - Math.abs(z);
      for (let i = 0; i < NX; i++) {
        const x = x0 + i * h, q = off + j * NX + i;
        D[q] = Math.min(D[q], cutX - Math.abs(x), cz, bot, (y0 + (NY - 1.5) * h) - y);
      }
    }
  }

  const at = (i, j, k) => D[(k * NZ + j) * NX + i];
  function sampleD(x, y, z) {
    let fx = (x - x0) / h, fy = (y - y0) / h, fz = (z - z0) / h;
    fx = Math.max(0, Math.min(NX - 1.001, fx)); fy = Math.max(0, Math.min(NY - 1.001, fy)); fz = Math.max(0, Math.min(NZ - 1.001, fz));
    const i = Math.floor(fx), j = Math.floor(fz), k = Math.floor(fy);
    const tx = fx - i, tz = fz - j, ty = fy - k;
    const c00 = at(i, j, k) * (1 - tx) + at(i + 1, j, k) * tx, c10 = at(i, j + 1, k) * (1 - tx) + at(i + 1, j + 1, k) * tx;
    const c01 = at(i, j, k + 1) * (1 - tx) + at(i + 1, j, k + 1) * tx, c11 = at(i, j + 1, k + 1) * (1 - tx) + at(i + 1, j + 1, k + 1) * tx;
    return (c00 * (1 - tz) + c10 * tz) * (1 - ty) + (c01 * (1 - tz) + c11 * tz) * ty;
  }

  // ---------------------------------------------------------------- surface nets
  const vmap = new Int32Array(N3).fill(-1);
  const P3 = [];
  const corner = new Float32Array(8);
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const CO = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];   // (i, j, k) offsets
  for (let k = 0; k < NY - 1; k++) for (let j = 0; j < NZ - 1; j++) for (let i = 0; i < NX - 1; i++) {
    let mask = 0;
    for (let c = 0; c < 8; c++) { const v = at(i + CO[c][0], j + CO[c][1], k + CO[c][2]); corner[c] = v; if (v > 0) mask |= 1 << c; }
    if (mask === 0 || mask === 255) continue;
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (const [a, b] of EDGES) {
      const va = corner[a], vb = corner[b];
      if ((va > 0) === (vb > 0)) continue;
      const t = va / (va - vb);
      sx += CO[a][0] + (CO[b][0] - CO[a][0]) * t;
      sz += CO[a][1] + (CO[b][1] - CO[a][1]) * t;
      sy += CO[a][2] + (CO[b][2] - CO[a][2]) * t;
      n++;
    }
    vmap[(k * NZ + j) * NX + i] = P3.length / 3;
    P3.push(x0 + (i + sx / n) * h, y0 + (k + sy / n) * h, z0 + (j + sz / n) * h);
  }
  const nv = P3.length / 3;
  const pos = new Float32Array(P3);
  const nrm = new Float32Array(nv * 3);
  const e2 = h * 0.5;
  for (let v = 0; v < nv; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
    let gx = sampleD(x - e2, y, z) - sampleD(x + e2, y, z);
    let gy = sampleD(x, y - e2, z) - sampleD(x, y + e2, z);
    let gz = sampleD(x, y, z - e2) - sampleD(x, y, z + e2);
    const L = Math.hypot(gx, gy, gz) || 1;
    nrm[v * 3] = gx / L; nrm[v * 3 + 1] = gy / L; nrm[v * 3 + 2] = gz / L;
  }
  const I = [];
  const cellV = (i, j, k) => vmap[(k * NZ + j) * NX + i];
  const quad = (a, b, c, d) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    // split along the shorter diagonal, then wind so the face agrees with the field's outward normal
    const dac = (pos[a * 3] - pos[c * 3]) ** 2 + (pos[a * 3 + 1] - pos[c * 3 + 1]) ** 2 + (pos[a * 3 + 2] - pos[c * 3 + 2]) ** 2;
    const dbd = (pos[b * 3] - pos[d * 3]) ** 2 + (pos[b * 3 + 1] - pos[d * 3 + 1]) ** 2 + (pos[b * 3 + 2] - pos[d * 3 + 2]) ** 2;
    const tris = dac < dbd ? [[a, b, c], [a, c, d]] : [[a, b, d], [b, c, d]];
    for (const [p, q, r] of tris) {
      const ux = pos[q * 3] - pos[p * 3], uy = pos[q * 3 + 1] - pos[p * 3 + 1], uz = pos[q * 3 + 2] - pos[p * 3 + 2];
      const wx = pos[r * 3] - pos[p * 3], wy = pos[r * 3 + 1] - pos[p * 3 + 1], wz = pos[r * 3 + 2] - pos[p * 3 + 2];
      const fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
      const ax = nrm[p * 3] + nrm[q * 3] + nrm[r * 3], ay = nrm[p * 3 + 1] + nrm[q * 3 + 1] + nrm[r * 3 + 1], az = nrm[p * 3 + 2] + nrm[q * 3 + 2] + nrm[r * 3 + 2];
      if (fx * ax + fy * ay + fz * az >= 0) I.push(p, q, r); else I.push(p, r, q);
    }
  };
  for (let k = 1; k < NY - 1; k++) for (let j = 1; j < NZ - 1; j++) for (let i = 1; i < NX - 1; i++) {
    const s = at(i, j, k) > 0;
    if (i < NX - 1 && s !== (at(i + 1, j, k) > 0)) quad(cellV(i, j - 1, k - 1), cellV(i, j, k - 1), cellV(i, j, k), cellV(i, j - 1, k));
    if (j < NZ - 1 && s !== (at(i, j + 1, k) > 0)) quad(cellV(i - 1, j, k - 1), cellV(i, j, k - 1), cellV(i, j, k), cellV(i - 1, j, k));
    if (k < NY - 1 && s !== (at(i, j, k + 1) > 0)) quad(cellV(i - 1, j - 1, k), cellV(i, j - 1, k), cellV(i, j, k), cellV(i - 1, j, k));
  }
  const idx = new Uint32Array(I);

  // ---------------------------------------------------------------- top surface per column (rock only)
  const top = new Float32Array(N2).fill(-99);
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    for (let k = NY - 2; k >= 0; k--) {
      const a = at(i, j, k), b = at(i, j, k + 1);
      if (a > 0 && b <= 0) { top[j * NX + i] = y0 + (k + a / (a - b)) * h; break; }
    }
  }

  // ---------------------------------------------------------------- occlusion, cavity, tint per vertex
  const surf = (x, z) => {               // highest surface (rock or ground), for horizon occlusion
    const i = Math.max(0, Math.min(NX - 1, Math.round((x - x0) / h))), j = Math.max(0, Math.min(NZ - 1, Math.round((z - z0) / h)));
    return Math.max(top[j * NX + i], ground[j * NX + i]);
  };
  const ao = new Float32Array(nv), cav = new Float32Array(nv), tint = new Float32Array(nv);
  const DIRS = [];
  for (let d = 0; d < 12; d++) DIRS.push([Math.cos(d * Math.PI / 6), Math.sin(d * Math.PI / 6)]);
  const RADII = [0.25, 0.6, 1.2, 2.2, 3.6];
  for (let v = 0; v < nv; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
    const nx = nrm[v * 3], ny = nrm[v * 3 + 1], nz = nrm[v * 3 + 2];
    // near: how much rock crowds the point along its normal (Quilez-style SDF occlusion)
    let occ = 0, w = 1;
    for (const s of [0.08, 0.18, 0.36, 0.7]) {
      const d = -sampleD(x + nx * s, y + ny * s, z + nz * s);
      occ += w * Math.max(0, s - d); w *= 0.55;
    }
    const near = Math.max(0, 1 - 1.6 * occ);
    // far: horizon angles over the surrounding surface, only in directions the face looks toward
    let hz = 0, cnt = 0;
    for (const [dx, dz] of DIRS) {
      if (dx * nx + dz * nz < -0.35) continue;
      let maxS = 0;
      for (const r of RADII) {
        const sl = (surf(x + dx * r, z + dz * r) - y) / r;
        if (sl > maxS) maxS = sl;
      }
      hz += maxS / Math.sqrt(1 + maxS * maxS); cnt++;
    }
    ao[v] = near * (1 - 0.8 * (cnt ? hz / cnt : 0));
    // cavity: neighbours more inside than the point = a crease, joint or bed recess
    let m = 0;
    const r = 0.14;
    m += sampleD(x + r, y, z) + sampleD(x - r, y, z) + sampleD(x, y + r, z) + sampleD(x, y - r, z) + sampleD(x, y, z + r) + sampleD(x, y, z - r);
    cav[v] = Math.max(0, Math.min(1, (m / 6 - sampleD(x, y, z)) / 0.05));
    const ti = Math.max(0, Math.min(NX - 1, Math.round((x - x0) / h))), tj = Math.max(0, Math.min(NZ - 1, Math.round((z - z0) / h)));
    tint[v] = tint2[tj * NX + ti];
  }
  return { pos, nrm, ao, cav, tint, idx, top, NY, voxels: N3, verts: nv, tris: idx.length / 3 };
}
