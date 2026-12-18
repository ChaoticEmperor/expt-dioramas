import * as THREE from 'three/webgpu';
import {
  Fn, float, vec2, vec3, uniform, attribute, positionWorld, cameraPosition, uv as uvNode, instanceIndex, hash, varying,
  mix, smoothstep, clamp, abs, max, pow, dot, normalize, length, step, mod, sin, cos, exp, fract, floor, fwidth, reflect,
  screenUV, linearDepth, viewportDepthTexture, viewportSharedTexture, cameraNear, cameraFar,
  If, int, uint, select, instancedArray, vertexIndex, positionLocal, min,
} from 'three/tsl';
import { S, BOTTOM, WATER_LOW, WATER_UP, LIP_Z, FALL_X, FALL_BASE, riverFlow, inUpperZone, polyDist, UPPER } from './layout.js';
import { surfaceAt } from './rocks.js';
import { lin, noise, bumpNormal, SUN_DIR, skyColor } from './tsl.js';

// Water techniques, re-derived in TSL (not copied) from:
//   - gokayfem/shader-skills water.glsl (MIT): Beer-Lambert RGB transmittance along the optical path, Schlick/dielectric
//     Fresnel, footprint-faded caustic lace, shoreline wave and foam bands from distance to the shore
//   - Catlike Coding, "Texture Distortion" (flow): two phases half a period apart, cross-faded, so patterns follow
//     the current without smearing
//   - three.js webgpu_backdrop_water: scene depth and colour behind the water from the viewport textures
export const waterUniforms = {
  uTime: uniform(0),
  uSun: uniform(SUN_DIR.clone()),
  uFall: uniform(new THREE.Vector2(FALL_BASE[0], FALL_BASE[1])),
};
const ONE = float(1);

// boulders standing in the water: [x, z, top, r]
export const waterRocks = [];
function rockTop(x, z) {
  let t = -1e9;
  for (const r of waterRocks) {
    const d = Math.hypot(x - r[0], z - r[1]);
    if (d < r[3]) t = Math.max(t, r[2] - r[3] * 0.3 + r[3] * Math.sqrt(1 - (d / r[3]) ** 2));
  }
  return t;
}

// Two-phase flow (Catlike): sample fn at the point dragged along the current by two clocks half a period apart,
// each jumping back while its weight is zero, and cross-fade. Works for any flow field, never accumulates.
function flowed(fn, p, flow, t, period, dist) {
  const c0 = t.div(period), c1 = c0.add(0.5);
  const ph0 = fract(c0), ph1 = fract(c1);
  const w0 = ONE.sub(abs(ph0.mul(2).sub(1)));
  const a = fn(p.sub(flow.mul(ph0.sub(0.5).mul(dist))).add(floor(c0).mul(vec2(0.37, 0.21))));
  const b = fn(p.sub(flow.mul(ph1.sub(0.5).mul(dist))).add(floor(c1).mul(vec2(0.29, 0.43)).add(0.5)));
  return a.mul(w0).add(b.mul(ONE.sub(w0)));
}
// crossed-sine caustic filaments, widened and faded to their average where they get finer than a pixel
function causticLace(p, t) {
  const q = p.add(vec2(sin(p.y.mul(1.7).add(t)), cos(p.x.mul(1.3).sub(t.mul(0.7)))).mul(0.22));
  const f = sin(q.x.mul(2.9).add(q.y)).add(sin(q.y.mul(2.6).sub(q.x.mul(1.2))).mul(0.8));
  const fw = fwidth(f);
  const line = ONE.sub(smoothstep(0.055, fw.mul(1.5).add(0.11), abs(f)));
  return mix(line, 0.085, smoothstep(0.6, 2.0, fw));
}

// ---------------------------------------------------------------- interactive ripples (GPU wave simulation)
// A height field on the water mesh's own grid, stepped every frame by a compute shader: the discrete wave
// equation (new = (sum of 4 neighbours) / 2 - previous, damped), ping-ponged between two buffers, as in three.js's
// webgpu_compute_water (MIT; re-derived). Land cells are held at zero, so ripples reflect off banks and boulders.
// Sources: the pointer (a dip that follows the cursor across the water, scaled by its speed) and the falls, which
// keep the plunge pool stirring with random drops along the curtain's foot. WebGPU only; under WebGL 2 the river
// keeps its flow waves without the simulation.
const SIM_RES = 340, SIM_N = SIM_RES + 1, SIM_STEP = (2 * S) / SIM_RES;
export const simUniforms = {
  mouse: uniform(new THREE.Vector2(1e4, 1e4)), mouseAmp: uniform(0), mouseR: uniform(0.2),
  frame: uniform(0), readA: uniform(1), debug: uniform(0), fallX: uniform(FALL_X), fallZ: uniform(LIP_Z + 0.55), fallW: uniform(1.1),
};
let sim = null;
export const simMask = new Uint8Array(SIM_N * SIM_N);      // 1 where there is open water (CPU copy, for the pointer)
function buildSim(mask) {
  const count = SIM_N * SIM_N;
  const A = instancedArray(new Float32Array(count)).setName('RippleA');
  const B = instancedArray(new Float32Array(count)).setName('RippleB');
  const prev = instancedArray(new Float32Array(count)).setName('RipplePrev');
  const M = instancedArray(Float32Array.from(mask)).setName('RippleMask');
  const u = simUniforms;
  const kernel = (read, write) => Fn(() => {
    const i = instanceIndex;
    If(i.lessThan(uint(count)), () => {
      const x = int(i.mod(SIM_N)), y = int(i.div(SIM_N));
      const W = int(SIM_N - 1);
      const at = (xx, yy) => read.element(min(max(yy, 0), W).mul(SIM_N).add(min(max(xx, 0), W)));
      const h = read.element(i).toVar();
      const sum = at(x.sub(1), y).add(at(x.add(1), y)).add(at(x, y.sub(1))).add(at(x, y.add(1)));
      const nh = sum.mul(0.5).sub(prev.element(i)).mul(0.988).toVar();
      const wx = float(x).mul(SIM_STEP).sub(S), wz = float(y).mul(SIM_STEP).sub(S);
      // the pointer: a smooth dip under the cursor
      const md = length(vec2(wx, wz).sub(u.mouse)).div(u.mouseR);
      nh.subAssign(cos(clamp(md, 0, 1).mul(Math.PI)).add(1).mul(0.5).mul(u.mouseAmp));
      // the falls: random drops along the curtain's foot, so the pool never goes still
      const fx = abs(wx.sub(u.fallX)).div(u.fallW), fz = abs(wz.sub(u.fallZ));
      const inFoot = step_(fx, 1).mul(step_(fz, 0.35));
      const r = hash(i.add(uint(u.frame).mul(7919)));
      nh.subAssign(step_(0.985, r).mul(inFoot).mul(0.035));
      const m = M.element(i);
      prev.element(i).assign(h);
      write.element(i).assign(nh.mul(m));
    });
  })().compute(count);
  sim = window.__sim = { A, B, M, ab: kernel(A, B).setName('Ripples A to B'), ba: kernel(B, A).setName('Ripples B to A'), pp: 0 };
  return sim;
}
const step_ = (edge, x) => step(edge, x);
const simHeight = (index) => select(simUniforms.readA.greaterThan(0.5), sim.A.element(index), sim.B.element(index));
// per vertex: the ripple height and its slope, from the four neighbours on the same grid
function simVertex() {
  const i = int(vertexIndex), x = i.mod(SIM_N), y = i.div(SIM_N), W = int(SIM_N - 1);
  const at = (xx, yy) => simHeight(min(max(yy, 0), W).mul(SIM_N).add(min(max(xx, 0), W)));
  const h = simHeight(i);
  const gx = at(x.add(1), y).sub(at(x.sub(1), y)).div(2 * SIM_STEP);
  const gz = at(x, y.add(1)).sub(at(x, y.sub(1))).div(2 * SIM_STEP);
  return { h, hv: varying(h), grad: varying(vec2(gx, gz)) };
}
// one simulation step; the material reads whichever buffer was just written
export function stepRipples(renderer) {
  if (!sim) return;
  simUniforms.frame.value++;
  if (sim.pp === 0) { renderer.compute(sim.ab); simUniforms.readA.value = 0; } else { renderer.compute(sim.ba); simUniforms.readA.value = 1; }
  sim.pp = 1 - sim.pp;
}

// River surface: refraction of the real bed, absorbed with depth; sky reflection; foam that hugs every shore and
// boulder (from the scene depth behind the water, so no holes around rocks); flow-following waves and streaks.
function surfaceMaterial(speed) {
  const { uTime: t, uSun, uFall } = waterUniforms;
  const sv = sim ? simVertex() : null;
  const pw = positionWorld, p = pw.xz;
  const vFlow = attribute('aFlow', 'vec2');
  const fl = normalize(vFlow.add(1e-4)), side = vec2(fl.y.negate(), fl.x);
  const along = (q) => vec2(dot(q, fl), dot(q, side));                 // coordinates along / across the current

  // waves, carried by the current
  const waves = flowed((q) => noise(vec3(q.mul(1.3), t.mul(0.2))).mul(0.5)
    .add(noise(vec3(q.mul(3.4), t.mul(0.35))).mul(0.25))
    .add(noise(vec3(q.mul(8.0), t.mul(0.6))).mul(0.1))
    .add(noise(vec3(q.mul(17.0), t)).mul(0.04)), p, vFlow, t, 3.0, speed * 2.4);
  const Nw = bumpNormal(waves, vec3(0, 1, 0), 0.06);
  let N = Nw;
  if (sim) N = normalize(Nw.add(vec3(sv.grad.x.negate(), 0, sv.grad.y.negate()).mul(1.4)));
  const V = normalize(cameraPosition.sub(pw));
  const NoV = max(dot(N, V), 0);

  // how much water the view ray crosses before it meets the bed or a boulder (world units)
  const wz = linearDepth();
  const span = cameraFar.sub(cameraNear);
  const path = linearDepth(viewportDepthTexture(screenUV)).sub(wz).mul(span).max(0);
  const vert = path.mul(0.507);                                         // vertical depth at the default view
  // refraction: bend the view of the bed by the waves; never sample something in front of the water
  const uvR = screenUV.add(N.xz.mul(0.035).mul(smoothstep(0, 0.4, path)));
  const inFront = linearDepth(viewportDepthTexture(uvR)).lessThan(wz);
  let bed = viewportSharedTexture(inFront.select(screenUV, uvR)).rgb;
  // caustics on the bed in the shallows
  // (domain-warped so the crossed sines never read as a grid, and kept faint)
  const cw = p.add(vec2(noise(vec3(p.mul(0.7), t.mul(0.1))), noise(vec3(p.mul(0.7).add(4.2), t.mul(0.1)))).mul(0.9));
  const caus = causticLace(cw.mul(2.3), t.mul(1.1)).mul(causticLace(cw.mul(3.1).add(5.1), t.mul(1.4)).mul(0.5).add(0.5));
  bed = bed.mul(caus.mul(0.45).mul(ONE.sub(smoothstep(0.05, 0.5, vert))).add(1));
  // Beer-Lambert: red is absorbed first, then green; the scattered turquoise takes its place
  const T = exp(vec3(1.9, 0.55, 0.40).negate().mul(path));
  let col = bed.mul(T).add(lin(0.16, 0.62, 0.68).mul(ONE.sub(T)));

  // sky reflection (Schlick, water f0 0.02, nudged up for the stylised look) and the sun
  const R = reflect(V.negate(), N);
  const F = pow(ONE.sub(NoV), 5).mul(0.98).add(0.02).mul(1.6).add(0.03);
  col = mix(col, skyColor(max(R.y, 0.03)), F);                      // water only ever reflects sky
  const L = normalize(uSun);
  const spec = pow(max(dot(N, normalize(L.add(V))), 0), 320.0).mul(3.0);
  const glint = smoothstep(0.62, 0.85, flowed((q) => noise(vec3(q.mul(15.0), t.mul(1.6))), p, vFlow, t, 2.0, speed * 1.6)).mul(0.7);

  // foam
  const lace = flowed((q) => noise(vec3(q.mul(7.0), t.mul(0.3))).mul(0.6).add(noise(vec3(q.mul(19.0), 2.0)).mul(0.4)), p, vFlow, t, 2.5, speed * 2.0);
  const shoreN = noise(vec3(p.mul(2.0), t.mul(0.25)));
  const bands = smoothstep(0.3, 0.9, sin(path.mul(26.0).sub(t.mul(2.0)).add(shoreN.mul(2.5))).mul(0.5).add(0.5));
  const shore = exp(path.div(-0.22)).mul(ONE.sub(smoothstep(0.0, 0.07, path)).mul(0.55).add(bands.mul(exp(path.div(-0.1))).mul(0.6)));
  const streaks = flowed((q) => { const a = along(q); return noise(vec3(a.x.mul(0.6), a.y.mul(5.0), 1.7)); }, p, vFlow, t, 3.0, speed * 3.0);
  const shallowK = ONE.sub(smoothstep(0.06, 0.5, vert));
  const streak = smoothstep(0.35, 0.75, streaks).mul(shallowK.mul(0.6).add(0.25));
  const fd = length(p.sub(uFall).mul(vec2(1.0, 0.85)));
  const churn = flowed((q) => noise(vec3(q.mul(3.2), t.mul(1.2))).mul(0.5).add(0.5), p, vFlow, t, 1.5, speed * 2.5);
  const fall = smoothstep(2.6, 0.2, fd).mul(smoothstep(0.3, 0.7, churn.add(smoothstep(1.3, 0.0, fd).mul(0.4))));
  const foam = clamp(shore.add(streak.mul(0.55)).add(fall), 0, 1).mul(smoothstep(0.25, 0.65, lace.add(fall.mul(0.4)).add(0.2)));

  // slope shading: the face of each wave turned toward the sun brightens, the far face darkens; this is what
  // makes waves and ripples read from above, where Fresnel reflection is nearly zero
  const Ls = normalize(vec2(uSun.x, uSun.z));
  let slope = dot(Nw.xz, Ls).mul(1.1);                                  // the current's waves: gentle
  if (sim) slope = slope.add(dot(sv.grad.negate(), Ls).mul(2.4));        // ripples: crisp
  col = col.mul(slope.add(1).clamp(0.55, 1.7));
  col = col.add(spec.add(glint).mul(ONE.sub(foam)));
  const foamLit = lin(0.97, 0.98, 0.96).mul(max(dot(N, L), 0).mul(0.25).add(0.8));
  col = mix(col, foamLit, foam.mul(0.92));

  // ripple crests catch a little foam
  if (sim) col = mix(col, lin(0.95, 0.98, 0.97), smoothstep(0.35, 0.9, length(sv.grad)).mul(0.35));
  if (sim) col = mix(col, vec3(sv.hv.mul(8).add(0.5)), simUniforms.debug);       // debug: paint the ripple height
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
  mat.colorNode = col;
  mat.opacityNode = smoothstep(0.0, 0.025, path);                    // feathered edge where the water meets land
  if (sim) mat.positionNode = positionLocal.add(vec3(0, sv.h, 0));
  return mat;
}

function buildSurface(level, include, speed) {
  const RES = SIM_RES, step = SIM_STEP, N = SIM_N;          // the same grid as the ripple simulation
  const pos = new Float32Array(N * N * 3), depth = new Float32Array(N * N), flow = new Float32Array(N * N * 2);
  const ground = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = -S + i * step, z = -S + j * step, k = j * N + i;
    const g = Math.max(surfaceAt(x, z), rockTop(x, z));
    ground[k] = g;
    pos[k * 3] = x; pos[k * 3 + 1] = level; pos[k * 3 + 2] = z;
    depth[k] = level - g;
    const f = riverFlow(x, z);
    flow[k * 2] = f[0]; flow[k * 2 + 1] = f[1];
  }
  const idx = [];
  for (let j = 0; j < RES; j++) for (let i = 0; i < RES; i++) {
    const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
    const lo = Math.min(ground[a], ground[b], ground[c], ground[d]);
    if (lo < level + 0.6 && include(-S + (i + 0.5) * step, -S + (j + 0.5) * step)) idx.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aDepth', new THREE.BufferAttribute(depth, 1));
  geo.setAttribute('aFlow', new THREE.BufferAttribute(flow, 2));
  geo.setIndex(idx);
  const m = new THREE.Mesh(geo, surfaceMaterial(speed));
  m.renderOrder = 2;
  return m;
}

// the river where it meets the slab's cut edge: a translucent teal wall down to the slab bottom
function buildSides() {
  const positions = [], depthA = [], indices = [];
  const RES = 400, step = (2 * S) / RES, out = 0.004;
  const edges = [
    (t) => [t, S + out], (t) => [S + out, t], (t) => [t, -S - out], (t) => [-S - out, t],
  ];
  for (const get of edges) {
    let prev = null;
    for (let i = 0; i <= RES; i++) {
      const [x, z] = get(-S + i * step);
      const cx = Math.max(-S, Math.min(S, x)), cz = Math.max(-S, Math.min(S, z));
      const upper = inUpperZone(cx, cz);
      const level = upper ? WATER_UP : WATER_LOW;
      const g = surfaceAt(cx, cz);
      const wet = g < level - 0.01;
      const bottom = upper ? Math.min(g, level) : BOTTOM;
      const base = positions.length / 3;
      positions.push(x, level, z, x, bottom, z);
      depthA.push(0, level - bottom);
      if (prev && wet && prev.wet && prev.level === level) indices.push(prev.base, prev.base + 1, base, base, prev.base + 1, base + 1);
      prev = { base, wet, level };
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aD', new THREE.Float32BufferAttribute(depthA, 1));
  geo.setIndex(indices);
  // the cut face of the water: light fading with depth (Beer-Lambert), caustic shafts under the surface,
  // a bright meniscus at the top and fine suspended specks
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const vD = attribute('aD', 'float'), w = positionWorld, t = waterUniforms.uTime;
  const T = exp(vec3(1.5, 0.5, 0.42).negate().mul(vD.mul(1.3)));
  let c = mix(lin(0.05, 0.30, 0.34), lin(0.42, 0.84, 0.82), T);
  const h = w.x.add(w.z);
  const shafts = causticLace(vec2(h.mul(0.9), vD.mul(0.35).sub(t.mul(0.12))), t.mul(0.6));
  c = c.add(lin(0.7, 0.95, 0.9).mul(shafts.mul(0.07).mul(T)));
  c = c.add(vec3(smoothstep(0.82, 0.95, noise(vec3(h.mul(26.0), w.y.mul(26.0), t.mul(0.3)))).mul(0.12)));
  mat.colorNode = mix(c, lin(0.92, 0.99, 0.97), ONE.sub(smoothstep(0, 0.03, vD)).mul(0.75));
  mat.opacityNode = mix(0.78, 0.94, smoothstep(0, 0.6, vD));
  const m = new THREE.Mesh(geo, mat);
  m.renderOrder = 1;
  return m;
}

function buildFall({ x = FALL_X, W = 1.25, top = WATER_UP + 0.02, bottom = WATER_LOW - 0.05, z0 = LIP_Z + 0.02, push = 0.22, spread = 0.2 } = {}) {
  const geo = new THREE.PlaneGeometry(1, 1, 18, 48);
  const p = geo.attributes.position, uv = geo.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const u = uv.getX(i) - 0.5, t = 1 - uv.getY(i);
    p.setXYZ(i, x + u * W * (1 + spread * t), top + (bottom - top) * t,
      z0 + push * Math.sqrt(t) + push * 0.9 * t * t + 0.05 * Math.sin(u * 10.0));
  }
  geo.computeVertexNormals();
  // the falling sheet (after Cyanilux's waterfall breakdown): streaks stretched along the fall and scrolling down
  // at two speeds, glassy and refracting at the lip, aerating to white water lower down, with gaps that show the
  // rock behind and ragged edges
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const t = waterUniforms.uTime, u = uvNode(), tt = ONE.sub(u.y);
  const across = u.x.mul(W);
  const s1 = noise(vec3(across.mul(9.0), tt.mul(1.6).sub(t.mul(2.3)), 0.0));
  const s2 = noise(vec3(across.mul(26.0), tt.mul(3.5).sub(t.mul(3.4)), 3.1));
  const aer = smoothstep(0.04, 0.85, tt);
  const white = clamp(aer.mul(0.8).mul(smoothstep(-0.35, 0.45, s1)).add(smoothstep(0.35, 0.8, s2).mul(0.55).mul(aer.add(0.2))).add(smoothstep(0.82, 1.0, tt).mul(0.7)), 0, 1);
  const behind = viewportSharedTexture(screenUV.add(vec2(s1.mul(0.012), 0))).rgb;
  const glass = mix(behind.mul(lin(0.55, 0.85, 0.86)), lin(0.30, 0.70, 0.72), 0.55).add(smoothstep(0.1, 0.0, tt).mul(0.3));
  mat.colorNode = mix(glass, lin(0.97, 0.98, 0.97).mul(s2.mul(0.08).add(0.95)), white);
  const ragged = noise(vec3(tt.mul(5.0).sub(t.mul(2.0)), u.x.mul(3.0), 7.0)).mul(0.05);
  const edges = smoothstep(0.0, ragged.add(0.08), u.x).mul(smoothstep(1.0, ragged.negate().add(0.92), u.x));
  const gaps = mix(0.72, 1.0, smoothstep(-0.55, 0.05, s1).max(smoothstep(0.1, 0.0, tt)));
  mat.opacityNode = mix(0.78, 0.98, white).mul(gaps).mul(edges);
  const m = new THREE.Mesh(geo, mat);
  m.renderOrder = 3;
  return m;
}

// Spray: fine droplets thrown up from the plunge pool, each on its own ballistic path, and mist: soft puffs that
// rise and drift downstream. Both are instanced sprites positioned in the vertex stage from their index alone.
function buildSpray() {
  const COUNT = 700;
  const t = waterUniforms.uTime;
  const sx = hash(instanceIndex), sy = hash(instanceIndex.add(7919)), sz = hash(instanceIndex.add(15331)), sw = hash(instanceIndex.add(27409));
  const life = sw.mul(0.5).add(0.7);
  const age = mod(t.add(sx.mul(10.0)), life).div(life);
  const ang = sy.mul(6.2831), spd = sz.mul(0.7).add(0.3);
  const v = vec3(cos(ang).mul(spd).mul(0.7), sz.mul(0.8).add(0.7), sin(ang).mul(spd).mul(0.45).add(0.35));
  const origin = vec3(FALL_X, WATER_LOW, LIP_Z + 0.75);
  const free = origin.add(vec3(sw.sub(0.5).mul(2.0), 0, 0)).add(v.mul(age)).sub(vec3(0, age.mul(age).mul(1.9), 0));
  const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false });
  mat.positionNode = vec3(free.x, max(free.y, WATER_LOW + 0.02), free.z);
  mat.scaleNode = sz.mul(2.5).add(1.5).div(32.5);                   // 1.5-4 px droplets at the reference scale
  const fade = varying(ONE.sub(age).mul(smoothstep(0, 0.1, age)));
  mat.colorNode = vec3(1);
  mat.opacityNode = smoothstep(0.5, 0.15, length(uvNode().sub(0.5))).mul(fade).mul(0.6);
  const spray = new THREE.Sprite(mat);
  spray.count = COUNT;
  spray.frustumCulled = false;
  spray.renderOrder = 4;
  return spray;
}
function buildMist() {
  const COUNT = 90;
  const t = waterUniforms.uTime;
  const sx = hash(instanceIndex.add(101)), sy = hash(instanceIndex.add(2203)), sz = hash(instanceIndex.add(4409));
  const life = sy.mul(2.0).add(3.0);
  const age = mod(t.add(sx.mul(20.0)), life).div(life);
  const start = vec3(FALL_X + 0.0, WATER_LOW + 0.1, LIP_Z + 0.8).add(vec3(sx.sub(0.5).mul(2.4), 0, sz.sub(0.5).mul(0.6)));
  const mat = new THREE.SpriteNodeMaterial({ transparent: true, depthWrite: false });
  mat.positionNode = start.add(vec3(sz.sub(0.5).mul(0.4), sy.mul(0.4).add(0.35), 0.35).mul(age.mul(life)).mul(0.45));
  mat.scaleNode = age.mul(1.1).add(0.5).mul(sz.mul(0.6).add(0.7));
  const d = length(uvNode().sub(0.5));
  const puff = smoothstep(0.5, 0.0, d).mul(noise(vec3(uvNode().mul(3.0), sx.mul(9.0).add(t.mul(0.2)))).mul(0.4).add(0.75));
  mat.colorNode = lin(0.96, 0.98, 0.98);
  mat.opacityNode = puff.mul(smoothstep(0, 0.2, age)).mul(ONE.sub(smoothstep(0.5, 1.0, age))).mul(0.1);
  const mist = new THREE.Sprite(mat);
  mist.count = COUNT;
  mist.frustumCulled = false;
  mist.renderOrder = 5;
  return mist;
}

export function buildWater({ ripples = true } = {}) {
  waterUniforms.uFall.value.set(FALL_BASE[0], FALL_BASE[1]);
  // open water on the simulation grid: the pointer can only stir it there, and the ripples stop at its banks
  for (let j = 0; j < SIM_N; j++) for (let i = 0; i < SIM_N; i++) {
    const x = -S + i * SIM_STEP, z = -S + j * SIM_STEP;
    const g = Math.max(surfaceAt(x, z), rockTop(x, z));
    const up = inUpperZone(x, z);
    simMask[j * SIM_N + i] = up ? (polyDist(x, z, UPPER).d < 1.1 && g < WATER_UP - 0.02 ? 1 : 0) : (g < WATER_LOW - 0.02 ? 1 : 0);
  }
  sim = null;
  if (ripples) buildSim(simMask);
  const g = new THREE.Group();
  g.add(buildSurface(WATER_LOW, (x, z) => !inUpperZone(x, z), 0.8));
  g.add(buildSurface(WATER_UP, (x, z) => inUpperZone(x, z) && polyDist(x, z, UPPER).d < 1.1, 1.1));
  g.add(buildSides());
  // one sheet from the lip to the pool: the water leaves the lip with the river's speed and falls on a
  // projectile curve (horizontal offset grows with the square root of the drop), widening as it falls
  g.add(buildFall({ W: 1.9, top: WATER_UP + 0.02, bottom: WATER_LOW - 0.05, push: 0.3, spread: 0.22 }));
  const spray = buildSpray();
  g.add(spray, buildMist());
  g.userData.spray = spray;
  return g;
}

// pointer to water: the view ray, stopped by any rock or bank in front, meets the water at one of its two levels
const _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2();
export function pointerOnWater(ev, camera, dom) {
  const r = dom.getBoundingClientRect();
  _ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  _ray.setFromCamera(_ndc, camera);
  const { origin: o, direction: d } = _ray.ray;
  if (d.y >= 0) return null;
  // march from where the ray enters the slab's height range down to the lower water level
  const tTop = (12 - o.y) / d.y, tLow = (WATER_LOW - o.y) / d.y;
  const n = 400;
  for (let k = 0; k <= n; k++) {
    const t = tTop + (tLow - tTop) * (k / n);
    const x = o.x + d.x * t, y = o.y + d.y * t, z = o.z + d.z * t;
    if (Math.abs(x) > S || Math.abs(z) > S) continue;
    const i = Math.round((x + S) / SIM_STEP), j = Math.round((z + S) / SIM_STEP);
    const wet = simMask[j * SIM_N + i] === 1;
    const level = inUpperZone(x, z) ? WATER_UP : WATER_LOW;
    if (wet && y <= level) return { x, z };
    if (y <= surfaceAt(x, z)) return null;          // hit rock or sand first
  }
  return null;
}
