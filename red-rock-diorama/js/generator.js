// Seeded canyon generator: makes a layout preset (see layout.js) in the reference's style from a seed.
//   - a waterfall drops from an upper river (a channel wandering back to the far edge) into a plunge pool
//   - the lower river leaves the pool in a main arm that widens toward the front edges, sometimes with a side arm
//   - shorelines wobble with noise; sand beaches form in patches; everything else is sandstone
//   - rock rises in terraces back from the water (tier widths and heights from the seed), to mesas that are
//     taller toward the back of the slab, with the odd pillar; banks stay low along the upper river
//   - nothing in front of the river may hide it from the default camera: a height cap is computed from the view
//     direction, as the reference's caps were computed from its picture
// The terrain, blocks, plants and water are then built by the same code as the reference.
import { mulberry32, makeNoise2D, makeFbm, smoothstep, lerp, clamp } from './noise.js';
import { S, polyDist } from './layout.js';

// Catmull-Rom through control points [x, z, w], n samples per span
function spline(pts, n = 10) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
    for (let k = 0; k < n; k++) {
      const t = k / n, t2 = t * t, t3 = t2 * t;
      out.push([0, 1, 2].map((c) => 0.5 * (2 * p1[c] + (-p0[c] + p2[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3)));
    }
  }
  out.push(pts[pts.length - 1].slice());
  return out;
}

// signed distance to a river band (> 0 inside) and the downstream direction at the nearest point
function band(x, z, line) {
  let best = -1e9, tx = 1, tz = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1];
    const ex = b[0] - a[0], ez = b[1] - a[1], L2 = ex * ex + ez * ez;
    const t = clamp(((x - a[0]) * ex + (z - a[1]) * ez) / L2, 0, 1);
    const sd = lerp(a[2], b[2], t) - Math.hypot(x - a[0] - ex * t, z - a[1] - ez * t);
    if (sd > best) { best = sd; const L = Math.sqrt(L2); tx = ex / L; tz = ez / L; }
  }
  return { sd: best, tx, tz };
}

export function generateCanyon(seed) {
  const rng = mulberry32(seed * 9973 + 17);
  const R = (a, b) => a + (b - a) * rng();
  const n2 = makeNoise2D(seed * 13 + 5), fbm = makeFbm(n2);

  const FALL_X = R(-3.0, 1.2), LIP_Z = R(-3.0, -0.9);
  const FALL_BASE = [FALL_X + 0.03, LIP_Z + 0.3];
  const C = [FALL_X, LIP_Z + 1.2];                        // centre of the plunge pool
  const poolR = R(1.6, 2.1);

  // upper river, from the lip back to the far edge
  const UPPER = [[FALL_X, LIP_Z + 0.25, R(0.95, 1.1)]];
  let ux = FALL_X;
  for (let z = LIP_Z - 2.2; z > -9.6; z -= R(1.6, 2.4)) {
    ux = clamp(ux + R(-0.8, 0.8), FALL_X - 1.8, FALL_X + 1.8);
    UPPER.push([ux, z, R(0.95, 1.15)]);
  }
  UPPER.push([ux + R(-0.4, 0.4), -10.8, R(0.95, 1.1)]);
  const upperZone = (x, z) => z < LIP_Z && polyDist(x, z, UPPER).d < 2.4;

  // main arm: from the pool out through the right or the front edge, widening as it goes
  const toRight = rng() < 0.5;
  const E = toRight ? [S + 1.5, R(0.5, 7)] : [R(0.5, 7), S + 1.5];
  const dx = E[0] - C[0], dz = E[1] - C[1], L = Math.hypot(dx, dz), px = -dz / L, pz = dx / L;
  const bend = (t, amp) => {
    const off = R(-amp, amp);
    return [C[0] + dx * t + px * off, Math.max(C[1] + dz * t + pz * off, LIP_Z + 0.9)];
  };
  const main = spline([[...C, 1.5], [...bend(0.33, 2.0), R(1.4, 2.2)], [...bend(0.66, 2.5), R(1.6, 2.8)], [...E, R(2.0, 3.4)]]);
  const arms = [main];
  // side arm: out to the left edge, clear of the upper river
  if (rng() < 0.65) {
    const zE = clamp(LIP_Z + R(-3, 4), -8.5, 8.5);
    arms.push(spline([[...C, 1.1], [FALL_X - 3.2, LIP_Z + R(1.0, 2.0), R(0.8, 1.1)], [(FALL_X - 3.2 - S) / 2, lerp(LIP_Z + 1.5, zE, 0.6) + R(-1, 1), R(0.8, 1.2)], [-S - 1.5, zE, R(0.9, 1.3)]]));
  }

  const lowerRaw = (x, z) => {
    let sd = poolR - Math.hypot(x - C[0], z - C[1]);
    for (const a of arms) sd = Math.max(sd, band(x, z, a).sd);
    return sd + 0.3 * n2(x * 0.45, z * 0.45) + 0.1 * n2(x * 1.3 + 8, z * 1.3);
  };
  // the lower river stops at the lip line: behind it the upper river's channel takes over
  const waterDist = (x, z) => { const sd = lowerRaw(x, z); return upperZone(x, z) ? Math.min(sd, z - LIP_Z) : sd; };
  // sand beaches in patches, likelier toward the front of the slab, none right beside the falls
  const front = (x, z) => smoothstep(2, 14, x + z);
  const beach = (x, z) => 3.6 * smoothstep(0.0 - 0.35 * front(x, z), 0.3, fbm(x * 0.16 + 40, z * 0.16, 2)) * smoothstep(2.5, 5.0, Math.hypot(x - C[0], z - C[1]));
  const massDist = (x, z) => -waterDist(x, z) - beach(x, z) - 0.25;

  // view cap: march from each cell away from the camera; rock may not rise much above the line of sight to
  // the first water behind it (the view ray climbs 0.588 per unit of ground distance)
  const CN = 85, CELL = 0.25, OFF = 10.5, cap = new Float32Array(CN * CN);
  const wet = (x, z) => waterDist(x, z) > 0 || (z < LIP_Z && polyDist(x, z, UPPER).d < 1.0);
  for (let j = 0; j < CN; j++) for (let i = 0; i < CN; i++) {
    const x0 = -OFF + i * CELL, z0 = -OFF + j * CELL;
    let c = 99;
    for (let s = 0.25; s < 16; s += 0.25) {
      const x = x0 - s * Math.SQRT1_2, z = z0 - s * Math.SQRT1_2;
      if (x < -S || z < -S) break;
      if (wet(x, z)) { c = 0.8 + s * 0.588 * 1.3; break; }
    }
    cap[j * CN + i] = c;
  }
  // and nothing may rise out of the top of the default frame (reference pixel rows, 30 px margin)
  const frameCap = (x, z) => (514 + 11.55 * (x - 10) + 11.75 * (z - 10) - 34) / 28;
  const capAt = (x, z) => Math.min(frameCap(x, z), viewCap(x, z));
  const viewCap = (x, z) => {
    const fx = clamp((x + OFF) / CELL, 0, CN - 1.001), fz = clamp((z + OFF) / CELL, 0, CN - 1.001);
    const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j;
    const a = cap[j * CN + i], b = cap[j * CN + i + 1], c = cap[(j + 1) * CN + i], d = cap[(j + 1) * CN + i + 1];
    return lerp(lerp(a, b, tx), lerp(c, d, tx), tz);
  };

  // terraces stepping back from the water to the mesa tops
  const T0 = R(0.6, 1.0), T1 = T0 + R(0.8, 1.3), T2 = T1 + R(0.8, 1.4);
  const H0 = R(1.4, 2.4), H1 = H0 + R(0.9, 1.6), H2 = H1 + R(1.0, 2.0);
  const MASS = {
    name: 'generated',
    height(x, z, d) {
      const back = smoothstep(6, -12, x + z);            // taller toward the back of the slab, away from the viewer
      const top = Math.max(H2, lerp(4.0, 9.0, back) + 2.2 * fbm(x * 0.11 + 7, z * 0.11 - 3, 2));
      let h = d < T0 ? H0 : d < T1 ? H1 : d < T2 ? H2 : top + (n2(x * 0.35 + 19, z * 0.35) > 0.5 ? 2.2 : 0);
      h *= lerp(1.0, 0.7, front(x, z));                  // lower toward the viewer
      const du = polyDist(x, z, UPPER).d;                // low banks along the upper river, as in the reference
      if (z < LIP_Z + 1) h = Math.min(h, lerp(3.0, 99, smoothstep(2.5, 5.5, du)));
      return h;
    },
  };

  const flow = (x, z) => {
    if (upperZone(x, z)) { const r = polyDist(x, z, UPPER); return [-r.fx, -r.fz]; }
    const rx = x - FALL_BASE[0], rz = z - FALL_BASE[1], rl = Math.hypot(rx, rz) || 1;
    let best = null;
    for (const a of arms) { const b = band(x, z, a); if (!best || b.sd > best.sd) best = b; }
    const k = smoothstep(poolR * 0.6, poolR * 1.6, Math.hypot(x - C[0], z - C[1]));
    const fx = lerp(rx / rl, best.tx, k), fz = lerp(rz / rl, best.tz, k), l = Math.hypot(fx, fz) || 1;
    return [fx / l, fz / l];
  };

  return {
    name: `seed ${seed}`, seed,
    LIP_Z, FALL_X, FALL_BASE, UPPER,
    upperZone, waterDist, massDist,
    massAt: (x, z) => (massDist(x, z) > 0 ? MASS : null),
    massDepth: (x, z) => massDist(x, z),
    cap: capAt,
    cellVeto: () => false,
    jitter: 0.45,                                    // calmer block tops than the traced reference, so plateaus read as plateaus
    flow,
    traced: false,
  };
}
