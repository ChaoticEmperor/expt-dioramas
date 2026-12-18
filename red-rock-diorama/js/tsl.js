// TSL building blocks shared by the materials. Everything is computed per pixel from world position: no textures.
// Techniques (re-derived, not copied):
//   - gradient noise and fbm: three's built-in MaterialX noise (mx_noise_float)
//   - sandstone blocks: bedding layers split by joints from 2D cellular noise that returns the exact distance to
//     the nearest cell border and a per-cell id (Inigo Quilez, "Voronoi edges", iquilezles.org/articles/voronoilines)
//   - strata: bedding bands on a domain-warped height (Quilez, "Domain warping", iquilezles.org/articles/warp)
//   - bump: surface gradient from screen-space derivatives (Mikkelsen, "Bump Mapping Unparametrized Surfaces
//     on the GPU", 2010): one height evaluation per pixel
import * as THREE from 'three/webgpu';
import {
  Fn, float, vec2, vec3, color, mx_noise_float, dFdx, dFdy, cross, dot, normalize, abs, sign, floor, fract, sin, min,
  smoothstep, positionWorld, sqrt, mix, pow, max,
} from 'three/tsl';

// an sRGB triple as a linear colour constant
export const lin = (r, g, b) => color(new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace));

export const noise = (p) => mx_noise_float(p);                                   // about [-1, 1]
export const fbm2 = (p) => noise(p).mul(0.5).add(noise(p.mul(2.03).add(4.1)).mul(0.25));
export const fbm3 = (p) => fbm2(p).add(noise(p.mul(4.1).add(9.7)).mul(0.125));

const hash2 = (c) => fract(sin(vec2(dot(c, vec2(127.1, 311.7)), dot(c, vec2(269.5, 183.3)))).mul(43758.5453));

// 2D cells: x = distance to the nearest cell border, y = the nearest cell's id (two passes, as in Quilez's article)
const cells2 = Fn(([p]) => {
  const ip = floor(p), fp = fract(p);
  const best = float(8).toVar(), mr = vec2(0).toVar(), mc = vec2(0).toVar();
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const g = vec2(i, j);
    const r = g.add(hash2(ip.add(g)).mul(0.9)).sub(fp);
    const d = dot(r, r);
    const closer = d.lessThan(best);
    best.assign(closer.select(d, best));
    mr.assign(closer.select(r, mr));
    mc.assign(closer.select(ip.add(g), mc));
  }
  const edge = float(8).toVar();
  const base = mc.sub(ip);
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const g = base.add(vec2(i, j));
    const r = g.add(hash2(ip.add(g)).mul(0.9)).sub(fp);
    const diff = r.sub(mr);
    const dd = dot(diff, diff);
    const e = dot(mr.add(r).mul(0.5), diff.div(sqrt(dd.max(1e-6))));
    edge.assign(dd.greaterThan(1e-5).select(min(edge, e), edge));
  }
  return vec2(edge, fract(sin(dot(mc, vec2(12.9898, 78.233))).mul(43758.5453)));
});

// Sandstone blocks: horizontal bedding planes (warped, so they wander like real strata) split by vertical joints
// that are re-seeded in every layer, so the joints stagger from one layer to the next like brickwork.
// Returns x = world distance to the nearest joint, y = a random value per block, z = the layer's random value.
export const strataBlocks = Fn(([p, layerH, cellW]) => {
  const yw = p.y.add(fbm2(p.mul(vec3(0.22, 0.07, 0.22))).mul(0.55));
  const ly = yw.div(layerH);
  const layer = floor(ly), fy = fract(ly);
  const dy = min(fy, float(1).sub(fy)).mul(layerH);
  const lr = fract(sin(layer.mul(91.7)).mul(43758.5453));
  const c = cells2(p.xz.div(cellW).add(vec2(lr.mul(17.3), lr.mul(5.9))));
  return vec3(min(dy, c.x.mul(cellW)), fract(c.y.add(lr.mul(3.7))), lr);
});

// Surface-gradient bump: perturb the world normal n by the slope of height h across the screen.
export const bumpNormal = Fn(([h, n, amt]) => {
  const p = positionWorld;
  const dpx = dFdx(p), dpy = dFdy(p);
  const r1 = cross(dpy, n), r2 = cross(n, dpx);
  const det = dot(dpx, r1);
  const sg = sign(det).mul(dFdx(h).mul(r1).add(dFdy(h).mul(r2)));
  return normalize(abs(det).mul(n).sub(sg.mul(amt)));
});

// 1 at a thin band centred on every integer of x (bedding lines), width w
export const lines = (x, w) => float(1).sub(smoothstep(0, w, abs(fract(x).sub(0.5))));

// the sun, shared by the light in main.js and by the water and sand glints
export const SUN_DIR = new THREE.Vector3(-0.25, 0.68, 0.69).normalize();

// the analytic sky (the same one main.js projects into the sky light): blue overhead, pale warm horizon, and the
// warm light thrown back by the sandstone below the horizon; y is the direction's height
export const skyColor = (y) => mix(
  mix(lin(0.93, 0.66, 0.48), lin(0.86, 0.48, 0.30), min(y.negate().mul(2), 1)).mul(0.9),
  mix(lin(0.93, 0.88, 0.80), lin(0.55, 0.72, 0.95), pow(max(y, 0), 0.55)),
  smoothstep(-0.02, 0.02, y));
