// 3D granite, built off the main thread.
// In: the rock height field (rH: the layout's tiers), the ground height and a per-column kind (0 outcrop,
// 1 boulder, 2 flat slab) on one x/z grid of spacing h. Out: a closed rock mesh with smooth normals, baked
// occlusion and cavity, a per-vertex block tint, and the rock's top surface per column (for placing plants).
//
// Granite weathers along three joint sets, two vertical and roughly at right angles, one horizontal (sheeting),
// so outcrops break into stacked cuboid blocks with rounded arrises (tors). Made here in four steps:
//   1. block quantisation: the plan is cut into a rotated, gently warped grid of block columns (~1.4 x 1.2);
//      each column takes the median height of the tiers under it and is dropped by one sheet now and then at an
//      edge, so outlines and tops are blocky and stepped instead of extruded polygons
//   2. base volume: for each height level, the exact 2D Euclidean distance to that level's slice of the height
//      field (Felzenszwalb & Huttenlocher, "Distance Transforms of Sampled Functions"), intersected with the top
//   3. joints: slots cut along the vertical joints (staggered a quarter block every sheet) and the horizontal
//      sheeting joints, each block set back or standing proud by its own amount
//   4. weathering: a separable box blur of the distance field rounds every arris
// Meshed with naive surface nets (Gibson, "Constrained Elastic SurfaceNets", 1998). Same pipeline as the red-rock
// diorama's sandstone worker, with granite jointing in place of strata.
import { makeNoise2D, hash2 } from './noise.js';

self.onmessage = (e) => {
  const t0 = performance.now();
  const out = build(e.data);
  out.ms = performance.now() - t0;
  out.version = 'blocks-6';
  self.postMessage(out, [out.pos.buffer, out.nrm.buffer, out.ao.buffer, out.cav.buffer, out.tint.buffer, out.idx.buffer, out.top.buffer]);
};

const INF = 1e20;
function edt1d(f, n, d, v, z) {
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
function edt2d(grid, NX, NZ, tmpF, tmpD, v, z) {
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

function build({ tiers, ground, NX, NZ, x0, z0, h, y0, yTop, seed }) {
  const N2 = NX * NZ;
  const NY = Math.max(4, Math.ceil((yTop + 0.8 - y0) / h) + 1);
  const N3 = N2 * NY;
  const C = 1.0;
  const D = new Float32Array(N3).fill(-C);
  const BID = new Uint16Array(N3);                 // which block wrote each voxel (for the per-block tint)
  let nBlocks = 0;
  let rs = seed * 9301 + 49297;
  const rnd = () => { rs = (rs * 16807) % 2147483647; return (rs - 1) / 2147483646; };
  const R = (a, b) => a + (b - a) * rnd();
  // a rounded box written into the density grid: D = max(D, -sdRoundBox)
  // chipped: up to `chips` random planes cut corners and edges off, so blocks are wedges and slabs, not cushions
  function block(cx, cy, cz, bx, by, bz, yaw, r, chips = 2) {
    const id = (++nBlocks) & 0xffff;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const cuts = [];
    for (let n = 0; n < chips; n++) {
      if (rnd() < 0.35) continue;
      let ax = R(-1, 1), ay = R(-0.6, 1), az = R(-1, 1);
      const L = Math.hypot(ax, ay, az); ax /= L; ay /= L; az /= L;
      const reach = Math.abs(ax) * bx + Math.abs(ay) * by + Math.abs(az) * bz;
      cuts.push([ax, ay, az, reach * R(0.62, 0.86)]);
    }
    const ext = Math.hypot(bx, bz) + 0.15;
    const i0 = Math.max(0, Math.floor((cx - ext - x0) / h)), i1 = Math.min(NX - 1, Math.ceil((cx + ext - x0) / h));
    const j0 = Math.max(0, Math.floor((cz - ext - z0) / h)), j1 = Math.min(NZ - 1, Math.ceil((cz + ext - z0) / h));
    const k0 = Math.max(0, Math.floor((cy - by - 0.15 - y0) / h)), k1 = Math.min(NY - 1, Math.ceil((cy + by + 0.15 - y0) / h));
    for (let k = k0; k <= k1; k++) {
      const ly = y0 + k * h - cy, qy = Math.abs(ly) - by + r;
      for (let j = j0; j <= j1; j++) {
        const dz = z0 + j * h - cz;
        for (let i = i0; i <= i1; i++) {
          const dx = x0 + i * h - cx;
          const lx = dx * c + dz * s, lz = -dx * s + dz * c;
          const qx = Math.abs(lx) - bx + r, qz = Math.abs(lz) - bz + r;
          let sd = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0) - r;
          for (const [ax, ay, az, d] of cuts) sd = Math.max(sd, lx * ax + ly * ay + lz * az - d);
          const q = (k * NZ + j) * NX + i;
          if (-sd > D[q]) { D[q] = Math.min(C, -sd); BID[q] = id; }
        }
      }
    }
  }
  // tier masks and the distance in from each tier's outline (2D EDT), for the core fill and edge tests
  const nmax = Math.max(NX, NZ);
  const tmpF = new Float64Array(nmax), tmpD = new Float64Array(nmax), vv = new Int32Array(nmax), zz = new Float64Array(nmax + 1);
  const inPoly = (x, z, P) => {
    let inside = false;
    for (let a = 0, b = P.length - 1; a < P.length; b = a++) {
      const [xi, zi] = P[a], [xj, zj] = P[b];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
    }
    return inside;
  };
  for (const t of tiers) {
    let xs = 1e9, xe = -1e9, zs = 1e9, ze = -1e9;
    for (const [x, z] of t.poly) { xs = Math.min(xs, x); xe = Math.max(xe, x); zs = Math.min(zs, z); ze = Math.max(ze, z); }
    // inside distance on the grid
    const din = new Float64Array(N2);
    let gmin = 1e9;
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
      const x = x0 + i * h, z = z0 + j * h, q = j * NX + i;
      const ins = x >= xs && x <= xe && z >= zs && z <= ze && inPoly(x, z, t.poly);
      din[q] = ins ? INF : 0;
      if (ins) gmin = Math.min(gmin, ground[q]);
    }
    if (gmin > 1e8) continue;
    edt2d(din, NX, NZ, tmpF, tmpD, vv, zz);
    const inside = (x, z) => {
      const i = Math.round((x - x0) / h), j = Math.round((z - z0) / h);
      if (i < 0 || j < 0 || i >= NX || j >= NZ) return -1;
      return Math.sqrt(din[j * NX + i]) * h;
    };
    const top = t.top, base = Math.min(gmin, top - 0.3) - 0.5;
    if (t.kind === 1) {
      // boulder: two to four big rounded blocks filling the outline, cracked apart
      const w = xe - xs, d = ze - zs, n = 1;
      for (let b = 0; b < n; b++) {
        const fx = (b + 0.5) / n;
        const bx = w / n / 2 + 0.05, bz = d / 2 * R(0.8, 0.95);
        const hgt = (top - base) * R(0.75, 1.0);
        block(xs + w * fx + R(-0.1, 0.1), base + hgt / 2, (zs + ze) / 2 + R(-0.15, 0.15), bx * 0.92, hgt / 2, bz, R(-0.15, 0.15), 0.3, 9);
      }
      block((xs + xe) / 2, base + (top - base) * 0.4, (zs + ze) / 2, (xe - xs) * 0.2, (top - base) * 0.32, (ze - zs) * 0.3, 0.3, 0.2, 3);
      block(xs + (xe - xs) * 0.78, base + (top - base) * 0.45, (zs + ze) / 2 + 0.1, (xe - xs) * 0.2, (top - base) * 0.45, (ze - zs) * 0.32, -0.2, 0.22, 4);
      continue;
    }
    const slab = t.kind === 2;
    const yaw0 = (t.yaw ?? 0.1) ;
    // small tiers (a summit) get cells sized to their outline, so at least one block always lands on them
    const span = Math.min(xe - xs, ze - zs);
    const cw = slab ? 1.7 : Math.min(2.4, span * 0.55), cd = slab ? 1.5 : Math.min(1.9, span * 0.5);
    const cy = Math.cos(yaw0), sy = Math.sin(yaw0);
    // courses from the top down
    let yt = top, course = 0;
    while (yt > base) {
      const ch = slab ? top - base : (course === 0 ? R(1.0, 1.6) : R(1.0, 2.0));
      const yb = Math.max(base, yt - ch);
      const offU = rnd(), offV = rnd();
      // grid in the tier's frame, covering its bounding box
      const cxm = (xs + xe) / 2, czm = (zs + ze) / 2, ext = Math.hypot(xe - xs, ze - zs) / 2 + 2;
      for (let u = -ext; u <= ext; u += cw) for (let v = -ext; v <= ext; v += cd) {
        const uu = u + offU * cw + R(-0.2, 0.2), vv2 = v + offV * cd + R(-0.2, 0.2);
        const x = cxm + uu * cy - vv2 * sy, z = czm + uu * sy + vv2 * cy;
        const din0 = inside(x, z);
        if (din0 <= Math.min(0.05, span * 0.02)) continue;
        const edge = din0 < 1.0;
        // the top course: blocks at the edge now and then missing; tops step block to block
        if (course === 0 && edge && rnd() < 0.12) continue;
        const big = rnd() < 0.22 ? R(1.3, 1.7) : 1;
        const bw = cw / 2 * R(0.85, 1.12) * big - 0.035, bd = cd / 2 * R(0.85, 1.12) - 0.035;
        const tj = course === 0 ? R(-0.2, 0.1) : R(-0.05, 0.05);
        const out = edge ? R(-0.18, 0.12) : 0;                       // edge blocks stand proud or sit back
        const ox = edge ? (x - cxm) / (Math.hypot(x - cxm, z - czm) + 1e-6) * out : 0, oz = edge ? (z - czm) / (Math.hypot(x - cxm, z - czm) + 1e-6) * out : 0;
        const hh = (yt + tj - yb) / 2 - 0.03;
        if (hh < 0.12) continue;
        block(x + ox, yb + hh, z + oz, bw, hh, bd, yaw0 + R(-0.22, 0.22), slab ? 0.1 : Math.min(0.17, hh * 0.3), slab ? 1 : 2);
      }
      yt = yb; course++;
      if (slab) break;
    }
    // core: fill the interior well inside the outline, so no hidden voids are meshed
    for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
      const dd = Math.sqrt(din[j * NX + i]) * h;
      if (dd < 1.1) continue;
      for (let k = 0; k < NY; k++) {
        const y = y0 + k * h;
        const v = Math.min(dd - 1.1, top - 0.9 - y, y - base);
        const q = (k * NZ + j) * NX + i;
        if (v > D[q]) D[q] = Math.min(C, v);
      }
    }
  }
  // a light weathering pass

  for (let k = 0; k < NY; k++) {
    const y = y0 + k * h, off = k * N2;
    const lim = Math.min(y - (y0 + 0.5 * h), (y0 + (NY - 1.5) * h) - y);
    if (lim < C) for (let q = 0; q < N2; q++) D[off + q] = Math.min(D[off + q], lim);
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
  const CO = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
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
    const gx = sampleD(x - e2, y, z) - sampleD(x + e2, y, z);
    const gy = sampleD(x, y - e2, z) - sampleD(x, y + e2, z);
    const gz = sampleD(x, y, z - e2) - sampleD(x, y, z + e2);
    const L = Math.hypot(gx, gy, gz) || 1;
    nrm[v * 3] = gx / L; nrm[v * 3 + 1] = gy / L; nrm[v * 3 + 2] = gz / L;
  }
  const I = [];
  const cellV = (i, j, k) => vmap[(k * NZ + j) * NX + i];
  const quad = (a, b, c, d) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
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
    if (s !== (at(i + 1, j, k) > 0)) quad(cellV(i, j - 1, k - 1), cellV(i, j, k - 1), cellV(i, j, k), cellV(i, j - 1, k));
    if (s !== (at(i, j + 1, k) > 0)) quad(cellV(i - 1, j, k - 1), cellV(i, j, k - 1), cellV(i, j, k), cellV(i - 1, j, k));
    if (s !== (at(i, j, k + 1) > 0)) quad(cellV(i - 1, j - 1, k), cellV(i, j - 1, k), cellV(i, j, k), cellV(i - 1, j, k));
  }
  const idx = new Uint32Array(I);

  // ---------------------------------------------------------------- top surface per column
  const top = new Float32Array(N2).fill(-99);
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    for (let k = NY - 2; k >= 0; k--) {
      const a = at(i, j, k), b = at(i, j, k + 1);
      if (a > 0 && b <= 0) { top[j * NX + i] = y0 + (k + a / (a - b)) * h; break; }
    }
  }

  // ---------------------------------------------------------------- occlusion, cavity, block tint per vertex
  const surf = (x, z) => {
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
    let occ = 0, w = 1;
    for (const s of [0.08, 0.18, 0.36, 0.7]) {
      const d = -sampleD(x + nx * s, y + ny * s, z + nz * s);
      occ += w * Math.max(0, s - d); w *= 0.55;
    }
    const near = Math.max(0, 1 - 1.6 * occ);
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
    ao[v] = near * (1 - 0.7 * (cnt ? hz / cnt : 0));
    const r = 0.14;
    const m = sampleD(x + r, y, z) + sampleD(x - r, y, z) + sampleD(x, y + r, z) + sampleD(x, y - r, z) + sampleD(x, y, z + r) + sampleD(x, y, z - r);
    cav[v] = Math.max(0, Math.min(1, (m / 6 - sampleD(x, y, z)) / 0.05));
    // block tint: one value per block (its column cell and sheet), so blocks differ a shade like the reference
    const ii = Math.max(0, Math.min(NX - 1, Math.round((x - nx * 0.1 - x0) / h))), jj = Math.max(0, Math.min(NZ - 1, Math.round((z - nz * 0.1 - z0) / h)));
    const kk = Math.max(0, Math.min(NY - 1, Math.round((y - ny * 0.1 - y0) / h)));
    tint[v] = hash2(BID[(kk * NZ + jj) * NX + ii], 7, seed + 33);
  }
  return { pos, nrm, ao, cav, tint, idx, top, NY, voxels: N3, verts: nv, tris: idx.length / 3 };
}
