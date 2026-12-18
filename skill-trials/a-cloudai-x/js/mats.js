// Materials (TSL node materials) shared by the island's parts.
import * as THREE from 'three/webgpu';
import {
  color, float, vec2, vec3, mx_noise_float, positionWorld, normalWorld, attribute, uv, mix, smoothstep, abs, fract, floor,
  dFdx, dFdy, cross, dot, normalize, sign, Fn, transformNormalToView, max, sin, step, clamp,
} from 'three/tsl';

import { GRADE } from './grade.js';
const Q = new URLSearchParams(location.search);
const qk = (k, d) => (Q.has(k) ? +Q.get(k) : d);
// trial (threejs-materials skill, MeshPhysicalMaterial "Sheen (fabric, velvet)"): the reference's trees and lawn read
// as felt, so a sheen lobe on a physical node material
function feltMaterial(sheen, roughness) {
  if (sheen <= 0) return new THREE.MeshStandardNodeMaterial({ roughness, metalness: 0 });
  return new THREE.MeshPhysicalNodeMaterial({ roughness, metalness: 0, sheen, sheenRoughness: qk('sheenr', 0.6),
    sheenColor: new THREE.Color().setRGB(...(Q.get('sheenc') || '0.9,1.0,0.7').split(',').map(Number), THREE.SRGBColorSpace) });
}
const gain = (k) => vec3(...(GRADE[k] || [1, 1, 1]));
export const lin = (r, g, b) => color(new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace));
export const srgb = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
const noise = (p) => mx_noise_float(p);

// surface-gradient bump (Mikkelsen 2010)
export const bumpNormal = Fn(([h, n, amt]) => {
  const p = positionWorld;
  const dpx = dFdx(p), dpy = dFdy(p);
  const r1 = cross(dpy, n), r2 = cross(n, dpx);
  const det = dot(dpx, r1);
  const sg = sign(det).mul(dFdx(h).mul(r1).add(dFdy(h).mul(r2)));
  return normalize(abs(det).mul(n).sub(sg.mul(amt)));
});

// ---------------------------------------------------------------- grass: a felted, bright spring green with soft
// darker patches and a fine mossy grain
export function grassMaterial() {
  const m = feltMaterial(qk('gsheen', 0), 0.95);
  const p = positionWorld;
  const patch = noise(p.xz.mul(0.22)).mul(0.5).add(noise(p.xz.mul(0.55).add(3.1)).mul(0.3));
  const grain = noise(p.mul(7.0)).mul(0.5).add(noise(p.mul(19.0)).mul(0.25));
  const base = mix(lin(0.62, 0.74, 0.22), lin(0.75, 0.82, 0.32), smoothstep(-0.4, 0.5, patch));
  const shade = mix(lin(0.30, 0.48, 0.10), base, smoothstep(-0.55, 0.15, normalWorld.y));   // the lip's underside
  m.colorNode = shade.mul(grain.mul(0.16).add(0.97)).mul(gain('grass'));
  if (!location.search.includes("nobump")) m.normalNode = transformNormalToView(bumpNormal(grain.mul(0.03), normalWorld, float(1)));
  return m;
}

// ---------------------------------------------------------------- foliage: vertex colour (dark under, bright on top)
// with a felt-like grain, as in the reference's soft rounded trees
export function foliageMaterial() {
  const m = feltMaterial(qk('fsheen', 0), 0.9);
  const p = positionWorld;
  const grain = noise(p.mul(9.0)).mul(0.5).add(noise(p.mul(23.0)).mul(0.3));
  m.colorNode = attribute('color', 'vec3').mul(grain.mul(0.18).add(1.0)).mul(gain('foliage'));
  m.normalNode = transformNormalToView(bumpNormal(grain.mul(0.022), normalWorld, float(1)));
  return m;
}

// ---------------------------------------------------------------- plain vertex colour (roofs, stones, windows)
export function vcolMaterial({ flat = false, roughness = 0.85 } = {}) {
  const m = new THREE.MeshStandardNodeMaterial({ roughness, metalness: 0, flatShading: flat });
  m.colorNode = attribute('color', 'vec3');
  return m;
}

// ---------------------------------------------------------------- faceted rock: per-face colour, a little grain
export function rockMaterial(grade = 'cliff') {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.92, metalness: 0, flatShading: true });
  const g = noise(positionWorld.mul(1.7)).mul(0.5).add(noise(positionWorld.mul(5.1)).mul(0.25));
  m.colorNode = attribute('color', 'vec3').mul(g.mul(0.14).add(1.0)).mul(gain(grade));
  return m;
}

// ---------------------------------------------------------------- wood: horizontal planks (world y) with grain
export function woodMaterial() {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.8, metalness: 0 });
  const y = positionWorld.y.mul(7.5);
  const f = fract(y), id = floor(y);
  const seam = smoothstep(0.0, 0.07, f).mul(smoothstep(1.0, 0.93, f));
  const plank = noise(vec3(id.mul(3.7), id.mul(1.3), 0.5)).mul(0.12).add(1.0);
  const grain = noise(vec3(positionWorld.x.mul(2.0).add(positionWorld.z.mul(2.0)), y.mul(9.0), id)).mul(0.08).add(1.0);
  m.colorNode = attribute('color', 'vec3').mul(seam.mul(0.35).add(0.65)).mul(plank).mul(grain);
  return m;
}

// ---------------------------------------------------------------- stone path: a pale curb and staggered pavers (uv:
// u = metres along, v = -1..1 across)
export function pathMaterial() {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const u = uv().x, v = uv().y;
  const av = abs(v);
  const curb = smoothstep(0.72, 0.8, av);
  // three courses across, bricks ~0.42 long, staggered
  const row = floor(v.add(1).mul(1.5));
  const bu = u.mul(2.4).add(row.mul(0.5));
  const fu = fract(bu), fv = fract(v.add(1).mul(1.5));
  const joint = smoothstep(0.0, 0.08, fu).mul(smoothstep(1.0, 0.92, fu)).mul(smoothstep(0.0, 0.1, fv)).mul(smoothstep(1.0, 0.9, fv));
  const tone = noise(vec3(floor(bu), row, 1.7)).mul(0.08);
  const paver = mix(lin(0.62, 0.50, 0.38), lin(0.80, 0.68, 0.52), joint).add(tone);
  const curbCol = mix(lin(0.86, 0.76, 0.60), lin(0.70, 0.60, 0.46), smoothstep(0.93, 1.0, av));
  m.colorNode = mix(paver, curbCol, curb);
  return m;
}

// ---------------------------------------------------------------- the teal sky: a soft radial gradient with a
// brighter centre behind the island and darker corners
import { screenUV, screenSize, length } from 'three/tsl';
export function skyBackground() {
  const asp = screenSize.x.div(screenSize.y);
  const d = length(screenUV.sub(vec2(0.5, 0.42)).mul(vec2(asp, 1.0)));
  const inner = lin(0.64, 0.86, 0.80), mid = lin(0.36, 0.66, 0.64), outer = lin(0.15, 0.40, 0.42);
  const c = mix(inner, mid, smoothstep(0.0, 0.62, d));
  const bands = sin(d.mul(48.0)).mul(0.008);                  // faint concentric banding, like a painted backdrop
  return mix(c, outer, smoothstep(0.55, 1.15, d)).add(bands).mul(gain('sky'));
}
export { gain, attribute, uv, positionWorld, normalWorld, mix, smoothstep, vec3, float, noise, step, clamp, max };
