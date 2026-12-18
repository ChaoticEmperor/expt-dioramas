import * as THREE from 'three';
import { S, BOTTOM, WATER_LOW, WATER_UP, LIP_Z, FALL_X, FALL_BASE, riverFlow, inUpperZone, polyDist, UPPER } from './layout.js';
import { surfaceAt } from './rocks.js';
import { NOISE_GLSL } from './shaders.js';

export const waterUniforms = {
  uTime: { value: 0 },
  uSun: { value: new THREE.Vector3(-0.25, 0.68, 0.69).normalize() },
  uFall: { value: new THREE.Vector2(FALL_BASE[0], FALL_BASE[1]) },
};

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

const surfaceVert = /* glsl */`
  attribute float aDepth; attribute vec2 aFlow;
  varying float vDepth; varying vec2 vFlow; varying vec3 vWPos;
  void main(){
    vDepth = aDepth; vFlow = aFlow;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

const surfaceFrag = /* glsl */`
  uniform float uTime; uniform vec3 uSun; uniform vec2 uFall; uniform float uSpeed;
  varying float vDepth; varying vec2 vFlow; varying vec3 vWPos;
  ${NOISE_GLSL}
  vec2 adv(vec2 p, float k){ return p - vFlow * uSpeed * uTime * k; }
  float waves(vec2 p){
    float h = snoise(vec3(adv(p, 0.5) * 1.3, uTime * 0.25)) * 0.5;
    h += snoise(vec3(adv(p, 0.9) * 3.6, uTime * 0.45)) * 0.25;
    h += snoise(vec3(adv(p, 1.3) * 8.5, uTime * 0.7)) * 0.1;
    h += snoise(vec3(adv(p, 1.6) * 18.0, uTime)) * 0.04;
    return h;
  }
  // marbled foam: domain-warped noise ridges dragged along the current
  float marble(vec2 p){
    vec2 q = adv(p, 0.7);
    vec2 w = vec2(snoise(vec3(q * 0.7, uTime * 0.1)), snoise(vec3(q * 0.7 + 5.2, uTime * 0.1)));
    float r = 1.0 - abs(snoise(vec3(q * 1.6 + w * 1.4, uTime * 0.15)));
    float r2 = 1.0 - abs(snoise(vec3(q * 3.8 + w * 2.0, uTime * 0.2 + 3.0)));
    return smoothstep(0.82, 0.98, r) * 0.7 + smoothstep(0.86, 0.99, r2) * 0.5;
  }
  void main(){
    vec2 p = vWPos.xz;
    float e = 0.03;
    float h0 = waves(p);
    vec3 N = normalize(vec3(-(waves(p + vec2(e, 0.0)) - h0) / e * 0.05, 1.0, -(waves(p + vec2(0.0, e)) - h0) / e * 0.05));
    float d = max(vDepth, 0.0);

    vec3 shallow = srgb(vec3(0.55, 0.90, 0.88));
    vec3 mid = srgb(vec3(0.22, 0.72, 0.82));
    vec3 deep = srgb(vec3(0.05, 0.42, 0.56));
    vec3 col = mix(shallow, mid, smoothstep(0.0, 0.35, d));
    col = mix(col, deep, smoothstep(0.35, 1.1, d));

    // caustics in the shallows
    float caus = pow(1.0 - abs(snoise(vec3(adv(p, 0.4) * 2.6, uTime * 0.5))), 7.0);
    col += srgb(vec3(0.95, 1.0, 0.95)) * caus * 0.25 * (1.0 - smoothstep(0.05, 0.8, d));

    // foam: shoreline band, marbling, falls churn
    float edgeN = snoise(vec3(p * 2.5, uTime * 0.3)) * 0.5 + 0.5;
    float edge = 1.0 - smoothstep(0.0, 0.05 + 0.1 * edgeN, d);
    float fd = length((p - uFall) * vec2(1.0, 0.85));
    float churn = snoise(vec3(p * 3.0 - vFlow * uTime * 1.2, uTime * 1.3)) * 0.5 + 0.5;
    float fall = smoothstep(3.0, 0.0, fd) * (0.5 + 0.7 * churn) * smoothstep(0.25, 0.75, churn + 0.3 * smoothstep(1.2, 0.0, fd));
    // streaks dragged along the current, thickest near the banks and over shallows (rapids)
    vec2 fl = normalize(vFlow + vec2(1e-4));
    vec2 q = vec2(dot(p, fl), dot(p, vec2(-fl.y, fl.x)));
    float t = uTime * uSpeed;
    float sA = snoise(vec3(q.x * 0.55 - t * 1.1, q.y * 4.5, t * 0.15));
    float sB = snoise(vec3(q.x * 1.4 - t * 1.6, q.y * 11.0, t * 0.3 + 4.0));
    float shallowK = 1.0 - smoothstep(0.08, 0.7, d);
    float streak = smoothstep(0.62, 0.9, sA) * (0.25 + 0.75 * shallowK) + smoothstep(0.7, 0.95, sB) * 0.5 * shallowK;
    float bank = (1.0 - smoothstep(0.0, 0.35, d)) * smoothstep(0.35, 0.8, sB * 0.5 + 0.5);
    float foam = clamp(edge * 0.9 + streak * 0.6 + bank * 0.6 + fall, 0.0, 1.0);

    vec3 V = normalize(cameraPosition - vWPos);
    vec3 L = normalize(uSun);
    float diff = 0.8 + 0.2 * max(dot(N, L), 0.0);
    vec3 Hh = normalize(L + V);
    float spec = pow(max(dot(N, Hh), 0.0), 220.0) * 2.2;
    float glint = smoothstep(0.7, 0.95, snoise(vec3(adv(p, 1.4) * 16.0, uTime * 1.8))) * 0.9;
    float fres = pow(1.0 - max(dot(N, V), 0.0), 4.0);
    vec3 sky = srgb(vec3(0.88, 0.95, 0.98));
    col = mix(col * diff, sky, fres * 0.45) + (spec + glint) * (1.0 - foam);
    col = mix(col, srgb(vec3(0.98, 0.99, 0.97)), foam * 0.93);

    float alpha = mix(0.55, 0.93, smoothstep(0.0, 0.9, d));
    alpha = max(alpha, foam);
    alpha *= smoothstep(-0.03, 0.02, vDepth);
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

function buildSurface(level, include, speed) {
  const RES = 340, step = (2 * S) / RES, N = RES + 1;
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
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...waterUniforms, uSpeed: { value: speed } },
    vertexShader: surfaceVert, fragmentShader: surfaceFrag, transparent: true, depthWrite: false,
  });
  const m = new THREE.Mesh(geo, mat);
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
  const mat = new THREE.ShaderMaterial({
    uniforms: waterUniforms,
    vertexShader: /* glsl */`
      attribute float aD; varying float vD; varying vec3 vW;
      void main(){ vD = aD; vW = (modelMatrix * vec4(position, 1.0)).xyz;
        gl_Position = projectionMatrix * viewMatrix * vec4(vW, 1.0); }`,
    fragmentShader: /* glsl */`
      uniform float uTime; varying float vD; varying vec3 vW;
      ${NOISE_GLSL}
      void main(){
        vec3 top = srgb(vec3(0.38, 0.78, 0.74));
        vec3 bot = srgb(vec3(0.17, 0.50, 0.50));
        vec3 c = mix(top, bot, smoothstep(0.0, 0.9, vD));
        c *= 0.96 + 0.06 * snoise(vec3((vW.x + vW.z) * 2.0, vW.y * 5.0, uTime * 0.4));
        c = mix(c, srgb(vec3(0.85, 0.97, 0.95)), (1.0 - smoothstep(0.0, 0.05, vD)) * 0.6);
        gl_FragColor = vec4(c, 0.9);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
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
  const mat = new THREE.ShaderMaterial({
    uniforms: waterUniforms,
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main(){ vUv = uv; gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`
      uniform float uTime; varying vec2 vUv;
      ${NOISE_GLSL}
      void main(){
        float t = 1.0 - vUv.y;
        float s = snoise(vec3(vUv.x * 14.0, t * 2.2 - uTime * 2.4, uTime * 0.3)) * 0.5 + 0.5;
        float s2 = snoise(vec3(vUv.x * 38.0, t * 4.5 - uTime * 3.2, 1.0)) * 0.5 + 0.5;
        vec3 water = mix(srgb(vec3(0.38, 0.76, 0.80)), srgb(vec3(0.84, 0.96, 0.96)), smoothstep(0.3, 0.8, s));
        float white = smoothstep(0.5, 0.95, s2) * 0.55 + smoothstep(0.55, 1.0, t) * 0.75 + smoothstep(0.15, 0.0, t) * 0.3;
        vec3 c = mix(water, vec3(1.0), clamp(white, 0.0, 1.0));
        float edge = smoothstep(0.0, 0.1, vUv.x) * smoothstep(1.0, 0.9, vUv.x);
        gl_FragColor = vec4(c, (0.8 + 0.18 * s) * edge);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const m = new THREE.Mesh(geo, mat);
  m.renderOrder = 3;
  return m;
}

function buildSpray() {
  const COUNT = 1400;
  const seeds = new Float32Array(COUNT * 4);
  for (let i = 0; i < seeds.length; i++) seeds[i] = Math.random();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(COUNT * 3), 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...waterUniforms, uOrigin: { value: new THREE.Vector3(FALL_X, WATER_LOW, LIP_Z + 0.45) }, uScale: { value: 1 } },
    vertexShader: /* glsl */`
      uniform float uTime; uniform vec3 uOrigin; uniform float uScale; attribute vec4 aSeed; varying float vA;
      void main(){
        float life = 1.0 + aSeed.w * 0.8;
        float age = mod(uTime + aSeed.x * 10.0, life) / life;
        float ang = aSeed.y * 6.2831;
        float spd = 0.3 + aSeed.z * 0.8;
        vec3 v = vec3(cos(ang) * spd * 0.7, 0.9 + aSeed.z * 0.9, sin(ang) * spd * 0.45 + 0.4);
        vec3 p = uOrigin + vec3((aSeed.w - 0.5) * 2.0, 0.0, 0.0) + v * age - vec3(0.0, mix(1.9, 0.6, step(0.6, aSeed.y)) * age * age, 0.0);
        p.y = max(p.y, uOrigin.y + 0.02);
        vA = (1.0 - age) * smoothstep(0.0, 0.1, age);
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        gl_PointSize = (3.0 + 7.0 * aSeed.z) * (1.0 + age * (step(0.6, aSeed.y) * 4.0 + 1.0)) * uScale;
      }`,
    fragmentShader: /* glsl */`
      varying float vA;
      void main(){ float a = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5)) * vA * 0.45; gl_FragColor = vec4(vec3(1.0), a); }`,
    transparent: true, depthWrite: false,
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  pts.renderOrder = 4;
  pts.userData.scaleUniform = mat.uniforms.uScale;
  return pts;
}

export function buildWater() {
  const g = new THREE.Group();
  g.add(buildSurface(WATER_LOW, (x, z) => !inUpperZone(x, z), 0.8));
  g.add(buildSurface(WATER_UP, (x, z) => inUpperZone(x, z) && polyDist(x, z, UPPER).d < 1.1, 1.1));
  g.add(buildSides());
  // a wide upper tier breaks on a rock step, then a second, wider tier drops into the pool; thin trickles at the sides
  g.add(buildFall({ W: 1.9, top: WATER_UP + 0.02, bottom: 0.85, push: 0.18 }));
  g.add(buildFall({ W: 2.3, top: 1.05, bottom: WATER_LOW - 0.05, z0: LIP_Z + 0.82, push: 0.16, spread: 0.15 }));
  g.add(buildFall({ x: FALL_X - 1.15, W: 0.35, top: WATER_UP - 0.1, bottom: WATER_LOW - 0.05, z0: LIP_Z + 0.1, push: 0.25, spread: 0.6 }));
  g.add(buildFall({ x: FALL_X + 1.1, W: 0.3, top: WATER_UP - 0.2, bottom: WATER_LOW - 0.05, z0: LIP_Z + 0.08, push: 0.25, spread: 0.6 }));
  const spray = buildSpray();
  g.add(spray);
  g.userData.spray = spray;
  return g;
}
