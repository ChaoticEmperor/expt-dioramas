// Volcano Lagoon: every solid comes from models/island.glb, built by Bob from bob/island.pipe.
// This file only lights the scene and gives the water, falls, lava, smoke and clouds their motion.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const status = document.getElementById('status');
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const SKY = new THREE.Color(0x8fd3e8);
scene.background = SKY;
scene.fog = new THREE.Fog(SKY, 90, 190);

const camera = new THREE.PerspectiveCamera(36, innerWidth / innerHeight, 0.5, 400);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;
controls.minDistance = 12;
controls.maxDistance = 120;

// Bob is Z-up; the GLB is Y-up: bob (x, y, z) -> three (x, z, -y).
const VIEWS = {
  ref: { pos: [0, 33, 44], look: [0.5, 4.5, 1.5] },
  top: { pos: [0, 78, 6], look: [0, 0, 2] },
  low: { pos: [-30, 9, 34], look: [0, 5, 0] },
};
function setView(name) {
  const v = VIEWS[name];
  camera.position.set(...v.pos);
  controls.target.set(...v.look);
  controls.update();
}
window.__view = setView;
window.__orbit = (az, el, dist, look = [0, 4, 1]) => {
  const a = THREE.MathUtils.degToRad(az), e = THREE.MathUtils.degToRad(el);
  camera.position.set(look[0] + dist * Math.sin(a) * Math.cos(e), look[1] + dist * Math.sin(e), look[2] + dist * Math.cos(a) * Math.cos(e));
  controls.target.set(...look);
  controls.update();
};
setView('ref');
document.querySelectorAll('#ui button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

// ---------- light ----------
scene.add(new THREE.HemisphereLight(0xbfe6ff, 0x7a5a3a, 0.85));
const sun = new THREE.DirectionalLight(0xfff0d0, 2.3);
sun.position.set(-28, 42, 30);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const sc = sun.shadow.camera;
sc.left = -30; sc.right = 30; sc.top = 30; sc.bottom = -30; sc.near = 1; sc.far = 120;
sun.shadow.bias = -0.0006;
sun.shadow.normalBias = 0.04;
sun.shadow.radius = 2.5;
scene.add(sun);
window.__sun = sun;
const lavaGlow = new THREE.PointLight(0xff6a1a, 60, 26, 1.6);
lavaGlow.position.set(-3.6, 15.4, -8.6);
scene.add(lavaGlow);

// ---------- shaders ----------
const uTime = { value: 0 };
const NOISE = /* glsl */`
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
  }
  float fbm(vec2 p) { return 0.6 * vnoise(p) + 0.3 * vnoise(p * 2.1 + 7.3) + 0.1 * vnoise(p * 4.3 + 1.7); }
  // thin bright cell edges: toon ripples
  float ripples(vec2 p, float t) {
    vec2 q = p + 0.6 * vec2(fbm(p * 0.7 + t * 0.15), fbm(p * 0.7 - t * 0.12 + 4.0));
    float n = abs(fbm(q * 1.3 + vec2(t * 0.1, 0.0)) - 0.5);
    return smoothstep(0.035, 0.0, n);
  }`;
const VERT = /* glsl */`
  varying vec3 vW; varying vec3 vN;
  #include <common>
  #include <fog_pars_vertex>
  void main() {
    vec4 w = modelMatrix * vec4(position, 1.0);
    vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
    vec4 mvPosition = viewMatrix * w;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }`;
function shader(frag, opts = {}) {
  return new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, {}]),
    vertexShader: VERT,
    // colours in the shaders are written as sRGB; convert to linear before tone mapping
    fragmentShader: `uniform float uTime; varying vec3 vW; varying vec3 vN;\n#include <common>\n#include <fog_pars_fragment>\n${NOISE}\n${frag.replace('gl_FragColor = vec4(c', 'c = pow(c, vec3(2.2)); gl_FragColor = vec4(c')}`,
    fog: true, ...opts,
  });
}
function withTime(m) { m.uniforms.uTime = uTime; return m; }

// open sea: deep to shallow by distance from the shoal (an ellipse in plan), foam line at the shore
const seaMat = withTime(shader(/* glsl */`
  void main() {
    vec2 p = vW.xz;
    vec2 e = (p - vec2(1.0, 3.0)) / vec2(20.5, 14.5);
    float d = length(e) + 0.05 * (fbm(p * 0.25) - 0.5);
    vec3 deep = vec3(0.04, 0.42, 0.58), mid = vec3(0.06, 0.56, 0.66), shallow = vec3(0.30, 0.78, 0.74);
    vec3 c = mix(shallow, mid, smoothstep(0.98, 1.35, d));
    c = mix(c, deep, smoothstep(1.3, 3.2, d));
    c += 0.10 * ripples(p * 0.35, uTime) * (1.0 - smoothstep(2.0, 6.0, d));
    float wave = sin((d - 1.0) * 60.0 - uTime * 1.2) * 0.5 + 0.5;
    float foam = smoothstep(1.07, 1.0, d) * smoothstep(0.55, 0.9, wave + 0.5 * fbm(p * 0.8 + uTime * 0.1));
    foam = max(foam, smoothstep(1.02, 1.0, d) * 0.9);
    c = mix(c, vec3(1.0), clamp(foam, 0.0, 1.0) * 0.85);
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }`));
const sea = new THREE.Mesh(new THREE.CircleGeometry(260, 96).rotateX(-Math.PI / 2), seaMat);
sea.position.y = 0.02;
scene.add(sea);

// lagoon and the streams on the cliff top: clear turquoise, toon ripples, rings around the idol
const lagoonMat = withTime(shader(/* glsl */`
  void main() {
    vec2 p = vW.xz;
    vec3 c = mix(vec3(0.02, 0.42, 0.56), vec3(0.06, 0.62, 0.68), fbm(p * 0.3 + uTime * 0.05));
    c += 0.12 * ripples(p * 0.8, uTime * 1.3);
    float r = length(p - vec2(0.6, 5.2));
    c += 0.10 * smoothstep(0.6, 1.0, sin(r * 4.0 - uTime * 2.0)) * smoothstep(5.0, 1.4, r);
    c = mix(c, vec3(0.03, 0.42, 0.56), 0.35 * smoothstep(0.2, 0.9, vnoise(p * 0.22 + 3.0)));
    gl_FragColor = vec4(c, 0.93);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }`, { transparent: true }));

// falls: white streaks sliding down, foamier toward the foot
const fallMat = withTime(shader(/* glsl */`
  void main() {
    float along = vW.x + vW.z * 0.3;
    float s = vnoise(vec2(along * 5.0, vW.y * 0.9 + uTime * 3.2));
    s = 0.6 * s + 0.4 * vnoise(vec2(along * 11.0, vW.y * 1.6 + uTime * 4.6));
    vec3 c = mix(vec3(0.34, 0.80, 0.86), vec3(1.0), smoothstep(0.42, 0.72, s));
    c = mix(c, vec3(1.0), 0.25 * smoothstep(0.5, 1.0, vN.y));
    gl_FragColor = vec4(c, 0.94);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }`, { transparent: true }));

// lava: bright veins crawling downhill
const lavaMat = withTime(shader(/* glsl */`
  void main() {
    float n = fbm(vec2(vW.x * 1.4 + vW.z * 1.4, vW.y * 1.1 + uTime * 0.7));
    vec3 c = mix(vec3(0.90, 0.10, 0.01), vec3(1.0, 0.62, 0.10), smoothstep(0.35, 0.8, n));
    c *= 1.0 + 0.25 * sin(uTime * 1.7 + vW.y);
    gl_FragColor = vec4(c * 1.6, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }`));

// foam at the foot of each fall (bob x, y -> three x, -y)
const foamMat = withTime(shader(/* glsl */`
  void main() {
    vec2 q = vW.xz;
    float a = smoothstep(0.35, 0.75, fbm(q * 2.2 + vec2(0.0, uTime * 0.9)));
    gl_FragColor = vec4(vec3(1.0), a * 0.9);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }`, { transparent: true, depthWrite: false }));
for (const [x, y, z, r] of [[-1.7, -2.1, 1.34, 1.5], [3.9, -2.6, 1.34, 1.3], [-5.2, -12.2, 0.06, 1.9]]) {
  const f = new THREE.Mesh(new THREE.CircleGeometry(r, 20).rotateX(-Math.PI / 2), foamMat);
  f.position.set(x, z, -y);
  scene.add(f);
}

// ---------- the island ----------
const WATER = new Set(['lagoon_water', 'streams']);
const NO_SHADOW = new Set(['clouds', 'smoke', 'far_rock', 'far_grass', 'far_sand', 'lava', 'lava_pool', 'falls', 'lagoon_water', 'streams', 'cave_dark', 'tower_dark']);
const drift = [];
new GLTFLoader().load('./models/island.glb', (gltf) => {
  const root = gltf.scene;
  const drop = [];
  root.traverse((o) => {
    if (o.isLight || o.isCamera) drop.push(o);
    if (!o.isMesh) return;
    const name = o.name || o.parent?.name;
    o.castShadow = !NO_SHADOW.has(name);
    o.receiveShadow = !NO_SHADOW.has(name) || name.startsWith('far_');
    if (o.material.transmission) { o.material.transmission = 0; }
    if (WATER.has(name)) o.material = lagoonMat;
    else if (name === 'falls') o.material = fallMat;
    else if (name === 'lava' || name === 'lava_pool') o.material = lavaMat;
    else if (name === 'cave_dark' || name === 'tower_dark') o.material = new THREE.MeshBasicMaterial({ color: 0x0b0706 });
    else if (name === 'clouds' || name === 'smoke') {
      o.material = new THREE.MeshLambertMaterial({ color: name === 'smoke' ? 0xf1dcd2 : 0xffffff, emissive: name === 'smoke' ? 0x4a2a22 : 0x556677, flatShading: false });
      o.geometry.computeVertexNormals();
      drift.push(o);
    } else if (name === 'idol' || name === 'idols') {
      o.material.envMapIntensity = 1;
      o.material.emissive = new THREE.Color(0x5a3a00);
    }
  });
  drop.forEach((o) => o.removeFromParent());
  scene.add(root);
  status.remove();
  window.__ready = true;
}, undefined, (e) => { status.textContent = 'could not load models/island.glb'; console.error(e); });

// ---------- loop ----------
const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const t = clock.getElapsedTime();
  uTime.value = t;
  for (const o of drift) {
    if (o.name === 'smoke') { o.position.y = 0.25 * Math.sin(t * 0.5); o.scale.setScalar(1 + 0.012 * Math.sin(t * 0.8)); }
    else o.position.x = 1.2 * Math.sin(t * 0.07);
  }
  lavaGlow.intensity = 60 + 14 * Math.sin(t * 2.3);
  controls.update();
  renderer.render(scene, camera);
});
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
window.__renderer = renderer;
