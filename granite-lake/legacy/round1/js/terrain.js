// Ground (island sand and soil, lake bed), the white floor, the granite mesh, and their materials.
import * as THREE from 'three/webgpu';
import {
  float, vec2, vec3, attribute, positionWorld, normalWorldGeometry, transformNormalToView, mix, smoothstep, clamp, max, sin, dot, texture, uv,
} from 'three/tsl';
import { BOUNDS, WL, LAKE, TIERS, groundFrom, grassAt, inLake, LAND } from './layout.js';
import { lin, noise, fbm2, fbm3, bumpNormal, ONE } from './tsl.js';

export const STEP = 0.08;
const { x0: X0, x1: X1, z0: Z0, z1: Z1 } = BOUNDS;
export const NX = Math.round((X1 - X0) / STEP) + 1, NZ = Math.round((Z1 - Z0) / STEP) + 1;
let G = null, SURF = null, GRASS = null;

const bil = (A, x, z) => {
  const fx = Math.max(0, Math.min(NX - 1.001, (x - X0) / STEP)), fz = Math.max(0, Math.min(NZ - 1.001, (z - Z0) / STEP));
  const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j;
  const a = A[j * NX + i], b = A[j * NX + i + 1], c = A[(j + 1) * NX + i], d = A[(j + 1) * NX + i + 1];
  return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
};
export const groundHeight = (x, z) => bil(G, x, z);
export const surfaceAt = (x, z) => bil(SURF, x, z);        // highest surface: ground or the rock's real top
export const grassMask = (x, z) => bil(GRASS, x, z);

// ---------------------------------------------------------------- materials
// Granite after the reference: pale grey blocks, some a warm buff, lit tops near white, faces in shade a cool
// blue-grey (that comes from the sky light), joints a deep slate, never black; fine speckled grain; moss on ledges.
function rockMaterial(mat) {
  const p = positionWorld, n = normalWorldGeometry;
  const vAO = attribute('aAO', 'float'), vCav = attribute('aCav', 'float'), vTint = attribute('aTint', 'float'), vGrass = attribute('aGrass', 'float');
  const grey = lin(0.70, 0.70, 0.69), buff = lin(0.80, 0.73, 0.62), cool = lin(0.62, 0.64, 0.67);
  let c = mix(grey, cool, smoothstep(0.45, 0.8, vTint));
  c = mix(c, buff, smoothstep(0.82, 0.97, vTint).mul(0.85));
  c = c.mul(vTint.mul(0.12).add(0.94));
  const blot = fbm2(p.mul(0.45));
  c = c.mul(blot.mul(0.10).add(1.0));                                            // broad weathering blotches
  // granite grain: dark biotite and bright feldspar specks
  const sp1 = smoothstep(0.55, 0.75, noise(p.mul(38.0))), sp2 = smoothstep(0.6, 0.8, noise(p.mul(29.0).add(5.3)));
  c = c.mul(ONE.sub(sp1.mul(0.13))).add(sp2.mul(0.035));
  // streaks running down the faces
  const vert = ONE.sub(smoothstep(0.55, 0.85, n.y));
  const streak = smoothstep(0.35, 0.8, noise(p.mul(vec3(1.6, 0.25, 1.6)).add(3.1)));
  c = c.mul(ONE.sub(streak.mul(0.10).mul(vert)));
  // joints and creases
  c = mix(c, lin(0.34, 0.38, 0.43), smoothstep(0.08, 0.7, vCav).mul(0.75));
  c = c.mul(mix(0.5, 1.0, smoothstep(0.05, 0.95, vAO)));
  // moss and grass on ledges and tops
  const up = smoothstep(0.55, 0.85, n.y);
  const mossN = fbm2(p.mul(1.7));
  const moss = clamp(vGrass.mul(up).mul(1.3).add(mossN.mul(0.5)).sub(0.15), 0, 1);
  const mossC = mix(lin(0.42, 0.62, 0.20), lin(0.62, 0.78, 0.30), smoothstep(-0.3, 0.4, noise(p.mul(3.0))));
  c = mix(c, mossC.mul(mix(0.6, 1.0, vAO)), smoothstep(0.25, 0.55, moss));
  mat.colorNode = c;
  const h = fbm2(p.mul(1.1)).mul(0.035).add(noise(p.mul(5.0)).mul(0.008)).add(noise(p.mul(18.0)).mul(0.002)).add(moss.mul(0.03));
  mat.normalNode = transformNormalToView(bumpNormal(h, n, ONE));
  mat.roughnessNode = float(0.88);
}

function groundMaterial(mat) {
  const p = positionWorld, n = normalWorldGeometry;
  const vAO = attribute('aAO', 'float'), vGrass = attribute('aGrass', 'float');
  const fine = noise(p.mul(13.0));
  let sand = lin(0.90, 0.82, 0.68).mul(fine.mul(0.04).add(0.97)).mul(fbm2(p.mul(0.6)).mul(0.08).add(1));
  sand = mix(sand, lin(0.97, 0.95, 0.90), smoothstep(0.6, 0.85, noise(p.mul(55.0))).mul(0.4));        // pale grains
  sand = mix(sand, lin(0.55, 0.52, 0.47), smoothstep(0.62, 0.85, noise(p.mul(41.0).add(7.0))).mul(0.35));   // dark grains
  const wet = ONE.sub(smoothstep(WL + 0.01, WL + 0.12, p.y.add(fine.mul(0.015))));
  sand = mix(sand, lin(0.72, 0.66, 0.54), wet.mul(0.8));
  // the lake bed: pale sand in the shallows, a greenish grey silt deeper down
  const depth = clamp(float(WL).sub(p.y), 0, 3);
  let bed = mix(lin(0.76, 0.74, 0.62), lin(0.22, 0.32, 0.31), smoothstep(0.1, 1.1, depth));
  bed = bed.mul(fbm2(p.mul(0.8)).mul(0.14).add(1));
  // above the beaches the ground is soil under grass and needles, not sand
  const soil = mix(lin(0.50, 0.45, 0.34), lin(0.44, 0.56, 0.24), smoothstep(-0.2, 0.4, fbm2(p.mul(0.9))));
  sand = mix(sand, soil, smoothstep(WL + 0.7, WL + 1.3, p.y));
  let c = mix(sand, bed, smoothstep(WL - 0.02, WL - 0.12, p.y));
  // soil and grass
  const g = clamp(vGrass.mul(1.3).add(fbm2(p.mul(1.4)).mul(0.4)).sub(0.05), 0, 1);
  const grassC = mix(lin(0.40, 0.58, 0.18), lin(0.62, 0.76, 0.28), smoothstep(-0.3, 0.5, noise(p.mul(2.5))));
  c = mix(c, mix(lin(0.52, 0.46, 0.34), grassC, smoothstep(0.3, 0.6, g)), smoothstep(0.15, 0.4, g));
  c = c.mul(mix(0.55, 1.0, vAO));
  mat.colorNode = c;
  const ripple = sin(dot(p.xz, vec2(1.7, 2.9)).mul(3.0).add(fbm2(p.mul(0.7)).mul(4.0))).mul(0.5).add(0.5);
  mat.normalNode = transformNormalToView(bumpNormal(ripple.mul(0.008).add(fine.mul(0.004)).add(g.mul(noise(p.mul(9.0)).mul(0.03))), n, ONE));
  mat.roughnessNode = mix(0.95, 0.5, wet);
}

export function makeMaterial(mode) {
  const mat = new THREE.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0 });
  if (mode === 'rock') rockMaterial(mat); else groundMaterial(mat);
  return mat;
}

// ---------------------------------------------------------------- signed distance grids
const INF = 1e20;
function edt1d(f, n, d, v, z) {
  let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s;
    for (;;) { const p = v[k]; s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p); if (s <= z[k]) { k--; if (k < 0) { k = 0; break; } } else break; }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; const p = v[k]; d[q] = (q - p) * (q - p) + f[p]; }
}
function edt2d(g) {
  const m = Math.max(NX, NZ), f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
  for (let j = 0; j < NZ; j++) { for (let i = 0; i < NX; i++) f[i] = g[j * NX + i]; edt1d(f, NX, d, v, z); for (let i = 0; i < NX; i++) g[j * NX + i] = d[i]; }
  for (let i = 0; i < NX; i++) { for (let j = 0; j < NZ; j++) f[j] = g[j * NX + i]; edt1d(f, NZ, d, v, z); for (let j = 0; j < NZ; j++) g[j * NX + i] = d[j]; }
}
// > 0 inside the polygon, in world units
function sdfGrid(P) {
  const N2 = NX * NZ, mask = new Uint8Array(N2);
  for (let j = 0; j < NZ; j++) {                       // scanline: crossings of this row with every edge
    const z = Z0 + j * STEP, xs = [];
    for (let a = 0, b = P.length - 1; a < P.length; b = a++) {
      const [xa, za] = P[a], [xb, zb] = P[b];
      if ((za > z) !== (zb > z)) xs.push(xa + (z - za) / (zb - za) * (xb - xa));
    }
    xs.sort((u, w) => u - w);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - X0) / STEP)), i1 = Math.min(NX - 1, Math.floor((xs[k + 1] - X0) / STEP));
      for (let i = i0; i <= i1; i++) mask[j * NX + i] = 1;
    }
  }
  const din = new Float64Array(N2), dout = new Float64Array(N2);
  for (let q = 0; q < N2; q++) { din[q] = mask[q] ? INF : 0; dout[q] = mask[q] ? 0 : INF; }
  edt2d(din); edt2d(dout);
  const out = new Float32Array(N2);
  for (let q = 0; q < N2; q++) out[q] = mask[q] ? (Math.sqrt(din[q]) - 0.5) * STEP : -(Math.sqrt(dout[q]) - 0.5) * STEP;
  return out;
}

// ---------------------------------------------------------------- the rock
let rockTop = null;
function buildRock() {
  const tiers = TIERS.map((tr) => ({ poly: tr.poly, top: tr.top, kind: tr.boulder ? 1 : tr.slab ? 2 : 0, yaw: tr.yaw }));
  let yTop = 0; for (const tr of tiers) yTop = Math.max(yTop, tr.top);
  const ground = G.slice();
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(`./rockworker.js?t=${Date.now()}`, import.meta.url), { type: 'module' });
    w.onmessage = (e) => { w.terminate(); resolve(e.data); };
    w.onerror = (e) => { w.terminate(); reject(e); };
    w.postMessage({ tiers, ground, NX, NZ, x0: X0, z0: Z0, h: STEP, y0: -1.0, yTop, seed: 1 }, [ground.buffer]);
  });
}

function rockMesh(r) {
  const geo = new THREE.BufferGeometry();
  const nv = r.pos.length / 3;
  const grass = new Float32Array(nv);
  for (let v = 0; v < nv; v++) grass[v] = grassMask(r.pos[v * 3], r.pos[v * 3 + 2]);
  geo.setAttribute('position', new THREE.BufferAttribute(r.pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(r.nrm, 3));
  geo.setAttribute('aAO', new THREE.BufferAttribute(r.ao, 1));
  geo.setAttribute('aCav', new THREE.BufferAttribute(r.cav, 1));
  geo.setAttribute('aTint', new THREE.BufferAttribute(r.tint, 1));
  geo.setAttribute('aGrass', new THREE.BufferAttribute(grass, 1));
  geo.setIndex(new THREE.BufferAttribute(r.idx, 1));
  const mesh = new THREE.Mesh(geo, makeMaterial('rock'));
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.name = 'rock';
  return mesh;
}

// ---------------------------------------------------------------- build
export async function buildGround() {
  const T0 = performance.now();
  const N2 = NX * NZ;
  G = new Float32Array(N2); GRASS = new Float32Array(N2);
  const inside = new Uint8Array(N2);
  // signed distances to the island and lake outlines for the whole grid at once: scanline fill + distance
  // transform, instead of measuring every cell against every edge (that alone was 2 s of the load)
  const DL = sdfGrid(LAND), DW = sdfGrid(LAKE);
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    const x = X0 + i * STEP, z = Z0 + j * STEP, q = j * NX + i;
    G[q] = groundFrom(x, z, DL[q], DW[q]);
    GRASS[q] = grassAt(x, z);
    inside[q] = DW[q] > 0 || DL[q] > -0.2 ? 1 : 0;
  }
  console.log(`[time] ground grid ${(performance.now() - T0).toFixed(0)} ms`);
  const tr = performance.now();
  const r = await buildRock();
  console.log(`[time] rock (worker + transfer) ${(performance.now() - tr).toFixed(0)} ms`);
  console.log(`[rock] ${r.voxels} voxels, ${r.verts} vertices, ${r.tris} triangles, worker ${r.ms.toFixed(0)} ms (${r.version})`);
  window.__rockStats = { version: r.version, voxels: r.voxels, verts: r.verts, tris: r.tris, workerMs: r.ms, totalMs: performance.now() - tr };
  rockTop = r.top;
  SURF = new Float32Array(N2);
  for (let q = 0; q < N2; q++) SURF[q] = Math.max(G[q], rockTop[q]);

  // ground mesh: a grid over the lake and the island only (the floor plane shows elsewhere)
  const pos = new Float32Array(N2 * 3), ao = new Float32Array(N2), gr = new Float32Array(N2);
  const dirs = []; for (let d = 0; d < 8; d++) dirs.push([Math.cos(d * Math.PI / 4), Math.sin(d * Math.PI / 4)]);
  const radii = [0.3, 0.8, 1.6, 3.0, 5.0];
  for (let j = 0; j < NZ; j++) for (let i = 0; i < NX; i++) {
    const q = j * NX + i, x = X0 + i * STEP, z = Z0 + j * STEP, hgt = G[q];
    pos[q * 3] = x; pos[q * 3 + 1] = hgt; pos[q * 3 + 2] = z;
    gr[q] = GRASS[q];
    if (!inside[q]) { ao[q] = 1; continue; }
    let occ = 0;
    for (const [dx, dz] of dirs) {
      let m = 0;
      for (const rr of radii) { const s = (surfaceAt(x + dx * rr, z + dz * rr) - hgt) / rr; if (s > m) m = s; }
      occ += m / Math.sqrt(1 + m * m);
    }
    ao[q] = 1 - 0.8 * occ / 8;
  }
  const idx = [];
  for (let j = 0; j < NZ - 1; j++) for (let i = 0; i < NX - 1; i++) {
    const a = j * NX + i, b = a + 1, c = a + NX, d = c + 1;
    if (!(inside[a] || inside[b] || inside[c] || inside[d])) continue;
    // drop cells hidden under solid rock (the rock mesh covers them)
    if (rockTop[a] > G[a] + 0.4 && rockTop[b] > G[b] + 0.4 && rockTop[c] > G[c] + 0.4 && rockTop[d] > G[d] + 0.4) continue;
    idx.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aAO', new THREE.BufferAttribute(ao, 1));
  geo.setAttribute('aGrass', new THREE.BufferAttribute(gr, 1));
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
  geo.computeVertexNormals();
  const ground = new THREE.Mesh(geo, makeMaterial('ground'));
  ground.receiveShadow = true; ground.castShadow = true;
  ground.name = 'ground';

  console.log(`[time] ground mesh + AO ${(performance.now() - T0).toFixed(0)} ms since start`);
  const g = new THREE.Group();
  const tf = performance.now();
  g.add(ground, rockMesh(r), buildFloor());
  console.log(`[time] rock mesh + floor AO ${(performance.now() - tf).toFixed(0)} ms`);
  return g;
}

// the white floor: a shadow catcher with the lake cut out, plus baked contact occlusion around everything on it
function buildFloor() {
  const shape = new THREE.Shape();
  shape.moveTo(-200, -200); shape.lineTo(200, -200); shape.lineTo(200, 200); shape.lineTo(-200, 200); shape.closePath();
  // the shape lives in x/y and is laid flat with rotateX(-90deg), which maps y to -z
  const hole = new THREE.Path(LAKE.map(([x, z]) => new THREE.Vector2(x, -z)));
  shape.holes.push(hole);
  const geo = new THREE.ShapeGeometry(shape, 1);
  geo.rotateX(-Math.PI / 2);
  // an opaque floor in the background colour under the shadow catcher, so nothing below the floor shows through
  const baseMat = new THREE.MeshBasicNodeMaterial();
  baseMat.colorNode = lin(0.95, 0.96, 0.97);
  const base = new THREE.Mesh(geo, baseMat);
  base.position.y = -0.004;
  const shadow = new THREE.Mesh(geo, new THREE.ShadowNodeMaterial({ color: new THREE.Color(0x3a4a66), opacity: 0.24 }));
  shadow.receiveShadow = true;
  shadow.position.y = 0.002;
  // contact occlusion: a texture over the bounds, dark where rock and island crowd the floor
  const TW = 384, TH = Math.round(TW * (Z1 - Z0) / (X1 - X0));
  const data = new Uint8Array(TW * TH * 4);
  for (let j = 0; j < TH; j++) for (let i = 0; i < TW; i++) {
    const x = X0 + (i + 0.5) / TW * (X1 - X0), z = Z0 + (j + 0.5) / TH * (Z1 - Z0);
    let occ = 0;
    for (let d = 0; d < 8; d++) {
      const dx = Math.cos(d * Math.PI / 4), dz = Math.sin(d * Math.PI / 4);
      let m = 0;
      for (const rr of [0.25, 0.6, 1.2, 2.2]) { const s = surfaceAt(x + dx * rr, z + dz * rr) / rr; if (s > m) m = s; }
      occ += m / Math.sqrt(1 + m * m);
    }
    const k = (j * TW + i) * 4;
    data[k] = data[k + 1] = data[k + 2] = 0;
    data[k + 3] = Math.round(255 * Math.min(1, occ / 8) * (inLake(x, z) ? 0 : 1));
  }
  const tex = new THREE.DataTexture(data, TW, TH);
  tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter; tex.needsUpdate = true;
  const pg = new THREE.PlaneGeometry(X1 - X0, Z1 - Z0);
  pg.rotateX(-Math.PI / 2);
  pg.translate((X0 + X1) / 2, 0.001, (Z0 + Z1) / 2);
  const am = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
  // plane uv: u along x, v along -z after the rotation (v = 1 at z0)
  const t = texture(tex, vec2(uv().x, ONE.sub(uv().y)));
  am.colorNode = lin(0.32, 0.38, 0.48);
  am.opacityNode = t.a.mul(0.55);
  const aoMesh = new THREE.Mesh(pg, am);
  aoMesh.renderOrder = -1;
  const g = new THREE.Group();
  g.add(base, aoMesh, shadow);
  return g;
}
