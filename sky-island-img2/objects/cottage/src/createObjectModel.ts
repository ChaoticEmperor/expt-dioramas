import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type ProceduralModelOptions = {
  wireframe?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
  textureSize?: number;
  textureAnisotropy?: number;
  qualityPriority?: 'reference-fidelity' | 'balanced';
};

export type ProceduralModelRuntime = {
  nodes: Record<string, THREE.Object3D>;
  meshes: Record<string, THREE.Mesh>;
  sockets: Record<string, THREE.Object3D>;
  colliders: Record<string, unknown>;
  destructionGroups: Record<string, THREE.Object3D[]>;
};

type SculptMaterialSpec = Record<string, any>;

// bevelEnabled defaults to true on THREE.ExtrudeGeometry and rounds every
// corner — sharp/pointed profiles (blades, fork tines, spikes) need
// bevelEnabled: false plus lineTo()-only path segments near the tip, since a
// curve command cannot produce a true converging point.
function buildExtrudeShape(points: [number, number][], holes?: [number, number][][]): THREE.Shape {
  const shape = new THREE.Shape();
  if (points.length > 0) {
    shape.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) {
      shape.lineTo(points[i][0], points[i][1]);
    }
  }
  // Cutouts (e.g. an oval wire-cutter hole) as THREE.Path added to shape.holes —
  // dep-free boolean subtraction via the tessellator, no CSG library needed.
  for (const loop of holes ?? []) {
    if (loop.length < 3) continue;
    const path = new THREE.Path();
    path.moveTo(loop[0][0], loop[0][1]);
    for (let i = 1; i < loop.length; i += 1) path.lineTo(loop[i][0], loop[i][1]);
    path.closePath();
    shape.holes.push(path);
  }
  return shape;
}

// Build an N-gon oval loop (for hole authoring from a compact {cx,cy,rx,ry} descriptor).
function ovalLoop(cx: number, cy: number, rx: number, ry: number, seg = 24): [number, number][] {
  const loop: [number, number][] = [];
  for (let i = 0; i < seg; i += 1) {
    const a = (i / seg) * Math.PI * 2;
    loop.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return loop;
}

function buildExtrudeGeometry(profile: { points: [number, number][]; depth: number; holes?: [number, number][][]; ovalHoles?: { cx: number; cy: number; rx: number; ry: number }[] }): THREE.ExtrudeGeometry {
  const holes = [...(profile.holes ?? []), ...((profile.ovalHoles ?? []).map((o) => ovalLoop(o.cx, o.cy, o.rx, o.ry)))];
  const shape = buildExtrudeShape(profile.points, holes);
  return new THREE.ExtrudeGeometry(shape, {
    depth: profile.depth,
    bevelEnabled: false,
    steps: 1,
  });
}

function buildLatheGeometry(profile: { points: [number, number][]; segments?: number }): THREE.LatheGeometry {
  const points = profile.points.map(([x, y]) => new THREE.Vector2(Math.max(0.0001, x), y));
  return new THREE.LatheGeometry(points, profile.segments ?? 24);
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function readLayerNumber(value: unknown, keys: string[], fallback: number): number {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      if (typeof record[key] === 'number') return record[key] as number;
    }
  }
  return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = /^#[0-9a-f]{3}$/i.test(hex)
    ? '#' + hex.slice(1).split('').map((part) => part + part).join('')
    : hex;
  const value = /^#[0-9a-f]{6}$/i.test(normalized) ? Number.parseInt(normalized.slice(1), 16) : 0x8a7a5f;
  return [clampAlbedoChannel((value >> 16) & 255), clampAlbedoChannel((value >> 8) & 255), clampAlbedoChannel(value & 255)];
}

function materialPalette(spec: SculptMaterialSpec): string[] {
  const palette = spec.colorVariation?.palette;
  if (Array.isArray(palette) && palette.length > 0) return palette.filter((value) => typeof value === 'string');
  const secondary = spec.albedo?.secondary;
  const colors = [spec.baseColor ?? spec.color ?? spec.albedo?.dominant, ...(Array.isArray(secondary) ? secondary : [])];
  return colors.filter((value): value is string => typeof value === 'string' && value.startsWith('#'));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function clampAlbedoChannel(value: number): number {
  return Math.max(30, Math.min(240, Math.round(value)));
}

function clampPbrF0(value: number): number {
  return Math.max(0.02, Math.min(1, value));
}

function clampPbrIor(value: number): number {
  return Math.max(1, Math.min(2.5, value));
}

function clampPbrMetalness(value: number): number {
  return value >= 0.5 ? 1 : 0;
}

function clampedAlbedoColor(spec: SculptMaterialSpec): THREE.Color {
  const source = typeof spec.baseColor === 'string' ? spec.baseColor : '#8A7A5F';
  // setStyle with an explicit SRGBColorSpace, NOT the numeric constructor.
  //
  // `new THREE.Color(r, g, b)` treats its arguments as LINEAR working-space components,
  // while an authored `baseColor` hex is sRGB. Feeding one to the other skipped the
  // transfer function and lifted every dark albedo: #2e2a28, authored as a near-black
  // vinyl, rendered at roughly sRGB 0.46 — a mid grey. The error is largest exactly where
  // it matters most, because the transfer curve is steepest near black.
  return new THREE.Color().setStyle(source, THREE.SRGBColorSpace);
}

function smoothCurve(value: number): number {
  return value * value * (3 - 2 * value);
}

function periodicHash(x: number, y: number, seed: number, periodX: number, periodY: number): number {
  const wrappedX = ((x % periodX) + periodX) % periodX;
  const wrappedY = ((y % periodY) + periodY) % periodY;
  let value = Math.imul(wrappedX + seed * 17, 374761393) ^ Math.imul(wrappedY + seed * 31, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

function periodicValueNoise(u: number, v: number, seed: number, periodX: number, periodY: number): number {
  const x = u * periodX;
  const y = v * periodY;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = smoothCurve(x - x0);
  const ty = smoothCurve(y - y0);
  const a = periodicHash(x0, y0, seed, periodX, periodY);
  const b = periodicHash(x0 + 1, y0, seed, periodX, periodY);
  const c = periodicHash(x0, y0 + 1, seed, periodX, periodY);
  const d = periodicHash(x0 + 1, y0 + 1, seed, periodX, periodY);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), ty);
}

type SurfaceBand = {
  frequency: number;
  amplitude: number;
  stretchX: number;
  stretchY: number;
  ridge: boolean;
};

function surfaceBands(spec: SculptMaterialSpec): SurfaceBand[] {
  const source = Array.isArray(spec.surfaceFrequencyBands) ? spec.surfaceFrequencyBands : [];
  const parsed = source.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return [];
    const band = item as Record<string, unknown>;
    const frequency = typeof band.frequency === 'number' ? band.frequency : 0;
    const amplitude = typeof band.amplitude === 'number' ? band.amplitude : 0;
    if (frequency <= 0 || amplitude <= 0) return [];
    const stretch = Array.isArray(band.stretch) ? band.stretch : [1, 1];
    const description = `${String(band.pattern ?? '')} ${String(band.role ?? '')}`.toLowerCase();
    return [{
      frequency,
      amplitude,
      stretchX: typeof stretch[0] === 'number' ? Math.max(0.1, stretch[0]) : 1,
      stretchY: typeof stretch[1] === 'number' ? Math.max(0.1, stretch[1]) : 1,
      ridge: /(ridge|groove|grain|fiber|striated|crack)/.test(description),
    }];
  });
  return parsed.length > 0 ? parsed : [
    { frequency: 2, amplitude: 0.42, stretchX: 1, stretchY: 1, ridge: false },
    { frequency: 12, amplitude: 0.22, stretchX: 1, stretchY: 1, ridge: false },
    { frequency: 56, amplitude: 0.08, stretchX: 1, stretchY: 1, ridge: false },
  ];
}

function sampleSurface(u: number, v: number, bands: SurfaceBand[], seed: number): number {
  let value = 0;
  let weight = 0;
  for (let index = 0; index < bands.length; index += 1) {
    const band = bands[index];
    const periodX = Math.max(1, Math.round(band.frequency * band.stretchX));
    const periodY = Math.max(1, Math.round(band.frequency * band.stretchY));
    let sample = periodicValueNoise(u, v, seed + index * 1013, periodX, periodY);
    if (band.ridge) sample = 1 - Math.abs(sample * 2 - 1);
    value += sample * band.amplitude;
    weight += band.amplitude;
  }
  return weight > 0 ? clamp01(value / weight) : 0.5;
}

function mixPalette(colors: [number, number, number][], value: number): [number, number, number] {
  if (colors.length === 1) return colors[0];
  const scaled = clamp01(value) * (colors.length - 1);
  const index = Math.min(colors.length - 2, Math.floor(scaled));
  const mix = scaled - index;
  const a = colors[index];
  const b = colors[index + 1];
  return [
    Math.round(THREE.MathUtils.lerp(a[0], b[0], mix)),
    Math.round(THREE.MathUtils.lerp(a[1], b[1], mix)),
    Math.round(THREE.MathUtils.lerp(a[2], b[2], mix)),
  ];
}

type ColorGradientStop = { offset: number; color: string };
type ColorGradientSpec = {
  type: 'linear' | 'radial';
  axis: [number, number];
  stops: ColorGradientStop[];
};

function parseRgba(value: string): [number, number, number] {
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(value);
  if (!match) return [138, 122, 95];
  return [clampAlbedoChannel(Number(match[1])), clampAlbedoChannel(Number(match[2])), clampAlbedoChannel(Number(match[3]))];
}

// Analytical per-pixel gradient sample. The extraction schema's colorGradient carries
// exact rgba(...) stop colors (see extract_part_color_recipe.py), so this samples the
// same trend directly in JS math rather than round-tripping through a Canvas 2D
// createLinearGradient/createRadialGradient object — same visual result, and it composes
// directly with the existing noise/height-correlated colorVariation blend below.
function sampleColorGradient(gradient: ColorGradientSpec, u: number, v: number): [number, number, number] {
  const stops = gradient.stops.length >= 2 ? gradient.stops : [{ offset: 0, color: 'rgba(138,122,95,1)' }, { offset: 1, color: 'rgba(138,122,95,1)' }];
  let t: number;
  if (gradient.type === 'radial') {
    const [cx, cy] = gradient.axis;
    const dx = u - cx;
    const dy = v - cy;
    const maxRadius = Math.max(0.001, Math.hypot(Math.max(cx, 1 - cx), Math.max(cy, 1 - cy)));
    t = clamp01(Math.hypot(dx, dy) / maxRadius);
  } else {
    const [ax, ay] = gradient.axis;
    const projection = (u - 0.5) * ax + (v - 0.5) * ay;
    const maxProjection = 0.5 * (Math.abs(ax) + Math.abs(ay)) || 0.5;
    t = clamp01(projection / maxProjection + 0.5);
  }
  const scaled = t * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.max(0, Math.floor(scaled)));
  const mix = scaled - index;
  const a = parseRgba(stops[index].color);
  const b = parseRgba(stops[index + 1].color);
  return [
    THREE.MathUtils.lerp(a[0], b[0], mix),
    THREE.MathUtils.lerp(a[1], b[1], mix),
    THREE.MathUtils.lerp(a[2], b[2], mix),
  ];
}

function writePixel(data: Uint8ClampedArray, offset: number, red: number, green: number, blue: number): void {
  data[offset] = Math.max(0, Math.min(255, Math.round(red)));
  data[offset + 1] = Math.max(0, Math.min(255, Math.round(green)));
  data[offset + 2] = Math.max(0, Math.min(255, Math.round(blue)));
  data[offset + 3] = 255;
}

function makeCanvas(size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

function createMapTexture(
  canvas: HTMLCanvasElement,
  colorSpace: THREE.ColorSpace,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  const projection = spec.textureProjection && typeof spec.textureProjection === 'object' ? spec.textureProjection : {};
  const repeat = Array.isArray(projection.repeat) ? projection.repeat : [2, 2];
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(
    typeof repeat[0] === 'number' ? repeat[0] : 2,
    typeof repeat[1] === 'number' ? repeat[1] : 2,
  );
  texture.anisotropy = Math.max(1, Math.round(options.textureAnisotropy ?? projection.anisotropy ?? 8));
  texture.needsUpdate = true;
  return texture;
}

type ProceduralTextureSet = {
  albedo: THREE.Texture;
  roughness: THREE.Texture;
  height: THREE.Texture;
  normal: THREE.Texture;
  ao: THREE.Texture;
  source: 'reference-pixel-extraction' | 'procedural';
};

function referenceMapUrl(spec: SculptMaterialSpec, channel: string): string | null {
  const reference = spec.referencePbr;
  if (!reference || typeof reference !== 'object') return null;
  if (reference.usable === false) return null;
  const confidence = typeof reference.confidence === 'number'
    ? reference.confidence
    : (typeof reference.estimatedFidelity === 'number' ? reference.estimatedFidelity : 0);
  const threshold = typeof reference.targetThreshold === 'number' ? reference.targetThreshold : 0.7;
  if (confidence < threshold) return null;
  const maps = reference.maps;
  if (!maps || typeof maps !== 'object') return null;
  const map = (maps as Record<string, unknown>)[channel];
  if (!map || typeof map !== 'object') return null;
  const record = map as Record<string, unknown>;
  const url = typeof record.url === 'string' && record.url.trim() ? record.url : record.path;
  return typeof url === 'string' && url.trim() ? url : null;
}

function createLoadedMapTexture(
  url: string,
  colorSpace: THREE.ColorSpace,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): THREE.Texture {
  const texture = new THREE.TextureLoader().load(url);
  const projection = spec.textureProjection && typeof spec.textureProjection === 'object' ? spec.textureProjection : {};
  const repeat = Array.isArray(projection.repeat) ? projection.repeat : [1, 1];
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(
    typeof repeat[0] === 'number' ? repeat[0] : 1,
    typeof repeat[1] === 'number' ? repeat[1] : 1,
  );
  texture.anisotropy = Math.max(1, Math.round(options.textureAnisotropy ?? projection.anisotropy ?? 8));
  texture.needsUpdate = true;
  return texture;
}

function makeReferenceTextureSet(spec: SculptMaterialSpec, options: ProceduralModelOptions): ProceduralTextureSet | null {
  const albedo = referenceMapUrl(spec, 'albedo');
  const roughness = referenceMapUrl(spec, 'roughness');
  const height = referenceMapUrl(spec, 'height');
  const normal = referenceMapUrl(spec, 'normal');
  const ao = referenceMapUrl(spec, 'ao');
  if (!albedo || !roughness || !height || !normal || !ao) return null;
  return {
    albedo: createLoadedMapTexture(albedo, THREE.SRGBColorSpace, spec, options),
    roughness: createLoadedMapTexture(roughness, THREE.NoColorSpace, spec, options),
    height: createLoadedMapTexture(height, THREE.NoColorSpace, spec, options),
    normal: createLoadedMapTexture(normal, THREE.NoColorSpace, spec, options),
    ao: createLoadedMapTexture(ao, THREE.NoColorSpace, spec, options),
    source: 'reference-pixel-extraction',
  };
}

function makeProceduralTextureSet(
  id: string,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): ProceduralTextureSet | null {
  if (typeof document === 'undefined') return null;
  const qualityFirst = (options.qualityPriority ?? 'reference-fidelity') === 'reference-fidelity';
  const requested = options.textureSize ?? spec.textureResolution;
  const requestedSize = typeof requested === 'number' && Number.isFinite(requested)
    ? requested
    : (qualityFirst ? 1024 : 512);
  const size = Math.max(256, Math.min(2048, 2 ** Math.round(Math.log2(requestedSize))));
  const canvases = {
    albedo: makeCanvas(size),
    roughness: makeCanvas(size),
    height: makeCanvas(size),
    normal: makeCanvas(size),
    ao: makeCanvas(size),
  };
  const contexts = {
    albedo: canvases.albedo.getContext('2d'),
    roughness: canvases.roughness.getContext('2d'),
    height: canvases.height.getContext('2d'),
    normal: canvases.normal.getContext('2d'),
    ao: canvases.ao.getContext('2d'),
  };
  if (!contexts.albedo || !contexts.roughness || !contexts.height || !contexts.normal || !contexts.ao) return null;
  const images = {
    albedo: contexts.albedo.createImageData(size, size),
    roughness: contexts.roughness.createImageData(size, size),
    height: contexts.height.createImageData(size, size),
    normal: contexts.normal.createImageData(size, size),
    ao: contexts.ao.createImageData(size, size),
  };
  const seed = hashString(id);
  const bands = surfaceBands(spec);
  const heightField = new Float32Array(size * size);
  const roughnessField = new Float32Array(size * size);
  const palette = materialPalette(spec);
  const fallback = typeof spec.baseColor === 'string' ? spec.baseColor : '#8A7A5F';
  const colors = (palette.length >= 2 ? palette : [fallback, '#6E614B', '#A08F70']).map(hexToRgb);
  const baseRoughness = clamp01(readLayerNumber(spec.roughness, ['base'], 0.76));
  const roughnessVariation = clamp01(readLayerNumber(spec.roughness, ['variation'], 0.18));
  const colorAmplitude = clamp01(readLayerNumber(spec.colorVariation, ['amplitude', 'variation'], 0.18));
  const heightCorrelation = clamp01(readLayerNumber(spec.colorVariation, ['heightCorrelation'], 0.3));
  const colorGradient: ColorGradientSpec | undefined = spec.colorGradient;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const index = y * size + x;
      const height = sampleSurface(u, v, bands, seed + 101);
      const roughNoise = sampleSurface(u, v, bands, seed + 7001);
      const colorNoise = sampleSurface(u, v, bands, seed + 15013);
      heightField[index] = height;
      roughnessField[index] = clamp01(baseRoughness + (roughNoise - 0.5) * roughnessVariation * 2);
      let color: [number, number, number];
      if (colorGradient) {
        // Evidence-derived spatial gradient (Plan 1.3 Workstream C) takes priority
        // over the noise-based palette blend below — it is a measured trend, not a guess.
        color = sampleColorGradient(colorGradient, u, v);
      } else {
        const paletteValue = clamp01(
          0.5 + (colorNoise - 0.5) * colorAmplitude * 2 + (height - 0.5) * heightCorrelation
        );
        color = mixPalette(colors, paletteValue);
      }
      writePixel(images.albedo.data, index * 4, color[0], color[1], color[2]);
    }
  }
  const normalStrength = Math.max(0.05, readLayerNumber(spec.normal, ['strength', 'amplitude'], 0.35));
  const aoStrength = clamp01(readLayerNumber(spec.ambientOcclusion, ['cavityStrength', 'strength'], 0.35));
  for (let y = 0; y < size; y += 1) {
    const up = ((y - 1 + size) % size) * size;
    const down = ((y + 1) % size) * size;
    for (let x = 0; x < size; x += 1) {
      const left = (x - 1 + size) % size;
      const right = (x + 1) % size;
      const index = y * size + x;
      const center = heightField[index];
      const dx = (heightField[y * size + right] - heightField[y * size + left]) * normalStrength * 6;
      const dy = (heightField[down + x] - heightField[up + x]) * normalStrength * 6;
      const inverseLength = 1 / Math.sqrt(dx * dx + dy * dy + 1);
      const normalX = -dx * inverseLength;
      const normalY = -dy * inverseLength;
      const normalZ = inverseLength;
      const neighborAverage = (
        heightField[y * size + left] + heightField[y * size + right]
        + heightField[up + x] + heightField[down + x]
      ) * 0.25;
      const cavity = Math.max(0, neighborAverage - center);
      const ao = clamp01(1 - aoStrength * (cavity * 12 + (1 - center) * 0.16));
      const offset = index * 4;
      const heightByte = center * 255;
      const roughnessByte = roughnessField[index] * 255;
      writePixel(images.height.data, offset, heightByte, heightByte, heightByte);
      writePixel(images.roughness.data, offset, roughnessByte, roughnessByte, roughnessByte);
      writePixel(
        images.normal.data, offset,
        (normalX * 0.5 + 0.5) * 255,
        (normalY * 0.5 + 0.5) * 255,
        (normalZ * 0.5 + 0.5) * 255,
      );
      writePixel(images.ao.data, offset, ao * 255, ao * 255, ao * 255);
    }
  }
  contexts.albedo.putImageData(images.albedo, 0, 0);
  contexts.roughness.putImageData(images.roughness, 0, 0);
  contexts.height.putImageData(images.height, 0, 0);
  contexts.normal.putImageData(images.normal, 0, 0);
  contexts.ao.putImageData(images.ao, 0, 0);
  return {
    albedo: createMapTexture(canvases.albedo, THREE.SRGBColorSpace, spec, options),
    roughness: createMapTexture(canvases.roughness, THREE.NoColorSpace, spec, options),
    height: createMapTexture(canvases.height, THREE.NoColorSpace, spec, options),
    normal: createMapTexture(canvases.normal, THREE.NoColorSpace, spec, options),
    ao: createMapTexture(canvases.ao, THREE.NoColorSpace, spec, options),
    source: 'procedural',
  };
}

function createSculptMaterial(id: string, spec: SculptMaterialSpec, options: ProceduralModelOptions, denseComponent = false): THREE.MeshPhysicalMaterial {
  // A material that declares -- with evidence -- that its subject carries no texture
  // detail gets NO texture set. Synthesising one anyway is not a harmless default: the
  // branch below then forces color to white and roughness to 1 and reads both from the
  // generated maps, so the authored albedo and the reference-derived roughness are both
  // discarded, and the model gains mottling the reference does not have. Measured on the
  // tuxedo cat, whose black fur rendered as speckled grey-and-white from a palette that
  // only ever described two flat regions.
  const textureless = (spec.textureless as { declared?: boolean } | undefined)?.declared === true;
  const textures = textureless
    ? null
    : makeReferenceTextureSet(spec, options) ?? makeProceduralTextureSet(id, spec, options);
  const material = new THREE.MeshPhysicalMaterial({
    color: textures ? 0xffffff : clampedAlbedoColor(spec),
    roughness: textures ? 1 : clamp01(readLayerNumber(spec.roughness, ['base'], 0.76)),
    metalness: clampPbrMetalness(readLayerNumber(spec.metalness, ['base'], 0.0)),
    clearcoat: clamp01(readLayerNumber(spec.clearcoat, ['base', 'amount'], 0)),
    clearcoatRoughness: clamp01(readLayerNumber(spec.clearcoatRoughness, ['base'], 0.25)),
    transmission: clamp01(readLayerNumber(spec.transmission, ['base', 'amount'], 0)),
    ior: clampPbrIor(readLayerNumber(spec.ior, ['base', 'value'], 1.5)),
    thickness: Math.max(0, readLayerNumber(spec.thickness, ['base', 'amount'], 0)),
    attenuationDistance: Math.max(0.001, readLayerNumber(spec.attenuationDistance, ['base', 'value'], Infinity)),
    attenuationColor: new THREE.Color(typeof spec.attenuationColor === 'string' ? spec.attenuationColor : '#ffffff'),
    sheen: clamp01(readLayerNumber(spec.sheen, ['base', 'amount'], 0)),
    sheenColor: new THREE.Color(typeof spec.sheenColor === 'string' ? spec.sheenColor : '#ffffff'),
    sheenRoughness: clamp01(readLayerNumber(spec.sheenRoughness, ['base'], 1.0)),
    iridescence: clamp01(readLayerNumber(spec.iridescence, ['base', 'amount'], 0)),
    iridescenceIOR: clampPbrIor(readLayerNumber(spec.iridescenceIOR, ['base', 'value'], 1.3)),
    anisotropy: clamp01(readLayerNumber(spec.anisotropy, ['base', 'amount'], 0)),
    anisotropyRotation: readLayerNumber(spec.anisotropy, ['rotation'], 0),
    specularIntensity: clampPbrF0(readLayerNumber(spec.specularF0 ?? spec.f0 ?? spec.specularIntensity, ['base', 'value'], 1.0)),
    specularColor: new THREE.Color(typeof spec.specularColor === 'string' ? spec.specularColor : '#ffffff'),
    emissive: new THREE.Color(typeof spec.emissive === 'string' ? spec.emissive : '#000000'),
    emissiveIntensity: Math.max(0, readLayerNumber(spec.emissiveIntensity, ['base'], 1.0)),
    opacity: clamp01(readLayerNumber(spec.opacity, ['base'], 1)),
    transparent: readLayerNumber(spec.transmission, ['base', 'amount'], 0) > 0 || readLayerNumber(spec.opacity, ['base'], 1) < 1,
    alphaTest: Math.max(0, readLayerNumber(spec.alpha, ['cutoff', 'alphaTest'], 0)),
    wireframe: options.wireframe ?? false,
    side: spec.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
    flatShading: spec.flatShading === true,
  });
  if (textures) {
    material.map = textures.albedo;
    material.roughnessMap = textures.roughness;
    material.normalMap = textures.normal;
    material.normalScale.setScalar(Math.max(0.05, readLayerNumber(spec.normal, ['strength', 'amplitude'], 0.35)));
    material.aoMap = textures.ao;
    material.aoMap.channel = 0;
    material.aoMapIntensity = readLayerNumber(spec.ambientOcclusion, ['cavityStrength', 'strength'], 0.35);
    const denseMesh = denseComponent || spec.denseMesh === true || spec.geometryDensity === 'dense' || spec.topologyClass === 'dense';
    const bumpScale = Math.max(0, readLayerNumber(spec.bump, ['amplitude', 'strength'], 0));
    const effectiveBumpScale = denseMesh ? Math.max(0.05, bumpScale) : bumpScale;
    if (effectiveBumpScale > 0) {
      material.bumpMap = textures.height;
      material.bumpScale = effectiveBumpScale;
    }
    const displacementScale = Math.max(0, readLayerNumber(spec.displacement, ['amplitude', 'strength'], 0));
    const effectiveDisplacementScale = denseMesh ? Math.max(0.005, displacementScale) : displacementScale;
    if (effectiveDisplacementScale > 0) {
      material.displacementMap = textures.height;
      material.displacementScale = effectiveDisplacementScale;
      material.displacementBias = -effectiveDisplacementScale * 0.5;
    }
  }
  material.envMapIntensity = readLayerNumber(spec, ['envMapIntensity'], 0.8);
  material.userData.sculptMaterial = spec;
  material.userData.proceduralMapsIndependent = true;
  material.userData.pbrConstraints = { albedoRange: [30, 240], binaryMetalness: true, f0Range: [0.02, 1], iorRange: [1, 2.5] };
  material.userData.pbrTextureSource = textures?.source ?? 'flat-fallback';
  material.userData.referencePbr = spec.referencePbr ?? null;
  material.userData.referenceMaterialId = spec.referenceMaterialId ?? spec.materialReference?.profileId ?? null;
  material.userData.materialEvidence = spec.materialEvidence ?? null;
  material.userData.validationViews = spec.materialReference?.validationViews ?? [];
  material.needsUpdate = true;
  return material;
}

type AttachmentEndpoint = {
  start: THREE.Vector3;
  midpoint: THREE.Vector3;
  quaternion: THREE.Quaternion;
  length: number;
  baseRadius: number;
  endRadius: number;
};

function readVector3(value: unknown, fallback: [number, number, number]): THREE.Vector3 {
  if (Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number')) {
    return new THREE.Vector3(value[0], value[1], value[2]);
  }
  return new THREE.Vector3(fallback[0], fallback[1], fallback[2]);
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function makeAttachmentEndpoint(attachment: unknown): AttachmentEndpoint | null {
  if (!attachment || typeof attachment !== 'object') return null;
  const record = attachment as Record<string, unknown>;
  const start = readVector3(record.localStart, [0, 0, 0]);
  const end = readVector3(record.localEnd, [0, 1, 0]);
  const delta = end.clone().sub(start);
  const length = delta.length();
  if (length <= 0.0001) return null;
  const direction = delta.clone().normalize();
  const quaternion = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
  const baseRadius = Math.max(0.005, readNumber(record.baseRadius, 0.06));
  const endRadius = Math.max(0.003, readNumber(record.endRadius, baseRadius * 0.55));
  return {
    start,
    midpoint: delta.multiplyScalar(0.5),
    quaternion,
    length,
    baseRadius,
    endRadius,
  };
}

// Generated from ObjectSculptSpec target: Sky Island Cottage
// Sculpt build pass: blockout
// This factory is intentionally pass-gated. Finish browser screenshot review before unlocking deeper passes.
export function createSkyIslandCottageModel(options: ProceduralModelOptions = {}): THREE.Group {
  const root = new THREE.Group();
  root.name = "Sky Island Cottage";
  root.userData.reconstructionEvidence = {"itemFamily": null, "subtype": null, "componentAdapter": null, "route": null, "exactnessTier": null, "referenceCamera": {"solved": false, "fovDegrees": 22.0, "aspect": 1.1081081081081081, "orientation": {"yaw": -36.0, "pitch": -28.0, "roll": 0.0}, "positionHint": [0, 0, 0], "note": "scene camera direction; framed on the object (crop of the scene view)"}, "approximationNotes": []};
  root.userData.materialPipeline = {"schemaVersion": 1, "status": "proceed", "registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "analysisArtifact": "sky-island-img2/objects/cottage/material-analysis.json", "targetThreshold": 0.7, "unresolvedNotObservedMaterials": [], "regions": [{"componentId": "main-roof-front", "regionId": "red", "specMaterialId": "red-roof", "profileId": "plastic.matte", "status": "proceed"}, {"componentId": "gable-infill", "regionId": "gable", "specMaterialId": "gable", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "main-body", "regionId": "boards", "specMaterialId": "wall-wood", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "leanto-body", "regionId": "dark-boards", "specMaterialId": "wall-dark", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "leanto-roof", "regionId": "shingle", "specMaterialId": "shingle", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "annex-roof", "regionId": "pale", "specMaterialId": "annex-roof", "profileId": "plastic.matte", "status": "proceed"}, {"componentId": "annex-fascia", "regionId": "fascia", "specMaterialId": "fascia", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "gable-window", "regionId": "window", "specMaterialId": "window-dark", "profileId": "plastic.matte", "status": "proceed"}], "controlledViewsRequired": ["albedo-unlit", "grazing", "neutral-studio"]};
  root.userData.materialReferenceRegistry = "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json";

  const materialMap: Record<string, THREE.Material> = {};
  materialMap["red-roof"] = createSculptMaterial(
    "red-roof",
    {"id": "red-roof", "name": "Red plank roof", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#C85F3C", "color": "#C85F3C", "albedo": {"dominant": "#C85F3C", "secondary": ["#AA4B32", "#D8704A"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#C85F3C", "#AA4B32", "#D8704A"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-00-red/red-roof_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "roof-plank-seams", "kind": "groove", "region": "vertical seams every ~0.3", "evidenceRef": "detail:red-roof-seams"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "plastic.matte", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.matte", "method": "family-subtype-finish", "confidence": 0.751, "sourceRefs": ["three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/00-red.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.751, "estimatedFidelity": 0.751, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-00-red/red-roof_albedo.png", "url": "red-roof_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-00-red/red-roof_roughness.png", "url": "red-roof_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-00-red/red-roof_height.png", "url": "red-roof_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-00-red/red-roof_normal.png", "url": "red-roof_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-00-red/red-roof_ao.png", "url": "red-roof_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 40, "sourceHeight": 45, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 40, "height": 45}, "mask": {"backgroundColor": "#AB4C34", "backgroundNoise": 27.074, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.1114, "heightP90Gradient": 0.08899, "roughnessBase": 0.73, "roughnessVariation": 0.156, "normalStrength": 0.261, "blurRadius": 10}, "palette": ["#B85537", "#A64A30", "#AF5033", "#BE5A3B", "#9C4128"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#9D442D", "#A74A30", "#B14F32", "#B85537", "#BE573A"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 105.6, "meanSaturation": 0.708, "gradientStrength": 0.088, "mottle": 0.011, "streakRatio": 1.49, "hueSpread": 0.0, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "main-roof-front", "regionId": "red", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/00-red.png", "bbox": {"x": 133, "y": 50, "width": 40, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0119}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "main-roof-front", "regionId": "red", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "matte", "aliases": [], "confidence": 0.751, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["gable"] = createSculptMaterial(
    "gable",
    {"id": "gable", "name": "Orange gable boards", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#B45F37", "color": "#B45F37", "albedo": {"dominant": "#B45F37", "secondary": ["#8F4A2B"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#B45F37", "#8F4A2B"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-01-gable/gable_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.778, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/01-gable.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.778, "estimatedFidelity": 0.778, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-01-gable/gable_albedo.png", "url": "gable_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-01-gable/gable_roughness.png", "url": "gable_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-01-gable/gable_height.png", "url": "gable_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-01-gable/gable_normal.png", "url": "gable_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-01-gable/gable_ao.png", "url": "gable_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 16, "sourceHeight": 20, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 16, "height": 20}, "mask": {"backgroundColor": "#CA5F3E", "backgroundNoise": 53.245, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.2753, "heightP90Gradient": 0.03269, "roughnessBase": 0.692, "roughnessVariation": 0.06, "normalStrength": 0.195, "blurRadius": 10}, "palette": ["#C75B3B", "#CC6040", "#D36746", "#B2492C", "#F5915B"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#C4593A", "#C95D3E", "#C75C3C", "#CD6340", "#E17B4D"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 126.2, "meanSaturation": 0.69, "gradientStrength": 0.121, "mottle": 0.007, "streakRatio": 1.3, "hueSpread": 0.001, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "gable-infill", "regionId": "gable", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/01-gable.png", "bbox": {"x": 196, "y": 112, "width": 16, "height": 20}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0021}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "gable-infill", "regionId": "gable", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.778, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["wall-wood"] = createSculptMaterial(
    "wall-wood",
    {"id": "wall-wood", "name": "Wall boards", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#966E4B", "color": "#966E4B", "albedo": {"dominant": "#966E4B", "secondary": ["#7A5A3C", "#A9805A"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#966E4B", "#7A5A3C", "#A9805A"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-02-boards/wall-wood_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.4, "note": "dark under eaves and annex deck"}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.751, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/02-boards.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.751, "estimatedFidelity": 0.751, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-02-boards/wall-wood_albedo.png", "url": "wall-wood_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-02-boards/wall-wood_roughness.png", "url": "wall-wood_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-02-boards/wall-wood_height.png", "url": "wall-wood_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-02-boards/wall-wood_normal.png", "url": "wall-wood_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-02-boards/wall-wood_ao.png", "url": "wall-wood_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 30, "sourceHeight": 45, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 30, "height": 45}, "mask": {"backgroundColor": "#4D2F29", "backgroundNoise": 11.576, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.1131, "heightP90Gradient": 0.08997, "roughnessBase": 0.737, "roughnessVariation": 0.159, "normalStrength": 0.262, "blurRadius": 10}, "palette": ["#58382E", "#4F312A", "#603E32", "#6A4736", "#452924"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#472B27", "#53332B", "#5D3D31", "#5B3B2F", "#5C3C30"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 65.1, "meanSaturation": 0.476, "gradientStrength": 0.083, "mottle": 0.006, "streakRatio": 0.41, "hueSpread": 0.003, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "main-body", "regionId": "boards", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/02-boards.png", "bbox": {"x": 187, "y": 267, "width": 30, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0089}, "observations": ["chromatic base-colour response", "directional surface frequency", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "main-body", "regionId": "boards", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.751, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["wall-dark"] = createSculptMaterial(
    "wall-dark",
    {"id": "wall-dark", "name": "Dark lean-to boards", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#5F4632", "color": "#5F4632", "albedo": {"dominant": "#5F4632", "secondary": ["#4A3627"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#5F4632", "#4A3627"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-03-dark-boards/wall-dark_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.828, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/03-dark-boards.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.828, "estimatedFidelity": 0.828, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-03-dark-boards/wall-dark_albedo.png", "url": "wall-dark_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-03-dark-boards/wall-dark_roughness.png", "url": "wall-dark_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-03-dark-boards/wall-dark_height.png", "url": "wall-dark_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-03-dark-boards/wall-dark_normal.png", "url": "wall-dark_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-03-dark-boards/wall-dark_ao.png", "url": "wall-dark_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 35, "sourceHeight": 30, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 35, "height": 30}, "mask": {"backgroundColor": "#443332", "backgroundNoise": 62.458, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.9971}, "mapStats": {"valueRange": 0.4761, "heightP90Gradient": 0.02208, "roughnessBase": 0.688, "roughnessVariation": 0.05, "normalStrength": 0.182, "blurRadius": 10}, "palette": ["#423432", "#3E2F2E", "#4A3834", "#2C1F22", "#C9986D"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#82624B", "#443330", "#403130", "#3E2F2F", "#3B2E2E"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 60.7, "meanSaturation": 0.274, "gradientStrength": 0.217, "mottle": 0.011, "streakRatio": 1.81, "hueSpread": 0.024, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "leanto-body", "regionId": "dark-boards", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/03-dark-boards.png", "bbox": {"x": 70, "y": 262, "width": 35, "height": 30}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0069}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "leanto-body", "regionId": "dark-boards", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.828, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["shingle"] = createSculptMaterial(
    "shingle",
    {"id": "shingle", "name": "Light shingles / deck", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#CDAA82", "color": "#CDAA82", "albedo": {"dominant": "#CDAA82", "secondary": ["#B8946C", "#DDBE98"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#CDAA82", "#B8946C", "#DDBE98"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-04-shingle/shingle_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "shingle-rows", "kind": "groove", "region": "horizontal rows", "evidenceRef": "detail:lean-to-shingles"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.783, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/04-shingle.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.783, "estimatedFidelity": 0.783, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-04-shingle/shingle_albedo.png", "url": "shingle_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-04-shingle/shingle_roughness.png", "url": "shingle_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-04-shingle/shingle_height.png", "url": "shingle_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-04-shingle/shingle_normal.png", "url": "shingle_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-04-shingle/shingle_ao.png", "url": "shingle_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 60, "sourceHeight": 45, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 60, "height": 45}, "mask": {"backgroundColor": "#A67954", "backgroundNoise": 52.745, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.2965, "heightP90Gradient": 0.13394, "roughnessBase": 0.734, "roughnessVariation": 0.183, "normalStrength": 0.313, "blurRadius": 10}, "palette": ["#9F7250", "#B07F58", "#8A6044", "#BF8D63", "#623B22"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#896145", "#966A4A", "#A17350", "#AA7A55", "#B7845A"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 124.6, "meanSaturation": 0.507, "gradientStrength": 0.148, "mottle": 0.044, "streakRatio": 1.67, "hueSpread": 0.001, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "leanto-roof", "regionId": "shingle", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/04-shingle.png", "bbox": {"x": 50, "y": 187, "width": 60, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0178}, "observations": ["chromatic base-colour response", "visible meso/micro variation", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "leanto-roof", "regionId": "shingle", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.783, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["annex-roof"] = createSculptMaterial(
    "annex-roof",
    {"id": "annex-roof", "name": "Pale annex roof", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#E1DED7", "color": "#E1DED7", "albedo": {"dominant": "#E1DED7", "secondary": ["#CDCDC8"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#E1DED7", "#CDCDC8"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-05-pale/annex-roof_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "plastic.matte", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.matte", "method": "family-subtype-finish", "confidence": 0.757, "sourceRefs": ["three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/05-pale.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.757, "estimatedFidelity": 0.757, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-05-pale/annex-roof_albedo.png", "url": "annex-roof_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-05-pale/annex-roof_roughness.png", "url": "annex-roof_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-05-pale/annex-roof_height.png", "url": "annex-roof_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-05-pale/annex-roof_normal.png", "url": "annex-roof_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-05-pale/annex-roof_ao.png", "url": "annex-roof_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 55, "sourceHeight": 30, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 55, "height": 30}, "mask": {"backgroundColor": "#B2A483", "backgroundNoise": 33.272, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.4537, "heightP90Gradient": 0.0113, "roughnessBase": 0.685, "roughnessVariation": 0.05, "normalStrength": 0.169, "blurRadius": 10}, "palette": ["#B4A384", "#B09D7F", "#B9A889", "#6C3528", "#A99274"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#876350", "#9A7C62", "#AF997B", "#B5A486", "#B6A688"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 149.1, "meanSaturation": 0.321, "gradientStrength": 0.236, "mottle": 0.006, "streakRatio": 1.18, "hueSpread": 0.023, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "annex-roof", "regionId": "pale", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/05-pale.png", "bbox": {"x": 240, "y": 190, "width": 55, "height": 30}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0109}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "annex-roof", "regionId": "pale", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "matte", "aliases": [], "confidence": 0.757, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["fascia"] = createSculptMaterial(
    "fascia",
    {"id": "fascia", "name": "Brown fascia / posts", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#AA643C", "color": "#AA643C", "albedo": {"dominant": "#AA643C", "secondary": ["#8C5030"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#AA643C", "#8C5030"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-06-fascia/fascia_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.829, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/06-fascia.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.829, "estimatedFidelity": 0.829, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-06-fascia/fascia_albedo.png", "url": "fascia_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-06-fascia/fascia_roughness.png", "url": "fascia_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-06-fascia/fascia_height.png", "url": "fascia_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-06-fascia/fascia_normal.png", "url": "fascia_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-06-fascia/fascia_ao.png", "url": "fascia_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 40, "sourceHeight": 10, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 40, "height": 10}, "mask": {"backgroundColor": "#BE693C", "backgroundNoise": 111.79, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.9375}, "mapStats": {"valueRange": 0.6824, "heightP90Gradient": 0.03819, "roughnessBase": 0.698, "roughnessVariation": 0.065, "normalStrength": 0.201, "blurRadius": 10}, "palette": ["#F9DAAE", "#6A3426", "#A45F40", "#EA9D5D", "#B89A7C"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#6E382A", "#955D46", "#B1886A", "#F4CB99", "#E4985B"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 152.3, "meanSaturation": 0.481, "gradientStrength": 0.606, "mottle": 0.026, "streakRatio": 3.35, "hueSpread": 0.013, "specularFraction": 0.075}}, "materialEvidence": {"componentId": "annex-fascia", "regionId": "fascia", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/06-fascia.png", "bbox": {"x": 300, "y": 236, "width": 40, "height": 10}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0026}, "observations": ["chromatic base-colour response", "directional surface frequency", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "annex-fascia", "regionId": "fascia", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.829, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["window-dark"] = createSculptMaterial(
    "window-dark",
    {"id": "window-dark", "name": "Window opening", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#2E2219", "color": "#2E2219", "albedo": {"dominant": "#2E2219", "secondary": ["#1E1610"], "samplingNotes": "sampled from the cottage crop"}, "colorVariation": {"palette": ["#2E2219", "#1E1610"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "map": "sky-island-img2/objects/cottage/material-evidence/pbr-07-window/window-dark_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "plastic.matte", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.matte", "method": "family-subtype-finish", "confidence": 0.762, "sourceRefs": ["three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/objects/cottage/material-evidence/07-window.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.762, "estimatedFidelity": 0.762, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-07-window/window-dark_albedo.png", "url": "window-dark_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-07-window/window-dark_roughness.png", "url": "window-dark_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-07-window/window-dark_height.png", "url": "window-dark_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-07-window/window-dark_normal.png", "url": "window-dark_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/objects/cottage/material-evidence/pbr-07-window/window-dark_ao.png", "url": "window-dark_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 8, "sourceHeight": 28, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 8, "height": 28}, "mask": {"backgroundColor": "#451F1A", "backgroundNoise": 10.863, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.2121, "heightP90Gradient": 0.08028, "roughnessBase": 0.7, "roughnessVariation": 0.105, "normalStrength": 0.25, "blurRadius": 10}, "palette": ["#431F1C", "#491B14", "#411107", "#783B26", "#BB765B"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#4C1D14", "#4A190E", "#401C19", "#4A1D15", "#451B15"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 45.4, "meanSaturation": 0.653, "gradientStrength": 0.165, "mottle": 0.003, "streakRatio": 0.17, "hueSpread": 0.003, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "gable-window", "regionId": "window", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/07-window.png", "bbox": {"x": 222, "y": 138, "width": 8, "height": 28}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0015}, "observations": ["chromatic base-colour response", "directional surface frequency", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "gable-window", "regionId": "window", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "matte", "aliases": [], "confidence": 0.762, "source": "vision"}, "alternatives": []}},
    options
  );

  const nodes: Record<string, THREE.Object3D> = { root };
  const meshes: Record<string, THREE.Mesh> = {};
  const sockets: Record<string, THREE.Object3D> = {};
  const colliders: Record<string, unknown> = {};
  const destructionGroups: Record<string, THREE.Object3D[]> = {};

  const endpoint_main_body_0 = makeAttachmentEndpoint(null);
  const node_main_body_0 = new THREE.Group();
  node_main_body_0.name = "Main house walls__pivot";
  node_main_body_0.scale.set(1, 1, 1);
  if (endpoint_main_body_0) {
    node_main_body_0.position.copy(endpoint_main_body_0.start);
    node_main_body_0.rotation.set(0.0, -1.9, 0.0);
  } else {
    node_main_body_0.position.set(0.0, 0.8, 0.0);
    node_main_body_0.rotation.set(0.0, -1.9, 0.0);
  }
  node_main_body_0.userData.sculptComponent = {"id": "main-body", "name": "Main house walls", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": null, "attachment": null, "dimensions": {"width": 4.5, "height": 1.6, "depth": 2.625, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0.8, 0], "rotation": [0, -1.9, 0]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "wall-wood", "materialLayers": ["wall-wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "wall-boards", "kind": "groove", "description": "horizontal boards every ~0.25", "evidenceRef": "detail:wall-boards"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:wall-boards"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "wall-wood"}, "materialRegions": [{"regionId": "boards", "materialId": "wall-wood", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/02-boards.png", "bbox": {"x": 187, "y": 267, "width": 30, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0089}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(150, 110, 75, 1.0)", "secondaryAlbedo": "rgba(79, 49, 42, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:wall-boards"}};
  node_main_body_0.userData.actionProfile = {"animationRole": "root", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_main_body_0);
  nodes["main-body"] = node_main_body_0;
  const mesh_main_body_0Geometry = endpoint_main_body_0
    ? new THREE.CylinderGeometry(endpoint_main_body_0.endRadius, endpoint_main_body_0.baseRadius, endpoint_main_body_0.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_main_body_0) {
    mesh_main_body_0Geometry.scale(4.5, 1.6, 2.625);
  }
  const mesh_main_body_0 = new THREE.Mesh(
    mesh_main_body_0Geometry,
    materialMap["wall-wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_main_body_0.name = "Main house walls";
  if (endpoint_main_body_0) {
    mesh_main_body_0.position.copy(endpoint_main_body_0.midpoint);
    mesh_main_body_0.quaternion.copy(endpoint_main_body_0.quaternion);
  }
  mesh_main_body_0.castShadow = options.castShadow ?? true;
  mesh_main_body_0.receiveShadow = options.receiveShadow ?? true;
  mesh_main_body_0.userData.sculptComponent = {"id": "main-body", "name": "Main house walls", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": null, "attachment": null, "dimensions": {"width": 4.5, "height": 1.6, "depth": 2.625, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0.8, 0], "rotation": [0, -1.9, 0]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "wall-wood", "materialLayers": ["wall-wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "wall-boards", "kind": "groove", "description": "horizontal boards every ~0.25", "evidenceRef": "detail:wall-boards"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:wall-boards"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "wall-wood"}, "materialRegions": [{"regionId": "boards", "materialId": "wall-wood", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/02-boards.png", "bbox": {"x": 187, "y": 267, "width": 30, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0089}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(150, 110, 75, 1.0)", "secondaryAlbedo": "rgba(79, 49, 42, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:wall-boards"}};
  node_main_body_0.add(mesh_main_body_0);
  meshes["main-body"] = mesh_main_body_0;
  colliders["main-body"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["main-body"] ??= [];
  destructionGroups["main-body"].push(node_main_body_0);

  const endpoint_gable_infill_1 = makeAttachmentEndpoint(null);
  const node_gable_infill_1 = new THREE.Group();
  node_gable_infill_1.name = "Gable infill (orange)__pivot";
  node_gable_infill_1.scale.set(1, 1, 1);
  if (endpoint_gable_infill_1) {
    node_gable_infill_1.position.copy(endpoint_gable_infill_1.start);
    node_gable_infill_1.rotation.set(0.0, 1.5707963267948966, 0.0);
  } else {
    node_gable_infill_1.position.set(-2.25, 0.8, 0.0);
    node_gable_infill_1.rotation.set(0.0, 1.5707963267948966, 0.0);
  }
  node_gable_infill_1.userData.sculptComponent = {"id": "gable-infill", "name": "Gable infill (orange)", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Asymmetric plate: triangle profile extruded along the ridge (core.construction.plate).", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-1.3125, 0], [1.3125, 0], [0, 3.1]], "depth": 4.5}}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-2.25, 0.8, 0], "localEnd": [-2.25, 0.8, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.25, 0.8, 0], "rotation": [0, 1.5707963267948966, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gable-infill", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "gable", "materialLayers": ["gable"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:gable-window"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "gable"}, "materialRegions": [{"regionId": "gable", "materialId": "gable", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/01-gable.png", "bbox": {"x": 196, "y": 112, "width": 16, "height": 20}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0021}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(180, 95, 55, 1.0)", "secondaryAlbedo": "rgba(204, 96, 64, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:gable-window"}};
  node_gable_infill_1.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gable-infill", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_gable_infill_1);
  nodes["gable-infill"] = node_gable_infill_1;
  const mesh_gable_infill_1Geometry = endpoint_gable_infill_1
    ? new THREE.CylinderGeometry(endpoint_gable_infill_1.endRadius, endpoint_gable_infill_1.baseRadius, endpoint_gable_infill_1.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-1.3125, 0], [1.3125, 0], [0, 3.1]], "depth": 4.5});
  if (!endpoint_gable_infill_1) {
    mesh_gable_infill_1Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_gable_infill_1 = new THREE.Mesh(
    mesh_gable_infill_1Geometry,
    materialMap["gable"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gable_infill_1.name = "Gable infill (orange)";
  if (endpoint_gable_infill_1) {
    mesh_gable_infill_1.position.copy(endpoint_gable_infill_1.midpoint);
    mesh_gable_infill_1.quaternion.copy(endpoint_gable_infill_1.quaternion);
  }
  mesh_gable_infill_1.castShadow = options.castShadow ?? true;
  mesh_gable_infill_1.receiveShadow = options.receiveShadow ?? true;
  mesh_gable_infill_1.userData.sculptComponent = {"id": "gable-infill", "name": "Gable infill (orange)", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Asymmetric plate: triangle profile extruded along the ridge (core.construction.plate).", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-1.3125, 0], [1.3125, 0], [0, 3.1]], "depth": 4.5}}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-2.25, 0.8, 0], "localEnd": [-2.25, 0.8, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.25, 0.8, 0], "rotation": [0, 1.5707963267948966, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gable-infill", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "gable", "materialLayers": ["gable"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:gable-window"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "gable"}, "materialRegions": [{"regionId": "gable", "materialId": "gable", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/01-gable.png", "bbox": {"x": 196, "y": 112, "width": 16, "height": 20}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0021}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(180, 95, 55, 1.0)", "secondaryAlbedo": "rgba(204, 96, 64, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:gable-window"}};
  node_gable_infill_1.add(mesh_gable_infill_1);
  meshes["gable-infill"] = mesh_gable_infill_1;
  colliders["gable-infill"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gable-infill"] ??= [];
  destructionGroups["gable-infill"].push(node_gable_infill_1);

  const endpoint_main_roof_front_2 = makeAttachmentEndpoint(null);
  const node_main_roof_front_2 = new THREE.Group();
  node_main_roof_front_2.name = "Red roof slab front__pivot";
  node_main_roof_front_2.scale.set(1, 1, 1);
  if (endpoint_main_roof_front_2) {
    node_main_roof_front_2.position.copy(endpoint_main_roof_front_2.start);
    node_main_roof_front_2.rotation.set(1.1702926157093811, 0.0, 0.0);
  } else {
    node_main_roof_front_2.position.set(0.0, 2.2688486735052362, 0.7244793922659284);
    node_main_roof_front_2.rotation.set(1.1702926157093811, 0.0, 0.0);
  }
  node_main_roof_front_2.userData.sculptComponent = {"id": "main-roof-front", "name": "Red roof slab front", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [0, 2.2688486735052362, 0.7244793922659284], "localEnd": [0, 2.2688486735052362, 0.7244793922659284], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 5.2, "height": 0.16, "depth": 3.7164010827588565, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 2.2688486735052362, 0.7244793922659284], "rotation": [1.1702926157093811, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-roof-front", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "red-roof", "materialLayers": ["red-roof"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-plank-seams", "kind": "groove", "description": "vertical seams every ~0.3", "evidenceRef": "detail:red-roof-seams"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:red-roof-seams"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "red-roof"}, "materialRegions": [{"regionId": "red", "materialId": "red-roof", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/00-red.png", "bbox": {"x": 133, "y": 50, "width": 40, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0119}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 95, 60, 1.0)", "secondaryAlbedo": "rgba(166, 74, 48, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:red-roof-seams"}};
  node_main_roof_front_2.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-roof-front", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_main_roof_front_2);
  nodes["main-roof-front"] = node_main_roof_front_2;
  const mesh_main_roof_front_2Geometry = endpoint_main_roof_front_2
    ? new THREE.CylinderGeometry(endpoint_main_roof_front_2.endRadius, endpoint_main_roof_front_2.baseRadius, endpoint_main_roof_front_2.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_main_roof_front_2) {
    mesh_main_roof_front_2Geometry.scale(5.2, 0.16, 3.7164010827588565);
  }
  const mesh_main_roof_front_2 = new THREE.Mesh(
    mesh_main_roof_front_2Geometry,
    materialMap["red-roof"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_main_roof_front_2.name = "Red roof slab front";
  if (endpoint_main_roof_front_2) {
    mesh_main_roof_front_2.position.copy(endpoint_main_roof_front_2.midpoint);
    mesh_main_roof_front_2.quaternion.copy(endpoint_main_roof_front_2.quaternion);
  }
  mesh_main_roof_front_2.castShadow = options.castShadow ?? true;
  mesh_main_roof_front_2.receiveShadow = options.receiveShadow ?? true;
  mesh_main_roof_front_2.userData.sculptComponent = {"id": "main-roof-front", "name": "Red roof slab front", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [0, 2.2688486735052362, 0.7244793922659284], "localEnd": [0, 2.2688486735052362, 0.7244793922659284], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 5.2, "height": 0.16, "depth": 3.7164010827588565, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 2.2688486735052362, 0.7244793922659284], "rotation": [1.1702926157093811, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-roof-front", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "red-roof", "materialLayers": ["red-roof"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-plank-seams", "kind": "groove", "description": "vertical seams every ~0.3", "evidenceRef": "detail:red-roof-seams"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:red-roof-seams"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "red-roof"}, "materialRegions": [{"regionId": "red", "materialId": "red-roof", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/00-red.png", "bbox": {"x": 133, "y": 50, "width": 40, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0119}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 95, 60, 1.0)", "secondaryAlbedo": "rgba(166, 74, 48, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:red-roof-seams"}};
  node_main_roof_front_2.add(mesh_main_roof_front_2);
  meshes["main-roof-front"] = mesh_main_roof_front_2;
  colliders["main-roof-front"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["main-roof-front"] ??= [];
  destructionGroups["main-roof-front"].push(node_main_roof_front_2);

  const endpoint_main_roof_back_3 = makeAttachmentEndpoint(null);
  const node_main_roof_back_3 = new THREE.Group();
  node_main_roof_back_3.name = "Red roof slab back__pivot";
  node_main_roof_back_3.scale.set(1, 1, 1);
  if (endpoint_main_roof_back_3) {
    node_main_roof_back_3.position.copy(endpoint_main_roof_back_3.start);
    node_main_roof_back_3.rotation.set(-1.1702926157093811, 0.0, 0.0);
  } else {
    node_main_roof_back_3.position.set(0.0, 2.2688486735052362, -0.7244793922659284);
    node_main_roof_back_3.rotation.set(-1.1702926157093811, 0.0, 0.0);
  }
  node_main_roof_back_3.userData.sculptComponent = {"id": "main-roof-back", "name": "Red roof slab back", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [0, 2.2688486735052362, -0.7244793922659284], "localEnd": [0, 2.2688486735052362, -0.7244793922659284], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 5.2, "height": 0.16, "depth": 3.7164010827588565, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 2.2688486735052362, -0.7244793922659284], "rotation": [-1.1702926157093811, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-roof-back", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "red-roof", "materialLayers": ["red-roof"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-plank-seams-back", "kind": "groove", "description": "vertical seams every ~0.3", "evidenceRef": "detail:red-roof-seams"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:red-roof-seams"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 95, 60, 1.0)", "secondaryAlbedo": "rgba(166, 74, 48, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:red-roof-seams"}};
  node_main_roof_back_3.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-roof-back", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_main_roof_back_3);
  nodes["main-roof-back"] = node_main_roof_back_3;
  const mesh_main_roof_back_3Geometry = endpoint_main_roof_back_3
    ? new THREE.CylinderGeometry(endpoint_main_roof_back_3.endRadius, endpoint_main_roof_back_3.baseRadius, endpoint_main_roof_back_3.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_main_roof_back_3) {
    mesh_main_roof_back_3Geometry.scale(5.2, 0.16, 3.7164010827588565);
  }
  const mesh_main_roof_back_3 = new THREE.Mesh(
    mesh_main_roof_back_3Geometry,
    materialMap["red-roof"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_main_roof_back_3.name = "Red roof slab back";
  if (endpoint_main_roof_back_3) {
    mesh_main_roof_back_3.position.copy(endpoint_main_roof_back_3.midpoint);
    mesh_main_roof_back_3.quaternion.copy(endpoint_main_roof_back_3.quaternion);
  }
  mesh_main_roof_back_3.castShadow = options.castShadow ?? true;
  mesh_main_roof_back_3.receiveShadow = options.receiveShadow ?? true;
  mesh_main_roof_back_3.userData.sculptComponent = {"id": "main-roof-back", "name": "Red roof slab back", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [0, 2.2688486735052362, -0.7244793922659284], "localEnd": [0, 2.2688486735052362, -0.7244793922659284], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 5.2, "height": 0.16, "depth": 3.7164010827588565, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 2.2688486735052362, -0.7244793922659284], "rotation": [-1.1702926157093811, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "main-roof-back", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "red-roof", "materialLayers": ["red-roof"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-plank-seams-back", "kind": "groove", "description": "vertical seams every ~0.3", "evidenceRef": "detail:red-roof-seams"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:red-roof-seams"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 95, 60, 1.0)", "secondaryAlbedo": "rgba(166, 74, 48, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:red-roof-seams"}};
  node_main_roof_back_3.add(mesh_main_roof_back_3);
  meshes["main-roof-back"] = mesh_main_roof_back_3;
  colliders["main-roof-back"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["main-roof-back"] ??= [];
  destructionGroups["main-roof-back"].push(node_main_roof_back_3);

  const endpoint_roof_hatch_4 = makeAttachmentEndpoint(null);
  const node_roof_hatch_4 = new THREE.Group();
  node_roof_hatch_4.name = "Roof hatch__pivot";
  node_roof_hatch_4.scale.set(1, 1, 1);
  if (endpoint_roof_hatch_4) {
    node_roof_hatch_4.position.copy(endpoint_roof_hatch_4.start);
    node_roof_hatch_4.rotation.set(1.1702926157093811, 0.0, 0.0);
  } else {
    node_roof_hatch_4.position.set(-0.6749999999999999, 2.3950000000000005, 0.5775);
    node_roof_hatch_4.rotation.set(1.1702926157093811, 0.0, 0.0);
  }
  node_roof_hatch_4.userData.sculptComponent = {"id": "roof-hatch", "name": "Roof hatch", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-0.6749999999999999, 2.3950000000000005, 0.5775], "localEnd": [-0.6749999999999999, 2.3950000000000005, 0.5775], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.45, "height": 0.3, "depth": 0.35, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.6749999999999999, 2.3950000000000005, 0.5775], "rotation": [1.1702926157093811, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "roof-hatch", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:roof-hatch"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:roof-hatch"}};
  node_roof_hatch_4.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "roof-hatch", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_roof_hatch_4);
  nodes["roof-hatch"] = node_roof_hatch_4;
  const mesh_roof_hatch_4Geometry = endpoint_roof_hatch_4
    ? new THREE.CylinderGeometry(endpoint_roof_hatch_4.endRadius, endpoint_roof_hatch_4.baseRadius, endpoint_roof_hatch_4.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_roof_hatch_4) {
    mesh_roof_hatch_4Geometry.scale(0.45, 0.3, 0.35);
  }
  const mesh_roof_hatch_4 = new THREE.Mesh(
    mesh_roof_hatch_4Geometry,
    materialMap["shingle"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_roof_hatch_4.name = "Roof hatch";
  if (endpoint_roof_hatch_4) {
    mesh_roof_hatch_4.position.copy(endpoint_roof_hatch_4.midpoint);
    mesh_roof_hatch_4.quaternion.copy(endpoint_roof_hatch_4.quaternion);
  }
  mesh_roof_hatch_4.castShadow = options.castShadow ?? true;
  mesh_roof_hatch_4.receiveShadow = options.receiveShadow ?? true;
  mesh_roof_hatch_4.userData.sculptComponent = {"id": "roof-hatch", "name": "Roof hatch", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-0.6749999999999999, 2.3950000000000005, 0.5775], "localEnd": [-0.6749999999999999, 2.3950000000000005, 0.5775], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.45, "height": 0.3, "depth": 0.35, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.6749999999999999, 2.3950000000000005, 0.5775], "rotation": [1.1702926157093811, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "roof-hatch", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:roof-hatch"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:roof-hatch"}};
  node_roof_hatch_4.add(mesh_roof_hatch_4);
  meshes["roof-hatch"] = mesh_roof_hatch_4;
  colliders["roof-hatch"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["roof-hatch"] ??= [];
  destructionGroups["roof-hatch"].push(node_roof_hatch_4);

  const endpoint_gable_window_5 = makeAttachmentEndpoint(null);
  const node_gable_window_5 = new THREE.Group();
  node_gable_window_5.name = "Gable window__pivot";
  node_gable_window_5.scale.set(1, 1, 1);
  if (endpoint_gable_window_5) {
    node_gable_window_5.position.copy(endpoint_gable_window_5.start);
    node_gable_window_5.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gable_window_5.position.set(2.27, 1.73, 0.2625);
    node_gable_window_5.rotation.set(0.0, 0.0, 0.0);
  }
  node_gable_window_5.userData.sculptComponent = {"id": "gable-window", "name": "Gable window", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [2.27, 1.73, 0.2625], "localEnd": [2.27, 1.73, 0.2625], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.06, "height": 0.55, "depth": 0.35, "units": "world", "confidence": 0.7}, "transform": {"position": [2.27, 1.73, 0.2625], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gable-window", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "window-dark", "materialLayers": ["window-dark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:gable-window"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "window-dark"}, "materialRegions": [{"regionId": "window", "materialId": "window-dark", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/07-window.png", "bbox": {"x": 222, "y": 138, "width": 8, "height": 28}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0015}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 34, 25, 1.0)", "secondaryAlbedo": "rgba(73, 27, 20, 1.0)", "materialClass": "unknown", "materialClassConfidence": 0.75, "evidenceRef": "detail:gable-window"}};
  node_gable_window_5.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gable-window", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_gable_window_5);
  nodes["gable-window"] = node_gable_window_5;
  const mesh_gable_window_5Geometry = endpoint_gable_window_5
    ? new THREE.CylinderGeometry(endpoint_gable_window_5.endRadius, endpoint_gable_window_5.baseRadius, endpoint_gable_window_5.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_gable_window_5) {
    mesh_gable_window_5Geometry.scale(0.06, 0.55, 0.35);
  }
  const mesh_gable_window_5 = new THREE.Mesh(
    mesh_gable_window_5Geometry,
    materialMap["window-dark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gable_window_5.name = "Gable window";
  if (endpoint_gable_window_5) {
    mesh_gable_window_5.position.copy(endpoint_gable_window_5.midpoint);
    mesh_gable_window_5.quaternion.copy(endpoint_gable_window_5.quaternion);
  }
  mesh_gable_window_5.castShadow = options.castShadow ?? true;
  mesh_gable_window_5.receiveShadow = options.receiveShadow ?? true;
  mesh_gable_window_5.userData.sculptComponent = {"id": "gable-window", "name": "Gable window", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [2.27, 1.73, 0.2625], "localEnd": [2.27, 1.73, 0.2625], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.06, "height": 0.55, "depth": 0.35, "units": "world", "confidence": 0.7}, "transform": {"position": [2.27, 1.73, 0.2625], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gable-window", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "window-dark", "materialLayers": ["window-dark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:gable-window"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "window-dark"}, "materialRegions": [{"regionId": "window", "materialId": "window-dark", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/07-window.png", "bbox": {"x": 222, "y": 138, "width": 8, "height": 28}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0015}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 34, 25, 1.0)", "secondaryAlbedo": "rgba(73, 27, 20, 1.0)", "materialClass": "unknown", "materialClassConfidence": 0.75, "evidenceRef": "detail:gable-window"}};
  node_gable_window_5.add(mesh_gable_window_5);
  meshes["gable-window"] = mesh_gable_window_5;
  colliders["gable-window"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gable-window"] ??= [];
  destructionGroups["gable-window"].push(node_gable_window_5);

  const endpoint_leanto_body_6 = makeAttachmentEndpoint(null);
  const node_leanto_body_6 = new THREE.Group();
  node_leanto_body_6.name = "Lean-to walls__pivot";
  node_leanto_body_6.scale.set(1, 1, 1);
  if (endpoint_leanto_body_6) {
    node_leanto_body_6.position.copy(endpoint_leanto_body_6.start);
    node_leanto_body_6.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_leanto_body_6.position.set(-0.36, -0.20000000000000007, 1.9125);
    node_leanto_body_6.rotation.set(0.0, 0.0, 0.0);
  }
  node_leanto_body_6.userData.sculptComponent = {"id": "leanto-body", "name": "Lean-to walls", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-0.36, -0.20000000000000007, 1.9125], "localEnd": [-0.36, -0.20000000000000007, 1.9125], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 3.78, "height": 1.2, "depth": 1.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.36, -0.20000000000000007, 1.9125], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "leanto-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "wall-dark", "materialLayers": ["wall-dark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "vertical-boards", "kind": "groove", "description": "vertical boards every ~0.3", "evidenceRef": "detail:leanto-vertical-boards"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:leanto-vertical-boards"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "wall-dark"}, "materialRegions": [{"regionId": "dark-boards", "materialId": "wall-dark", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/03-dark-boards.png", "bbox": {"x": 70, "y": 262, "width": 35, "height": 30}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0069}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(95, 70, 50, 1.0)", "secondaryAlbedo": "rgba(62, 47, 46, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:leanto-vertical-boards"}};
  node_leanto_body_6.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "leanto-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_leanto_body_6);
  nodes["leanto-body"] = node_leanto_body_6;
  const mesh_leanto_body_6Geometry = endpoint_leanto_body_6
    ? new THREE.CylinderGeometry(endpoint_leanto_body_6.endRadius, endpoint_leanto_body_6.baseRadius, endpoint_leanto_body_6.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_leanto_body_6) {
    mesh_leanto_body_6Geometry.scale(3.78, 1.2, 1.2);
  }
  const mesh_leanto_body_6 = new THREE.Mesh(
    mesh_leanto_body_6Geometry,
    materialMap["wall-dark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_leanto_body_6.name = "Lean-to walls";
  if (endpoint_leanto_body_6) {
    mesh_leanto_body_6.position.copy(endpoint_leanto_body_6.midpoint);
    mesh_leanto_body_6.quaternion.copy(endpoint_leanto_body_6.quaternion);
  }
  mesh_leanto_body_6.castShadow = options.castShadow ?? true;
  mesh_leanto_body_6.receiveShadow = options.receiveShadow ?? true;
  mesh_leanto_body_6.userData.sculptComponent = {"id": "leanto-body", "name": "Lean-to walls", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-0.36, -0.20000000000000007, 1.9125], "localEnd": [-0.36, -0.20000000000000007, 1.9125], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 3.78, "height": 1.2, "depth": 1.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.36, -0.20000000000000007, 1.9125], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "leanto-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "wall-dark", "materialLayers": ["wall-dark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "vertical-boards", "kind": "groove", "description": "vertical boards every ~0.3", "evidenceRef": "detail:leanto-vertical-boards"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:leanto-vertical-boards"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "wall-dark"}, "materialRegions": [{"regionId": "dark-boards", "materialId": "wall-dark", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/03-dark-boards.png", "bbox": {"x": 70, "y": 262, "width": 35, "height": 30}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0069}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(95, 70, 50, 1.0)", "secondaryAlbedo": "rgba(62, 47, 46, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:leanto-vertical-boards"}};
  node_leanto_body_6.add(mesh_leanto_body_6);
  meshes["leanto-body"] = mesh_leanto_body_6;
  colliders["leanto-body"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["leanto-body"] ??= [];
  destructionGroups["leanto-body"].push(node_leanto_body_6);

  const endpoint_leanto_roof_7 = makeAttachmentEndpoint(null);
  const node_leanto_roof_7 = new THREE.Group();
  node_leanto_roof_7.name = "Lean-to shingle roof__pivot";
  node_leanto_roof_7.scale.set(1, 1, 1);
  if (endpoint_leanto_roof_7) {
    node_leanto_roof_7.position.copy(endpoint_leanto_roof_7.start);
    node_leanto_roof_7.rotation.set(0.4636476090008062, 0.0, 0.0);
  } else {
    node_leanto_roof_7.position.set(-0.36, 0.6217376207875072, 2.0690247584249852);
    node_leanto_roof_7.rotation.set(0.4636476090008062, 0.0, 0.0);
  }
  node_leanto_roof_7.userData.sculptComponent = {"id": "leanto-roof", "name": "Lean-to shingle roof", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-0.36, 0.6217376207875072, 2.0690247584249852], "localEnd": [-0.36, 0.6217376207875072, 2.0690247584249852], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 4.279999999999999, "height": 0.14, "depth": 1.6916407864998737, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.36, 0.6217376207875072, 2.0690247584249852], "rotation": [0.4636476090008062, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "leanto-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "shingle-rows", "kind": "groove", "description": "overlapping rows every ~0.35", "evidenceRef": "detail:lean-to-shingles"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:lean-to-shingles"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "shingle"}, "materialRegions": [{"regionId": "shingle", "materialId": "shingle", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/04-shingle.png", "bbox": {"x": 50, "y": 187, "width": 60, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0178}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:lean-to-shingles"}};
  node_leanto_roof_7.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "leanto-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_leanto_roof_7);
  nodes["leanto-roof"] = node_leanto_roof_7;
  const mesh_leanto_roof_7Geometry = endpoint_leanto_roof_7
    ? new THREE.CylinderGeometry(endpoint_leanto_roof_7.endRadius, endpoint_leanto_roof_7.baseRadius, endpoint_leanto_roof_7.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_leanto_roof_7) {
    mesh_leanto_roof_7Geometry.scale(4.279999999999999, 0.14, 1.6916407864998737);
  }
  const mesh_leanto_roof_7 = new THREE.Mesh(
    mesh_leanto_roof_7Geometry,
    materialMap["shingle"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_leanto_roof_7.name = "Lean-to shingle roof";
  if (endpoint_leanto_roof_7) {
    mesh_leanto_roof_7.position.copy(endpoint_leanto_roof_7.midpoint);
    mesh_leanto_roof_7.quaternion.copy(endpoint_leanto_roof_7.quaternion);
  }
  mesh_leanto_roof_7.castShadow = options.castShadow ?? true;
  mesh_leanto_roof_7.receiveShadow = options.receiveShadow ?? true;
  mesh_leanto_roof_7.userData.sculptComponent = {"id": "leanto-roof", "name": "Lean-to shingle roof", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [-0.36, 0.6217376207875072, 2.0690247584249852], "localEnd": [-0.36, 0.6217376207875072, 2.0690247584249852], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 4.279999999999999, "height": 0.14, "depth": 1.6916407864998737, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.36, 0.6217376207875072, 2.0690247584249852], "rotation": [0.4636476090008062, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "leanto-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "shingle-rows", "kind": "groove", "description": "overlapping rows every ~0.35", "evidenceRef": "detail:lean-to-shingles"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:lean-to-shingles"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "shingle"}, "materialRegions": [{"regionId": "shingle", "materialId": "shingle", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/04-shingle.png", "bbox": {"x": 50, "y": 187, "width": 60, "height": 45}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0178}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:lean-to-shingles"}};
  node_leanto_roof_7.add(mesh_leanto_roof_7);
  meshes["leanto-roof"] = mesh_leanto_roof_7;
  colliders["leanto-roof"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["leanto-roof"] ??= [];
  destructionGroups["leanto-roof"].push(node_leanto_roof_7);

  const endpoint_annex_deck_8 = makeAttachmentEndpoint(null);
  const node_annex_deck_8 = new THREE.Group();
  node_annex_deck_8.name = "Annex deck__pivot";
  node_annex_deck_8.scale.set(1, 1, 1);
  if (endpoint_annex_deck_8) {
    node_annex_deck_8.position.copy(endpoint_annex_deck_8.start);
    node_annex_deck_8.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_deck_8.position.set(3.25, -0.25, -0.03749999999999992);
    node_annex_deck_8.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_deck_8.userData.sculptComponent = {"id": "annex-deck", "name": "Annex deck", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [3.25, -0.25, -0.03749999999999992], "localEnd": [3.25, -0.25, -0.03749999999999992], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 2.5999999999999996, "height": 0.18, "depth": 2.5999999999999996, "units": "world", "confidence": 0.7}, "transform": {"position": [3.25, -0.25, -0.03749999999999992], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-deck", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "deck-planks", "kind": "groove", "description": "planks along X", "evidenceRef": "detail:annex-deck-stilts"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_deck_8.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-deck", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["main-body"] ?? root).add(node_annex_deck_8);
  nodes["annex-deck"] = node_annex_deck_8;
  const mesh_annex_deck_8Geometry = endpoint_annex_deck_8
    ? new THREE.CylinderGeometry(endpoint_annex_deck_8.endRadius, endpoint_annex_deck_8.baseRadius, endpoint_annex_deck_8.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_deck_8) {
    mesh_annex_deck_8Geometry.scale(2.5999999999999996, 0.18, 2.5999999999999996);
  }
  const mesh_annex_deck_8 = new THREE.Mesh(
    mesh_annex_deck_8Geometry,
    materialMap["shingle"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_deck_8.name = "Annex deck";
  if (endpoint_annex_deck_8) {
    mesh_annex_deck_8.position.copy(endpoint_annex_deck_8.midpoint);
    mesh_annex_deck_8.quaternion.copy(endpoint_annex_deck_8.quaternion);
  }
  mesh_annex_deck_8.castShadow = options.castShadow ?? true;
  mesh_annex_deck_8.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_deck_8.userData.sculptComponent = {"id": "annex-deck", "name": "Annex deck", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "main-body", "attachment": {"parentSocket": "main-body", "contactType": "embed", "localStart": [3.25, -0.25, -0.03749999999999992], "localEnd": [3.25, -0.25, -0.03749999999999992], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 2.5999999999999996, "height": 0.18, "depth": 2.5999999999999996, "units": "world", "confidence": 0.7}, "transform": {"position": [3.25, -0.25, -0.03749999999999992], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-deck", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "deck-planks", "kind": "groove", "description": "planks along X", "evidenceRef": "detail:annex-deck-stilts"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_deck_8.add(mesh_annex_deck_8);
  meshes["annex-deck"] = mesh_annex_deck_8;
  colliders["annex-deck"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-deck"] ??= [];
  destructionGroups["annex-deck"].push(node_annex_deck_8);

  const attachment_annex_stilt_0_9 = {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.9659999999999999, -0.275, -0.9659999999999999], "localEnd": [-0.9659999999999999, -0.275, -0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03};
  const endpoint_annex_stilt_0_9 = makeAttachmentEndpoint(attachment_annex_stilt_0_9);
  const node_annex_stilt_0_9 = new THREE.Group();
  node_annex_stilt_0_9.name = "Annex stilt 0__pivot";
  node_annex_stilt_0_9.scale.set(1, 1, 1);
  if (endpoint_annex_stilt_0_9) {
    node_annex_stilt_0_9.position.copy(endpoint_annex_stilt_0_9.start);
    node_annex_stilt_0_9.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_stilt_0_9.position.set(-0.9659999999999999, -0.275, -0.9659999999999999);
    node_annex_stilt_0_9.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_stilt_0_9.userData.sculptComponent = {"id": "annex-stilt-0", "name": "Annex stilt 0", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.9659999999999999, -0.275, -0.9659999999999999], "localEnd": [-0.9659999999999999, -0.275, -0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9659999999999999, -0.275, -0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_0_9.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_stilt_0_9);
  nodes["annex-stilt-0"] = node_annex_stilt_0_9;
  const mesh_annex_stilt_0_9Geometry = endpoint_annex_stilt_0_9
    ? new THREE.CylinderGeometry(endpoint_annex_stilt_0_9.endRadius, endpoint_annex_stilt_0_9.baseRadius, endpoint_annex_stilt_0_9.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_annex_stilt_0_9) {
    mesh_annex_stilt_0_9Geometry.scale(0.16, 0.55, 0.16);
  }
  const mesh_annex_stilt_0_9 = new THREE.Mesh(
    mesh_annex_stilt_0_9Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_stilt_0_9.name = "Annex stilt 0";
  if (endpoint_annex_stilt_0_9) {
    mesh_annex_stilt_0_9.position.copy(endpoint_annex_stilt_0_9.midpoint);
    mesh_annex_stilt_0_9.quaternion.copy(endpoint_annex_stilt_0_9.quaternion);
  }
  mesh_annex_stilt_0_9.castShadow = options.castShadow ?? true;
  mesh_annex_stilt_0_9.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_stilt_0_9.userData.sculptComponent = {"id": "annex-stilt-0", "name": "Annex stilt 0", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.9659999999999999, -0.275, -0.9659999999999999], "localEnd": [-0.9659999999999999, -0.275, -0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9659999999999999, -0.275, -0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_0_9.add(mesh_annex_stilt_0_9);
  meshes["annex-stilt-0"] = mesh_annex_stilt_0_9;
  colliders["annex-stilt-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-stilt-0"] ??= [];
  destructionGroups["annex-stilt-0"].push(node_annex_stilt_0_9);

  const endpoint_annex_post_0_10 = makeAttachmentEndpoint(null);
  const node_annex_post_0_10 = new THREE.Group();
  node_annex_post_0_10.name = "Annex post 0__pivot";
  node_annex_post_0_10.scale.set(1, 1, 1);
  if (endpoint_annex_post_0_10) {
    node_annex_post_0_10.position.copy(endpoint_annex_post_0_10.start);
    node_annex_post_0_10.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_post_0_10.position.set(-1.035, 0.55, -1.035);
    node_annex_post_0_10.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_post_0_10.userData.sculptComponent = {"id": "annex-post-0", "name": "Annex post 0", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-1.035, 0.55, -1.035], "localEnd": [-1.035, 0.55, -1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.035, 0.55, -1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_0_10.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_post_0_10);
  nodes["annex-post-0"] = node_annex_post_0_10;
  const mesh_annex_post_0_10Geometry = endpoint_annex_post_0_10
    ? new THREE.CylinderGeometry(endpoint_annex_post_0_10.endRadius, endpoint_annex_post_0_10.baseRadius, endpoint_annex_post_0_10.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_post_0_10) {
    mesh_annex_post_0_10Geometry.scale(0.14, 1.1, 0.14);
  }
  const mesh_annex_post_0_10 = new THREE.Mesh(
    mesh_annex_post_0_10Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_post_0_10.name = "Annex post 0";
  if (endpoint_annex_post_0_10) {
    mesh_annex_post_0_10.position.copy(endpoint_annex_post_0_10.midpoint);
    mesh_annex_post_0_10.quaternion.copy(endpoint_annex_post_0_10.quaternion);
  }
  mesh_annex_post_0_10.castShadow = options.castShadow ?? true;
  mesh_annex_post_0_10.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_post_0_10.userData.sculptComponent = {"id": "annex-post-0", "name": "Annex post 0", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-1.035, 0.55, -1.035], "localEnd": [-1.035, 0.55, -1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.035, 0.55, -1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_0_10.add(mesh_annex_post_0_10);
  meshes["annex-post-0"] = mesh_annex_post_0_10;
  colliders["annex-post-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-post-0"] ??= [];
  destructionGroups["annex-post-0"].push(node_annex_post_0_10);

  const attachment_annex_stilt_1_11 = {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.9659999999999999, -0.275, -0.9659999999999999], "localEnd": [0.9659999999999999, -0.275, -0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03};
  const endpoint_annex_stilt_1_11 = makeAttachmentEndpoint(attachment_annex_stilt_1_11);
  const node_annex_stilt_1_11 = new THREE.Group();
  node_annex_stilt_1_11.name = "Annex stilt 1__pivot";
  node_annex_stilt_1_11.scale.set(1, 1, 1);
  if (endpoint_annex_stilt_1_11) {
    node_annex_stilt_1_11.position.copy(endpoint_annex_stilt_1_11.start);
    node_annex_stilt_1_11.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_stilt_1_11.position.set(0.9659999999999999, -0.275, -0.9659999999999999);
    node_annex_stilt_1_11.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_stilt_1_11.userData.sculptComponent = {"id": "annex-stilt-1", "name": "Annex stilt 1", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.9659999999999999, -0.275, -0.9659999999999999], "localEnd": [0.9659999999999999, -0.275, -0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [0.9659999999999999, -0.275, -0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_1_11.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_stilt_1_11);
  nodes["annex-stilt-1"] = node_annex_stilt_1_11;
  const mesh_annex_stilt_1_11Geometry = endpoint_annex_stilt_1_11
    ? new THREE.CylinderGeometry(endpoint_annex_stilt_1_11.endRadius, endpoint_annex_stilt_1_11.baseRadius, endpoint_annex_stilt_1_11.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_annex_stilt_1_11) {
    mesh_annex_stilt_1_11Geometry.scale(0.16, 0.55, 0.16);
  }
  const mesh_annex_stilt_1_11 = new THREE.Mesh(
    mesh_annex_stilt_1_11Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_stilt_1_11.name = "Annex stilt 1";
  if (endpoint_annex_stilt_1_11) {
    mesh_annex_stilt_1_11.position.copy(endpoint_annex_stilt_1_11.midpoint);
    mesh_annex_stilt_1_11.quaternion.copy(endpoint_annex_stilt_1_11.quaternion);
  }
  mesh_annex_stilt_1_11.castShadow = options.castShadow ?? true;
  mesh_annex_stilt_1_11.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_stilt_1_11.userData.sculptComponent = {"id": "annex-stilt-1", "name": "Annex stilt 1", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.9659999999999999, -0.275, -0.9659999999999999], "localEnd": [0.9659999999999999, -0.275, -0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [0.9659999999999999, -0.275, -0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_1_11.add(mesh_annex_stilt_1_11);
  meshes["annex-stilt-1"] = mesh_annex_stilt_1_11;
  colliders["annex-stilt-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-stilt-1"] ??= [];
  destructionGroups["annex-stilt-1"].push(node_annex_stilt_1_11);

  const endpoint_annex_post_1_12 = makeAttachmentEndpoint(null);
  const node_annex_post_1_12 = new THREE.Group();
  node_annex_post_1_12.name = "Annex post 1__pivot";
  node_annex_post_1_12.scale.set(1, 1, 1);
  if (endpoint_annex_post_1_12) {
    node_annex_post_1_12.position.copy(endpoint_annex_post_1_12.start);
    node_annex_post_1_12.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_post_1_12.position.set(1.035, 0.55, -1.035);
    node_annex_post_1_12.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_post_1_12.userData.sculptComponent = {"id": "annex-post-1", "name": "Annex post 1", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [1.035, 0.55, -1.035], "localEnd": [1.035, 0.55, -1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [1.035, 0.55, -1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_1_12.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_post_1_12);
  nodes["annex-post-1"] = node_annex_post_1_12;
  const mesh_annex_post_1_12Geometry = endpoint_annex_post_1_12
    ? new THREE.CylinderGeometry(endpoint_annex_post_1_12.endRadius, endpoint_annex_post_1_12.baseRadius, endpoint_annex_post_1_12.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_post_1_12) {
    mesh_annex_post_1_12Geometry.scale(0.14, 1.1, 0.14);
  }
  const mesh_annex_post_1_12 = new THREE.Mesh(
    mesh_annex_post_1_12Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_post_1_12.name = "Annex post 1";
  if (endpoint_annex_post_1_12) {
    mesh_annex_post_1_12.position.copy(endpoint_annex_post_1_12.midpoint);
    mesh_annex_post_1_12.quaternion.copy(endpoint_annex_post_1_12.quaternion);
  }
  mesh_annex_post_1_12.castShadow = options.castShadow ?? true;
  mesh_annex_post_1_12.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_post_1_12.userData.sculptComponent = {"id": "annex-post-1", "name": "Annex post 1", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [1.035, 0.55, -1.035], "localEnd": [1.035, 0.55, -1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [1.035, 0.55, -1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_1_12.add(mesh_annex_post_1_12);
  meshes["annex-post-1"] = mesh_annex_post_1_12;
  colliders["annex-post-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-post-1"] ??= [];
  destructionGroups["annex-post-1"].push(node_annex_post_1_12);

  const attachment_annex_stilt_2_13 = {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.9659999999999999, -0.275, 0.9659999999999999], "localEnd": [-0.9659999999999999, -0.275, 0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03};
  const endpoint_annex_stilt_2_13 = makeAttachmentEndpoint(attachment_annex_stilt_2_13);
  const node_annex_stilt_2_13 = new THREE.Group();
  node_annex_stilt_2_13.name = "Annex stilt 2__pivot";
  node_annex_stilt_2_13.scale.set(1, 1, 1);
  if (endpoint_annex_stilt_2_13) {
    node_annex_stilt_2_13.position.copy(endpoint_annex_stilt_2_13.start);
    node_annex_stilt_2_13.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_stilt_2_13.position.set(-0.9659999999999999, -0.275, 0.9659999999999999);
    node_annex_stilt_2_13.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_stilt_2_13.userData.sculptComponent = {"id": "annex-stilt-2", "name": "Annex stilt 2", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.9659999999999999, -0.275, 0.9659999999999999], "localEnd": [-0.9659999999999999, -0.275, 0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9659999999999999, -0.275, 0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_2_13.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_stilt_2_13);
  nodes["annex-stilt-2"] = node_annex_stilt_2_13;
  const mesh_annex_stilt_2_13Geometry = endpoint_annex_stilt_2_13
    ? new THREE.CylinderGeometry(endpoint_annex_stilt_2_13.endRadius, endpoint_annex_stilt_2_13.baseRadius, endpoint_annex_stilt_2_13.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_annex_stilt_2_13) {
    mesh_annex_stilt_2_13Geometry.scale(0.16, 0.55, 0.16);
  }
  const mesh_annex_stilt_2_13 = new THREE.Mesh(
    mesh_annex_stilt_2_13Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_stilt_2_13.name = "Annex stilt 2";
  if (endpoint_annex_stilt_2_13) {
    mesh_annex_stilt_2_13.position.copy(endpoint_annex_stilt_2_13.midpoint);
    mesh_annex_stilt_2_13.quaternion.copy(endpoint_annex_stilt_2_13.quaternion);
  }
  mesh_annex_stilt_2_13.castShadow = options.castShadow ?? true;
  mesh_annex_stilt_2_13.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_stilt_2_13.userData.sculptComponent = {"id": "annex-stilt-2", "name": "Annex stilt 2", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.9659999999999999, -0.275, 0.9659999999999999], "localEnd": [-0.9659999999999999, -0.275, 0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9659999999999999, -0.275, 0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_2_13.add(mesh_annex_stilt_2_13);
  meshes["annex-stilt-2"] = mesh_annex_stilt_2_13;
  colliders["annex-stilt-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-stilt-2"] ??= [];
  destructionGroups["annex-stilt-2"].push(node_annex_stilt_2_13);

  const endpoint_annex_post_2_14 = makeAttachmentEndpoint(null);
  const node_annex_post_2_14 = new THREE.Group();
  node_annex_post_2_14.name = "Annex post 2__pivot";
  node_annex_post_2_14.scale.set(1, 1, 1);
  if (endpoint_annex_post_2_14) {
    node_annex_post_2_14.position.copy(endpoint_annex_post_2_14.start);
    node_annex_post_2_14.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_post_2_14.position.set(-1.035, 0.55, 1.035);
    node_annex_post_2_14.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_post_2_14.userData.sculptComponent = {"id": "annex-post-2", "name": "Annex post 2", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-1.035, 0.55, 1.035], "localEnd": [-1.035, 0.55, 1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.035, 0.55, 1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_2_14.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_post_2_14);
  nodes["annex-post-2"] = node_annex_post_2_14;
  const mesh_annex_post_2_14Geometry = endpoint_annex_post_2_14
    ? new THREE.CylinderGeometry(endpoint_annex_post_2_14.endRadius, endpoint_annex_post_2_14.baseRadius, endpoint_annex_post_2_14.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_post_2_14) {
    mesh_annex_post_2_14Geometry.scale(0.14, 1.1, 0.14);
  }
  const mesh_annex_post_2_14 = new THREE.Mesh(
    mesh_annex_post_2_14Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_post_2_14.name = "Annex post 2";
  if (endpoint_annex_post_2_14) {
    mesh_annex_post_2_14.position.copy(endpoint_annex_post_2_14.midpoint);
    mesh_annex_post_2_14.quaternion.copy(endpoint_annex_post_2_14.quaternion);
  }
  mesh_annex_post_2_14.castShadow = options.castShadow ?? true;
  mesh_annex_post_2_14.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_post_2_14.userData.sculptComponent = {"id": "annex-post-2", "name": "Annex post 2", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-1.035, 0.55, 1.035], "localEnd": [-1.035, 0.55, 1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.035, 0.55, 1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_2_14.add(mesh_annex_post_2_14);
  meshes["annex-post-2"] = mesh_annex_post_2_14;
  colliders["annex-post-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-post-2"] ??= [];
  destructionGroups["annex-post-2"].push(node_annex_post_2_14);

  const attachment_annex_stilt_3_15 = {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.9659999999999999, -0.275, 0.9659999999999999], "localEnd": [0.9659999999999999, -0.275, 0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03};
  const endpoint_annex_stilt_3_15 = makeAttachmentEndpoint(attachment_annex_stilt_3_15);
  const node_annex_stilt_3_15 = new THREE.Group();
  node_annex_stilt_3_15.name = "Annex stilt 3__pivot";
  node_annex_stilt_3_15.scale.set(1, 1, 1);
  if (endpoint_annex_stilt_3_15) {
    node_annex_stilt_3_15.position.copy(endpoint_annex_stilt_3_15.start);
    node_annex_stilt_3_15.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_stilt_3_15.position.set(0.9659999999999999, -0.275, 0.9659999999999999);
    node_annex_stilt_3_15.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_stilt_3_15.userData.sculptComponent = {"id": "annex-stilt-3", "name": "Annex stilt 3", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.9659999999999999, -0.275, 0.9659999999999999], "localEnd": [0.9659999999999999, -0.275, 0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [0.9659999999999999, -0.275, 0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_3_15.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_stilt_3_15);
  nodes["annex-stilt-3"] = node_annex_stilt_3_15;
  const mesh_annex_stilt_3_15Geometry = endpoint_annex_stilt_3_15
    ? new THREE.CylinderGeometry(endpoint_annex_stilt_3_15.endRadius, endpoint_annex_stilt_3_15.baseRadius, endpoint_annex_stilt_3_15.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_annex_stilt_3_15) {
    mesh_annex_stilt_3_15Geometry.scale(0.16, 0.55, 0.16);
  }
  const mesh_annex_stilt_3_15 = new THREE.Mesh(
    mesh_annex_stilt_3_15Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_stilt_3_15.name = "Annex stilt 3";
  if (endpoint_annex_stilt_3_15) {
    mesh_annex_stilt_3_15.position.copy(endpoint_annex_stilt_3_15.midpoint);
    mesh_annex_stilt_3_15.quaternion.copy(endpoint_annex_stilt_3_15.quaternion);
  }
  mesh_annex_stilt_3_15.castShadow = options.castShadow ?? true;
  mesh_annex_stilt_3_15.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_stilt_3_15.userData.sculptComponent = {"id": "annex-stilt-3", "name": "Annex stilt 3", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.9659999999999999, -0.275, 0.9659999999999999], "localEnd": [0.9659999999999999, -0.275, 0.9659999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.16, "height": 0.55, "depth": 0.16, "units": "world", "confidence": 0.7}, "transform": {"position": [0.9659999999999999, -0.275, 0.9659999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-stilt-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-deck-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-deck-stilts"}};
  node_annex_stilt_3_15.add(mesh_annex_stilt_3_15);
  meshes["annex-stilt-3"] = mesh_annex_stilt_3_15;
  colliders["annex-stilt-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-stilt-3"] ??= [];
  destructionGroups["annex-stilt-3"].push(node_annex_stilt_3_15);

  const endpoint_annex_post_3_16 = makeAttachmentEndpoint(null);
  const node_annex_post_3_16 = new THREE.Group();
  node_annex_post_3_16.name = "Annex post 3__pivot";
  node_annex_post_3_16.scale.set(1, 1, 1);
  if (endpoint_annex_post_3_16) {
    node_annex_post_3_16.position.copy(endpoint_annex_post_3_16.start);
    node_annex_post_3_16.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_post_3_16.position.set(1.035, 0.55, 1.035);
    node_annex_post_3_16.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_post_3_16.userData.sculptComponent = {"id": "annex-post-3", "name": "Annex post 3", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [1.035, 0.55, 1.035], "localEnd": [1.035, 0.55, 1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [1.035, 0.55, 1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_3_16.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_post_3_16);
  nodes["annex-post-3"] = node_annex_post_3_16;
  const mesh_annex_post_3_16Geometry = endpoint_annex_post_3_16
    ? new THREE.CylinderGeometry(endpoint_annex_post_3_16.endRadius, endpoint_annex_post_3_16.baseRadius, endpoint_annex_post_3_16.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_post_3_16) {
    mesh_annex_post_3_16Geometry.scale(0.14, 1.1, 0.14);
  }
  const mesh_annex_post_3_16 = new THREE.Mesh(
    mesh_annex_post_3_16Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_post_3_16.name = "Annex post 3";
  if (endpoint_annex_post_3_16) {
    mesh_annex_post_3_16.position.copy(endpoint_annex_post_3_16.midpoint);
    mesh_annex_post_3_16.quaternion.copy(endpoint_annex_post_3_16.quaternion);
  }
  mesh_annex_post_3_16.castShadow = options.castShadow ?? true;
  mesh_annex_post_3_16.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_post_3_16.userData.sculptComponent = {"id": "annex-post-3", "name": "Annex post 3", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [1.035, 0.55, 1.035], "localEnd": [1.035, 0.55, 1.035], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.14, "height": 1.1, "depth": 0.14, "units": "world", "confidence": 0.7}, "transform": {"position": [1.035, 0.55, 1.035], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-post-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_post_3_16.add(mesh_annex_post_3_16);
  meshes["annex-post-3"] = mesh_annex_post_3_16;
  colliders["annex-post-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-post-3"] ??= [];
  destructionGroups["annex-post-3"].push(node_annex_post_3_16);

  const endpoint_annex_walls_17 = makeAttachmentEndpoint(null);
  const node_annex_walls_17 = new THREE.Group();
  node_annex_walls_17.name = "Annex back walls__pivot";
  node_annex_walls_17.scale.set(1, 1, 1);
  if (endpoint_annex_walls_17) {
    node_annex_walls_17.position.copy(endpoint_annex_walls_17.start);
    node_annex_walls_17.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_walls_17.position.set(-0.22999999999999998, 0.462, -0.22999999999999998);
    node_annex_walls_17.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_walls_17.userData.sculptComponent = {"id": "annex-walls", "name": "Annex back walls", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.22999999999999998, 0.462, -0.22999999999999998], "localEnd": [-0.22999999999999998, 0.462, -0.22999999999999998], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 1.7249999999999999, "height": 0.924, "depth": 1.7249999999999999, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.22999999999999998, 0.462, -0.22999999999999998], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-walls", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "wall-wood", "materialLayers": ["wall-wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(150, 110, 75, 1.0)", "secondaryAlbedo": "rgba(79, 49, 42, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_walls_17.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-walls", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_walls_17);
  nodes["annex-walls"] = node_annex_walls_17;
  const mesh_annex_walls_17Geometry = endpoint_annex_walls_17
    ? new THREE.CylinderGeometry(endpoint_annex_walls_17.endRadius, endpoint_annex_walls_17.baseRadius, endpoint_annex_walls_17.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_walls_17) {
    mesh_annex_walls_17Geometry.scale(1.7249999999999999, 0.924, 1.7249999999999999);
  }
  const mesh_annex_walls_17 = new THREE.Mesh(
    mesh_annex_walls_17Geometry,
    materialMap["wall-wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_walls_17.name = "Annex back walls";
  if (endpoint_annex_walls_17) {
    mesh_annex_walls_17.position.copy(endpoint_annex_walls_17.midpoint);
    mesh_annex_walls_17.quaternion.copy(endpoint_annex_walls_17.quaternion);
  }
  mesh_annex_walls_17.castShadow = options.castShadow ?? true;
  mesh_annex_walls_17.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_walls_17.userData.sculptComponent = {"id": "annex-walls", "name": "Annex back walls", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [-0.22999999999999998, 0.462, -0.22999999999999998], "localEnd": [-0.22999999999999998, 0.462, -0.22999999999999998], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 1.7249999999999999, "height": 0.924, "depth": 1.7249999999999999, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.22999999999999998, 0.462, -0.22999999999999998], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-walls", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "wall-wood", "materialLayers": ["wall-wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-posts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(150, 110, 75, 1.0)", "secondaryAlbedo": "rgba(79, 49, 42, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-posts"}};
  node_annex_walls_17.add(mesh_annex_walls_17);
  meshes["annex-walls"] = mesh_annex_walls_17;
  colliders["annex-walls"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-walls"] ??= [];
  destructionGroups["annex-walls"].push(node_annex_walls_17);

  const endpoint_crate_window_18 = makeAttachmentEndpoint(null);
  const node_crate_window_18 = new THREE.Group();
  node_crate_window_18.name = "Crate window__pivot";
  node_crate_window_18.scale.set(1, 1, 1);
  if (endpoint_crate_window_18) {
    node_crate_window_18.position.copy(endpoint_crate_window_18.start);
    node_crate_window_18.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_crate_window_18.position.set(0.45999999999999996, 0.0, 0.8739999999999999);
    node_crate_window_18.rotation.set(0.0, 0.0, 0.0);
  }
  node_crate_window_18.userData.sculptComponent = {"id": "crate-window", "name": "Crate window", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-walls", "attachment": {"parentSocket": "annex-walls", "contactType": "embed", "localStart": [0.45999999999999996, 0.0, 0.8739999999999999], "localEnd": [0.45999999999999996, 0.0, 0.8739999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.55, "height": 0.55, "depth": 0.12, "units": "world", "confidence": 0.7}, "transform": {"position": [0.45999999999999996, 0.0, 0.8739999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crate-window", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crate-window"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:crate-window"}};
  node_crate_window_18.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crate-window", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-walls"] ?? root).add(node_crate_window_18);
  nodes["crate-window"] = node_crate_window_18;
  const mesh_crate_window_18Geometry = endpoint_crate_window_18
    ? new THREE.CylinderGeometry(endpoint_crate_window_18.endRadius, endpoint_crate_window_18.baseRadius, endpoint_crate_window_18.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_crate_window_18) {
    mesh_crate_window_18Geometry.scale(0.55, 0.55, 0.12);
  }
  const mesh_crate_window_18 = new THREE.Mesh(
    mesh_crate_window_18Geometry,
    materialMap["shingle"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crate_window_18.name = "Crate window";
  if (endpoint_crate_window_18) {
    mesh_crate_window_18.position.copy(endpoint_crate_window_18.midpoint);
    mesh_crate_window_18.quaternion.copy(endpoint_crate_window_18.quaternion);
  }
  mesh_crate_window_18.castShadow = options.castShadow ?? true;
  mesh_crate_window_18.receiveShadow = options.receiveShadow ?? true;
  mesh_crate_window_18.userData.sculptComponent = {"id": "crate-window", "name": "Crate window", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-walls", "attachment": {"parentSocket": "annex-walls", "contactType": "embed", "localStart": [0.45999999999999996, 0.0, 0.8739999999999999], "localEnd": [0.45999999999999996, 0.0, 0.8739999999999999], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.55, "height": 0.55, "depth": 0.12, "units": "world", "confidence": 0.7}, "transform": {"position": [0.45999999999999996, 0.0, 0.8739999999999999], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crate-window", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "shingle", "materialLayers": ["shingle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crate-window"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(205, 170, 130, 1.0)", "secondaryAlbedo": "rgba(176, 127, 88, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:crate-window"}};
  node_crate_window_18.add(mesh_crate_window_18);
  meshes["crate-window"] = mesh_crate_window_18;
  colliders["crate-window"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crate-window"] ??= [];
  destructionGroups["crate-window"].push(node_crate_window_18);

  const endpoint_annex_fascia_19 = makeAttachmentEndpoint(null);
  const node_annex_fascia_19 = new THREE.Group();
  node_annex_fascia_19.name = "Annex fascia band__pivot";
  node_annex_fascia_19.scale.set(1, 1, 1);
  if (endpoint_annex_fascia_19) {
    node_annex_fascia_19.position.copy(endpoint_annex_fascia_19.start);
    node_annex_fascia_19.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_annex_fascia_19.position.set(0.0, 1.25, 0.0);
    node_annex_fascia_19.rotation.set(0.0, 0.0, 0.0);
  }
  node_annex_fascia_19.userData.sculptComponent = {"id": "annex-fascia", "name": "Annex fascia band", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0, 1.25, 0], "localEnd": [0, 1.25, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 2.75, "height": 0.3, "depth": 2.75, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 1.25, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-fascia", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-fascia"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "fascia"}, "materialRegions": [{"regionId": "fascia", "materialId": "fascia", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/06-fascia.png", "bbox": {"x": 300, "y": 236, "width": 40, "height": 10}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0026}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-fascia"}};
  node_annex_fascia_19.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-fascia", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_fascia_19);
  nodes["annex-fascia"] = node_annex_fascia_19;
  const mesh_annex_fascia_19Geometry = endpoint_annex_fascia_19
    ? new THREE.CylinderGeometry(endpoint_annex_fascia_19.endRadius, endpoint_annex_fascia_19.baseRadius, endpoint_annex_fascia_19.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_fascia_19) {
    mesh_annex_fascia_19Geometry.scale(2.75, 0.3, 2.75);
  }
  const mesh_annex_fascia_19 = new THREE.Mesh(
    mesh_annex_fascia_19Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_fascia_19.name = "Annex fascia band";
  if (endpoint_annex_fascia_19) {
    mesh_annex_fascia_19.position.copy(endpoint_annex_fascia_19.midpoint);
    mesh_annex_fascia_19.quaternion.copy(endpoint_annex_fascia_19.quaternion);
  }
  mesh_annex_fascia_19.castShadow = options.castShadow ?? true;
  mesh_annex_fascia_19.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_fascia_19.userData.sculptComponent = {"id": "annex-fascia", "name": "Annex fascia band", "level": "meso", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0, 1.25, 0], "localEnd": [0, 1.25, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 2.75, "height": 0.3, "depth": 2.75, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 1.25, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-fascia", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-fascia"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "fascia"}, "materialRegions": [{"regionId": "fascia", "materialId": "fascia", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/06-fascia.png", "bbox": {"x": 300, "y": 236, "width": 40, "height": 10}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0026}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-fascia"}};
  node_annex_fascia_19.add(mesh_annex_fascia_19);
  meshes["annex-fascia"] = mesh_annex_fascia_19;
  colliders["annex-fascia"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-fascia"] ??= [];
  destructionGroups["annex-fascia"].push(node_annex_fascia_19);

  const endpoint_annex_roof_20 = makeAttachmentEndpoint(null);
  const node_annex_roof_20 = new THREE.Group();
  node_annex_roof_20.name = "Annex hipped roof__pivot";
  node_annex_roof_20.scale.set(1, 1, 1);
  if (endpoint_annex_roof_20) {
    node_annex_roof_20.position.copy(endpoint_annex_roof_20.start);
    node_annex_roof_20.rotation.set(0.0, 0.7853981633974483, 0.0);
  } else {
    node_annex_roof_20.position.set(0.0, 1.4000000000000001, 0.0);
    node_annex_roof_20.rotation.set(0.0, 0.7853981633974483, 0.0);
  }
  node_annex_roof_20.userData.sculptComponent = {"id": "annex-roof", "name": "Annex hipped roof", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "lathe", "topologyClass": "assembled-solid", "topologyRationale": "Hipped roof = square pyramid: lathe with 4 segments, rotated 45 deg.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "latheProfile": {"points": [[0.0, 0.0], [0.5, 0.0], [0.0, 1.0]], "segments": 4}}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0, 1.4000000000000001, 0], "localEnd": [0, 1.4000000000000001, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 4.242640687119286, "height": 1.2, "depth": 4.242640687119286, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 1.4000000000000001, 0], "rotation": [0, 0.7853981633974483, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "annex-roof", "materialLayers": ["annex-roof"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-hipped-roof"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "annex-roof"}, "materialRegions": [{"regionId": "pale", "materialId": "annex-roof", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/05-pale.png", "bbox": {"x": 240, "y": 190, "width": 55, "height": 30}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0109}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(225, 222, 215, 1.0)", "secondaryAlbedo": "rgba(176, 157, 127, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-hipped-roof"}};
  node_annex_roof_20.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_annex_roof_20);
  nodes["annex-roof"] = node_annex_roof_20;
  const mesh_annex_roof_20Geometry = endpoint_annex_roof_20
    ? new THREE.CylinderGeometry(endpoint_annex_roof_20.endRadius, endpoint_annex_roof_20.baseRadius, endpoint_annex_roof_20.length, 32, 12)
    : buildLatheGeometry({"points": [[0.0, 0.0], [0.5, 0.0], [0.0, 1.0]], "segments": 4});
  if (!endpoint_annex_roof_20) {
    mesh_annex_roof_20Geometry.scale(4.242640687119286, 1.2, 4.242640687119286);
  }
  const mesh_annex_roof_20 = new THREE.Mesh(
    mesh_annex_roof_20Geometry,
    materialMap["annex-roof"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_roof_20.name = "Annex hipped roof";
  if (endpoint_annex_roof_20) {
    mesh_annex_roof_20.position.copy(endpoint_annex_roof_20.midpoint);
    mesh_annex_roof_20.quaternion.copy(endpoint_annex_roof_20.quaternion);
  }
  mesh_annex_roof_20.castShadow = options.castShadow ?? true;
  mesh_annex_roof_20.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_roof_20.userData.sculptComponent = {"id": "annex-roof", "name": "Annex hipped roof", "level": "macro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "lathe", "topologyClass": "assembled-solid", "topologyRationale": "Hipped roof = square pyramid: lathe with 4 segments, rotated 45 deg.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "latheProfile": {"points": [[0.0, 0.0], [0.5, 0.0], [0.0, 1.0]], "segments": 4}}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0, 1.4000000000000001, 0], "localEnd": [0, 1.4000000000000001, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 4.242640687119286, "height": 1.2, "depth": 4.242640687119286, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 1.4000000000000001, 0], "rotation": [0, 0.7853981633974483, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "annex-roof", "materialLayers": ["annex-roof"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-hipped-roof"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "annex-roof"}, "materialRegions": [{"regionId": "pale", "materialId": "annex-roof", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/objects/cottage/material-evidence/05-pale.png", "bbox": {"x": 240, "y": 190, "width": 55, "height": 30}, "sourceWidth": 410, "sourceHeight": 370, "loaderWarnings": [], "coverage": 0.0109}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(225, 222, 215, 1.0)", "secondaryAlbedo": "rgba(176, 157, 127, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-hipped-roof"}};
  node_annex_roof_20.add(mesh_annex_roof_20);
  meshes["annex-roof"] = mesh_annex_roof_20;
  colliders["annex-roof"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-roof"] ??= [];
  destructionGroups["annex-roof"].push(node_annex_roof_20);

  const endpoint_finial_0_21 = makeAttachmentEndpoint(null);
  const node_finial_0_21 = new THREE.Group();
  node_finial_0_21.name = "Finial 0__pivot";
  node_finial_0_21.scale.set(1, 1, 1);
  if (endpoint_finial_0_21) {
    node_finial_0_21.position.copy(endpoint_finial_0_21.start);
    node_finial_0_21.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_finial_0_21.position.set(0.0, 2.8000000000000003, 0.0);
    node_finial_0_21.rotation.set(0.0, 0.0, 0.0);
  }
  node_finial_0_21.userData.sculptComponent = {"id": "finial-0", "name": "Finial 0", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0, 2.8000000000000003, 0], "localEnd": [0, 2.8000000000000003, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.2, "height": 0.5, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 2.8000000000000003, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "finial-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-finials"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-finials"}};
  node_finial_0_21.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "finial-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_finial_0_21);
  nodes["finial-0"] = node_finial_0_21;
  const mesh_finial_0_21Geometry = endpoint_finial_0_21
    ? new THREE.CylinderGeometry(endpoint_finial_0_21.endRadius, endpoint_finial_0_21.baseRadius, endpoint_finial_0_21.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_finial_0_21) {
    mesh_finial_0_21Geometry.scale(0.2, 0.5, 0.2);
  }
  const mesh_finial_0_21 = new THREE.Mesh(
    mesh_finial_0_21Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_finial_0_21.name = "Finial 0";
  if (endpoint_finial_0_21) {
    mesh_finial_0_21.position.copy(endpoint_finial_0_21.midpoint);
    mesh_finial_0_21.quaternion.copy(endpoint_finial_0_21.quaternion);
  }
  mesh_finial_0_21.castShadow = options.castShadow ?? true;
  mesh_finial_0_21.receiveShadow = options.receiveShadow ?? true;
  mesh_finial_0_21.userData.sculptComponent = {"id": "finial-0", "name": "Finial 0", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0, 2.8000000000000003, 0], "localEnd": [0, 2.8000000000000003, 0], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.2, "height": 0.5, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 2.8000000000000003, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "finial-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-finials"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-finials"}};
  node_finial_0_21.add(mesh_finial_0_21);
  meshes["finial-0"] = mesh_finial_0_21;
  colliders["finial-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["finial-0"] ??= [];
  destructionGroups["finial-0"].push(node_finial_0_21);

  const endpoint_finial_1_22 = makeAttachmentEndpoint(null);
  const node_finial_1_22 = new THREE.Group();
  node_finial_1_22.name = "Finial 1__pivot";
  node_finial_1_22.scale.set(1, 1, 1);
  if (endpoint_finial_1_22) {
    node_finial_1_22.position.copy(endpoint_finial_1_22.start);
    node_finial_1_22.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_finial_1_22.position.set(0.575, 2.2600000000000002, 0.575);
    node_finial_1_22.rotation.set(0.0, 0.0, 0.0);
  }
  node_finial_1_22.userData.sculptComponent = {"id": "finial-1", "name": "Finial 1", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.575, 2.2600000000000002, 0.575], "localEnd": [0.575, 2.2600000000000002, 0.575], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.2, "height": 0.5, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0.575, 2.2600000000000002, 0.575], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "finial-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-finials"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-finials"}};
  node_finial_1_22.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "finial-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["annex-deck"] ?? root).add(node_finial_1_22);
  nodes["finial-1"] = node_finial_1_22;
  const mesh_finial_1_22Geometry = endpoint_finial_1_22
    ? new THREE.CylinderGeometry(endpoint_finial_1_22.endRadius, endpoint_finial_1_22.baseRadius, endpoint_finial_1_22.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_finial_1_22) {
    mesh_finial_1_22Geometry.scale(0.2, 0.5, 0.2);
  }
  const mesh_finial_1_22 = new THREE.Mesh(
    mesh_finial_1_22Geometry,
    materialMap["fascia"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_finial_1_22.name = "Finial 1";
  if (endpoint_finial_1_22) {
    mesh_finial_1_22.position.copy(endpoint_finial_1_22.midpoint);
    mesh_finial_1_22.quaternion.copy(endpoint_finial_1_22.quaternion);
  }
  mesh_finial_1_22.castShadow = options.castShadow ?? true;
  mesh_finial_1_22.receiveShadow = options.receiveShadow ?? true;
  mesh_finial_1_22.userData.sculptComponent = {"id": "finial-1", "name": "Finial 1", "level": "micro", "role": "body", "importance": 0.7, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box from the observed form", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "annex-deck", "attachment": {"parentSocket": "annex-deck", "contactType": "embed", "localStart": [0.575, 2.2600000000000002, 0.575], "localEnd": [0.575, 2.2600000000000002, 0.575], "embedDepth": 0.03, "gapTolerance": 0.03}, "dimensions": {"width": 0.2, "height": 0.5, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0.575, 2.2600000000000002, 0.575], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "finial-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "fascia", "materialLayers": ["fascia"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:annex-finials"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(170, 100, 60, 1.0)", "secondaryAlbedo": "rgba(106, 52, 38, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:annex-finials"}};
  node_finial_1_22.add(mesh_finial_1_22);
  meshes["finial-1"] = mesh_finial_1_22;
  colliders["finial-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["finial-1"] ??= [];
  destructionGroups["finial-1"].push(node_finial_1_22);
  // repetition system "annex-stilts" describes 4 parts that are already built individually; not instanced.
  // repetition system "annex-posts" describes 4 parts that are already built individually; not instanced.

  root.userData.sculptRuntime = { nodes, meshes, sockets, colliders, destructionGroups } satisfies ProceduralModelRuntime;
  root.userData.lookDevTargets = {"qualityPriority": "reference-fidelity", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "minimumTextureResolution": 1024, "preferredTextureResolution": 2048, "independentMapChannels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "referencePbrExtraction": {"requiredWhenSourceImagePresent": true, "targetThreshold": 0.7, "stopOnLowConfidence": true, "script": "forge/stage1_intake/extract_pbr_evidence.py", "acceptedLimitation": "single-image extraction is reference-derived inference, not exact photogrammetry"}, "mustAvoid": ["single flat albedo per material", "uniform roughness", "albedo texture reused as roughness/height/normal/AO", "single-frequency random noise", "plastic-looking smooth bark, stone, cloth, foliage, or aged material", "local color/detail described only in prose without material masks", "claiming exact PBR recovery when confidence is below the target threshold"]}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim or environment light", "exposure", "tone mapping", "background", "contact shadow"], "mustAvoid": ["ambient-only lighting", "flat value range", "missing contact shadow", "reference lighting copied without separating material readability"]}, "screenshotReview": ["Compare albedo palette and local color zones.", "Compare roughness/normal/bump response under light.", "Compare cavity dirt, edge wear, stains, moss, scratches, or other local masks.", "Compare key/fill/rim structure, exposure, tone mapping, background, and contact shadows.", "Capture a neutral-light render to verify material readability without reference lighting.", "Capture a grazing-light close-up to expose flat normals, uniform roughness, tiling, and plastic highlights.", "Capture a reference-matched render from the same camera framing as the source."]};
  root.userData.actionReadiness = {
    note: 'Use root.userData.sculptRuntime.nodes for transforms, sockets for attachments, colliders for physics proxies, and destructionGroups for breakable sets.',
  };
  return root;
}

export function createSkyIslandCottageLookDevLights(
  mode: 'neutral' | 'grazing' | 'reference' = 'neutral',
): THREE.Group {
  const lights = new THREE.Group();
  lights.name = "Sky Island Cottage look-dev lights";
  const hemi = new THREE.HemisphereLight(
    mode === 'reference' ? 0xfff0d6 : 0xf2f4ff,
    0x363b42,
    mode === 'grazing' ? 0.28 : mode === 'reference' ? 0.72 : 0.85,
  );
  lights.add(hemi);
  const key = new THREE.DirectionalLight(
    mode === 'reference' ? 0xffcf8a : 0xfff4e8,
    mode === 'grazing' ? 4.2 : mode === 'reference' ? 2.6 : 2.15,
  );
  if (mode === 'grazing') key.position.set(7.5, 1.1, 4.0);
  else if (mode === 'reference') key.position.set(-4.5, 7.5, 5.0);
  else key.position.set(-4.0, 6.0, 5.5);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.bias = -0.00025;
  key.shadow.normalBias = 0.018;
  key.shadow.radius = 7;
  key.shadow.blurSamples = 24;
  key.shadow.camera.near = 0.5;
  key.shadow.camera.far = 30;
  key.shadow.camera.left = -2.6;
  key.shadow.camera.right = 2.6;
  key.shadow.camera.top = 2.6;
  key.shadow.camera.bottom = -2.6;
  key.shadow.camera.updateProjectionMatrix();
  lights.add(key);
  const fill = new THREE.DirectionalLight(0xa8c4ff, mode === 'grazing' ? 0.12 : 0.42);
  fill.position.set(4.0, 3.0, 3.5);
  lights.add(fill);
  const rim = new THREE.DirectionalLight(0xfff1c4, mode === 'grazing' ? 0.28 : 0.85);
  rim.position.set(0.5, 4.5, -6.0);
  lights.add(rim);
  lights.userData.reviewMode = mode;
  lights.userData.lightingFromPhoto = [{"type": "directional", "role": "key", "direction": [-0.55, 0.72, 0.42], "color": "#FFF1DC", "intensity": 3.0, "shadow": "soft ground shadow + contact shadow under eaves"}, {"type": "hemisphere", "role": "fill", "sky": "#CDEBE4", "ground": "#B39A6B", "intensity": 1.4}, {"type": "directional", "role": "rim", "direction": [0.6, 0.3, -0.7], "color": "#E8FFF6", "intensity": 0.6}, {"type": "tone", "toneMapping": "Neutral, exposure 1.0", "note": "ambient occlusion intent under eaves"}];
  lights.userData.lookDevTargets = {"qualityPriority": "reference-fidelity", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "minimumTextureResolution": 1024, "preferredTextureResolution": 2048, "independentMapChannels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "referencePbrExtraction": {"requiredWhenSourceImagePresent": true, "targetThreshold": 0.7, "stopOnLowConfidence": true, "script": "forge/stage1_intake/extract_pbr_evidence.py", "acceptedLimitation": "single-image extraction is reference-derived inference, not exact photogrammetry"}, "mustAvoid": ["single flat albedo per material", "uniform roughness", "albedo texture reused as roughness/height/normal/AO", "single-frequency random noise", "plastic-looking smooth bark, stone, cloth, foliage, or aged material", "local color/detail described only in prose without material masks", "claiming exact PBR recovery when confidence is below the target threshold"]}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim or environment light", "exposure", "tone mapping", "background", "contact shadow"], "mustAvoid": ["ambient-only lighting", "flat value range", "missing contact shadow", "reference lighting copied without separating material readability"]}, "screenshotReview": ["Compare albedo palette and local color zones.", "Compare roughness/normal/bump response under light.", "Compare cavity dirt, edge wear, stains, moss, scratches, or other local masks.", "Compare key/fill/rim structure, exposure, tone mapping, background, and contact shadows.", "Capture a neutral-light render to verify material readability without reference lighting.", "Capture a grazing-light close-up to expose flat normals, uniform roughness, tiling, and plastic highlights.", "Capture a reference-matched render from the same camera framing as the source."]};
  return lights;
}

// PBR materials (clearcoat/iridescence/transmission/anisotropy) need an environment
// map to visually behave as intended — call this once per renderer and assign the
// result to scene.environment before rendering. No external HDR asset required.
export function createSkyIslandCottageEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const texture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  return texture;
}

// Plan 1.3 §3.2 — auto-framing by bounding box. The Divine Eye can only compare a
// render to the reference if the object is FRAMED consistently (an object framed
// differently scores as wrong even when its shape is right). This positions the camera
// deterministically from the object's bounding box so it fills the frame at a stable
// margin, and sets near/far to the object scale. Call after adding the model to the
// scene, and again on resize (after updating camera.aspect).
export function frameSkyIslandCottageCamera(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
  options: { margin?: number; azimuthDeg?: number; elevationDeg?: number } = {},
): void {
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const margin = options.margin ?? 1.15;
  const maxDim = Math.max(size.x, size.y, size.z) * margin;
  const fov = (camera.fov * Math.PI) / 180;
  // distance so the largest object dimension fits vertically in the frame
  const distance = (maxDim / 2) / Math.tan(fov / 2);
  const az = ((options.azimuthDeg ?? 0) * Math.PI) / 180;
  const el = ((options.elevationDeg ?? 0) * Math.PI) / 180;
  const dir = new THREE.Vector3(
    Math.sin(az) * Math.cos(el),
    Math.sin(el),
    Math.cos(az) * Math.cos(el),
  );
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.near = Math.max(0.01, distance - maxDim);
  camera.far = distance + maxDim * 2;
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}

// Plan 1.3 §3.2c — PRESENTATION composer (DOF + bloom). CRITICAL (R-POSTFX): this is
// for the showcase/hero render ONLY. The Divine Eye's EVALUATION render MUST use a
// plain renderer with NO composer — bloom blows highlights and DOF blurs edges, which
// would corrupt the deterministic IoU/DCD/edge/blowout signals. Enable dof/bloom ONLY
// when the reference photo actually exhibits them (detect_reference_effects.py authorizes).
export function createSkyIslandCottagePresentationComposer(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: { dof?: boolean; bloom?: boolean; bloomStrength?: number; dofFocus?: number; dofAperture?: number } = {},
): EffectComposer {
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  if (options.dof) {
    composer.addPass(new BokehPass(scene, camera, {
      focus: options.dofFocus ?? 10.0,
      aperture: options.dofAperture ?? 0.0002,
      maxblur: 0.01,
    }));
  }
  if (options.bloom) {
    const size = new THREE.Vector2();
    renderer.getSize(size);
    composer.addPass(new UnrealBloomPass(size, options.bloomStrength ?? 0.4, 0.4, 0.85));
  }
  return composer;
}

export function configureSkyIslandCottageRenderer(renderer: THREE.WebGLRenderer): void {
  // Load-bearing for view-dependent finishes (anodized / Doppler): without ACES + sRGB
  // the environment reflection reads flat/washed instead of a believable metal response.
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
}

export function createSkyIslandCottageInspectControls(
  camera: THREE.Camera,
  domElement: HTMLElement,
): OrbitControls {
  // View-dependent finishes only read correctly once the user orbits — their color
  // comes from the environment reflection, not albedo, so free rotation matters here.
  const controls = new OrbitControls(camera, domElement);
  controls.enableDamping = true;
  controls.minDistance = 1.0;
  controls.maxDistance = 8.0;
  controls.autoRotate = false;
  return controls;
}
