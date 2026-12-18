// 3D granite, built off the main thread.
// In: the tiers (top-face outline, height, kind: 0 outcrop, 1 boulder, 2 slab) and the ground height on one x/z grid
// of spacing h. Out: a closed rock mesh with smooth normals, baked occlusion and cavity, a per-block tint, and the
// rock's top surface per column (for placing plants).
//
// Granite weathers along three joint sets, two vertical and roughly at right angles, one horizontal (sheeting):
//   - outcrops (tors): one mass first, the max of the outcrop tiers as a height field, turned into a volume per
//     level with the exact 2D Euclidean distance transform (Felzenszwalb & Huttenlocher, "Distance Transforms of
//     Sampled Functions") and weathered by a wide blur; then thin joint slots along the joint sets, each block with
//     its own small bulge or set-back, and the lips of every joint rounded (a rounded intersection of the mass
//     and the block)
//   - boulders: a faceted chunk (a rounded box cut by random planes) split by thin cracks, a smaller chunk beside it
//   - slabs (the spit): chipped plates
// Meshed with naive surface nets (Gibson, "Constrained Elastic SurfaceNets", 1998), as in the red-rock diorama.
import { makeNoise2D, hash2 } from './noise.js';

self.onmessage = (e) => {
  const t0 = performance.now();
  const out = build(e.data);
  out.ms = performance.now() - t0;
  out.version = 'monolith-3';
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
  const BID = new Uint16Array(N3);                 // block id per voxel (for the per-block tint)
  let nBlocks = 0;
  let rs = seed * 9301 + 49297;
  const rnd = () => { rs = (rs * 16807) % 2147483647; return (rs - 1) / 2147483646; };
  const R = (a, b) => a + (b - a) * rnd();
  const inPoly = (x, z, P) => {
    let inside = false;
    for (let a = 0, b = P.length - 1; a < P.length; b = a++) {
      const [xi, zi] = P[a], [xj, zj] = P[b];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
    }
    return inside;
  };
  const bbox = (P) => P.reduce((b, [x, z]) => [Math.min(b[0], x), Math.max(b[1], x), Math.min(b[2], z), Math.max(b[3], z)], [1e9, -1e9, 1e9, -1e9]);

  // ---------------------------------------------------------------- outcrops: one rounded mass, then joints
  // 1. the outcrop height field (max of the outcrop tiers) and each column's joint frame (the tier's yaw)
  const rH = new Float32Array(N2).fill(-99), yawG = new Float32Array(N2);
  for (const t of tiers) {
    if (t.kind !== 0) continue;
    const [xs, xe, zs, ze] = bbox(t.poly);
    const i0 = Math.max(0, Math.floor((xs - x0) / h)), i1 = Math.min(NX - 1, Math.ceil((xe - x0) / h));
    const j0 = Math.max(0, Math.floor((zs - z0) / h)), j1 = Math.min(NZ - 1, Math.ceil((ze - z0) / h));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const q = j * NX + i;
      if (t.top > rH[q] && inPoly(x0 + i * h, z0 + j * h, t.poly)) { rH[q] = t.top; yawG[q] = t.yaw ?? 0.1; }
    }
  }
  // 2. base volume: per level, the exact 2D distance to the slice (Felzenszwalb & Huttenlocher), capped by the top
  const din = new Float64Array(N2), dout = new Float64Array(N2), nmax = Math.max(NX, NZ);
  const tmpF = new Float64Array(nmax), tmpD = new Float64Array(nmax), vv = new Int32Array(nmax), zz = new Float64Array(nmax + 1);
  for (let k = 0; k < NY; k++) {
    const y = y0 + k * h, off = k * N2;
    let any = false;
    for (let q = 0; q < N2; q++) { const occ = rH[q] > y; din[q] = occ ? INF : 0; dout[q] = occ ? 0 : INF; if (occ) any = true; }
    if (!any) continue;
    edt2d(din, NX, NZ, tmpF, tmpD, vv, zz);
    edt2d(dout, NX, NZ, tmpF, tmpD, vv, zz);
    for (let q = 0; q < N2; q++) {
      const d2 = rH[q] > y ? (Math.sqrt(din[q]) - 0.5) * h : -(Math.sqrt(dout[q]) - 0.5) * h;
      D[off + q] = Math.max(-C, Math.min(C, Math.min(d2, rH[q] - y)));
    }
  }
  // 3. weather the whole mass: shoulders and tier edges round over (a tent of ~0.5)
  {
    const T = new Float32Array(N3);
    for (let pass = 0; pass < 2; pass++) {
      boxBlurAxis(D, T, NX, NZ, NY, 0, 2); boxBlurAxis(T, D, NX, NZ, NY, 1, 2); boxBlurAxis(D, T, NX, NZ, NY, 2, 2); D.set(T);
    }
  }
  // 4. joints: two vertical sets at right angles in the tier's frame (gently warped) and horizontal sheeting,
  // staggered per block column. Each block keeps its own small bulge or set-back, and where a joint meets the
  // surface the edge is rounded (a rounded intersection of the mass and the block), so blocks read as granite
  // pillows split by thin dark joints, not separate bricks.
  const warpA = makeNoise2D(seed * 3 + 1), warpB = makeNoise2D(seed * 3 + 2), lump = makeNoise2D(seed * 3 + 5);
  const SU = 2.3, SV = 1.9, gap = 0.045, rr = 0.2;
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    const q2 = j * NX + i;
    if (rH[q2] < -50) {                                  // air columns next to rock still need the band
      let near = false;
      for (const [a, b] of [[3, 0], [-3, 0], [0, 3], [0, -3]]) { const ii = i + a, jj = j + b; if (ii >= 0 && jj >= 0 && ii < NX && jj < NZ && rH[jj * NX + ii] > -50) { near = true; break; } }
      if (!near) continue;
    }
    const x = x0 + i * h, z = z0 + j * h, yaw = yawG[q2];
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const u = (x * c + z * s + 0.5 * warpA(x * 0.11, z * 0.11)) / SU, v = (-x * s + z * c + 0.5 * warpB(x * 0.11, z * 0.11)) / SV;
    const iu = Math.floor(u), iv = Math.floor(v);
    const eu = Math.min(u - iu, iu + 1 - u) * SU, ev = Math.min(v - iv, iv + 1 - v) * SV;
    const col = hash2(iu, iv, seed);
    const sheet = 1.15 + 0.5 * hash2(iu, iv, seed + 3);               // course height varies column to column
    for (let k = 0; k < NY; k++) {
      const q = k * N2 + q2, a0 = D[q];
      if (a0 < -0.6 || a0 > 0.75) continue;
      const y = y0 + k * h;
      const ly = y / sheet + col * 0.8, L = Math.floor(ly);
      const ey = Math.min(ly - L, L + 1 - ly) * sheet;
      // the vertical joints shift a little course to course, so long cracks wander like the reference's
      const sh = (hash2(iu, L, seed + 7) - 0.5) * 0.5;
      const eu2 = Math.max(0, eu + (eu < SU * 0.5 ? sh : -sh));
      const e = Math.min(eu2, ev, ey);
      const id = (iu * 73856093 ^ iv * 19349663 ^ L * 83492791) >>> 0;
      const hb = hash2(id & 0xffff, id >>> 16, seed + 11);
      const bulge = (hb < 0.07 ? -0.35 : (hb - 0.55) * 0.5) + 0.03 * lump(x * 1.3 + y * 0.4, z * 1.3 - y * 0.3);
      const A = a0 + bulge, B = e - gap;
      let val = Math.min(A, B);
      if (A < rr && B < rr) val = rr - Math.hypot(rr - A, rr - B);    // rounded intersection
      val = Math.max(val, a0 - 0.6);                                    // joints and missing blocks: at most 0.6 deep
      D[q] = Math.max(-C, Math.min(C, val));
      BID[q] = id & 0xffff;
    }
  }

  // ---------------------------------------------------------------- boulders and slabs: explicit blocks
  // A rounded box cut by `chips` random planes (facets) and split by `cracks` thin slots.
  function block(cx, cy, cz, bx, by, bz, yaw, r, chips = 2, cracks = 0) {
    const id = (40000 + (++nBlocks)) & 0xffff;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const cuts = [], cr = [];
    for (let n = 0; n < chips; n++) {
      if (rnd() < 0.2) continue;
      let ax = R(-1, 1), ay = R(-0.5, 1), az = R(-1, 1);
      const Ln = Math.hypot(ax, ay, az); ax /= Ln; ay /= Ln; az /= Ln;
      const reach = Math.abs(ax) * bx + Math.abs(ay) * by + Math.abs(az) * bz;
      cuts.push([ax, ay, az, reach * R(0.6, 0.85)]);
    }
    for (let n = 0; n < cracks; n++) {
      let ax = R(-1, 1), ay = R(-0.35, 0.35), az = R(-1, 1);
      const Ln = Math.hypot(ax, ay, az); ax /= Ln; ay /= Ln; az /= Ln;
      cr.push([ax, ay, az, R(-0.3, 0.3) * Math.min(bx, bz)]);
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
          let dens = -sd;
          for (const [ax, ay, az, d] of cr) {                 // a crack: a thin slot, rounded at the lips
            const t = Math.abs(lx * ax + ly * ay + lz * az - d) - 0.03;
            const rc = 0.08;
            if (dens < rc && t < rc) dens = Math.min(dens, rc - Math.hypot(rc - dens, rc - t)); else dens = Math.min(dens, t);
            dens = Math.max(dens, -sd - 0.5);
          }
          const q = (k * NZ + j) * NX + i;
          if (dens > D[q]) { D[q] = Math.min(C, dens); BID[q] = id; }
        }
      }
    }
  }
  for (const t of tiers) {
    if (t.kind === 0) continue;
    const [xs, xe, zs, ze] = bbox(t.poly);
    let gmin = 1e9;
    for (let j = Math.max(0, Math.floor((zs - z0) / h)); j <= Math.min(NZ - 1, Math.ceil((ze - z0) / h)); j++)
      for (let i = Math.max(0, Math.floor((xs - x0) / h)); i <= Math.min(NX - 1, Math.ceil((xe - x0) / h)); i++)
        if (inPoly(x0 + i * h, z0 + j * h, t.poly)) gmin = Math.min(gmin, ground[j * NX + i]);
    if (gmin > 1e8) continue;
    const top = t.top, base = Math.min(gmin, top - 0.3) - 0.35;
    const w = xe - xs, d = ze - zs, cx = (xs + xe) / 2, cz = (zs + ze) / 2;
    if (t.kind === 1) {
      // boulder: one faceted chunk split by cracks, a smaller chunk leaning on it
      block(cx, base + (top - base) / 2, cz, w * 0.47, (top - base) / 2, d * 0.45, R(-0.2, 0.2), 0.22, 10, w > 2.2 ? 2 : 1);
      if (w > 1.6) block(cx + w * R(0.18, 0.3) * (rnd() < 0.5 ? -1 : 1), base + (top - base) * 0.32, cz + d * 0.15, w * 0.22, (top - base) * 0.32, d * 0.3, R(-0.4, 0.4), 0.16, 6, 0);
      continue;
    }
    // flat slabs (the spit): plates with chipped edges, slightly tilted
    const yaw0 = t.yaw ?? 0.3, cy0 = Math.cos(yaw0), sy0 = Math.sin(yaw0);
    const ext = Math.hypot(w, d) / 2 + 1;
    for (let u = -ext; u <= ext; u += 1.6) for (let v = -ext; v <= ext; v += 1.35) {
      const uu = u + R(-0.25, 0.25), vv2 = v + R(-0.25, 0.25);
      const x = cx + uu * cy0 - vv2 * sy0, z = cz + uu * sy0 + vv2 * cy0;
      if (!inPoly(x, z, t.poly)) continue;
      const hh = (top + R(-0.12, 0.06) - base) / 2;
      block(x, base + hh, z, R(0.6, 0.95), hh, R(0.5, 0.8), yaw0 + R(-0.35, 0.35), 0.1, 3, 0);
    }
  }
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
