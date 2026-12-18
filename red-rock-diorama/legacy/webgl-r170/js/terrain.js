// Ground (sand, river bed, upper channel), slab sides, and the shared rock/sand materials.
import * as THREE from 'three';
import { S, BOTTOM, heightAt, OUT, MASSES, signedDist } from './layout.js';
import { NOISE_GLSL } from './shaders.js';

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

// ---------------------------------------------------------------- materials
const ROCK_COMMON = /* glsl */`
  float bumpH(vec3 p, vec3 n){
    float vert = 1.0 - smoothstep(0.45, 0.85, abs(n.y));
    float h = fbm2o(p * 0.9) * 0.09 + snoise(p * 4.5) * 0.012;
    if (vert > 0.0) {                       // face detail only where there is a face: saves 3 noise calls on flat ground
      // horizontal bedding lines on vertical faces, vertical cracks, soft lumps
      float bed = (1.0 - smoothstep(0.0, 0.08, abs(fract(p.y * 1.6 + snoise(p * 0.5) * 0.35) - 0.5))) * 0.025 * vert;
      float crack = (1.0 - smoothstep(0.0, 0.05, abs(snoise(vec3(p.x * 1.3, p.y * 0.25, p.z * 1.3))))) * 0.015 * vert;
      float flute = snoise(vec3(p.x * 2.6, p.y * 0.35, p.z * 2.6)) * 0.05 * vert;
      h += flute - bed - crack;
    }
    return h;
  }
  vec3 rockShade(vec3 base, vec3 p, vec3 n){
    float up = n.y;
    float nz = fbm2o(p * 0.55);
    vec3 top = base * vec3(1.08, 1.2, 1.3);
    vec3 c = mix(base, top, smoothstep(0.6, 0.95, up));
    float vert = 1.0 - smoothstep(0.5, 0.85, abs(up));
    float bands = sin(p.y * 4.8 + nz * 2.4) * 0.5 + 0.5;
    c *= mix(1.0, mix(0.9, 1.06, bands), vert);
    float crack = 1.0 - smoothstep(0.0, 0.045, abs(snoise(vec3(p.x * 1.3, p.y * 0.25, p.z * 1.3))));
    c *= 1.0 - crack * 0.14 * vert;
    float bedLine = 1.0 - smoothstep(0.0, 0.06, abs(fract(p.y * 1.6 + snoise(p * 0.5) * 0.35) - 0.5));
    c *= 1.0 - bedLine * 0.08 * vert;
    c = mix(c, c * vec3(0.78, 0.68, 0.64), smoothstep(0.25, 0.75, nz) * 0.3);
    c *= 0.97 + 0.05 * snoise(p * 6.0);
    // pale wash streaks running down faces
    float streak = smoothstep(0.5, 0.9, snoise(vec3(p.x * 2.2, p.y * 0.3, p.z * 2.2)));
    c = mix(c, c * vec3(1.12, 1.08, 1.04), streak * 0.3 * vert);
    return c;
  }
`;

export function makeMaterial(mode) {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.9, metalness: 0, vertexColors: mode === 'rock' });
  mat.onBeforeCompile = (shader) => {
    const ground = mode === 'ground';
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vWPos; varying vec3 vWNormal;
        ${ground ? 'attribute float aDust; attribute float aRock; attribute float aTint; attribute float aAO; attribute float aCav; varying float vDust; varying float vRock; varying float vTint; varying float vAO; varying float vCav;' : ''}`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        {
          vec4 wp4 = vec4(transformed, 1.0); vec3 wn = objectNormal;
          #ifdef USE_INSTANCING
            wp4 = instanceMatrix * wp4; wn = mat3(instanceMatrix) * wn;
          #endif
          vWPos = (modelMatrix * wp4).xyz; vWNormal = normalize(mat3(modelMatrix) * wn);
          ${ground ? 'vDust = aDust; vRock = aRock; vTint = aTint; vAO = aAO; vCav = aCav;' : ''}
        }`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vWPos; varying vec3 vWNormal;
        ${ground ? 'varying float vDust; varying float vRock; varying float vTint; varying float vAO; varying float vCav;' : ''}
        ${NOISE_GLSL}
        ${ROCK_COMMON}`)
      .replace('#include <color_fragment>', colorChunk(mode))
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = rough;`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          // bump from the height's screen-space derivatives (surface gradient): one bumpH call instead of four
          vec3 wn = normalize(vWNormal);
          float b0 = bumpH(vWPos, wn);
          vec3 dpx = dFdx(vWPos), dpy = dFdy(vWPos);
          vec3 r1 = cross(dpy, wn), r2 = cross(wn, dpx);
          float det = dot(dpx, r1);
          vec3 sg = sign(det) * (dFdx(b0) * r1 + dFdy(b0) * r2);
          normal = normalize((viewMatrix * vec4(normalize(abs(det) * wn - sg * bumpAmt), 0.0)).xyz);
        }`);
  };
  mat.customProgramCacheKey = () => 'diorama-' + mode;
  return mat;
}

function colorChunk(mode) {
  const head = `vec3 p = vWPos; vec3 n = normalize(vWNormal); float bumpAmt = 1.0; float rough = 0.9;`;
  if (mode === 'rock' || mode === 'boulder') return head + `
    diffuseColor.rgb = rockShade(vColor, p, n);
  `;
  if (mode === 'skirt') return head + `
    float nz = fbm2o(p * vec3(0.5, 3.0, 0.5));
    vec3 top = srgb(vec3(0.93, 0.78, 0.52));
    vec3 bot = srgb(vec3(0.87, 0.60, 0.33));
    vec3 c = mix(top, bot, smoothstep(0.3, ${BOTTOM.toFixed(2)}, p.y + nz * 0.12));
    c *= 0.97 + 0.05 * (sin(p.y * 22.0 + nz * 3.0) * 0.5 + 0.5);
    float rk = smoothstep(0.45, 0.75, p.y + nz * 0.2);
    c = mix(c, srgb(vec3(0.91, 0.84, 0.72)), smoothstep(-0.35, ${BOTTOM.toFixed(2)}, p.y) * 0.45);   // the slab side fades toward the floor
    c = mix(c, rockShade(srgb(vec3(0.80, 0.40, 0.23)), p, vec3(0.0, 0.0, 1.0)), rk);
    diffuseColor.rgb = c;
    bumpAmt = mix(0.15, 1.0, rk);
  `;
  // ground: sand, wet sand, river bed, orange dust at the rock feet
  return head + `
    // sandstone wherever a rock cell rises, plus the upper channel bed
    float rk = max(vRock, smoothstep(1.3, 1.6, p.y));
    rk = max(rk, (1.0 - smoothstep(0.5, 0.8, n.y)) * smoothstep(-0.7, -0.3, p.y));   // steep banks are rock, even under water
    vec3 c = vec3(0.0);
    if (rk < 0.999) {                       // sand only where it shows
    float nz = fbm2o(p * 0.9);
    float fine = snoise(p * 11.0);
    vec3 sand = srgb(vec3(0.97, 0.90, 0.74));
    float grain = snoise(p * 34.0);
    float speck = smoothstep(0.72, 0.95, snoise(p * 61.0));                 // bright quartz grains
    float dark = smoothstep(0.75, 0.98, snoise(p * 47.0 + 7.0));           // dark grains
    float ripple = sin(dot(p.xz, vec2(2.3, 3.1)) * 4.0 + nz * 5.0) * 0.5 + 0.5;  // wind ripples
    sand *= 0.95 + 0.05 * fine + 0.04 * grain - 0.035 * ripple;
    sand = mix(sand, vec3(1.0), speck * 0.35);
    sand = mix(sand, sand * 0.7, dark * 0.4);
    vec3 dust = srgb(vec3(0.92, 0.70, 0.48));
    sand = mix(sand, dust, clamp(vDust + nz * 0.25, 0.0, 1.0) * 0.85);
    vec3 wet = srgb(vec3(0.74, 0.68, 0.54));                                 // dark wet band at the waterline
    sand = mix(wet, sand, smoothstep(0.02, 0.13, p.y + fine * 0.02));
    vec3 bed = srgb(vec3(0.80, 0.84, 0.70));
    c = mix(bed, sand, smoothstep(-0.2, 0.02, p.y));
    c *= mix(0.55, 1.0, vAO);
    }
    if (rk > 0.001) {                       // rock only where it shows
    vec3 rockBase = srgb(vec3(0.88, 0.44, 0.26)) * (0.9 + 0.2 * vTint);
    vec3 rock = rockShade(rockBase, p, n);
    // deep darks: joints and cracks go dark red-brown, nearly black at the bottom
    vec3 crevice = srgb(vec3(0.30, 0.09, 0.05));
    rock = mix(rock, crevice, smoothstep(0.25, 0.8, vCav) * 0.9 * (0.25 + 0.75 * smoothstep(0.3, 0.75, n.y)));   // joints on tops and at wall feet, not streaks down the walls
    rock *= mix(0.5, 1.0, smoothstep(0.2, 0.9, mix(1.0, vAO, 0.4 + 0.6 * smoothstep(0.3, 0.75, n.y))));
    c = mix(c, rock, rk);
    }
    diffuseColor.rgb = c;
    bumpAmt = mix(0.25, 1.0, rk);
    rough = 0.97;
  `;
}

// ---------------------------------------------------------------- geometry
export function buildGround() {
  // placement heights on the original grid, so every plant, boulder and ledge lands exactly where it always did
  const NG = GRID + 1;
  H = new Float32Array(NG * NG);
  for (let j = 0; j < NG; j++) for (let i = 0; i < NG; i++) H[j * NG + i] = heightAt(-S + i * STEP, -S + j * STEP);
  // the drawn mesh samples the same height function on its own grid
  const N = MESH + 1;
  const HM = new Float32Array(N * N);
  const pos = new Float32Array(N * N * 3), dust = new Float32Array(N * N), rock = new Float32Array(N * N), tint = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = -S + i * MSTEP, z = -S + j * MSTEP, k = j * N + i;
    const h = heightAt(x, z);
    HM[k] = h; rock[k] = OUT.rock; tint[k] = OUT.tint;
    pos.set([x, h, z], k * 3);
    let near = -1e9;
    for (const m of MASSES) near = Math.max(near, signedDist(x, z, m.poly));
    dust[k] = 1 - Math.min(1, Math.max(0, -near / 1.3));
  }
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
