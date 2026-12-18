// Shared TSL helpers (re-derived from the red-rock diorama's tsl.js): noise, fbm, derivative bump, sun, sky.
import * as THREE from 'three/webgpu';
import { float, vec3, color, mx_noise_float, dFdx, dFdy, cross, dot, normalize, abs, sign, mix, pow, max, smoothstep, positionWorld, Fn } from 'three/tsl';

export const lin = (r, g, b) => color(new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace));
export const noise = (p) => mx_noise_float(p);
export const fbm2 = (p) => noise(p).mul(0.5).add(noise(p.mul(2.03).add(4.1)).mul(0.25));
export const fbm3 = (p) => fbm2(p).add(noise(p.mul(4.1).add(9.7)).mul(0.125));

// Surface-gradient bump (Mikkelsen 2010): perturb normal n by the screen-space slope of height h
export const bumpNormal = Fn(([h, n, amt]) => {
  const p = positionWorld;
  const dpx = dFdx(p), dpy = dFdy(p);
  const r1 = cross(dpy, n), r2 = cross(n, dpx);
  const det = dot(dpx, r1);
  const sg = sign(det).mul(dFdx(h).mul(r1).add(dFdy(h).mul(r2)));
  return normalize(abs(det).mul(n).sub(sg.mul(amt)));
});

// the sun, from the reference's shadows: they fall to the left and a little back, about as long as things are tall
export const SUN_DIR = new THREE.Vector3(0.62, 0.64, 0.48).normalize();

// a soft studio-like sky: pale blue overhead, near-white horizon, the white floor below
export const skyColor = (y) => mix(lin(0.93, 0.95, 0.97), mix(lin(0.86, 0.92, 0.98), lin(0.62, 0.76, 0.93), pow(max(y, 0), 0.6)), smoothstep(-0.02, 0.05, y));
export const ONE = float(1);
export { vec3 };
