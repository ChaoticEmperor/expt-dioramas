// The lake: a clear turquoise sheet on the white floor.
//   - refraction of the real bed from the viewport textures (three.js webgpu_backdrop_water idea), absorbed along
//     the view path with Beer-Lambert per channel (red first, then green), the scattered turquoise taking its place
//   - planar reflection of the island (three.js ReflectorNode): the reference mirrors rocks and pines strongly,
//     more than a physical Fresnel would at this angle, so the reflection is mixed in by a stylised Fresnel
//   - slow waves (noise) bend both; a pale band where the water thins against every shore
//   - the outer rim: a narrow water wall from the floor up to the surface, so the side views show its edge
import * as THREE from 'three/webgpu';
import {
  float, vec2, vec3, uniform, positionWorld, cameraPosition, mix, smoothstep, clamp, max, pow, dot, normalize, exp, reflector,
  screenUV, linearDepth, viewportDepthTexture, viewportSharedTexture, cameraNear, cameraFar, reflect,
} from 'three/tsl';
import { WL, LAKE } from './layout.js';
import { lin, noise, bumpNormal, SUN_DIR, skyColor, ONE } from './tsl.js';

export const waterUniforms = { uTime: uniform(0) };

function surfaceMaterial(refl) {
  const t = waterUniforms.uTime;
  const pw = positionWorld, p = pw.xz;
  const waves = noise(vec3(p.mul(0.9), t.mul(0.15))).mul(0.5).add(noise(vec3(p.mul(2.6), t.mul(0.3))).mul(0.25)).add(noise(vec3(p.mul(7.0), t.mul(0.5))).mul(0.08));
  const N = bumpNormal(waves, vec3(0, 1, 0), 0.05);
  const V = normalize(cameraPosition.sub(pw));
  const NoV = max(dot(N, V), 0);
  // how much water the view ray crosses before the bed
  const wz = linearDepth();
  const span = cameraFar.sub(cameraNear);
  const path = linearDepth(viewportDepthTexture(screenUV)).sub(wz).mul(span).max(0);
  const uvR = screenUV.add(N.xz.mul(0.02).mul(smoothstep(0, 0.5, path)));
  const inFront = linearDepth(viewportDepthTexture(uvR)).lessThan(wz);
  const bed = viewportSharedTexture(inFront.select(screenUV, uvR)).rgb;
  const T = exp(vec3(3.2, 0.95, 0.72).negate().mul(path));
  let col = bed.mul(T).add(lin(0.10, 0.60, 0.68).mul(ONE.sub(T)));
  // reflection: the island mirrored, bent by the waves; sky elsewhere
  refl.uvNode = refl.uvNode.add(N.xz.mul(0.025));
  const R = reflect(V.negate(), N);
  const sky = skyColor(max(R.y, 0.02));
  const F = pow(ONE.sub(NoV), 4).mul(0.5).add(0.03);
  col = mix(col, sky, F);                                             // sky: physical-ish, faint from above
  col = mix(col, refl.rgb.mul(lin(0.55, 0.85, 0.85)), refl.a.mul(0.5)); // the island mirrored: stylised, strong
  // the sun
  const L = vec3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z);
  col = col.add(pow(max(dot(N, normalize(L.add(V))), 0), 400.0).mul(2.0));
  // pale band where the water thins against a shore
  const thin = exp(path.div(-0.06)).mul(0.18);
  col = mix(col, lin(0.80, 0.94, 0.92), thin);
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
  mat.colorNode = col;
  mat.opacityNode = smoothstep(0.0, 0.03, path);
  return mat;
}

function rimMaterial() {
  const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const y = positionWorld.y;
  mat.colorNode = mix(lin(0.16, 0.52, 0.58), lin(0.30, 0.66, 0.70), smoothstep(0.0, WL, y));
  mat.opacityNode = float(0.7);
  return mat;
}

export function buildWater() {
  const g = new THREE.Group();
  const refl = reflector({ resolutionScale: 0.6, bounces: false });
  refl.target.rotateX(-Math.PI / 2);
  refl.target.position.y = WL;
  g.add(refl.target);
  const shape = new THREE.Shape(LAKE.map(([x, z]) => new THREE.Vector2(x, -z)));
  const geo = new THREE.ShapeGeometry(shape, 1);
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, WL, 0);
  const surf = new THREE.Mesh(geo, surfaceMaterial(refl));
  surf.renderOrder = 2;
  surf.name = 'water';
  g.add(surf);
  // the rim: a wall along the outline from the floor to the surface, leaning out a little like a meniscus
  const pos = [], idx = [];
  const n = LAKE.length;
  for (let i = 0; i <= n; i++) {
    const [x, z] = LAKE[i % n];
    pos.push(x, 0, z, x, WL, z);
  }
  for (let i = 0; i < n; i++) { const a = i * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  rg.setIndex(idx);
  const rim = new THREE.Mesh(rg, rimMaterial());
  rim.renderOrder = 1;
  g.add(rim);
  return g;
}
