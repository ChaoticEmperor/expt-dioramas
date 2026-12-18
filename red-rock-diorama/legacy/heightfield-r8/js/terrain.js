// Ground (sand, river bed, upper channel), slab sides, and the shared rock/sand materials.
import * as THREE from 'three/webgpu';
import {
  Fn, If, float, vec2, vec3, vec4, attribute, positionWorld, normalWorldGeometry, cameraPosition, transformNormalToView,
  mix, smoothstep, clamp, abs, max, sin, dot, normalize,
} from 'three/tsl';
import { S, BOTTOM, heightAt, OUT, massDist } from './layout.js';
import { lin, noise, fbm2, strataBlocks, bumpNormal, lines, SUN_DIR } from './tsl.js';

export const GRID = 560;          // height samples used to place rocks, plants and water (sampleGround)
const MESH = 512;                 // the drawn ground: a power of two, as the adaptive mesh (RTIN) needs a 2^k + 1 grid
const MSTEP = (2 * S) / MESH;
const STEP = (2 * S) / GRID;
let H = null;

export function sampleGround(x, z) {
  const fx = (x + S) / STEP, fz = (z + S) / STEP;
  const i = Math.max(0, Math.min(GRID - 1, Math.floor(fx)));
  const j = Math.max(0, Math.min(GRID - 1, Math.floor(fz)));
  const tx = Math.max(0, Math.min(1, fx - i)), tz = Math.max(0, Math.min(1, fz - j));
  const N = GRID + 1;
  const a = H[j * N + i], b = H[j * N + i + 1], c = H[(j + 1) * N + i], d = H[(j + 1) * N + i + 1];
  return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
}

// ---------------------------------------------------------------- materials (TSL)
const ONE = float(1);
const vertOf = (n, a, b) => ONE.sub(smoothstep(a, b, abs(n.y)));        // 1 on walls, 0 on flats

// sandstone blocks: bedding layers ~1 unit tall, split into slabs ~2 units wide (tsl.js strataBlocks)
const rockBlocks = (p) => strataBlocks(p, 1.05, 2.2);

// surface relief: soft lumps everywhere; on walls bedding grooves, vertical cracks and fluting
const reliefBase = (p, n) => Fn(() => {
  const h = fbm2(p.mul(0.9)).mul(0.09).add(noise(p.mul(4.5)).mul(0.012)).toVar();
  const vert = vertOf(n, 0.45, 0.85);
  If(vert.greaterThan(0), () => {                      // face detail only where there is a face
    const bed = lines(p.y.mul(1.6).add(noise(p.mul(0.5)).mul(0.35)), 0.08).mul(0.025);
    const crack = ONE.sub(smoothstep(0, 0.05, abs(noise(p.mul(vec3(1.1, 0.55, 1.1)))))).mul(0.015);
    const flute = noise(p.mul(vec3(1.1, 0.6, 1.1))).mul(0.03);
    h.addAssign(flute.sub(bed).sub(crack).mul(vert));
  });
  return h;
})();
// each block's face sits at its own depth and the joints are cut in, so the faces read as separate slabs
const blockRelief = (cell, vert) => cell.y.sub(0.5).mul(0.04).sub(ONE.sub(smoothstep(0, 0.05, cell.x)).mul(0.07)).mul(vert.mul(0.7).add(0.3));

function rockShade(base, p, n, cell) {
  const up = n.y;
  const nz = fbm2(p.mul(0.55));
  const vert = vertOf(n, 0.5, 0.85);
  let c = mix(base, base.mul(vec3(1.08, 1.2, 1.3)), smoothstep(0.6, 0.95, up));
  // strata: bedding bands on a domain-warped height, fine bands inside broad layers
  const yw = p.y.add(fbm2(p.mul(vec3(0.35, 0.12, 0.35))).mul(0.8));
  const bands = sin(yw.mul(4.8).add(nz.mul(2.4))).mul(0.5).add(0.5);
  const layers = sin(yw.mul(1.45)).mul(0.5).add(0.5);
  c = c.mul(mix(ONE, mix(0.9, 1.06, bands).mul(mix(0.92, 1.07, layers)), vert));
  const crack = ONE.sub(smoothstep(0, 0.045, abs(noise(p.mul(vec3(1.1, 0.55, 1.1))))));
  c = c.mul(ONE.sub(crack.mul(0.14).mul(vert)));
  c = c.mul(ONE.sub(lines(p.y.mul(1.6).add(noise(p.mul(0.5)).mul(0.35)), 0.06).mul(0.04).mul(vert)));
  c = mix(c, c.mul(vec3(0.78, 0.68, 0.64)), smoothstep(0.25, 0.75, nz).mul(0.3));
  c = c.mul(noise(p.mul(6.0)).mul(0.05).add(0.97));
  // pale wash and dark desert-varnish streaks running down the faces
  const wash = smoothstep(0.5, 0.9, noise(p.mul(vec3(0.7, 0.35, 0.7))));
  c = mix(c, c.mul(vec3(1.12, 1.08, 1.04)), wash.mul(0.3).mul(vert));
  const varnish = smoothstep(0.35, 0.85, noise(p.mul(vec3(0.55, 0.22, 0.55)).add(7.3)));
  c = c.mul(ONE.sub(varnish.mul(0.2).mul(vert)));
  if (cell) {
    // fracture blocks: each slab a shade lighter or darker, dark joints between them
    c = c.mul(cell.y.mul(0.16).add(0.92));
    const joint = ONE.sub(smoothstep(0.0, 0.035, cell.x));
    c = mix(c, c.mul(vec3(0.62, 0.47, 0.42)), joint.mul(0.4).mul(vert.mul(0.6).add(0.4)));
    c = c.mul(cell.z.mul(0.08).add(0.96));                       // whole layers a touch paler or deeper
  }
  return c;
}

function groundMaterial(mat) {
  const p = positionWorld, n = normalWorldGeometry;
  const vDust = attribute('aDust', 'float'), vRock = attribute('aRock', 'float'), vTint = attribute('aTint', 'float');
  const vAO = attribute('aAO', 'float'), vCav = attribute('aCav', 'float');
  // sandstone wherever a rock cell rises, plus the upper channel bed; steep banks are rock even under water
  const rk = max(max(vRock, smoothstep(1.3, 1.6, p.y)), ONE.sub(smoothstep(0.5, 0.8, n.y)).mul(smoothstep(-0.7, -0.3, p.y)).mul(ONE.sub(smoothstep(-0.12, 0.05, p.y))));
  const fine = noise(p.mul(11.0));
  const wet = ONE.sub(smoothstep(0.02, 0.13, p.y.add(fine.mul(0.02))));            // the dark band at the waterline
  const surf = Fn(() => {
    const c = vec3(0).toVar();
    const h = reliefBase(p, n).toVar();
    If(rk.lessThan(0.999), () => {                    // sand only where it shows
      const nz = fbm2(p.mul(0.9));
      let sand = lin(0.97, 0.90, 0.74);
      const grain = noise(p.mul(34.0));
      const speck = smoothstep(0.55, 0.8, noise(p.mul(61.0)));                      // bright quartz grains
      const dark = smoothstep(0.6, 0.85, noise(p.mul(47.0).add(7.0)));              // dark grains
      const ripple = sin(dot(p.xz, vec2(2.3, 3.1)).mul(4.0).add(nz.mul(5.0))).mul(0.5).add(0.5);   // wind ripples
      sand = sand.mul(fine.mul(0.05).add(0.95).add(grain.mul(0.04)).sub(ripple.mul(0.035)));
      sand = mix(sand, vec3(1), speck.mul(0.35));
      sand = mix(sand, sand.mul(0.7), dark.mul(0.4));
      sand = mix(sand, lin(0.92, 0.70, 0.48), clamp(vDust.add(nz.mul(0.25)), 0, 1).mul(0.85));
      // wet sand (Lagarde): darker and more saturated, and glossier (see roughness below)
      sand = mix(sand, lin(0.70, 0.62, 0.48), wet);
      const sc = mix(lin(0.80, 0.84, 0.70), sand, smoothstep(-0.2, 0.02, p.y));    // river bed
      c.assign(sc.mul(mix(0.75, 1.0, vAO)));
      h.addAssign(ripple.mul(0.01));
    });
    If(rk.greaterThan(0.001), () => {                 // rock only where it shows
      const vert = vertOf(n, 0.45, 0.85);
      const cell = rockBlocks(p);
      h.addAssign(blockRelief(cell, vert));
      let rock = rockShade(lin(0.88, 0.44, 0.26).mul(vTint.mul(0.2).add(0.9)), p, n, cell);
      // darks: joints on tops and at wall feet go a deeper warm brown (never toward black: see lighting in main.js)
      const flatK = smoothstep(0.3, 0.75, n.y);
      rock = mix(rock, lin(0.52, 0.22, 0.12), smoothstep(0.25, 0.8, vCav).mul(0.5).mul(flatK.mul(0.75).add(0.25)));
      rock = rock.mul(mix(0.72, 1.0, smoothstep(0.2, 0.9, mix(ONE, vAO, flatK.mul(0.6).add(0.4)))));
      c.assign(mix(c, rock, rk));
    });
    return vec4(c, h);
  })();
  mat.colorNode = surf.xyz;
  mat.normalNode = transformNormalToView(bumpNormal(surf.w, n, mix(0.25, 1.0, rk)));
  mat.roughnessNode = mix(0.97, 0.38, wet.mul(ONE.sub(rk)).mul(smoothstep(-0.25, -0.02, p.y)));
  // sand glitter (Journey): sparse grains that flash in the sun and change as the view moves
  const V = normalize(cameraPosition.sub(p));
  const glint = smoothstep(0.6, 0.78, noise(p.mul(24.0).add(V.mul(2.5))));
  const dry = ONE.sub(rk).mul(ONE.sub(wet)).mul(smoothstep(0.05, 0.2, p.y));
  mat.emissiveNode = vec3(1.0, 0.96, 0.86).mul(glint.mul(dry).mul(max(dot(n, vec3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z)), 0)).mul(0.55));
}

function skirtMaterial(mat) {
  const p = positionWorld, n = normalWorldGeometry;
  const nz = fbm2(p.mul(vec3(0.5, 3.0, 0.5)));
  let c = mix(lin(0.93, 0.78, 0.52), lin(0.87, 0.60, 0.33), smoothstep(0.3, BOTTOM, p.y.add(nz.mul(0.12))));
  c = c.mul(sin(p.y.mul(22.0).add(nz.mul(3.0))).mul(0.5).add(0.5).mul(0.05).add(0.97));
  const rk = smoothstep(0.45, 0.75, p.y.add(nz.mul(0.2)));
  c = mix(c, lin(0.91, 0.84, 0.72), smoothstep(-0.35, BOTTOM, p.y).mul(0.45));      // the slab side fades toward the floor
  const flat = vec3(0, 0, 1);
  c = mix(c, rockShade(lin(0.80, 0.40, 0.23), p, flat, rockBlocks(p)), rk);
  mat.colorNode = c;
  mat.normalNode = transformNormalToView(bumpNormal(reliefBase(p, n), n, mix(0.15, 1.0, rk)));
}

function boulderMaterial(mat) {
  // the instance colour multiplies this, as vColor did
  const p = positionWorld, n = normalWorldGeometry;
  mat.colorNode = rockShade(vec3(1), p, n, null);
  mat.normalNode = transformNormalToView(bumpNormal(reliefBase(p, n), n, 1.0));
}

export function makeMaterial(mode) {
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
  if (mode === 'ground') groundMaterial(mat);
  else if (mode === 'skirt') skirtMaterial(mat);
  else boulderMaterial(mat);
  return mat;
}

// ---------------------------------------------------------------- geometry
export function buildGround() {
  // placement heights on the original grid, so every plant, boulder and ledge lands exactly where it always did
  const NG = GRID + 1;
  H = new Float32Array(NG * NG);
  for (let j = 0; j < NG; j++) for (let i = 0; i < NG; i++) H[j * NG + i] = heightAt(-S + i * STEP, -S + j * STEP);
  roundShoulders(H, NG, STEP);
  // the drawn mesh samples the same height function on its own grid
  const N = MESH + 1;
  const HM = new Float32Array(N * N);
  const pos = new Float32Array(N * N * 3), dust = new Float32Array(N * N), rock = new Float32Array(N * N), tint = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = -S + i * MSTEP, z = -S + j * MSTEP, k = j * N + i;
    const h = heightAt(x, z);
    HM[k] = h; rock[k] = OUT.rock; tint[k] = OUT.tint;
    const near = massDist(x, z);
    dust[k] = 1 - Math.min(1, Math.max(0, -near / 1.3));
  }
  roundShoulders(HM, N, MSTEP);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const k = j * N + i; pos.set([-S + i * MSTEP, HM[k], -S + j * MSTEP], k * 3); }
  // horizon-based ambient occlusion, baked per vertex (darkens crevices and cliff feet)
  const ao = new Float32Array(N * N);
  const dirs = [];
  for (let d = 0; d < 8; d++) dirs.push([Math.cos(d * Math.PI / 4), Math.sin(d * Math.PI / 4)]);
  const radii = [2, 5, 10, 20, 36].map((r) => Math.round(r * MESH / GRID));   // same world radii as on the placement grid
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const h = HM[j * N + i];
    let occ = 0;
    for (const [dx, dz] of dirs) {
      let maxS = 0;
      for (const r of radii) {
        const ii = Math.round(i + dx * r), jj = Math.round(j + dz * r);
        if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
        const sl = (HM[jj * N + ii] - h) / (r * MSTEP);
        if (sl > maxS) maxS = sl;
      }
      occ += maxS / Math.sqrt(1 + maxS * maxS);
    }
    ao[j * N + i] = 1 - 0.85 * (occ / 8);
  }
  // cavity: how far a vertex sits below its close neighbours (block joints, cracks, ledge corners)
  const cav = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    let s = 0, n = 0;
    for (const [di, dj] of [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, 2], [2, -2], [-2, -2]]) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= N || jj >= N) continue;
      s += HM[jj * N + ii]; n++;
    }
    cav[j * N + i] = Math.max(0, Math.min(1, (s / n - HM[j * N + i]) / 0.35));
  }
  // baked per vertex, these change sharply from one grid column to the next along a cliff, and the tall wall
  // triangles stretch each column's value from top to foot: vertical streaks. A small blur evens them out.
  blur3(ao, N); blur3(cav, N);
  const idx = new Uint32Array(MESH * MESH * 6);
  let p = 0;
  for (let j = 0; j < MESH; j++) for (let i = 0; i < MESH; i++) {
    const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
    idx[p++] = a; idx[p++] = c; idx[p++] = b; idx[p++] = b; idx[p++] = c; idx[p++] = d;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aDust', new THREE.BufferAttribute(dust, 1));
  geo.setAttribute('aAO', new THREE.BufferAttribute(ao, 1));
  geo.setAttribute('aCav', new THREE.BufferAttribute(cav, 1));
  geo.setAttribute('aRock', new THREE.BufferAttribute(rock, 1));
  geo.setAttribute('aTint', new THREE.BufferAttribute(tint, 1));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();     // normals from the full grid, so the adaptive mesh shades exactly like it
  // Drawn with an adaptive mesh: flat sand and plateau tops become large triangles and cliffs keep the full grid.
  // Pixel-sized triangles make the GPU shade every pixel about four times (2x2 quads), which was 3/4 of the frame.
  const nrm = geo.attributes.normal.array;
  geo.setIndex(new THREE.BufferAttribute(rtinIndices(N, (a, b, m) => Math.max(
    Math.abs((HM[a] + HM[b]) / 2 - HM[m]),
    0.5 * Math.abs((ao[a] + ao[b]) / 2 - ao[m]),
    0.5 * Math.abs((cav[a] + cav[b]) / 2 - cav[m]),
    0.3 * Math.abs((dust[a] + dust[b]) / 2 - dust[m]),
    0.1 * Math.abs((rock[a] + rock[b]) / 2 - rock[m]),
    0.3 * Math.abs((tint[a] + tint[b]) / 2 - tint[m]),
    0.15 * (Math.abs((nrm[a * 3] + nrm[b * 3]) / 2 - nrm[m * 3]) + Math.abs((nrm[a * 3 + 1] + nrm[b * 3 + 1]) / 2 - nrm[m * 3 + 1]) + Math.abs((nrm[a * 3 + 2] + nrm[b * 3 + 2]) / 2 - nrm[m * 3 + 2])),
  ), 0.006), 1));
  const mesh = new THREE.Mesh(geo, makeMaterial('ground'));
  mesh.receiveShadow = true; mesh.castShadow = true;

  const g = new THREE.Group();
  g.add(mesh, buildSkirts(HM));
  return g;
}

// Right-triangulated irregular network over a (2^k + 1)^2 grid (the method of Evans et al. and Mapbox's Martini):
// a triangle splits at its hypotenuse midpoint while err(a, b, mid) or any child's error exceeds maxError.
// err measures how far the midpoint's values sit from the average of the hypotenuse ends. The border always
// keeps full resolution so the slab sides meet the ground without cracks.
function rtinIndices(size, err, maxError) {
  const T = size - 1, errors = new Float32Array(size * size);
  const nTri = T * T * 2 - 2, nParent = nTri - T * T;
  const coords = new Uint16Array(nTri * 4);
  for (let i = 0; i < nTri; i++) {
    let id = i + 2, ax = 0, ay = 0, bx = 0, by = 0, cx = 0, cy = 0;
    if (id & 1) { bx = by = cx = T; } else { ax = ay = cy = T; }
    while ((id >>= 1) > 1) {
      const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
      if (id & 1) { bx = ax; by = ay; ax = cx; ay = cy; } else { ax = bx; ay = by; bx = cx; by = cy; }
      cx = mx; cy = my;
    }
    coords.set([ax, ay, bx, by], i * 4);
  }
  for (let i = nTri - 1; i >= 0; i--) {
    const ax = coords[i * 4], ay = coords[i * 4 + 1], bx = coords[i * 4 + 2], by = coords[i * 4 + 3];
    const mx = (ax + bx) >> 1, my = (ay + by) >> 1, cx = mx + my - ay, cy = my + ax - mx;
    const m = my * size + mx;
    const onBorder = mx === 0 || my === 0 || mx === T || my === T;
    let e = onBorder ? Infinity : err(ay * size + ax, by * size + bx, m);
    if (i < nParent) {
      e = Math.max(e, errors[((ay + cy) >> 1) * size + ((ax + cx) >> 1)], errors[((by + cy) >> 1) * size + ((bx + cx) >> 1)]);
    }
    errors[m] = Math.max(errors[m], e);
  }
  const out = [];
  const emit = (a, b, c) => {          // wind every triangle like the full grid (normal facing +y)
    const ax = a % size, az = (a / size) | 0, bx = b % size, bz = (b / size) | 0, cx = c % size, cz = (c / size) | 0;
    if ((bx - ax) * (cz - az) - (bz - az) * (cx - ax) < 0) out.push(a, b, c); else out.push(a, c, b);
  };
  const tri = (ax, ay, bx, by, cx, cy) => {
    const mx = (ax + bx) >> 1, my = (ay + by) >> 1;
    if (Math.abs(ax - cx) + Math.abs(ay - cy) > 1 && errors[my * size + mx] > maxError) {
      tri(cx, cy, ax, ay, mx, my);
      tri(bx, by, cx, cy, mx, my);
    } else emit(ay * size + ax, by * size + bx, cy * size + cx);
  };
  tri(0, 0, T, T, T, 0);
  tri(T, T, 0, 0, 0, T);
  console.log(`[terrain] adaptive mesh: ${out.length / 3} triangles (full grid ${T * T * 2})`);
  return new Uint32Array(out);
}

function buildSkirts(HM) {            // follows the drawn mesh's border so the two meet exactly
  const N = MESH + 1, GRID = MESH, STEP = MSTEP, H = HM;
  const positions = [], normals = [], indices = [];
  const edges = [
    { get: (t) => [t, S], n: [0, 0, 1], k: (i) => GRID * N + i, flip: false },
    { get: (t) => [S, t], n: [1, 0, 0], k: (i) => i * N + GRID, flip: true },
    { get: (t) => [t, -S], n: [0, 0, -1], k: (i) => i, flip: true },
    { get: (t) => [-S, t], n: [-1, 0, 0], k: (i) => i * N, flip: false },
  ];
  for (const e of edges) {
    const base = positions.length / 3;
    for (let i = 0; i < N; i++) {
      const [x, z] = e.get(-S + i * STEP);
      positions.push(x, H[e.k(i)], z, x, BOTTOM, z);
      normals.push(...e.n, ...e.n);
    }
    for (let i = 0; i < GRID; i++) {
      const a = base + i * 2, b = a + 1, c = a + 2, d = a + 3;
      if (e.flip) indices.push(a, c, b, b, c, d); else indices.push(a, b, c, b, d, c);
    }
  }
  const bb = positions.length / 3;
  positions.push(-S, BOTTOM, -S, S, BOTTOM, -S, S, BOTTOM, S, -S, BOTTOM, S);
  normals.push(0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0);
  indices.push(bb, bb + 1, bb + 2, bb, bb + 2, bb + 3);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setIndex(indices);
  const mesh = new THREE.Mesh(geo, makeMaterial('skirt'));
  mesh.receiveShadow = true; mesh.castShadow = true;
  return mesh;
}

// Weathering rounds every exposed edge of sandstone: tops roll over into the wall instead of meeting it at a
// knife edge, and thin fins wear down. Lower each point toward a blur of its neighbourhood, never raise it:
// convex edges round off, while crevices and cliff feet keep their shape. Radius in world units, so the
// placement grid and the drawn grid round alike.
function roundShoulders(Hs, N, step, radius = 0.32, amount = 0.7) {
  const r = Math.max(1, Math.round(radius / 2 / step));        // two box passes make a tent of the full radius
  let b = boxBlur(Hs, N, r);
  b = boxBlur(b, N, r);
  for (let k = 0; k < Hs.length; k++) if (Hs[k] > b[k]) Hs[k] -= amount * (Hs[k] - b[k]);
}
function boxBlur(src, N, r) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length), w = 2 * r + 1;
  const at = (i) => Math.max(0, Math.min(N - 1, i));
  for (let j = 0; j < N; j++) {                                   // rows
    let s = 0;
    for (let i = -r; i <= r; i++) s += src[j * N + at(i)];
    for (let i = 0; i < N; i++) {
      tmp[j * N + i] = s / w;
      s += src[j * N + at(i + r + 1)] - src[j * N + at(i - r)];
    }
  }
  for (let i = 0; i < N; i++) {                                   // columns
    let s = 0;
    for (let j = -r; j <= r; j++) s += tmp[at(j) * N + i];
    for (let j = 0; j < N; j++) {
      out[j * N + i] = s / w;
      s += tmp[at(j + r + 1) * N + i] - tmp[at(j - r) * N + i];
    }
  }
  return out;
}
function blur3(a, N) { a.set(boxBlur(a, N, 1)); }
