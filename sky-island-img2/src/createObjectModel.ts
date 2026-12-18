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

function buildTubeGeometry(
  path: { points: [number, number, number][]; radius?: number; radialSegments?: number; closed?: boolean },
): THREE.TubeGeometry {
  const vectors = path.points.map(([x, y, z]) => new THREE.Vector3(x, y, z));
  const curve = new THREE.CatmullRomCurve3(vectors, path.closed ?? false);
  const tubularSegments = Math.max(8, path.points.length * 6);
  return new THREE.TubeGeometry(curve, tubularSegments, path.radius ?? 0.05, path.radialSegments ?? 8, path.closed ?? false);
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

// Generated from ObjectSculptSpec target: Floating Sky Island Diorama
// Sculpt build pass: blockout
// This factory is intentionally pass-gated. Finish browser screenshot review before unlocking deeper passes.
export function createFloatingSkyIslandDioramaModel(options: ProceduralModelOptions = {}): THREE.Group {
  const root = new THREE.Group();
  root.name = "Floating Sky Island Diorama";
  root.userData.reconstructionEvidence = {"itemFamily": null, "subtype": null, "componentAdapter": null, "route": null, "exactnessTier": null, "referenceCamera": {"solved": false, "fovDegrees": 22.0, "aspect": 1.783967391304348, "orientation": {"yaw": -36.0, "pitch": -28.0, "roll": 0.0}, "positionHint": [-35.809866580443526, 32.393537832226464, 49.28805293580735], "note": "Fixed plausible camera from the round-2 trace; a 4-corner solve was inconsistent (AI perspective)."}, "approximationNotes": []};
  root.userData.materialPipeline = {"schemaVersion": 1, "status": "proceed", "registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "analysisArtifact": "sky-island-img2/material-analysis.json", "targetThreshold": 0.7, "unresolvedNotObservedMaterials": [], "regions": [{"componentId": "island", "regionId": "grass", "specMaterialId": "grass", "profileId": "fabric.velvet", "status": "proceed"}, {"componentId": "cliff", "regionId": "earth", "specMaterialId": "cliff", "profileId": "stone.natural", "status": "proceed"}, {"componentId": "crystal-0", "regionId": "crystal", "specMaterialId": "crystal", "profileId": "stone.natural", "status": "proceed"}, {"componentId": "rock-spire", "regionId": "rock", "specMaterialId": "rock", "profileId": "stone.natural", "status": "proceed"}, {"componentId": "cottage-body", "regionId": "wood", "specMaterialId": "wood", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "cottage-roof", "regionId": "roof", "specMaterialId": "roof-red", "profileId": "plastic.matte", "status": "proceed"}, {"componentId": "cabin-roof", "regionId": "roof", "specMaterialId": "roof-orange", "profileId": "plastic.matte", "status": "proceed"}, {"componentId": "path-2", "regionId": "paver", "specMaterialId": "path", "profileId": "stone.natural", "status": "proceed"}, {"componentId": "tree-0-crown", "regionId": "crown", "specMaterialId": "foliage", "profileId": "fabric.velvet", "status": "proceed"}, {"componentId": "cloud-1-0", "regionId": "cloud", "specMaterialId": "cloud", "profileId": "fabric.woven-matte", "status": "proceed"}, {"componentId": "pond", "regionId": "water", "specMaterialId": "water", "profileId": "plastic.glossy", "status": "proceed"}, {"componentId": "annex-roof", "regionId": "roof", "specMaterialId": "roof-grey", "profileId": "plastic.matte", "status": "proceed"}, {"componentId": "cabin-chimney", "regionId": "brick", "specMaterialId": "brick", "profileId": "stone.natural", "status": "proceed"}, {"componentId": "parasol-canopy", "regionId": "canopy", "specMaterialId": "cream", "profileId": "fabric.woven-matte", "status": "proceed"}, {"componentId": "gardenA-0", "regionId": "flowers", "specMaterialId": "flowers", "profileId": "fabric.velvet", "status": "proceed"}, {"componentId": "tree-0-trunk", "regionId": "bark", "specMaterialId": "bark", "profileId": "wood.unfinished", "status": "proceed"}, {"componentId": "tree-14-crown", "regionId": "crown", "specMaterialId": "foliage-cliff", "profileId": "fabric.velvet", "status": "proceed"}], "controlledViewsRequired": ["albedo-unlit", "environment-reflection", "grazing", "neutral-studio", "reference-beauty"]};
  root.userData.materialReferenceRegistry = "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json";

  const materialMap: Record<string, THREE.Material> = {};
  materialMap["grass"] = createSculptMaterial(
    "grass",
    {"id": "grass", "name": "Grass", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#AEBA40", "color": "#AEBA40", "albedo": {"dominant": "#AEBA40", "secondary": ["#8B9533", "#C8D649"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#AEBA40", "#8B9533", "#C8D649"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/material-evidence/pbr-00-grass/grass_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "grass-patches", "kind": "stain", "fadedMask": "lighter lawn patches", "region": "lawn interiors", "evidenceRef": "detail:rim-lip"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "fabric.velvet", "materialFamily": "fabric", "materialSubtype": "velvet", "materialFinish": "pile-sheen", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "fabric.velvet", "method": "family-subtype-finish", "confidence": 0.751, "sourceRefs": ["three.mesh-physical", "khronos.sheen", "google.filament-pbr"], "requiredMaps": ["map", "roughnessMap", "normalMap", "sheenColorMap"], "optionalMaps": ["sheenRoughnessMap", "aoMap"], "validationViews": ["neutral-studio", "grazing", "reference-beauty"]}, "sheen": {"base": 1.0, "variation": 0.0}, "sheenRoughness": {"base": 0.65, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/00-grass.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.751, "estimatedFidelity": 0.751, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-00-grass/grass_albedo.png", "url": "grass_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-00-grass/grass_roughness.png", "url": "grass_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-00-grass/grass_height.png", "url": "grass_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-00-grass/grass_normal.png", "url": "grass_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-00-grass/grass_ao.png", "url": "grass_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 120, "sourceHeight": 50, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 120, "height": 50}, "mask": {"backgroundColor": "#A6A936", "backgroundNoise": 8.124, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.08, "heightP90Gradient": 0.03094, "roughnessBase": 0.715, "roughnessVariation": 0.058, "normalStrength": 0.193, "blurRadius": 10}, "palette": ["#A8AC37", "#A4AB3A", "#A7AA34", "#A9AE3A", "#9DA636"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#A7A832", "#A7AA35", "#A6AB38", "#A5AB39", "#9DA433"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 156.8, "meanSaturation": 0.676, "gradientStrength": 0.031, "mottle": 0.003, "streakRatio": 1.22, "hueSpread": 0.0, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "island", "regionId": "grass", "crop": {"path": "sky-island-img2/material-evidence/00-grass.png", "bbox": {"x": 1192, "y": 594, "width": 120, "height": 50}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0016}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "island", "regionId": "grass", "materialId": null, "family": "fabric", "subtype": "velvet", "finish": "pile-sheen", "aliases": [], "confidence": 0.751, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["cliff"] = createSculptMaterial(
    "cliff",
    {"id": "cliff", "name": "Earth cliff", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#CB9E71", "color": "#CB9E71", "albedo": {"dominant": "#CB9E71", "secondary": ["#765139"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#CB9E71", "#765139"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.78, "map": "sky-island-img2/material-evidence/pbr-01-earth/cliff_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.45, "note": "darker crevices between facet columns"}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "cliff-shade-band", "kind": "stain", "dirtAmount": 0.35, "cavityBias": true, "region": "lower facets and recesses", "evidenceRef": "detail:cliff-tone-banding"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "stone.natural", "materialFamily": "stone", "materialSubtype": "natural", "materialFinish": "rough-or-polished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "stone.natural", "method": "family-subtype-finish", "confidence": 0.773, "sourceRefs": ["three.mesh-standard", "three.mesh-physical", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "displacementMap", "clearcoatMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "clearcoat": {"base": 0.0, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/01-earth.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.773, "estimatedFidelity": 0.773, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-01-earth/cliff_albedo.png", "url": "cliff_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-01-earth/cliff_roughness.png", "url": "cliff_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-01-earth/cliff_height.png", "url": "cliff_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-01-earth/cliff_normal.png", "url": "cliff_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-01-earth/cliff_ao.png", "url": "cliff_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 80, "sourceHeight": 80, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 80, "height": 80}, "mask": {"backgroundColor": "#654032", "backgroundNoise": 25.554, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.2534, "heightP90Gradient": 0.03937, "roughnessBase": 0.698, "roughnessVariation": 0.053, "normalStrength": 0.202, "blurRadius": 10}, "palette": ["#724A36", "#9B6A46", "#835F41", "#E1BB8A", "#603B2B"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#7F5239", "#815239", "#714A36", "#7A553C", "#B28D67"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 98.5, "meanSaturation": 0.523, "gradientStrength": 0.266, "mottle": 0.015, "streakRatio": 1.69, "hueSpread": 0.003, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "cliff", "regionId": "earth", "crop": {"path": "sky-island-img2/material-evidence/01-earth.png", "bbox": {"x": 1996, "y": 1000, "width": 80, "height": 80}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0017}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "cliff", "regionId": "earth", "materialId": null, "family": "stone", "subtype": "natural", "finish": "rough-or-polished", "aliases": [], "confidence": 0.773, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["crystal"] = createSculptMaterial(
    "crystal",
    {"id": "crystal", "name": "Crystal", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#EBEED6", "color": "#EBEED6", "albedo": {"dominant": "#EBEED6", "secondary": ["#BCBFAB", "#FFFFF6"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#EBEED6", "#BCBFAB", "#FFFFF6"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.78, "map": "sky-island-img2/material-evidence/pbr-02-crystal/crystal_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "stone.natural", "materialFamily": "stone", "materialSubtype": "natural", "materialFinish": "rough-or-polished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "stone.natural", "method": "family-subtype-finish", "confidence": 0.86, "sourceRefs": ["three.mesh-standard", "three.mesh-physical", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "displacementMap", "clearcoatMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "clearcoat": {"base": 0.0, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/02-crystal.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.86, "estimatedFidelity": 0.86, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-02-crystal/crystal_albedo.png", "url": "crystal_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-02-crystal/crystal_roughness.png", "url": "crystal_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-02-crystal/crystal_height.png", "url": "crystal_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-02-crystal/crystal_normal.png", "url": "crystal_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-02-crystal/crystal_ao.png", "url": "crystal_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 55, "sourceHeight": 140, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 55, "height": 140}, "mask": {"backgroundColor": "#C9AC84", "backgroundNoise": 112.969, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.8969}, "mapStats": {"valueRange": 0.4072, "heightP90Gradient": 0.02498, "roughnessBase": 0.691, "roughnessVariation": 0.05, "normalStrength": 0.186, "blurRadius": 10}, "palette": ["#E7C596", "#958965", "#FBE6C0", "#CBAF83", "#E8D1A7"]}, "warnings": ["single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#AF956C", "#C8AC81", "#CBB187", "#EDDCB9", "#F1E6C6"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 196.1, "meanSaturation": 0.29, "gradientStrength": 0.303, "mottle": 0.01, "streakRatio": 1.08, "hueSpread": 0.013, "specularFraction": 0.125}}, "materialEvidence": {"componentId": "crystal-0", "regionId": "crystal", "crop": {"path": "sky-island-img2/material-evidence/02-crystal.png", "bbox": {"x": 2244, "y": 950, "width": 55, "height": 140}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.002}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "crystal-0", "regionId": "crystal", "materialId": null, "family": "stone", "subtype": "natural", "finish": "rough-or-polished", "aliases": [], "confidence": 0.86, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["rock"] = createSculptMaterial(
    "rock",
    {"id": "rock", "name": "Grey rock", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#B7BCB2", "color": "#B7BCB2", "albedo": {"dominant": "#B7BCB2", "secondary": ["#92968E", "#D3D9CD"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#B7BCB2", "#92968E", "#D3D9CD"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.78, "map": "sky-island-img2/material-evidence/pbr-03-rock/rock_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "stone.natural", "materialFamily": "stone", "materialSubtype": "natural", "materialFinish": "rough-or-polished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "stone.natural", "method": "family-subtype-finish", "confidence": 0.756, "sourceRefs": ["three.mesh-standard", "three.mesh-physical", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "displacementMap", "clearcoatMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "clearcoat": {"base": 0.0, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/03-rock.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.756, "estimatedFidelity": 0.756, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-03-rock/rock_albedo.png", "url": "rock_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-03-rock/rock_roughness.png", "url": "rock_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-03-rock/rock_height.png", "url": "rock_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-03-rock/rock_normal.png", "url": "rock_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-03-rock/rock_ao.png", "url": "rock_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 55, "sourceHeight": 60, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 55, "height": 60}, "mask": {"backgroundColor": "#9EB58C", "backgroundNoise": 50.537, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.9145}, "mapStats": {"valueRange": 0.189, "heightP90Gradient": 0.04569, "roughnessBase": 0.7, "roughnessVariation": 0.066, "normalStrength": 0.21, "blurRadius": 10}, "palette": ["#A0AD86", "#98A47D", "#8A9872", "#AEB58E", "#CFD1AF"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#A5B692", "#A0AD86", "#9CA67F", "#9AA47D", "#C3C6A4"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 167.7, "meanSaturation": 0.221, "gradientStrength": 0.174, "mottle": 0.007, "streakRatio": 0.72, "hueSpread": 0.016, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "rock-spire", "regionId": "rock", "crop": {"path": "sky-island-img2/material-evidence/03-rock.png", "bbox": {"x": 1450, "y": 45, "width": 55, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0009}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "rock-spire", "regionId": "rock", "materialId": null, "family": "stone", "subtype": "natural", "finish": "rough-or-polished", "aliases": [], "confidence": 0.756, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["wood"] = createSculptMaterial(
    "wood",
    {"id": "wood", "name": "Wood", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#8C603D", "color": "#8C603D", "albedo": {"dominant": "#8C603D", "secondary": ["#704D30", "#A16F46"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#8C603D", "#704D30", "#A16F46"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/material-evidence/pbr-04-wood/wood_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.829, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/04-wood.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.829, "estimatedFidelity": 0.829, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-04-wood/wood_albedo.png", "url": "wood_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-04-wood/wood_roughness.png", "url": "wood_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-04-wood/wood_height.png", "url": "wood_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-04-wood/wood_normal.png", "url": "wood_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-04-wood/wood_ao.png", "url": "wood_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 70, "sourceHeight": 60, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 70, "height": 60}, "mask": {"backgroundColor": "#9A6843", "backgroundNoise": 91.406, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.989}, "mapStats": {"valueRange": 0.5339, "heightP90Gradient": 0.05451, "roughnessBase": 0.703, "roughnessVariation": 0.087, "normalStrength": 0.22, "blurRadius": 10}, "palette": ["#41302E", "#D39F72", "#563B30", "#B7835A", "#1C2020"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#C08C61", "#B2845F", "#503B34", "#44322E", "#352D28"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 92.8, "meanSaturation": 0.388, "gradientStrength": 0.434, "mottle": 0.03, "streakRatio": 1.18, "hueSpread": 0.092, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "cottage-body", "regionId": "wood", "crop": {"path": "sky-island-img2/material-evidence/04-wood.png", "bbox": {"x": 1600, "y": 714, "width": 70, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0011}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "cottage-body", "regionId": "wood", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.829, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["roof-orange"] = createSculptMaterial(
    "roof-orange",
    {"id": "roof-orange", "name": "Cabin roof", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#CC723F", "color": "#CC723F", "albedo": {"dominant": "#CC723F", "secondary": ["#A35B33", "#EA8349"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#CC723F", "#A35B33", "#EA8349"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "map": "sky-island-img2/material-evidence/pbr-06-roof/roof-orange_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "plastic.matte", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.matte", "method": "family-subtype-finish", "confidence": 0.787, "sourceRefs": ["three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/06-roof.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.787, "estimatedFidelity": 0.787, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-06-roof/roof-orange_albedo.png", "url": "roof-orange_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-06-roof/roof-orange_roughness.png", "url": "roof-orange_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-06-roof/roof-orange_height.png", "url": "roof-orange_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-06-roof/roof-orange_normal.png", "url": "roof-orange_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-06-roof/roof-orange_ao.png", "url": "roof-orange_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 90, "sourceHeight": 50, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 90, "height": 50}, "mask": {"backgroundColor": "#FCB572", "backgroundNoise": 9.434, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.3099, "heightP90Gradient": 0.21449, "roughnessBase": 0.762, "roughnessVariation": 0.204, "normalStrength": 0.408, "blurRadius": 10}, "palette": ["#FAB06C", "#FCBA78", "#BC6B2B", "#DF8F4F", "#FBE8B6"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#F1A25D", "#F3A764", "#F3AB68", "#F5B070", "#EFB77C"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 186.3, "meanSaturation": 0.567, "gradientStrength": 0.085, "mottle": 0.07, "streakRatio": 2.68, "hueSpread": 0.001, "specularFraction": 0.008}}, "materialEvidence": {"componentId": "cabin-roof", "regionId": "roof", "crop": {"path": "sky-island-img2/material-evidence/06-roof.png", "bbox": {"x": 887, "y": 388, "width": 90, "height": 50}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0012}, "observations": ["chromatic base-colour response", "directional surface frequency", "visible meso/micro variation", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "cabin-roof", "regionId": "roof", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "matte", "aliases": [], "confidence": 0.787, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["roof-red"] = createSculptMaterial(
    "roof-red",
    {"id": "roof-red", "name": "Cottage roof", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#BF5438", "color": "#BF5438", "albedo": {"dominant": "#BF5438", "secondary": ["#99432C", "#DB6040"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#BF5438", "#99432C", "#DB6040"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "map": "sky-island-img2/material-evidence/pbr-05-roof/roof-red_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "plastic.matte", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.matte", "method": "family-subtype-finish", "confidence": 0.751, "sourceRefs": ["three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/05-roof.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.751, "estimatedFidelity": 0.751, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-05-roof/roof-red_albedo.png", "url": "roof-red_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-05-roof/roof-red_roughness.png", "url": "roof-red_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-05-roof/roof-red_height.png", "url": "roof-red_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-05-roof/roof-red_normal.png", "url": "roof-red_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-05-roof/roof-red_ao.png", "url": "roof-red_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 100, "sourceHeight": 60, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 100, "height": 60}, "mask": {"backgroundColor": "#BD6335", "backgroundNoise": 91.005, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.1347, "heightP90Gradient": 0.16491, "roughnessBase": 0.765, "roughnessVariation": 0.187, "normalStrength": 0.35, "blurRadius": 10}, "palette": ["#C15C3B", "#B65436", "#A84B30", "#984328", "#E5AB5F"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#C27237", "#B85536", "#B35135", "#AC4E31", "#AA5836"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 110.2, "meanSaturation": 0.703, "gradientStrength": 0.113, "mottle": 0.024, "streakRatio": 1.79, "hueSpread": 0.006, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "cottage-roof", "regionId": "roof", "crop": {"path": "sky-island-img2/material-evidence/05-roof.png", "bbox": {"x": 1612, "y": 510, "width": 100, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0016}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "cottage-roof", "regionId": "roof", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "matte", "aliases": [], "confidence": 0.751, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["roof-grey"] = createSculptMaterial(
    "roof-grey",
    {"id": "roof-grey", "name": "Annex roof", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#D8D8D1", "color": "#D8D8D1", "albedo": {"dominant": "#D8D8D1", "secondary": ["#ADADA7", "#F9F9F0"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#D8D8D1", "#ADADA7", "#F9F9F0"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "map": "sky-island-img2/material-evidence/pbr-11-roof/roof-grey_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "plastic.matte", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.matte", "method": "family-subtype-finish", "confidence": 0.751, "sourceRefs": ["three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/11-roof.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.751, "estimatedFidelity": 0.751, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-11-roof/roof-grey_albedo.png", "url": "roof-grey_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-11-roof/roof-grey_roughness.png", "url": "roof-grey_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-11-roof/roof-grey_height.png", "url": "roof-grey_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-11-roof/roof-grey_normal.png", "url": "roof-grey_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-11-roof/roof-grey_ao.png", "url": "roof-grey_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 60, "sourceHeight": 30, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 60, "height": 30}, "mask": {"backgroundColor": "#A39477", "backgroundNoise": 34.147, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.08, "heightP90Gradient": 0.03462, "roughnessBase": 0.704, "roughnessVariation": 0.058, "normalStrength": 0.197, "blurRadius": 10}, "palette": ["#AFA081", "#B4A485", "#A7987B", "#ACA385", "#7C684C"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#A7977A", "#AE9D7F", "#B0A182", "#B1A384", "#9A876B"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 160.0, "meanSaturation": 0.259, "gradientStrength": 0.128, "mottle": 0.006, "streakRatio": 4.0, "hueSpread": 0.001, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "annex-roof", "regionId": "roof", "crop": {"path": "sky-island-img2/material-evidence/11-roof.png", "bbox": {"x": 1795, "y": 632, "width": 60, "height": 30}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0005}, "observations": ["chromatic base-colour response", "directional surface frequency", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "annex-roof", "regionId": "roof", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "matte", "aliases": [], "confidence": 0.751, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["brick"] = createSculptMaterial(
    "brick",
    {"id": "brick", "name": "Chimney brick", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#B2664C", "color": "#B2664C", "albedo": {"dominant": "#B2664C", "secondary": ["#8E513D", "#CD7557"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#B2664C", "#8E513D", "#CD7557"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.78, "map": "sky-island-img2/material-evidence/pbr-12-brick/brick_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "stone.natural", "materialFamily": "stone", "materialSubtype": "natural", "materialFinish": "rough-or-polished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "stone.natural", "method": "family-subtype-finish", "confidence": 0.829, "sourceRefs": ["three.mesh-standard", "three.mesh-physical", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "displacementMap", "clearcoatMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "clearcoat": {"base": 0.0, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/12-brick.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.829, "estimatedFidelity": 0.829, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-12-brick/brick_albedo.png", "url": "brick_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-12-brick/brick_roughness.png", "url": "brick_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-12-brick/brick_height.png", "url": "brick_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-12-brick/brick_normal.png", "url": "brick_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-12-brick/brick_ao.png", "url": "brick_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 22, "sourceHeight": 28, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 22, "height": 28}, "mask": {"backgroundColor": "#F6D1A6", "backgroundNoise": 60.042, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.9935}, "mapStats": {"valueRange": 0.651, "heightP90Gradient": 0.02679, "roughnessBase": 0.691, "roughnessVariation": 0.05, "normalStrength": 0.188, "blurRadius": 10}, "palette": ["#E6A46B", "#FCE4B2", "#823F2D", "#A0593B", "#F5B67B"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#FBE0AE", "#D6AB7D", "#BA7952", "#C0784F", "#B97650"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 159.2, "meanSaturation": 0.515, "gradientStrength": 0.386, "mottle": 0.011, "streakRatio": 0.85, "hueSpread": 0.014, "specularFraction": 0.059}}, "materialEvidence": {"componentId": "cabin-chimney", "regionId": "brick", "crop": {"path": "sky-island-img2/material-evidence/12-brick.png", "bbox": {"x": 950, "y": 326, "width": 22, "height": 28}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0002}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "cabin-chimney", "regionId": "brick", "materialId": null, "family": "stone", "subtype": "natural", "finish": "rough-or-polished", "aliases": [], "confidence": 0.829, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["water"] = createSculptMaterial(
    "water",
    {"id": "water", "name": "Pond water", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#8CD8D8", "color": "#8CD8D8", "albedo": {"dominant": "#8CD8D8", "secondary": ["#70ADAD", "#A1F9F9"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#8CD8D8", "#70ADAD", "#A1F9F9"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.28, "map": "sky-island-img2/material-evidence/pbr-10-water/water_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "plastic.glossy", "materialFamily": "plastic", "materialSubtype": "generic-polymer", "materialFinish": "glossy", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "plastic.glossy", "method": "family-subtype-finish", "confidence": 0.831, "sourceRefs": ["three.mesh-physical", "three.mesh-standard", "adobe.pbr-guide-1", "google.filament-pbr", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap"], "optionalMaps": ["normalMap", "clearcoatMap"], "validationViews": ["neutral-studio", "grazing", "environment-reflection", "reference-beauty"]}, "clearcoat": {"base": 0.2, "variation": 0.0}, "clearcoatRoughness": {"base": 0.18, "variation": 0.0}, "ior": {"base": 1.5, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/10-water.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.831, "estimatedFidelity": 0.831, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-10-water/water_albedo.png", "url": "water_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-10-water/water_roughness.png", "url": "water_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-10-water/water_height.png", "url": "water_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-10-water/water_normal.png", "url": "water_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-10-water/water_ao.png", "url": "water_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 45, "sourceHeight": 15, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 45, "height": 10}, "mask": {"backgroundColor": "#DCEFD4", "backgroundNoise": 99.83, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.2563}, "mapStats": {"valueRange": 0.1433, "heightP90Gradient": 0.06435, "roughnessBase": 0.68, "roughnessVariation": 0.112, "normalStrength": 0.232, "blurRadius": 10}, "palette": ["#DCD56B", "#CFD17D", "#E1ECB0", "#D6D559", "#ECD879"]}, "warnings": ["single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#DDD66A", "#DCDA7B", "#DCE7AF", "#DBEDC9", "#DCF1D6"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 221.5, "meanSaturation": 0.271, "gradientStrength": 0.11, "mottle": 0.008, "streakRatio": 2.5, "hueSpread": 0.006, "specularFraction": 0.16}}, "materialEvidence": {"componentId": "pond", "regionId": "water", "crop": {"path": "sky-island-img2/material-evidence/10-water.png", "bbox": {"x": 1346, "y": 900, "width": 45, "height": 15}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0002}, "observations": ["chromatic base-colour response", "directional surface frequency", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "pond", "regionId": "water", "materialId": null, "family": "plastic", "subtype": "generic-polymer", "finish": "glossy", "aliases": [], "confidence": 0.831, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["cream"] = createSculptMaterial(
    "cream",
    {"id": "cream", "name": "Parasol/table", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#EDE0BF", "color": "#EDE0BF", "albedo": {"dominant": "#EDE0BF", "secondary": ["#BDB399", "#FFFFDB"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#EDE0BF", "#BDB399", "#FFFFDB"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.85, "map": "sky-island-img2/material-evidence/pbr-13-canopy/cream_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "fabric.woven-matte", "materialFamily": "fabric", "materialSubtype": "woven", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "fabric.woven-matte", "method": "family-subtype-finish", "confidence": 0.716, "sourceRefs": ["three.mesh-physical", "three.texture", "khronos.sheen", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["sheenColorMap", "sheenRoughnessMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "sheen": {"base": 0.65, "variation": 0.0}, "sheenRoughness": {"base": 0.75, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/13-canopy.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.716, "estimatedFidelity": 0.716, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-13-canopy/cream_albedo.png", "url": "cream_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-13-canopy/cream_roughness.png", "url": "cream_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-13-canopy/cream_height.png", "url": "cream_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-13-canopy/cream_normal.png", "url": "cream_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-13-canopy/cream_ao.png", "url": "cream_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 45, "sourceHeight": 25, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 45, "height": 25}, "mask": {"backgroundColor": "#FCFCCE", "backgroundNoise": 8.307, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.08, "heightP90Gradient": 0.02293, "roughnessBase": 0.697, "roughnessVariation": 0.05, "normalStrength": 0.183, "blurRadius": 10}, "palette": ["#FDFBCD", "#FCFCD1", "#FCFDD5", "#FBF7C7", "#FBFDCD"]}, "warnings": ["foreground mask is tiny; material extraction is likely unreliable", "image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#F7F6CB", "#FCFACE", "#FCF8C9", "#FCFCCF", "#FCFCD2"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 246.2, "meanSaturation": 0.183, "gradientStrength": 0.024, "mottle": 0.002, "streakRatio": 1.78, "hueSpread": 0.001, "specularFraction": 0.996}}, "materialEvidence": {"componentId": "parasol-canopy", "regionId": "canopy", "crop": {"path": "sky-island-img2/material-evidence/13-canopy.png", "bbox": {"x": 1173, "y": 857, "width": 45, "height": 25}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0003}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "parasol-canopy", "regionId": "canopy", "materialId": null, "family": "fabric", "subtype": "woven", "finish": "matte", "aliases": [], "confidence": 0.716, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["flowers"] = createSculptMaterial(
    "flowers",
    {"id": "flowers", "name": "Flower clumps", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#D87260", "color": "#D87260", "albedo": {"dominant": "#D87260", "secondary": ["#AD5B4D", "#F9836F"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#D87260", "#AD5B4D", "#F9836F"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/material-evidence/pbr-14-flowers/flowers_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "fabric.velvet", "materialFamily": "fabric", "materialSubtype": "velvet", "materialFinish": "pile-sheen", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "fabric.velvet", "method": "family-subtype-finish", "confidence": 0.822, "sourceRefs": ["three.mesh-physical", "khronos.sheen", "google.filament-pbr"], "requiredMaps": ["map", "roughnessMap", "normalMap", "sheenColorMap"], "optionalMaps": ["sheenRoughnessMap", "aoMap"], "validationViews": ["neutral-studio", "grazing", "reference-beauty"]}, "sheen": {"base": 1.0, "variation": 0.0}, "sheenRoughness": {"base": 0.65, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/14-flowers.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.822, "estimatedFidelity": 0.822, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-14-flowers/flowers_albedo.png", "url": "flowers_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-14-flowers/flowers_roughness.png", "url": "flowers_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-14-flowers/flowers_height.png", "url": "flowers_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-14-flowers/flowers_normal.png", "url": "flowers_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-14-flowers/flowers_ao.png", "url": "flowers_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 55, "sourceHeight": 45, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 55, "height": 45}, "mask": {"backgroundColor": "#946E2D", "backgroundNoise": 77.544, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.4527, "heightP90Gradient": 0.10394, "roughnessBase": 0.773, "roughnessVariation": 0.169, "normalStrength": 0.278, "blurRadius": 10}, "palette": ["#605925", "#D68354", "#36381D", "#9D562E", "#888C3A"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "candy-coat", "recipe": {"metalness": 0.35, "roughness": 0.18, "clearcoat": 0.6, "clearcoatRoughness": 0.15, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 0.7, "anisotropy": 0.0, "procedural": "gradient-smoke"}, "palette": ["#998238", "#966F31", "#985F35", "#6D5431", "#52572F"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 103.0, "meanSaturation": 0.614, "gradientStrength": 0.236, "mottle": 0.061, "streakRatio": 1.26, "hueSpread": 0.084, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "gardenA-0", "regionId": "flowers", "crop": {"path": "sky-island-img2/material-evidence/14-flowers.png", "bbox": {"x": 918, "y": 714, "width": 55, "height": 45}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0006}, "observations": ["chromatic base-colour response", "visible meso/micro variation", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "gardenA-0", "regionId": "flowers", "materialId": null, "family": "fabric", "subtype": "velvet", "finish": "pile-sheen", "aliases": [], "confidence": 0.822, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["path"] = createSculptMaterial(
    "path",
    {"id": "path", "name": "Paver path", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#CAA97D", "color": "#CAA97D", "albedo": {"dominant": "#CAA97D", "secondary": ["#A18764", "#E8C38F"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#CAA97D", "#A18764", "#E8C38F"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.78, "map": "sky-island-img2/material-evidence/pbr-07-paver/path_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "paver-joints", "kind": "groove", "region": "cross joints every ~0.5", "evidenceRef": "detail:paver-joints"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "stone.natural", "materialFamily": "stone", "materialSubtype": "natural", "materialFinish": "rough-or-polished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "stone.natural", "method": "family-subtype-finish", "confidence": 0.733, "sourceRefs": ["three.mesh-standard", "three.mesh-physical", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "displacementMap", "clearcoatMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "clearcoat": {"base": 0.0, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/07-paver.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.733, "estimatedFidelity": 0.733, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-07-paver/path_albedo.png", "url": "path_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-07-paver/path_roughness.png", "url": "path_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-07-paver/path_height.png", "url": "path_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-07-paver/path_normal.png", "url": "path_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-07-paver/path_ao.png", "url": "path_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 30, "sourceHeight": 14, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 30, "height": 14}, "mask": {"backgroundColor": "#A89E7F", "backgroundNoise": 11.705, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.08, "heightP90Gradient": 0.0171, "roughnessBase": 0.693, "roughnessVariation": 0.05, "normalStrength": 0.176, "blurRadius": 10}, "palette": ["#A79779", "#AC9D80", "#AA9B7C", "#AEA082", "#9D8F73"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low value range weakens height/roughness inference"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#A29276", "#A79879", "#AA9B7C", "#AC9D7F", "#ADA081"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 155.7, "meanSaturation": 0.266, "gradientStrength": 0.05, "mottle": 0.002, "streakRatio": 2.22, "hueSpread": 0.0, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "path-2", "regionId": "paver", "crop": {"path": "sky-island-img2/material-evidence/07-paver.png", "bbox": {"x": 1796, "y": 626, "width": 30, "height": 14}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0001}, "observations": ["chromatic base-colour response", "directional surface frequency", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "path-2", "regionId": "paver", "materialId": null, "family": "stone", "subtype": "natural", "finish": "rough-or-polished", "aliases": [], "confidence": 0.733, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["bark"] = createSculptMaterial(
    "bark",
    {"id": "bark", "name": "Bark", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#66442B", "color": "#66442B", "albedo": {"dominant": "#66442B", "secondary": ["#513722", "#754F31"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#66442B", "#513722", "#754F31"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/material-evidence/pbr-15-bark/bark_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "wood.unfinished", "materialFamily": "wood", "materialSubtype": "generic", "materialFinish": "unfinished", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "wood.unfinished", "method": "family-subtype-finish", "confidence": 0.829, "sourceRefs": ["three.mesh-standard", "three.texture", "adobe.pbr-guide-1", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["aoMap", "anisotropyMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing"]}, "anisotropy": {"base": 0.12, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/15-bark.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.829, "estimatedFidelity": 0.829, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-15-bark/bark_albedo.png", "url": "bark_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-15-bark/bark_roughness.png", "url": "bark_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-15-bark/bark_height.png", "url": "bark_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-15-bark/bark_normal.png", "url": "bark_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-15-bark/bark_ao.png", "url": "bark_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 8, "sourceHeight": 40, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 8, "height": 40}, "mask": {"backgroundColor": "#6C6922", "backgroundNoise": 81.271, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.5752, "heightP90Gradient": 0.02562, "roughnessBase": 0.687, "roughnessVariation": 0.05, "normalStrength": 0.186, "blurRadius": 10}, "palette": ["#7C9223", "#442B23", "#B1BB40", "#2D2210", "#5F451C"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#3C2D1F", "#463422", "#5D4A23", "#8FA627", "#738021"], "paletteHueRisk": [], "gradientAxis": "vertical", "stats": {"meanLum": 93.7, "meanSaturation": 0.638, "gradientStrength": 0.426, "mottle": 0.006, "streakRatio": 0.41, "hueSpread": 0.09, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "tree-0-trunk", "regionId": "bark", "crop": {"path": "sky-island-img2/material-evidence/15-bark.png", "bbox": {"x": 1213, "y": 505, "width": 8, "height": 40}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0001}, "observations": ["chromatic base-colour response", "directional surface frequency", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "tree-0-trunk", "regionId": "bark", "materialId": null, "family": "wood", "subtype": "generic", "finish": "unfinished", "aliases": [], "confidence": 0.829, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["foliage"] = createSculptMaterial(
    "foliage",
    {"id": "foliage", "name": "Foliage", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#9CB43C", "color": "#9CB43C", "albedo": {"dominant": "#9CB43C", "secondary": ["#435A20"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#9CB43C", "#435A20"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/material-evidence/pbr-08-crown/foliage_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "crown-lit-top", "kind": "stain", "fadedMask": "yellow-green lit top", "region": "upper crown", "evidenceRef": "detail:foliage-tone"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "fabric.velvet", "materialFamily": "fabric", "materialSubtype": "velvet", "materialFinish": "pile-sheen", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "fabric.velvet", "method": "family-subtype-finish", "confidence": 0.758, "sourceRefs": ["three.mesh-physical", "khronos.sheen", "google.filament-pbr"], "requiredMaps": ["map", "roughnessMap", "normalMap", "sheenColorMap"], "optionalMaps": ["sheenRoughnessMap", "aoMap"], "validationViews": ["neutral-studio", "grazing", "reference-beauty"]}, "sheen": {"base": 1.0, "variation": 0.0}, "sheenRoughness": {"base": 0.65, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/08-crown.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.758, "estimatedFidelity": 0.758, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-08-crown/foliage_albedo.png", "url": "foliage_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-08-crown/foliage_roughness.png", "url": "foliage_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-08-crown/foliage_height.png", "url": "foliage_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-08-crown/foliage_normal.png", "url": "foliage_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-08-crown/foliage_ao.png", "url": "foliage_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 55, "sourceHeight": 85, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 55, "height": 85}, "mask": {"backgroundColor": "#768E23", "backgroundNoise": 34.655, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.307, "heightP90Gradient": 0.01591, "roughnessBase": 0.692, "roughnessVariation": 0.05, "normalStrength": 0.175, "blurRadius": 10}, "palette": ["#778925", "#8E9A2A", "#A4AD31", "#BBC13B", "#3D591C"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#718523", "#839329", "#9AA32D", "#909D2E", "#8DA02D"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 141.4, "meanSaturation": 0.717, "gradientStrength": 0.204, "mottle": 0.01, "streakRatio": 1.82, "hueSpread": 0.006, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "tree-0-crown", "regionId": "crown", "crop": {"path": "sky-island-img2/material-evidence/08-crown.png", "bbox": {"x": 1255, "y": 200, "width": 55, "height": 85}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0012}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "tree-0-crown", "regionId": "crown", "materialId": null, "family": "fabric", "subtype": "velvet", "finish": "pile-sheen", "aliases": [], "confidence": 0.758, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["foliage-cliff"] = createSculptMaterial(
    "foliage-cliff",
    {"id": "foliage-cliff", "name": "Cliff foliage", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#6B9E2D", "color": "#6B9E2D", "albedo": {"dominant": "#6B9E2D", "secondary": ["#557E24", "#7BB534"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#6B9E2D", "#557E24", "#7BB534"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.72, "map": "sky-island-img2/material-evidence/pbr-16-crown/foliage-cliff_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": false, "referenceMaterialId": "fabric.velvet", "materialFamily": "fabric", "materialSubtype": "velvet", "materialFinish": "pile-sheen", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "fabric.velvet", "method": "family-subtype-finish", "confidence": 0.829, "sourceRefs": ["three.mesh-physical", "khronos.sheen", "google.filament-pbr"], "requiredMaps": ["map", "roughnessMap", "normalMap", "sheenColorMap"], "optionalMaps": ["sheenRoughnessMap", "aoMap"], "validationViews": ["neutral-studio", "grazing", "reference-beauty"]}, "sheen": {"base": 1.0, "variation": 0.0}, "sheenRoughness": {"base": 0.65, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/16-crown.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.829, "estimatedFidelity": 0.829, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-16-crown/foliage-cliff_albedo.png", "url": "foliage-cliff_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-16-crown/foliage-cliff_roughness.png", "url": "foliage-cliff_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-16-crown/foliage-cliff_height.png", "url": "foliage-cliff_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-16-crown/foliage-cliff_normal.png", "url": "foliage-cliff_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-16-crown/foliage-cliff_ao.png", "url": "foliage-cliff_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 50, "sourceHeight": 45, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 50, "height": 45}, "mask": {"backgroundColor": "#6B8A27", "backgroundNoise": 112.521, "transparentPixelFraction": 0.0, "foregroundCoverage": 1.0}, "mapStats": {"valueRange": 0.4873, "heightP90Gradient": 0.02515, "roughnessBase": 0.705, "roughnessVariation": 0.05, "normalStrength": 0.186, "blurRadius": 10}, "palette": ["#2E5224", "#6A8B27", "#86A52E", "#4F7324", "#B0C73F"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#3A5924", "#496B26", "#638628", "#7B9C2C", "#9AB739"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 113.1, "meanSaturation": 0.675, "gradientStrength": 0.34, "mottle": 0.015, "streakRatio": 1.08, "hueSpread": 0.03, "specularFraction": 0.0}}, "materialEvidence": {"componentId": "tree-14-crown", "regionId": "crown", "crop": {"path": "sky-island-img2/material-evidence/16-crown.png", "bbox": {"x": 1755, "y": 1112, "width": 50, "height": 45}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0006}, "observations": ["chromatic base-colour response", "strong image-space gradient; verify it is material pattern, not lighting", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "tree-14-crown", "regionId": "crown", "materialId": null, "family": "fabric", "subtype": "velvet", "finish": "pile-sheen", "aliases": [], "confidence": 0.829, "source": "vision"}, "alternatives": []}},
    options
  );
  materialMap["cloud"] = createSculptMaterial(
    "cloud",
    {"id": "cloud", "name": "Cloud", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#F2EDE0", "color": "#F2EDE0", "albedo": {"dominant": "#F2EDE0", "secondary": ["#C1BDB3", "#FFFFFF"], "samplingNotes": "From round-2 colour trace of the reference."}, "colorVariation": {"palette": ["#F2EDE0", "#C1BDB3", "#FFFFFF"], "pattern": "mottled", "amplitude": 0.15, "heightCorrelation": 0.3}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12.0, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56.0, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.85, "map": "sky-island-img2/material-evidence/pbr-09-cloud/cloud_roughness.png", "variation": 0.08}, "metalness": {"base": 0.0, "variation": 0.0}, "normal": {"pattern": "derived-from-independent-height-field", "strength": 0.35, "scale": 24.0, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0.0, "scale": 1.0}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.25, "contactShadowBias": 0.35, "notes": "Darken creases, seams, intersections, and recessed local features."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "flatShading": true, "referenceMaterialId": "fabric.woven-matte", "materialFamily": "fabric", "materialSubtype": "woven", "materialFinish": "matte", "materialReference": {"registry": "~/.img2threejs/releases/6717911d843785cbd9c7f5dadc2f1730c4fc4830/img2threejs/docs/materials/material-reference.json", "profileId": "fabric.woven-matte", "method": "family-subtype-finish", "confidence": 0.753, "sourceRefs": ["three.mesh-physical", "three.texture", "khronos.sheen", "mit.material-recognition"], "requiredMaps": ["map", "roughnessMap", "normalMap"], "optionalMaps": ["sheenColorMap", "sheenRoughnessMap", "aoMap"], "validationViews": ["albedo-unlit", "neutral-studio", "grazing", "reference-beauty"]}, "sheen": {"base": 0.65, "variation": 0.0}, "sheenRoughness": {"base": 0.75, "variation": 0.0}, "referencePbr": {"version": "1.0", "sourceImage": "sky-island-img2/material-evidence/09-cloud.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.753, "estimatedFidelity": 0.753, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "sky-island-img2/material-evidence/pbr-09-cloud/cloud_albedo.png", "url": "cloud_albedo.png", "channel": "albedo", "source": "reference-pixel-extraction"}, "roughness": {"path": "sky-island-img2/material-evidence/pbr-09-cloud/cloud_roughness.png", "url": "cloud_roughness.png", "channel": "roughness", "source": "reference-pixel-extraction"}, "height": {"path": "sky-island-img2/material-evidence/pbr-09-cloud/cloud_height.png", "url": "cloud_height.png", "channel": "height", "source": "reference-pixel-extraction"}, "normal": {"path": "sky-island-img2/material-evidence/pbr-09-cloud/cloud_normal.png", "url": "cloud_normal.png", "channel": "normal", "source": "reference-pixel-extraction"}, "ao": {"path": "sky-island-img2/material-evidence/pbr-09-cloud/cloud_ao.png", "url": "cloud_ao.png", "channel": "ao", "source": "reference-pixel-extraction"}}, "diagnostics": {"sourceWidth": 150, "sourceHeight": 100, "mapSize": 512, "cropBBoxPixels": {"x": 0, "y": 0, "width": 150, "height": 100}, "mask": {"backgroundColor": "#E3CEA9", "backgroundNoise": 74.84, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.9271}, "mapStats": {"valueRange": 0.2423, "heightP90Gradient": 0.01723, "roughnessBase": 0.695, "roughnessVariation": 0.05, "normalStrength": 0.176, "blurRadius": 10}, "palette": ["#B4A783", "#F0E0BE", "#BCB18D", "#CFB892", "#E4CEAA"]}, "warnings": ["image is not clearly isolated from background; using most pixels as material evidence", "object/background separation is weak", "single-image inverse rendering cannot prove true physical PBR; confidence is capped"]}, "textureAnalysis": {"finishClass": "painted-metal", "recipe": {"metalness": 0.0, "roughness": 0.5, "clearcoat": 1.0, "clearcoatRoughness": 0.05, "transmission": 0.0, "ior": 1.5, "envMapIntensity": 1.0, "anisotropy": 0.0, "procedural": "flat-clearcoat"}, "palette": ["#D6C9A6", "#D8CAA8", "#DFC8A2", "#BDB18E", "#CEC5A3"], "paletteHueRisk": [], "gradientAxis": "horizontal", "stats": {"meanLum": 194.1, "meanSaturation": 0.244, "gradientStrength": 0.145, "mottle": 0.009, "streakRatio": 1.28, "hueSpread": 0.003, "specularFraction": 0.073}}, "materialEvidence": {"componentId": "cloud-1-0", "regionId": "cloud", "crop": {"path": "sky-island-img2/material-evidence/09-cloud.png", "bbox": {"x": 1887, "y": 153, "width": 150, "height": 100}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0039}, "observations": ["chromatic base-colour response", "single-image PBR inference requires controlled render validation"], "hypothesis": {"componentId": "cloud-1-0", "regionId": "cloud", "materialId": null, "family": "fabric", "subtype": "woven", "finish": "matte", "aliases": [], "confidence": 0.753, "source": "vision"}, "alternatives": []}},
    options
  );

  const nodes: Record<string, THREE.Object3D> = { root };
  const meshes: Record<string, THREE.Mesh> = {};
  const sockets: Record<string, THREE.Object3D> = {};
  const colliders: Record<string, unknown> = {};
  const destructionGroups: Record<string, THREE.Object3D[]> = {};

  const endpoint_cliff_0 = makeAttachmentEndpoint(null);
  const node_cliff_0 = new THREE.Group();
  node_cliff_0.name = "Faceted earth underside__pivot";
  node_cliff_0.scale.set(1, 1, 1);
  if (endpoint_cliff_0) {
    node_cliff_0.position.copy(endpoint_cliff_0.start);
    node_cliff_0.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cliff_0.position.set(4.416, 0.0, -3.696);
    node_cliff_0.rotation.set(0.0, 0.0, 0.0);
  }
  node_cliff_0.userData.sculptComponent = {"id": "cliff", "name": "Faceted earth underside", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.6, "primitive": "lathe", "topologyClass": "continuous-sculpt", "topologyRationale": "Inverted faceted cone; decision D1: revolved profile, stretched to rim extents, 9 facets.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "latheProfile": {"points": [[0.0, -1.0481], [0.08, -0.9481], [0.22, -0.7681], [0.36, -0.5481], [0.45, -0.3481], [0.48, -0.1681], [0.5, -0.0481]], "segments": 9}}, "parent": null, "attachment": null, "dimensions": {"width": 28.632659999999998, "height": 11.429000000000002, "depth": 31.654980000000002, "units": "world", "confidence": 0.6}, "transform": {"position": [4.416, 0.0, -3.696], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cliff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cliff"}, "material": "cliff", "materialLayers": ["cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "cliff-facets", "kind": "ridge", "mapsTo": "cliff.latheProfile.segments"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "cliff"}, "materialRegions": [{"regionId": "earth", "materialId": "cliff", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/01-earth.png", "bbox": {"x": 1996, "y": 1000, "width": 80, "height": 80}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0017}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(203, 158, 113, 1.0)", "secondaryAlbedo": "rgba(155, 106, 70, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "full-object", "note": ""}};
  node_cliff_0.userData.actionProfile = {"animationRole": "root", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cliff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cliff"};
  (nodes["root"] ?? root).add(node_cliff_0);
  nodes["cliff"] = node_cliff_0;
  const mesh_cliff_0Geometry = endpoint_cliff_0
    ? new THREE.CylinderGeometry(endpoint_cliff_0.endRadius, endpoint_cliff_0.baseRadius, endpoint_cliff_0.length, 32, 12)
    : buildLatheGeometry({"points": [[0.0, -1.0481], [0.08, -0.9481], [0.22, -0.7681], [0.36, -0.5481], [0.45, -0.3481], [0.48, -0.1681], [0.5, -0.0481]], "segments": 9});
  if (!endpoint_cliff_0) {
    mesh_cliff_0Geometry.scale(28.632659999999998, 11.429000000000002, 31.654980000000002);
  }
  const mesh_cliff_0 = new THREE.Mesh(
    mesh_cliff_0Geometry,
    materialMap["cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cliff_0.name = "Faceted earth underside";
  if (endpoint_cliff_0) {
    mesh_cliff_0.position.copy(endpoint_cliff_0.midpoint);
    mesh_cliff_0.quaternion.copy(endpoint_cliff_0.quaternion);
  }
  mesh_cliff_0.castShadow = options.castShadow ?? true;
  mesh_cliff_0.receiveShadow = options.receiveShadow ?? true;
  mesh_cliff_0.userData.sculptComponent = {"id": "cliff", "name": "Faceted earth underside", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.6, "primitive": "lathe", "topologyClass": "continuous-sculpt", "topologyRationale": "Inverted faceted cone; decision D1: revolved profile, stretched to rim extents, 9 facets.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "latheProfile": {"points": [[0.0, -1.0481], [0.08, -0.9481], [0.22, -0.7681], [0.36, -0.5481], [0.45, -0.3481], [0.48, -0.1681], [0.5, -0.0481]], "segments": 9}}, "parent": null, "attachment": null, "dimensions": {"width": 28.632659999999998, "height": 11.429000000000002, "depth": 31.654980000000002, "units": "world", "confidence": 0.6}, "transform": {"position": [4.416, 0.0, -3.696], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cliff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cliff"}, "material": "cliff", "materialLayers": ["cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "cliff-facets", "kind": "ridge", "mapsTo": "cliff.latheProfile.segments"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "cliff"}, "materialRegions": [{"regionId": "earth", "materialId": "cliff", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/01-earth.png", "bbox": {"x": 1996, "y": 1000, "width": 80, "height": 80}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0017}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(203, 158, 113, 1.0)", "secondaryAlbedo": "rgba(155, 106, 70, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "full-object", "note": ""}};
  node_cliff_0.add(mesh_cliff_0);
  meshes["cliff"] = mesh_cliff_0;
  colliders["cliff"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cliff"] ??= [];
  destructionGroups["cliff"].push(node_cliff_0);

  const endpoint_island_1 = makeAttachmentEndpoint(null);
  const node_island_1 = new THREE.Group();
  node_island_1.name = "Grass top plate__pivot";
  node_island_1.scale.set(1, 1, 1);
  if (endpoint_island_1) {
    node_island_1.position.copy(endpoint_island_1.start);
    node_island_1.rotation.set(-1.5707963267948966, 0.0, 0.0);
  } else {
    node_island_1.position.set(0.0, -0.6, 0.0);
    node_island_1.rotation.set(-1.5707963267948966, 0.0, 0.0);
  }
  node_island_1.userData.sculptComponent = {"id": "island", "name": "Grass top plate", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.85, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Planar plate with an organic traced outline: extrude the observed rim polygon.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "round", "bevelRadius": 0.15, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-15.111, 3.951], [-15.017, 3.11], [-14.923, 2.27], [-14.827, 1.429], [-14.727, 0.59], [-14.624, -0.25], [-14.514, -1.089], [-14.399, -1.926], [-14.276, -2.763], [-14.144, -3.598], [-14.002, -4.432], [-13.849, -5.264], [-13.685, -6.094], [-13.509, -6.921], [-13.32, -7.745], [-13.121, -8.567], [-12.912, -9.387], [-12.696, -10.205], [-12.476, -11.021], [-11.997, -11.65], [-11.295, -12.117], [-10.574, -12.557], [-9.867, -13.019], [-9.141, -13.451], [-8.321, -13.476], [-7.52, -13.301], [-6.754, -13.363], [-5.972, -13.416], [-5.144, -13.532], [-4.303, -13.522], [-3.459, -13.488], [-2.618, -13.471], [-1.778, -13.384], [-0.987, -13.366], [-0.331, -13.899], [0.353, -14.396], [1.037, -14.893], [1.782, -15.206], [2.427, -14.661], [3.202, -14.433], [4.021, -14.335], [4.811, -14.572], [5.652, -14.573], [6.463, -14.351], [7.234, -14.002], [8.006, -13.656], [8.837, -13.543], [9.646, -13.642], [10.449, -13.807], [11.281, -13.673], [11.662, -12.937], [11.932, -12.136], [12.202, -11.334], [12.472, -10.533], [12.742, -9.731], [13.012, -8.93], [13.282, -8.128], [13.511, -7.315], [13.608, -6.475], [13.695, -5.634], [13.781, -4.793], [13.868, -3.951], [13.955, -3.11], [14.041, -2.269], [14.106, -1.426], [14.076, -0.581], [14.035, 0.264], [13.994, 1.109], [13.953, 1.954], [13.911, 2.798], [13.87, 3.643], [13.829, 4.488], [13.788, 5.333], [13.741, 6.177], [13.385, 6.93], [12.919, 7.636], [12.453, 8.342], [11.988, 9.048], [11.522, 9.754], [11.057, 10.46], [10.591, 11.166], [10.125, 11.872], [9.66, 12.578], [9.194, 13.284], [8.728, 13.99], [8.126, 14.564], [7.327, 14.839], [6.525, 15.109], [5.724, 15.379], [4.922, 15.649], [4.121, 15.919], [3.319, 16.189], [2.518, 16.459], [1.716, 16.729], [0.915, 16.999], [0.096, 17.017], [-0.709, 16.758], [-1.513, 16.497], [-2.318, 16.236], [-3.122, 15.975], [-3.927, 15.714], [-4.731, 15.453], [-5.536, 15.193], [-6.34, 14.932], [-7.144, 14.668], [-7.836, 14.201], [-8.407, 13.578], [-8.978, 12.954], [-9.549, 12.33], [-10.12, 11.706], [-10.692, 11.083], [-11.263, 10.459], [-11.834, 9.835], [-12.338, 9.159], [-12.749, 8.419], [-13.16, 7.68], [-13.571, 6.941], [-13.982, 6.202], [-14.394, 5.463], [-14.805, 4.724]], "depth": 0.6}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "butt", "localStart": [0, -0.6, 0], "localEnd": [0, -0.6, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.85}, "transform": {"position": [0, -0.6, 0], "rotation": [-1.5707963267948966, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "island", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "island"}, "material": "grass", "materialLayers": ["grass"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "rim-lip", "kind": "ridge", "mapsTo": "island.edgeTreatment"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "grass"}, "materialRegions": [{"regionId": "grass", "materialId": "grass", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/00-grass.png", "bbox": {"x": 1192, "y": 594, "width": 120, "height": 50}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0016}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(174, 186, 64, 1.0)", "secondaryAlbedo": "rgba(164, 171, 58, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "full-object", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_island_1.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "island", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "island"};
  (nodes["cliff"] ?? root).add(node_island_1);
  nodes["island"] = node_island_1;
  const mesh_island_1Geometry = endpoint_island_1
    ? new THREE.CylinderGeometry(endpoint_island_1.endRadius, endpoint_island_1.baseRadius, endpoint_island_1.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-15.111, 3.951], [-15.017, 3.11], [-14.923, 2.27], [-14.827, 1.429], [-14.727, 0.59], [-14.624, -0.25], [-14.514, -1.089], [-14.399, -1.926], [-14.276, -2.763], [-14.144, -3.598], [-14.002, -4.432], [-13.849, -5.264], [-13.685, -6.094], [-13.509, -6.921], [-13.32, -7.745], [-13.121, -8.567], [-12.912, -9.387], [-12.696, -10.205], [-12.476, -11.021], [-11.997, -11.65], [-11.295, -12.117], [-10.574, -12.557], [-9.867, -13.019], [-9.141, -13.451], [-8.321, -13.476], [-7.52, -13.301], [-6.754, -13.363], [-5.972, -13.416], [-5.144, -13.532], [-4.303, -13.522], [-3.459, -13.488], [-2.618, -13.471], [-1.778, -13.384], [-0.987, -13.366], [-0.331, -13.899], [0.353, -14.396], [1.037, -14.893], [1.782, -15.206], [2.427, -14.661], [3.202, -14.433], [4.021, -14.335], [4.811, -14.572], [5.652, -14.573], [6.463, -14.351], [7.234, -14.002], [8.006, -13.656], [8.837, -13.543], [9.646, -13.642], [10.449, -13.807], [11.281, -13.673], [11.662, -12.937], [11.932, -12.136], [12.202, -11.334], [12.472, -10.533], [12.742, -9.731], [13.012, -8.93], [13.282, -8.128], [13.511, -7.315], [13.608, -6.475], [13.695, -5.634], [13.781, -4.793], [13.868, -3.951], [13.955, -3.11], [14.041, -2.269], [14.106, -1.426], [14.076, -0.581], [14.035, 0.264], [13.994, 1.109], [13.953, 1.954], [13.911, 2.798], [13.87, 3.643], [13.829, 4.488], [13.788, 5.333], [13.741, 6.177], [13.385, 6.93], [12.919, 7.636], [12.453, 8.342], [11.988, 9.048], [11.522, 9.754], [11.057, 10.46], [10.591, 11.166], [10.125, 11.872], [9.66, 12.578], [9.194, 13.284], [8.728, 13.99], [8.126, 14.564], [7.327, 14.839], [6.525, 15.109], [5.724, 15.379], [4.922, 15.649], [4.121, 15.919], [3.319, 16.189], [2.518, 16.459], [1.716, 16.729], [0.915, 16.999], [0.096, 17.017], [-0.709, 16.758], [-1.513, 16.497], [-2.318, 16.236], [-3.122, 15.975], [-3.927, 15.714], [-4.731, 15.453], [-5.536, 15.193], [-6.34, 14.932], [-7.144, 14.668], [-7.836, 14.201], [-8.407, 13.578], [-8.978, 12.954], [-9.549, 12.33], [-10.12, 11.706], [-10.692, 11.083], [-11.263, 10.459], [-11.834, 9.835], [-12.338, 9.159], [-12.749, 8.419], [-13.16, 7.68], [-13.571, 6.941], [-13.982, 6.202], [-14.394, 5.463], [-14.805, 4.724]], "depth": 0.6});
  if (!endpoint_island_1) {
    mesh_island_1Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_island_1 = new THREE.Mesh(
    mesh_island_1Geometry,
    materialMap["grass"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_island_1.name = "Grass top plate";
  if (endpoint_island_1) {
    mesh_island_1.position.copy(endpoint_island_1.midpoint);
    mesh_island_1.quaternion.copy(endpoint_island_1.quaternion);
  }
  mesh_island_1.castShadow = options.castShadow ?? true;
  mesh_island_1.receiveShadow = options.receiveShadow ?? true;
  mesh_island_1.userData.sculptComponent = {"id": "island", "name": "Grass top plate", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.85, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Planar plate with an organic traced outline: extrude the observed rim polygon.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "round", "bevelRadius": 0.15, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-15.111, 3.951], [-15.017, 3.11], [-14.923, 2.27], [-14.827, 1.429], [-14.727, 0.59], [-14.624, -0.25], [-14.514, -1.089], [-14.399, -1.926], [-14.276, -2.763], [-14.144, -3.598], [-14.002, -4.432], [-13.849, -5.264], [-13.685, -6.094], [-13.509, -6.921], [-13.32, -7.745], [-13.121, -8.567], [-12.912, -9.387], [-12.696, -10.205], [-12.476, -11.021], [-11.997, -11.65], [-11.295, -12.117], [-10.574, -12.557], [-9.867, -13.019], [-9.141, -13.451], [-8.321, -13.476], [-7.52, -13.301], [-6.754, -13.363], [-5.972, -13.416], [-5.144, -13.532], [-4.303, -13.522], [-3.459, -13.488], [-2.618, -13.471], [-1.778, -13.384], [-0.987, -13.366], [-0.331, -13.899], [0.353, -14.396], [1.037, -14.893], [1.782, -15.206], [2.427, -14.661], [3.202, -14.433], [4.021, -14.335], [4.811, -14.572], [5.652, -14.573], [6.463, -14.351], [7.234, -14.002], [8.006, -13.656], [8.837, -13.543], [9.646, -13.642], [10.449, -13.807], [11.281, -13.673], [11.662, -12.937], [11.932, -12.136], [12.202, -11.334], [12.472, -10.533], [12.742, -9.731], [13.012, -8.93], [13.282, -8.128], [13.511, -7.315], [13.608, -6.475], [13.695, -5.634], [13.781, -4.793], [13.868, -3.951], [13.955, -3.11], [14.041, -2.269], [14.106, -1.426], [14.076, -0.581], [14.035, 0.264], [13.994, 1.109], [13.953, 1.954], [13.911, 2.798], [13.87, 3.643], [13.829, 4.488], [13.788, 5.333], [13.741, 6.177], [13.385, 6.93], [12.919, 7.636], [12.453, 8.342], [11.988, 9.048], [11.522, 9.754], [11.057, 10.46], [10.591, 11.166], [10.125, 11.872], [9.66, 12.578], [9.194, 13.284], [8.728, 13.99], [8.126, 14.564], [7.327, 14.839], [6.525, 15.109], [5.724, 15.379], [4.922, 15.649], [4.121, 15.919], [3.319, 16.189], [2.518, 16.459], [1.716, 16.729], [0.915, 16.999], [0.096, 17.017], [-0.709, 16.758], [-1.513, 16.497], [-2.318, 16.236], [-3.122, 15.975], [-3.927, 15.714], [-4.731, 15.453], [-5.536, 15.193], [-6.34, 14.932], [-7.144, 14.668], [-7.836, 14.201], [-8.407, 13.578], [-8.978, 12.954], [-9.549, 12.33], [-10.12, 11.706], [-10.692, 11.083], [-11.263, 10.459], [-11.834, 9.835], [-12.338, 9.159], [-12.749, 8.419], [-13.16, 7.68], [-13.571, 6.941], [-13.982, 6.202], [-14.394, 5.463], [-14.805, 4.724]], "depth": 0.6}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "butt", "localStart": [0, -0.6, 0], "localEnd": [0, -0.6, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.85}, "transform": {"position": [0, -0.6, 0], "rotation": [-1.5707963267948966, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "island", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "island"}, "material": "grass", "materialLayers": ["grass"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "rim-lip", "kind": "ridge", "mapsTo": "island.edgeTreatment"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "grass"}, "materialRegions": [{"regionId": "grass", "materialId": "grass", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/00-grass.png", "bbox": {"x": 1192, "y": 594, "width": 120, "height": 50}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0016}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(174, 186, 64, 1.0)", "secondaryAlbedo": "rgba(164, 171, 58, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "full-object", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_island_1.add(mesh_island_1);
  meshes["island"] = mesh_island_1;
  colliders["island"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["island"] ??= [];
  destructionGroups["island"].push(node_island_1);

  const attachment_rock_spire_2 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.405999999999999, 4.396, -5.699], "localEnd": [7.405999999999999, 4.396, -5.699], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_rock_spire_2 = makeAttachmentEndpoint(attachment_rock_spire_2);
  const node_rock_spire_2 = new THREE.Group();
  node_rock_spire_2.name = "Back rock spire__pivot";
  node_rock_spire_2.scale.set(1, 1, 1);
  if (endpoint_rock_spire_2) {
    node_rock_spire_2.position.copy(endpoint_rock_spire_2.start);
    node_rock_spire_2.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rock_spire_2.position.set(7.405999999999999, 4.396, -5.699);
    node_rock_spire_2.rotation.set(0.0, 0.0, 0.0);
  }
  node_rock_spire_2.userData.sculptComponent = {"id": "rock-spire", "name": "Back rock spire", "level": "macro", "role": "body", "importance": 0.9, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "cone chosen from the observed form of Back rock spire.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.405999999999999, 4.396, -5.699], "localEnd": [7.405999999999999, 4.396, -5.699], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 6.485, "height": 10.1108, "depth": 5.188000000000001, "units": "world", "confidence": 0.7}, "transform": {"position": [7.405999999999999, 4.396, -5.699], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rock-spire", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rock-spire"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:rock-spire"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "rock"}, "materialRegions": [{"regionId": "rock", "materialId": "rock", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/03-rock.png", "bbox": {"x": 1450, "y": 45, "width": 55, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0009}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:rock-spire", "note": ""}};
  node_rock_spire_2.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rock-spire", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rock-spire"};
  (nodes["cliff"] ?? root).add(node_rock_spire_2);
  nodes["rock-spire"] = node_rock_spire_2;
  const mesh_rock_spire_2Geometry = endpoint_rock_spire_2
    ? new THREE.CylinderGeometry(endpoint_rock_spire_2.endRadius, endpoint_rock_spire_2.baseRadius, endpoint_rock_spire_2.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_rock_spire_2) {
    mesh_rock_spire_2Geometry.scale(6.485, 10.1108, 5.188000000000001);
  }
  const mesh_rock_spire_2 = new THREE.Mesh(
    mesh_rock_spire_2Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rock_spire_2.name = "Back rock spire";
  if (endpoint_rock_spire_2) {
    mesh_rock_spire_2.position.copy(endpoint_rock_spire_2.midpoint);
    mesh_rock_spire_2.quaternion.copy(endpoint_rock_spire_2.quaternion);
  }
  mesh_rock_spire_2.castShadow = options.castShadow ?? true;
  mesh_rock_spire_2.receiveShadow = options.receiveShadow ?? true;
  mesh_rock_spire_2.userData.sculptComponent = {"id": "rock-spire", "name": "Back rock spire", "level": "macro", "role": "body", "importance": 0.9, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "cone chosen from the observed form of Back rock spire.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.405999999999999, 4.396, -5.699], "localEnd": [7.405999999999999, 4.396, -5.699], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 6.485, "height": 10.1108, "depth": 5.188000000000001, "units": "world", "confidence": 0.7}, "transform": {"position": [7.405999999999999, 4.396, -5.699], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rock-spire", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rock-spire"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:rock-spire"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "rock"}, "materialRegions": [{"regionId": "rock", "materialId": "rock", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/03-rock.png", "bbox": {"x": 1450, "y": 45, "width": 55, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0009}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:rock-spire", "note": ""}};
  node_rock_spire_2.add(mesh_rock_spire_2);
  meshes["rock-spire"] = mesh_rock_spire_2;
  colliders["rock-spire"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rock-spire"] ??= [];
  destructionGroups["rock-spire"].push(node_rock_spire_2);

  const endpoint_rockL1_0_3 = makeAttachmentEndpoint(null);
  const node_rockL1_0_3 = new THREE.Group();
  node_rockL1_0_3.name = "Outcrop rockL1 boulder 0__pivot";
  node_rockL1_0_3.scale.set(1, 1, 1);
  if (endpoint_rockL1_0_3) {
    node_rockL1_0_3.position.copy(endpoint_rockL1_0_3.start);
    node_rockL1_0_3.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockL1_0_3.position.set(-9.365, 0.94675, -3.8669999999999995);
    node_rockL1_0_3.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockL1_0_3.userData.sculptComponent = {"id": "rockL1-0", "name": "Outcrop rockL1 boulder 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL1 boulder 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-9.365, 0.94675, -3.8669999999999995], "localEnd": [-9.365, 0.94675, -3.8669999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9837500000000001, "height": 2.705, "depth": 1.8515, "units": "world", "confidence": 0.7}, "transform": {"position": [-9.365, 0.94675, -3.8669999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-0"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL1_0_3.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-0"};
  (nodes["cliff"] ?? root).add(node_rockL1_0_3);
  nodes["rockL1-0"] = node_rockL1_0_3;
  const mesh_rockL1_0_3Geometry = endpoint_rockL1_0_3
    ? new THREE.CylinderGeometry(endpoint_rockL1_0_3.endRadius, endpoint_rockL1_0_3.baseRadius, endpoint_rockL1_0_3.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockL1_0_3) {
    mesh_rockL1_0_3Geometry.scale(1.9837500000000001, 2.705, 1.8515);
  }
  const mesh_rockL1_0_3 = new THREE.Mesh(
    mesh_rockL1_0_3Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockL1_0_3.name = "Outcrop rockL1 boulder 0";
  if (endpoint_rockL1_0_3) {
    mesh_rockL1_0_3.position.copy(endpoint_rockL1_0_3.midpoint);
    mesh_rockL1_0_3.quaternion.copy(endpoint_rockL1_0_3.quaternion);
  }
  mesh_rockL1_0_3.castShadow = options.castShadow ?? true;
  mesh_rockL1_0_3.receiveShadow = options.receiveShadow ?? true;
  mesh_rockL1_0_3.userData.sculptComponent = {"id": "rockL1-0", "name": "Outcrop rockL1 boulder 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL1 boulder 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-9.365, 0.94675, -3.8669999999999995], "localEnd": [-9.365, 0.94675, -3.8669999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9837500000000001, "height": 2.705, "depth": 1.8515, "units": "world", "confidence": 0.7}, "transform": {"position": [-9.365, 0.94675, -3.8669999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-0"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL1_0_3.add(mesh_rockL1_0_3);
  meshes["rockL1-0"] = mesh_rockL1_0_3;
  colliders["rockL1-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockL1-0"] ??= [];
  destructionGroups["rockL1-0"].push(node_rockL1_0_3);

  const endpoint_rockL1_1_4 = makeAttachmentEndpoint(null);
  const node_rockL1_1_4 = new THREE.Group();
  node_rockL1_1_4.name = "Outcrop rockL1 boulder 1__pivot";
  node_rockL1_1_4.scale.set(1, 1, 1);
  if (endpoint_rockL1_1_4) {
    node_rockL1_1_4.position.copy(endpoint_rockL1_1_4.start);
    node_rockL1_1_4.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockL1_1_4.position.set(-10.267907662759914, 0.94675, -3.3490743800106753);
    node_rockL1_1_4.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockL1_1_4.userData.sculptComponent = {"id": "rockL1-1", "name": "Outcrop rockL1 boulder 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL1 boulder 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.267907662759914, 0.94675, -3.3490743800106753], "localEnd": [-10.267907662759914, 0.94675, -3.3490743800106753], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9837500000000001, "height": 2.164, "depth": 1.8515, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.267907662759914, 0.94675, -3.3490743800106753], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-1"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL1_1_4.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-1"};
  (nodes["cliff"] ?? root).add(node_rockL1_1_4);
  nodes["rockL1-1"] = node_rockL1_1_4;
  const mesh_rockL1_1_4Geometry = endpoint_rockL1_1_4
    ? new THREE.CylinderGeometry(endpoint_rockL1_1_4.endRadius, endpoint_rockL1_1_4.baseRadius, endpoint_rockL1_1_4.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockL1_1_4) {
    mesh_rockL1_1_4Geometry.scale(1.9837500000000001, 2.164, 1.8515);
  }
  const mesh_rockL1_1_4 = new THREE.Mesh(
    mesh_rockL1_1_4Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockL1_1_4.name = "Outcrop rockL1 boulder 1";
  if (endpoint_rockL1_1_4) {
    mesh_rockL1_1_4.position.copy(endpoint_rockL1_1_4.midpoint);
    mesh_rockL1_1_4.quaternion.copy(endpoint_rockL1_1_4.quaternion);
  }
  mesh_rockL1_1_4.castShadow = options.castShadow ?? true;
  mesh_rockL1_1_4.receiveShadow = options.receiveShadow ?? true;
  mesh_rockL1_1_4.userData.sculptComponent = {"id": "rockL1-1", "name": "Outcrop rockL1 boulder 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL1 boulder 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.267907662759914, 0.94675, -3.3490743800106753], "localEnd": [-10.267907662759914, 0.94675, -3.3490743800106753], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9837500000000001, "height": 2.164, "depth": 1.8515, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.267907662759914, 0.94675, -3.3490743800106753], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-1"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL1_1_4.add(mesh_rockL1_1_4);
  meshes["rockL1-1"] = mesh_rockL1_1_4;
  colliders["rockL1-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockL1-1"] ??= [];
  destructionGroups["rockL1-1"].push(node_rockL1_1_4);

  const endpoint_rockL1_2_5 = makeAttachmentEndpoint(null);
  const node_rockL1_2_5 = new THREE.Group();
  node_rockL1_2_5.name = "Outcrop rockL1 boulder 2__pivot";
  node_rockL1_2_5.scale.set(1, 1, 1);
  if (endpoint_rockL1_2_5) {
    node_rockL1_2_5.position.copy(endpoint_rockL1_2_5.start);
    node_rockL1_2_5.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockL1_2_5.position.set(-10.25915649280442, 0.94675, -4.389945463448153);
    node_rockL1_2_5.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockL1_2_5.userData.sculptComponent = {"id": "rockL1-2", "name": "Outcrop rockL1 boulder 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL1 boulder 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.25915649280442, 0.94675, -4.389945463448153], "localEnd": [-10.25915649280442, 0.94675, -4.389945463448153], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9837500000000001, "height": 1.623, "depth": 1.8515, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.25915649280442, 0.94675, -4.389945463448153], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-2"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL1_2_5.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-2"};
  (nodes["cliff"] ?? root).add(node_rockL1_2_5);
  nodes["rockL1-2"] = node_rockL1_2_5;
  const mesh_rockL1_2_5Geometry = endpoint_rockL1_2_5
    ? new THREE.CylinderGeometry(endpoint_rockL1_2_5.endRadius, endpoint_rockL1_2_5.baseRadius, endpoint_rockL1_2_5.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockL1_2_5) {
    mesh_rockL1_2_5Geometry.scale(1.9837500000000001, 1.623, 1.8515);
  }
  const mesh_rockL1_2_5 = new THREE.Mesh(
    mesh_rockL1_2_5Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockL1_2_5.name = "Outcrop rockL1 boulder 2";
  if (endpoint_rockL1_2_5) {
    mesh_rockL1_2_5.position.copy(endpoint_rockL1_2_5.midpoint);
    mesh_rockL1_2_5.quaternion.copy(endpoint_rockL1_2_5.quaternion);
  }
  mesh_rockL1_2_5.castShadow = options.castShadow ?? true;
  mesh_rockL1_2_5.receiveShadow = options.receiveShadow ?? true;
  mesh_rockL1_2_5.userData.sculptComponent = {"id": "rockL1-2", "name": "Outcrop rockL1 boulder 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL1 boulder 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.25915649280442, 0.94675, -4.389945463448153], "localEnd": [-10.25915649280442, 0.94675, -4.389945463448153], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9837500000000001, "height": 1.623, "depth": 1.8515, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.25915649280442, 0.94675, -4.389945463448153], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL1-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL1-2"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL1_2_5.add(mesh_rockL1_2_5);
  meshes["rockL1-2"] = mesh_rockL1_2_5;
  colliders["rockL1-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockL1-2"] ??= [];
  destructionGroups["rockL1-2"].push(node_rockL1_2_5);

  const endpoint_rockL2_0_6 = makeAttachmentEndpoint(null);
  const node_rockL2_0_6 = new THREE.Group();
  node_rockL2_0_6.name = "Outcrop rockL2 boulder 0__pivot";
  node_rockL2_0_6.scale.set(1, 1, 1);
  if (endpoint_rockL2_0_6) {
    node_rockL2_0_6.position.copy(endpoint_rockL2_0_6.start);
    node_rockL2_0_6.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockL2_0_6.position.set(-7.827, 0.7714, -10.228);
    node_rockL2_0_6.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockL2_0_6.userData.sculptComponent = {"id": "rockL2-0", "name": "Outcrop rockL2 boulder 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL2 boulder 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.827, 0.7714, -10.228], "localEnd": [-7.827, 0.7714, -10.228], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5225, "height": 2.204, "depth": 1.4209999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.827, 0.7714, -10.228], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-0"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL2_0_6.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-0"};
  (nodes["cliff"] ?? root).add(node_rockL2_0_6);
  nodes["rockL2-0"] = node_rockL2_0_6;
  const mesh_rockL2_0_6Geometry = endpoint_rockL2_0_6
    ? new THREE.CylinderGeometry(endpoint_rockL2_0_6.endRadius, endpoint_rockL2_0_6.baseRadius, endpoint_rockL2_0_6.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockL2_0_6) {
    mesh_rockL2_0_6Geometry.scale(1.5225, 2.204, 1.4209999999999998);
  }
  const mesh_rockL2_0_6 = new THREE.Mesh(
    mesh_rockL2_0_6Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockL2_0_6.name = "Outcrop rockL2 boulder 0";
  if (endpoint_rockL2_0_6) {
    mesh_rockL2_0_6.position.copy(endpoint_rockL2_0_6.midpoint);
    mesh_rockL2_0_6.quaternion.copy(endpoint_rockL2_0_6.quaternion);
  }
  mesh_rockL2_0_6.castShadow = options.castShadow ?? true;
  mesh_rockL2_0_6.receiveShadow = options.receiveShadow ?? true;
  mesh_rockL2_0_6.userData.sculptComponent = {"id": "rockL2-0", "name": "Outcrop rockL2 boulder 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL2 boulder 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.827, 0.7714, -10.228], "localEnd": [-7.827, 0.7714, -10.228], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5225, "height": 2.204, "depth": 1.4209999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.827, 0.7714, -10.228], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-0"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL2_0_6.add(mesh_rockL2_0_6);
  meshes["rockL2-0"] = mesh_rockL2_0_6;
  colliders["rockL2-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockL2-0"] ??= [];
  destructionGroups["rockL2-0"].push(node_rockL2_0_6);

  const endpoint_rockL2_1_7 = makeAttachmentEndpoint(null);
  const node_rockL2_1_7 = new THREE.Group();
  node_rockL2_1_7.name = "Outcrop rockL2 boulder 1__pivot";
  node_rockL2_1_7.scale.set(1, 1, 1);
  if (endpoint_rockL2_1_7) {
    node_rockL2_1_7.position.copy(endpoint_rockL2_1_7.start);
    node_rockL2_1_7.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockL2_1_7.position.set(-8.729907662759913, 0.7714, -9.710074380010676);
    node_rockL2_1_7.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockL2_1_7.userData.sculptComponent = {"id": "rockL2-1", "name": "Outcrop rockL2 boulder 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL2 boulder 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-8.729907662759913, 0.7714, -9.710074380010676], "localEnd": [-8.729907662759913, 0.7714, -9.710074380010676], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5225, "height": 1.7632000000000003, "depth": 1.4209999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [-8.729907662759913, 0.7714, -9.710074380010676], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-1"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL2_1_7.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-1"};
  (nodes["cliff"] ?? root).add(node_rockL2_1_7);
  nodes["rockL2-1"] = node_rockL2_1_7;
  const mesh_rockL2_1_7Geometry = endpoint_rockL2_1_7
    ? new THREE.CylinderGeometry(endpoint_rockL2_1_7.endRadius, endpoint_rockL2_1_7.baseRadius, endpoint_rockL2_1_7.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockL2_1_7) {
    mesh_rockL2_1_7Geometry.scale(1.5225, 1.7632000000000003, 1.4209999999999998);
  }
  const mesh_rockL2_1_7 = new THREE.Mesh(
    mesh_rockL2_1_7Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockL2_1_7.name = "Outcrop rockL2 boulder 1";
  if (endpoint_rockL2_1_7) {
    mesh_rockL2_1_7.position.copy(endpoint_rockL2_1_7.midpoint);
    mesh_rockL2_1_7.quaternion.copy(endpoint_rockL2_1_7.quaternion);
  }
  mesh_rockL2_1_7.castShadow = options.castShadow ?? true;
  mesh_rockL2_1_7.receiveShadow = options.receiveShadow ?? true;
  mesh_rockL2_1_7.userData.sculptComponent = {"id": "rockL2-1", "name": "Outcrop rockL2 boulder 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL2 boulder 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-8.729907662759913, 0.7714, -9.710074380010676], "localEnd": [-8.729907662759913, 0.7714, -9.710074380010676], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5225, "height": 1.7632000000000003, "depth": 1.4209999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [-8.729907662759913, 0.7714, -9.710074380010676], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-1"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL2_1_7.add(mesh_rockL2_1_7);
  meshes["rockL2-1"] = mesh_rockL2_1_7;
  colliders["rockL2-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockL2-1"] ??= [];
  destructionGroups["rockL2-1"].push(node_rockL2_1_7);

  const endpoint_rockL2_2_8 = makeAttachmentEndpoint(null);
  const node_rockL2_2_8 = new THREE.Group();
  node_rockL2_2_8.name = "Outcrop rockL2 boulder 2__pivot";
  node_rockL2_2_8.scale.set(1, 1, 1);
  if (endpoint_rockL2_2_8) {
    node_rockL2_2_8.position.copy(endpoint_rockL2_2_8.start);
    node_rockL2_2_8.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockL2_2_8.position.set(-8.72115649280442, 0.7714, -10.750945463448152);
    node_rockL2_2_8.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockL2_2_8.userData.sculptComponent = {"id": "rockL2-2", "name": "Outcrop rockL2 boulder 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL2 boulder 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-8.72115649280442, 0.7714, -10.750945463448152], "localEnd": [-8.72115649280442, 0.7714, -10.750945463448152], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5225, "height": 1.3224, "depth": 1.4209999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [-8.72115649280442, 0.7714, -10.750945463448152], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-2"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL2_2_8.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-2"};
  (nodes["cliff"] ?? root).add(node_rockL2_2_8);
  nodes["rockL2-2"] = node_rockL2_2_8;
  const mesh_rockL2_2_8Geometry = endpoint_rockL2_2_8
    ? new THREE.CylinderGeometry(endpoint_rockL2_2_8.endRadius, endpoint_rockL2_2_8.baseRadius, endpoint_rockL2_2_8.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockL2_2_8) {
    mesh_rockL2_2_8Geometry.scale(1.5225, 1.3224, 1.4209999999999998);
  }
  const mesh_rockL2_2_8 = new THREE.Mesh(
    mesh_rockL2_2_8Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockL2_2_8.name = "Outcrop rockL2 boulder 2";
  if (endpoint_rockL2_2_8) {
    mesh_rockL2_2_8.position.copy(endpoint_rockL2_2_8.midpoint);
    mesh_rockL2_2_8.quaternion.copy(endpoint_rockL2_2_8.quaternion);
  }
  mesh_rockL2_2_8.castShadow = options.castShadow ?? true;
  mesh_rockL2_2_8.receiveShadow = options.receiveShadow ?? true;
  mesh_rockL2_2_8.userData.sculptComponent = {"id": "rockL2-2", "name": "Outcrop rockL2 boulder 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockL2 boulder 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-8.72115649280442, 0.7714, -10.750945463448152], "localEnd": [-8.72115649280442, 0.7714, -10.750945463448152], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5225, "height": 1.3224, "depth": 1.4209999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [-8.72115649280442, 0.7714, -10.750945463448152], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockL2-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockL2-2"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockL2_2_8.add(mesh_rockL2_2_8);
  meshes["rockL2-2"] = mesh_rockL2_2_8;
  colliders["rockL2-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockL2-2"] ??= [];
  destructionGroups["rockL2-2"].push(node_rockL2_2_8);

  const endpoint_rockR_0_9 = makeAttachmentEndpoint(null);
  const node_rockR_0_9 = new THREE.Group();
  node_rockR_0_9.name = "Outcrop rockR boulder 0__pivot";
  node_rockR_0_9.scale.set(1, 1, 1);
  if (endpoint_rockR_0_9) {
    node_rockR_0_9.position.copy(endpoint_rockR_0_9.start);
    node_rockR_0_9.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockR_0_9.position.set(7.094999999999999, 1.56765, 9.365);
    node_rockR_0_9.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockR_0_9.userData.sculptComponent = {"id": "rockR-0", "name": "Outcrop rockR boulder 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockR boulder 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.094999999999999, 1.56765, 9.365], "localEnd": [7.094999999999999, 1.56765, 9.365], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.5177500000000004, "height": 4.479, "depth": 2.3499, "units": "world", "confidence": 0.7}, "transform": {"position": [7.094999999999999, 1.56765, 9.365], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-0"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockR_0_9.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-0"};
  (nodes["cliff"] ?? root).add(node_rockR_0_9);
  nodes["rockR-0"] = node_rockR_0_9;
  const mesh_rockR_0_9Geometry = endpoint_rockR_0_9
    ? new THREE.CylinderGeometry(endpoint_rockR_0_9.endRadius, endpoint_rockR_0_9.baseRadius, endpoint_rockR_0_9.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockR_0_9) {
    mesh_rockR_0_9Geometry.scale(2.5177500000000004, 4.479, 2.3499);
  }
  const mesh_rockR_0_9 = new THREE.Mesh(
    mesh_rockR_0_9Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockR_0_9.name = "Outcrop rockR boulder 0";
  if (endpoint_rockR_0_9) {
    mesh_rockR_0_9.position.copy(endpoint_rockR_0_9.midpoint);
    mesh_rockR_0_9.quaternion.copy(endpoint_rockR_0_9.quaternion);
  }
  mesh_rockR_0_9.castShadow = options.castShadow ?? true;
  mesh_rockR_0_9.receiveShadow = options.receiveShadow ?? true;
  mesh_rockR_0_9.userData.sculptComponent = {"id": "rockR-0", "name": "Outcrop rockR boulder 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockR boulder 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.094999999999999, 1.56765, 9.365], "localEnd": [7.094999999999999, 1.56765, 9.365], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.5177500000000004, "height": 4.479, "depth": 2.3499, "units": "world", "confidence": 0.7}, "transform": {"position": [7.094999999999999, 1.56765, 9.365], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-0"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockR_0_9.add(mesh_rockR_0_9);
  meshes["rockR-0"] = mesh_rockR_0_9;
  colliders["rockR-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockR-0"] ??= [];
  destructionGroups["rockR-0"].push(node_rockR_0_9);

  const endpoint_rockR_1_10 = makeAttachmentEndpoint(null);
  const node_rockR_1_10 = new THREE.Group();
  node_rockR_1_10.name = "Outcrop rockR boulder 1__pivot";
  node_rockR_1_10.scale.set(1, 1, 1);
  if (endpoint_rockR_1_10) {
    node_rockR_1_10.position.copy(endpoint_rockR_1_10.start);
    node_rockR_1_10.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockR_1_10.position.set(6.1920923372400845, 1.56765, 9.882925619989324);
    node_rockR_1_10.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockR_1_10.userData.sculptComponent = {"id": "rockR-1", "name": "Outcrop rockR boulder 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockR boulder 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [6.1920923372400845, 1.56765, 9.882925619989324], "localEnd": [6.1920923372400845, 1.56765, 9.882925619989324], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.5177500000000004, "height": 3.5832, "depth": 2.3499, "units": "world", "confidence": 0.7}, "transform": {"position": [6.1920923372400845, 1.56765, 9.882925619989324], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-1"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockR_1_10.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-1"};
  (nodes["cliff"] ?? root).add(node_rockR_1_10);
  nodes["rockR-1"] = node_rockR_1_10;
  const mesh_rockR_1_10Geometry = endpoint_rockR_1_10
    ? new THREE.CylinderGeometry(endpoint_rockR_1_10.endRadius, endpoint_rockR_1_10.baseRadius, endpoint_rockR_1_10.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockR_1_10) {
    mesh_rockR_1_10Geometry.scale(2.5177500000000004, 3.5832, 2.3499);
  }
  const mesh_rockR_1_10 = new THREE.Mesh(
    mesh_rockR_1_10Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockR_1_10.name = "Outcrop rockR boulder 1";
  if (endpoint_rockR_1_10) {
    mesh_rockR_1_10.position.copy(endpoint_rockR_1_10.midpoint);
    mesh_rockR_1_10.quaternion.copy(endpoint_rockR_1_10.quaternion);
  }
  mesh_rockR_1_10.castShadow = options.castShadow ?? true;
  mesh_rockR_1_10.receiveShadow = options.receiveShadow ?? true;
  mesh_rockR_1_10.userData.sculptComponent = {"id": "rockR-1", "name": "Outcrop rockR boulder 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockR boulder 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [6.1920923372400845, 1.56765, 9.882925619989324], "localEnd": [6.1920923372400845, 1.56765, 9.882925619989324], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.5177500000000004, "height": 3.5832, "depth": 2.3499, "units": "world", "confidence": 0.7}, "transform": {"position": [6.1920923372400845, 1.56765, 9.882925619989324], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-1"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockR_1_10.add(mesh_rockR_1_10);
  meshes["rockR-1"] = mesh_rockR_1_10;
  colliders["rockR-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockR-1"] ??= [];
  destructionGroups["rockR-1"].push(node_rockR_1_10);

  const endpoint_rockR_2_11 = makeAttachmentEndpoint(null);
  const node_rockR_2_11 = new THREE.Group();
  node_rockR_2_11.name = "Outcrop rockR boulder 2__pivot";
  node_rockR_2_11.scale.set(1, 1, 1);
  if (endpoint_rockR_2_11) {
    node_rockR_2_11.position.copy(endpoint_rockR_2_11.start);
    node_rockR_2_11.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_rockR_2_11.position.set(6.20084350719558, 1.56765, 8.842054536551847);
    node_rockR_2_11.rotation.set(0.0, 0.0, 0.0);
  }
  node_rockR_2_11.userData.sculptComponent = {"id": "rockR-2", "name": "Outcrop rockR boulder 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockR boulder 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [6.20084350719558, 1.56765, 8.842054536551847], "localEnd": [6.20084350719558, 1.56765, 8.842054536551847], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.5177500000000004, "height": 2.6874, "depth": 2.3499, "units": "world", "confidence": 0.7}, "transform": {"position": [6.20084350719558, 1.56765, 8.842054536551847], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-2"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockR_2_11.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-2"};
  (nodes["cliff"] ?? root).add(node_rockR_2_11);
  nodes["rockR-2"] = node_rockR_2_11;
  const mesh_rockR_2_11Geometry = endpoint_rockR_2_11
    ? new THREE.CylinderGeometry(endpoint_rockR_2_11.endRadius, endpoint_rockR_2_11.baseRadius, endpoint_rockR_2_11.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_rockR_2_11) {
    mesh_rockR_2_11Geometry.scale(2.5177500000000004, 2.6874, 2.3499);
  }
  const mesh_rockR_2_11 = new THREE.Mesh(
    mesh_rockR_2_11Geometry,
    materialMap["rock"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rockR_2_11.name = "Outcrop rockR boulder 2";
  if (endpoint_rockR_2_11) {
    mesh_rockR_2_11.position.copy(endpoint_rockR_2_11.midpoint);
    mesh_rockR_2_11.quaternion.copy(endpoint_rockR_2_11.quaternion);
  }
  mesh_rockR_2_11.castShadow = options.castShadow ?? true;
  mesh_rockR_2_11.receiveShadow = options.receiveShadow ?? true;
  mesh_rockR_2_11.userData.sculptComponent = {"id": "rockR-2", "name": "Outcrop rockR boulder 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of Outcrop rockR boulder 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [6.20084350719558, 1.56765, 8.842054536551847], "localEnd": [6.20084350719558, 1.56765, 8.842054536551847], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.5177500000000004, "height": 2.6874, "depth": 2.3499, "units": "world", "confidence": 0.7}, "transform": {"position": [6.20084350719558, 1.56765, 8.842054536551847], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rockR-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "rockR-2"}, "material": "rock", "materialLayers": ["rock"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:side-outcrops"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(183, 188, 178, 1.0)", "secondaryAlbedo": "rgba(152, 164, 125, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:side-outcrops", "note": ""}};
  node_rockR_2_11.add(mesh_rockR_2_11);
  meshes["rockR-2"] = mesh_rockR_2_11;
  colliders["rockR-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rockR-2"] ??= [];
  destructionGroups["rockR-2"].push(node_rockR_2_11);

  const endpoint_cabin_body_12 = makeAttachmentEndpoint(null);
  const node_cabin_body_12 = new THREE.Group();
  node_cabin_body_12.name = "cabin walls__pivot";
  node_cabin_body_12.scale.set(1, 1, 1);
  if (endpoint_cabin_body_12) {
    node_cabin_body_12.position.copy(endpoint_cabin_body_12.start);
    node_cabin_body_12.rotation.set(0.0, -0.35, 0.0);
  } else {
    node_cabin_body_12.position.set(-7.065, 2.0, -5.226000000000001);
    node_cabin_body_12.rotation.set(0.0, -0.35, 0.0);
  }
  node_cabin_body_12.userData.sculptComponent = {"id": "cabin-body", "name": "cabin walls", "level": "macro", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of cabin walls.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.065, 2.0, -5.226000000000001], "localEnd": [-7.065, 2.0, -5.226000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.8304000000000005, "height": 2.2, "depth": 2.8728000000000002, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.065, 2.0, -5.226000000000001], "rotation": [0, -0.35, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-body"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_body_12.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-body"};
  (nodes["cliff"] ?? root).add(node_cabin_body_12);
  nodes["cabin-body"] = node_cabin_body_12;
  const mesh_cabin_body_12Geometry = endpoint_cabin_body_12
    ? new THREE.CylinderGeometry(endpoint_cabin_body_12.endRadius, endpoint_cabin_body_12.baseRadius, endpoint_cabin_body_12.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_cabin_body_12) {
    mesh_cabin_body_12Geometry.scale(3.8304000000000005, 2.2, 2.8728000000000002);
  }
  const mesh_cabin_body_12 = new THREE.Mesh(
    mesh_cabin_body_12Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_body_12.name = "cabin walls";
  if (endpoint_cabin_body_12) {
    mesh_cabin_body_12.position.copy(endpoint_cabin_body_12.midpoint);
    mesh_cabin_body_12.quaternion.copy(endpoint_cabin_body_12.quaternion);
  }
  mesh_cabin_body_12.castShadow = options.castShadow ?? true;
  mesh_cabin_body_12.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_body_12.userData.sculptComponent = {"id": "cabin-body", "name": "cabin walls", "level": "macro", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of cabin walls.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.065, 2.0, -5.226000000000001], "localEnd": [-7.065, 2.0, -5.226000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.8304000000000005, "height": 2.2, "depth": 2.8728000000000002, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.065, 2.0, -5.226000000000001], "rotation": [0, -0.35, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-body"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_body_12.add(mesh_cabin_body_12);
  meshes["cabin-body"] = mesh_cabin_body_12;
  colliders["cabin-body"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-body"] ??= [];
  destructionGroups["cabin-body"].push(node_cabin_body_12);

  const endpoint_cabin_roof_13 = makeAttachmentEndpoint(null);
  const node_cabin_roof_13 = new THREE.Group();
  node_cabin_roof_13.name = "cabin gable roof__pivot";
  node_cabin_roof_13.scale.set(1, 1, 1);
  if (endpoint_cabin_roof_13) {
    node_cabin_roof_13.position.copy(endpoint_cabin_roof_13.start);
    node_cabin_roof_13.rotation.set(0.0, 1.5707963267948966, 0.0);
  } else {
    node_cabin_roof_13.position.set(-2.1652000000000005, 1.1, 0.0);
    node_cabin_roof_13.rotation.set(0.0, 1.5707963267948966, 0.0);
  }
  node_cabin_roof_13.userData.sculptComponent = {"id": "cabin-roof", "name": "cabin gable roof", "level": "meso", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Gable roof = triangle profile extruded along the ridge.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-1.72368, 0], [1.72368, 0], [0, 2.554]], "depth": 4.330400000000001}}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-2.1652000000000005, 1.1, 0], "localEnd": [-2.1652000000000005, 1.1, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.1652000000000005, 1.1, 0], "rotation": [0, 1.5707963267948966, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-roof"}, "material": "roof-orange", "materialLayers": ["roof-orange"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-planks", "kind": "groove", "mapsTo": "roof-orange.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:roof-planks"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "roof-orange"}, "materialRegions": [{"regionId": "roof", "materialId": "roof-orange", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/material-evidence/06-roof.png", "bbox": {"x": 887, "y": 388, "width": 90, "height": 50}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0012}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(204, 114, 63, 1.0)", "secondaryAlbedo": "rgba(252, 186, 120, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:roof-planks", "note": ""}};
  node_cabin_roof_13.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-roof"};
  (nodes["cabin-body"] ?? root).add(node_cabin_roof_13);
  nodes["cabin-roof"] = node_cabin_roof_13;
  const mesh_cabin_roof_13Geometry = endpoint_cabin_roof_13
    ? new THREE.CylinderGeometry(endpoint_cabin_roof_13.endRadius, endpoint_cabin_roof_13.baseRadius, endpoint_cabin_roof_13.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-1.72368, 0], [1.72368, 0], [0, 2.554]], "depth": 4.330400000000001});
  if (!endpoint_cabin_roof_13) {
    mesh_cabin_roof_13Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_cabin_roof_13 = new THREE.Mesh(
    mesh_cabin_roof_13Geometry,
    materialMap["roof-orange"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_roof_13.name = "cabin gable roof";
  if (endpoint_cabin_roof_13) {
    mesh_cabin_roof_13.position.copy(endpoint_cabin_roof_13.midpoint);
    mesh_cabin_roof_13.quaternion.copy(endpoint_cabin_roof_13.quaternion);
  }
  mesh_cabin_roof_13.castShadow = options.castShadow ?? true;
  mesh_cabin_roof_13.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_roof_13.userData.sculptComponent = {"id": "cabin-roof", "name": "cabin gable roof", "level": "meso", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Gable roof = triangle profile extruded along the ridge.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-1.72368, 0], [1.72368, 0], [0, 2.554]], "depth": 4.330400000000001}}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-2.1652000000000005, 1.1, 0], "localEnd": [-2.1652000000000005, 1.1, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.1652000000000005, 1.1, 0], "rotation": [0, 1.5707963267948966, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-roof"}, "material": "roof-orange", "materialLayers": ["roof-orange"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-planks", "kind": "groove", "mapsTo": "roof-orange.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:roof-planks"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "roof-orange"}, "materialRegions": [{"regionId": "roof", "materialId": "roof-orange", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/material-evidence/06-roof.png", "bbox": {"x": 887, "y": 388, "width": 90, "height": 50}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0012}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(204, 114, 63, 1.0)", "secondaryAlbedo": "rgba(252, 186, 120, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:roof-planks", "note": ""}};
  node_cabin_roof_13.add(mesh_cabin_roof_13);
  meshes["cabin-roof"] = mesh_cabin_roof_13;
  colliders["cabin-roof"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-roof"] ??= [];
  destructionGroups["cabin-roof"].push(node_cabin_roof_13);

  const attachment_cabin_stilt_0_14 = {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-1.6758, -1.55, -1.197], "localEnd": [-1.6758, -1.55, -1.197], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_cabin_stilt_0_14 = makeAttachmentEndpoint(attachment_cabin_stilt_0_14);
  const node_cabin_stilt_0_14 = new THREE.Group();
  node_cabin_stilt_0_14.name = "cabin stilt 0__pivot";
  node_cabin_stilt_0_14.scale.set(1, 1, 1);
  if (endpoint_cabin_stilt_0_14) {
    node_cabin_stilt_0_14.position.copy(endpoint_cabin_stilt_0_14.start);
    node_cabin_stilt_0_14.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cabin_stilt_0_14.position.set(-1.6758, -1.55, -1.197);
    node_cabin_stilt_0_14.rotation.set(0.0, 0.0, 0.0);
  }
  node_cabin_stilt_0_14.userData.sculptComponent = {"id": "cabin-stilt-0", "name": "cabin stilt 0", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-1.6758, -1.55, -1.197], "localEnd": [-1.6758, -1.55, -1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.6758, -1.55, -1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-0"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_0_14.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-0"};
  (nodes["cabin-body"] ?? root).add(node_cabin_stilt_0_14);
  nodes["cabin-stilt-0"] = node_cabin_stilt_0_14;
  const mesh_cabin_stilt_0_14Geometry = endpoint_cabin_stilt_0_14
    ? new THREE.CylinderGeometry(endpoint_cabin_stilt_0_14.endRadius, endpoint_cabin_stilt_0_14.baseRadius, endpoint_cabin_stilt_0_14.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_cabin_stilt_0_14) {
    mesh_cabin_stilt_0_14Geometry.scale(0.18, 0.9, 0.18);
  }
  const mesh_cabin_stilt_0_14 = new THREE.Mesh(
    mesh_cabin_stilt_0_14Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_stilt_0_14.name = "cabin stilt 0";
  if (endpoint_cabin_stilt_0_14) {
    mesh_cabin_stilt_0_14.position.copy(endpoint_cabin_stilt_0_14.midpoint);
    mesh_cabin_stilt_0_14.quaternion.copy(endpoint_cabin_stilt_0_14.quaternion);
  }
  mesh_cabin_stilt_0_14.castShadow = options.castShadow ?? true;
  mesh_cabin_stilt_0_14.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_stilt_0_14.userData.sculptComponent = {"id": "cabin-stilt-0", "name": "cabin stilt 0", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-1.6758, -1.55, -1.197], "localEnd": [-1.6758, -1.55, -1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.6758, -1.55, -1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-0"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_0_14.add(mesh_cabin_stilt_0_14);
  meshes["cabin-stilt-0"] = mesh_cabin_stilt_0_14;
  colliders["cabin-stilt-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-stilt-0"] ??= [];
  destructionGroups["cabin-stilt-0"].push(node_cabin_stilt_0_14);

  const attachment_cabin_stilt_1_15 = {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [1.6758, -1.55, -1.197], "localEnd": [1.6758, -1.55, -1.197], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_cabin_stilt_1_15 = makeAttachmentEndpoint(attachment_cabin_stilt_1_15);
  const node_cabin_stilt_1_15 = new THREE.Group();
  node_cabin_stilt_1_15.name = "cabin stilt 1__pivot";
  node_cabin_stilt_1_15.scale.set(1, 1, 1);
  if (endpoint_cabin_stilt_1_15) {
    node_cabin_stilt_1_15.position.copy(endpoint_cabin_stilt_1_15.start);
    node_cabin_stilt_1_15.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cabin_stilt_1_15.position.set(1.6758, -1.55, -1.197);
    node_cabin_stilt_1_15.rotation.set(0.0, 0.0, 0.0);
  }
  node_cabin_stilt_1_15.userData.sculptComponent = {"id": "cabin-stilt-1", "name": "cabin stilt 1", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [1.6758, -1.55, -1.197], "localEnd": [1.6758, -1.55, -1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [1.6758, -1.55, -1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-1"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_1_15.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-1"};
  (nodes["cabin-body"] ?? root).add(node_cabin_stilt_1_15);
  nodes["cabin-stilt-1"] = node_cabin_stilt_1_15;
  const mesh_cabin_stilt_1_15Geometry = endpoint_cabin_stilt_1_15
    ? new THREE.CylinderGeometry(endpoint_cabin_stilt_1_15.endRadius, endpoint_cabin_stilt_1_15.baseRadius, endpoint_cabin_stilt_1_15.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_cabin_stilt_1_15) {
    mesh_cabin_stilt_1_15Geometry.scale(0.18, 0.9, 0.18);
  }
  const mesh_cabin_stilt_1_15 = new THREE.Mesh(
    mesh_cabin_stilt_1_15Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_stilt_1_15.name = "cabin stilt 1";
  if (endpoint_cabin_stilt_1_15) {
    mesh_cabin_stilt_1_15.position.copy(endpoint_cabin_stilt_1_15.midpoint);
    mesh_cabin_stilt_1_15.quaternion.copy(endpoint_cabin_stilt_1_15.quaternion);
  }
  mesh_cabin_stilt_1_15.castShadow = options.castShadow ?? true;
  mesh_cabin_stilt_1_15.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_stilt_1_15.userData.sculptComponent = {"id": "cabin-stilt-1", "name": "cabin stilt 1", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [1.6758, -1.55, -1.197], "localEnd": [1.6758, -1.55, -1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [1.6758, -1.55, -1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-1"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_1_15.add(mesh_cabin_stilt_1_15);
  meshes["cabin-stilt-1"] = mesh_cabin_stilt_1_15;
  colliders["cabin-stilt-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-stilt-1"] ??= [];
  destructionGroups["cabin-stilt-1"].push(node_cabin_stilt_1_15);

  const attachment_cabin_stilt_2_16 = {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-1.6758, -1.55, 1.197], "localEnd": [-1.6758, -1.55, 1.197], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_cabin_stilt_2_16 = makeAttachmentEndpoint(attachment_cabin_stilt_2_16);
  const node_cabin_stilt_2_16 = new THREE.Group();
  node_cabin_stilt_2_16.name = "cabin stilt 2__pivot";
  node_cabin_stilt_2_16.scale.set(1, 1, 1);
  if (endpoint_cabin_stilt_2_16) {
    node_cabin_stilt_2_16.position.copy(endpoint_cabin_stilt_2_16.start);
    node_cabin_stilt_2_16.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cabin_stilt_2_16.position.set(-1.6758, -1.55, 1.197);
    node_cabin_stilt_2_16.rotation.set(0.0, 0.0, 0.0);
  }
  node_cabin_stilt_2_16.userData.sculptComponent = {"id": "cabin-stilt-2", "name": "cabin stilt 2", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-1.6758, -1.55, 1.197], "localEnd": [-1.6758, -1.55, 1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.6758, -1.55, 1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-2"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_2_16.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-2"};
  (nodes["cabin-body"] ?? root).add(node_cabin_stilt_2_16);
  nodes["cabin-stilt-2"] = node_cabin_stilt_2_16;
  const mesh_cabin_stilt_2_16Geometry = endpoint_cabin_stilt_2_16
    ? new THREE.CylinderGeometry(endpoint_cabin_stilt_2_16.endRadius, endpoint_cabin_stilt_2_16.baseRadius, endpoint_cabin_stilt_2_16.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_cabin_stilt_2_16) {
    mesh_cabin_stilt_2_16Geometry.scale(0.18, 0.9, 0.18);
  }
  const mesh_cabin_stilt_2_16 = new THREE.Mesh(
    mesh_cabin_stilt_2_16Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_stilt_2_16.name = "cabin stilt 2";
  if (endpoint_cabin_stilt_2_16) {
    mesh_cabin_stilt_2_16.position.copy(endpoint_cabin_stilt_2_16.midpoint);
    mesh_cabin_stilt_2_16.quaternion.copy(endpoint_cabin_stilt_2_16.quaternion);
  }
  mesh_cabin_stilt_2_16.castShadow = options.castShadow ?? true;
  mesh_cabin_stilt_2_16.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_stilt_2_16.userData.sculptComponent = {"id": "cabin-stilt-2", "name": "cabin stilt 2", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-1.6758, -1.55, 1.197], "localEnd": [-1.6758, -1.55, 1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.6758, -1.55, 1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-2"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_2_16.add(mesh_cabin_stilt_2_16);
  meshes["cabin-stilt-2"] = mesh_cabin_stilt_2_16;
  colliders["cabin-stilt-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-stilt-2"] ??= [];
  destructionGroups["cabin-stilt-2"].push(node_cabin_stilt_2_16);

  const attachment_cabin_stilt_3_17 = {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [1.6758, -1.55, 1.197], "localEnd": [1.6758, -1.55, 1.197], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_cabin_stilt_3_17 = makeAttachmentEndpoint(attachment_cabin_stilt_3_17);
  const node_cabin_stilt_3_17 = new THREE.Group();
  node_cabin_stilt_3_17.name = "cabin stilt 3__pivot";
  node_cabin_stilt_3_17.scale.set(1, 1, 1);
  if (endpoint_cabin_stilt_3_17) {
    node_cabin_stilt_3_17.position.copy(endpoint_cabin_stilt_3_17.start);
    node_cabin_stilt_3_17.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cabin_stilt_3_17.position.set(1.6758, -1.55, 1.197);
    node_cabin_stilt_3_17.rotation.set(0.0, 0.0, 0.0);
  }
  node_cabin_stilt_3_17.userData.sculptComponent = {"id": "cabin-stilt-3", "name": "cabin stilt 3", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [1.6758, -1.55, 1.197], "localEnd": [1.6758, -1.55, 1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [1.6758, -1.55, 1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-3"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_3_17.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-3"};
  (nodes["cabin-body"] ?? root).add(node_cabin_stilt_3_17);
  nodes["cabin-stilt-3"] = node_cabin_stilt_3_17;
  const mesh_cabin_stilt_3_17Geometry = endpoint_cabin_stilt_3_17
    ? new THREE.CylinderGeometry(endpoint_cabin_stilt_3_17.endRadius, endpoint_cabin_stilt_3_17.baseRadius, endpoint_cabin_stilt_3_17.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_cabin_stilt_3_17) {
    mesh_cabin_stilt_3_17Geometry.scale(0.18, 0.9, 0.18);
  }
  const mesh_cabin_stilt_3_17 = new THREE.Mesh(
    mesh_cabin_stilt_3_17Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_stilt_3_17.name = "cabin stilt 3";
  if (endpoint_cabin_stilt_3_17) {
    mesh_cabin_stilt_3_17.position.copy(endpoint_cabin_stilt_3_17.midpoint);
    mesh_cabin_stilt_3_17.quaternion.copy(endpoint_cabin_stilt_3_17.quaternion);
  }
  mesh_cabin_stilt_3_17.castShadow = options.castShadow ?? true;
  mesh_cabin_stilt_3_17.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_stilt_3_17.userData.sculptComponent = {"id": "cabin-stilt-3", "name": "cabin stilt 3", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of cabin stilt 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [1.6758, -1.55, 1.197], "localEnd": [1.6758, -1.55, 1.197], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.18, "height": 0.9, "depth": 0.18, "units": "world", "confidence": 0.7}, "transform": {"position": [1.6758, -1.55, 1.197], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-stilt-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-stilt-3"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-stilts"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-stilts", "note": ""}};
  node_cabin_stilt_3_17.add(mesh_cabin_stilt_3_17);
  meshes["cabin-stilt-3"] = mesh_cabin_stilt_3_17;
  colliders["cabin-stilt-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-stilt-3"] ??= [];
  destructionGroups["cabin-stilt-3"].push(node_cabin_stilt_3_17);

  const endpoint_cabin_chimney_18 = makeAttachmentEndpoint(null);
  const node_cabin_chimney_18 = new THREE.Group();
  node_cabin_chimney_18.name = "cabin chimney__pivot";
  node_cabin_chimney_18.scale.set(1, 1, 1);
  if (endpoint_cabin_chimney_18) {
    node_cabin_chimney_18.position.copy(endpoint_cabin_chimney_18.start);
    node_cabin_chimney_18.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cabin_chimney_18.position.set(-0.9, 2.6, 0.0);
    node_cabin_chimney_18.rotation.set(0.0, 0.0, 0.0);
  }
  node_cabin_chimney_18.userData.sculptComponent = {"id": "cabin-chimney", "name": "cabin chimney", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of cabin chimney.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-0.9, 2.6, 0.0], "localEnd": [-0.9, 2.6, 0.0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.45, "height": 1.6, "depth": 0.45, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9, 2.6, 0.0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-chimney", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-chimney"}, "material": "brick", "materialLayers": ["brick"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-chimney"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "brick"}, "materialRegions": [{"regionId": "brick", "materialId": "brick", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/12-brick.png", "bbox": {"x": 950, "y": 326, "width": 22, "height": 28}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0002}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(178, 102, 76, 1.0)", "secondaryAlbedo": "rgba(252, 228, 178, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-chimney", "note": ""}};
  node_cabin_chimney_18.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-chimney", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-chimney"};
  (nodes["cabin-body"] ?? root).add(node_cabin_chimney_18);
  nodes["cabin-chimney"] = node_cabin_chimney_18;
  const mesh_cabin_chimney_18Geometry = endpoint_cabin_chimney_18
    ? new THREE.CylinderGeometry(endpoint_cabin_chimney_18.endRadius, endpoint_cabin_chimney_18.baseRadius, endpoint_cabin_chimney_18.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_cabin_chimney_18) {
    mesh_cabin_chimney_18Geometry.scale(0.45, 1.6, 0.45);
  }
  const mesh_cabin_chimney_18 = new THREE.Mesh(
    mesh_cabin_chimney_18Geometry,
    materialMap["brick"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cabin_chimney_18.name = "cabin chimney";
  if (endpoint_cabin_chimney_18) {
    mesh_cabin_chimney_18.position.copy(endpoint_cabin_chimney_18.midpoint);
    mesh_cabin_chimney_18.quaternion.copy(endpoint_cabin_chimney_18.quaternion);
  }
  mesh_cabin_chimney_18.castShadow = options.castShadow ?? true;
  mesh_cabin_chimney_18.receiveShadow = options.receiveShadow ?? true;
  mesh_cabin_chimney_18.userData.sculptComponent = {"id": "cabin-chimney", "name": "cabin chimney", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of cabin chimney.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cabin-body", "attachment": {"parentSocket": "cabin-body", "contactType": "embed", "localStart": [-0.9, 2.6, 0.0], "localEnd": [-0.9, 2.6, 0.0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.45, "height": 1.6, "depth": 0.45, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9, 2.6, 0.0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cabin-chimney", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cabin-chimney"}, "material": "brick", "materialLayers": ["brick"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cabin-chimney"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "brick"}, "materialRegions": [{"regionId": "brick", "materialId": "brick", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/12-brick.png", "bbox": {"x": 950, "y": 326, "width": 22, "height": 28}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0002}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(178, 102, 76, 1.0)", "secondaryAlbedo": "rgba(252, 228, 178, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:cabin-chimney", "note": ""}};
  node_cabin_chimney_18.add(mesh_cabin_chimney_18);
  meshes["cabin-chimney"] = mesh_cabin_chimney_18;
  colliders["cabin-chimney"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cabin-chimney"] ??= [];
  destructionGroups["cabin-chimney"].push(node_cabin_chimney_18);

  const endpoint_cottage_body_19 = makeAttachmentEndpoint(null);
  const node_cottage_body_19 = new THREE.Group();
  node_cottage_body_19.name = "cottage walls__pivot";
  node_cottage_body_19.scale.set(1, 1, 1);
  if (endpoint_cottage_body_19) {
    node_cottage_body_19.position.copy(endpoint_cottage_body_19.start);
    node_cottage_body_19.rotation.set(0.0, 0.55, 0.0);
  } else {
    node_cottage_body_19.position.set(0.5349999999999993, 1.2, 8.431000000000001);
    node_cottage_body_19.rotation.set(0.0, 0.55, 0.0);
  }
  node_cottage_body_19.userData.sculptComponent = {"id": "cottage-body", "name": "cottage walls", "level": "macro", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of cottage walls.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.5349999999999993, 1.2, 8.431000000000001], "localEnd": [0.5349999999999993, 1.2, 8.431000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.7456000000000005, "height": 2.4, "depth": 2.8092, "units": "world", "confidence": 0.7}, "transform": {"position": [0.5349999999999993, 1.2, 8.431000000000001], "rotation": [0, 0.55, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cottage-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cottage-body"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cottage-annex"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "wood"}, "materialRegions": [{"regionId": "wood", "materialId": "wood", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/material-evidence/04-wood.png", "bbox": {"x": 1600, "y": 714, "width": 70, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0011}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cottage-annex", "note": ""}};
  node_cottage_body_19.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cottage-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cottage-body"};
  (nodes["cliff"] ?? root).add(node_cottage_body_19);
  nodes["cottage-body"] = node_cottage_body_19;
  const mesh_cottage_body_19Geometry = endpoint_cottage_body_19
    ? new THREE.CylinderGeometry(endpoint_cottage_body_19.endRadius, endpoint_cottage_body_19.baseRadius, endpoint_cottage_body_19.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_cottage_body_19) {
    mesh_cottage_body_19Geometry.scale(3.7456000000000005, 2.4, 2.8092);
  }
  const mesh_cottage_body_19 = new THREE.Mesh(
    mesh_cottage_body_19Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cottage_body_19.name = "cottage walls";
  if (endpoint_cottage_body_19) {
    mesh_cottage_body_19.position.copy(endpoint_cottage_body_19.midpoint);
    mesh_cottage_body_19.quaternion.copy(endpoint_cottage_body_19.quaternion);
  }
  mesh_cottage_body_19.castShadow = options.castShadow ?? true;
  mesh_cottage_body_19.receiveShadow = options.receiveShadow ?? true;
  mesh_cottage_body_19.userData.sculptComponent = {"id": "cottage-body", "name": "cottage walls", "level": "macro", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of cottage walls.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.5349999999999993, 1.2, 8.431000000000001], "localEnd": [0.5349999999999993, 1.2, 8.431000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.7456000000000005, "height": 2.4, "depth": 2.8092, "units": "world", "confidence": 0.7}, "transform": {"position": [0.5349999999999993, 1.2, 8.431000000000001], "rotation": [0, 0.55, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cottage-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cottage-body"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cottage-annex"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "wood"}, "materialRegions": [{"regionId": "wood", "materialId": "wood", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/material-evidence/04-wood.png", "bbox": {"x": 1600, "y": 714, "width": 70, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0011}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cottage-annex", "note": ""}};
  node_cottage_body_19.add(mesh_cottage_body_19);
  meshes["cottage-body"] = mesh_cottage_body_19;
  colliders["cottage-body"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cottage-body"] ??= [];
  destructionGroups["cottage-body"].push(node_cottage_body_19);

  const endpoint_cottage_roof_20 = makeAttachmentEndpoint(null);
  const node_cottage_roof_20 = new THREE.Group();
  node_cottage_roof_20.name = "cottage gable roof__pivot";
  node_cottage_roof_20.scale.set(1, 1, 1);
  if (endpoint_cottage_roof_20) {
    node_cottage_roof_20.position.copy(endpoint_cottage_roof_20.start);
    node_cottage_roof_20.rotation.set(0.0, 1.5707963267948966, 0.0);
  } else {
    node_cottage_roof_20.position.set(-2.1228000000000002, 1.2, 0.0);
    node_cottage_roof_20.rotation.set(0.0, 1.5707963267948966, 0.0);
  }
  node_cottage_roof_20.userData.sculptComponent = {"id": "cottage-roof", "name": "cottage gable roof", "level": "meso", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Gable roof = triangle profile extruded along the ridge.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-1.6855200000000001, 0], [1.6855200000000001, 0], [0, 3.302]], "depth": 4.2456000000000005}}, "parent": "cottage-body", "attachment": {"parentSocket": "cottage-body", "contactType": "embed", "localStart": [-2.1228000000000002, 1.2, 0], "localEnd": [-2.1228000000000002, 1.2, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.1228000000000002, 1.2, 0], "rotation": [0, 1.5707963267948966, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cottage-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cottage-roof"}, "material": "roof-red", "materialLayers": ["roof-red"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-planks", "kind": "groove", "mapsTo": "roof-red.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:roof-planks"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "roof-red"}, "materialRegions": [{"regionId": "roof", "materialId": "roof-red", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/material-evidence/05-roof.png", "bbox": {"x": 1612, "y": 510, "width": 100, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0016}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(191, 84, 56, 1.0)", "secondaryAlbedo": "rgba(182, 84, 54, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:roof-planks", "note": ""}};
  node_cottage_roof_20.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cottage-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cottage-roof"};
  (nodes["cottage-body"] ?? root).add(node_cottage_roof_20);
  nodes["cottage-roof"] = node_cottage_roof_20;
  const mesh_cottage_roof_20Geometry = endpoint_cottage_roof_20
    ? new THREE.CylinderGeometry(endpoint_cottage_roof_20.endRadius, endpoint_cottage_roof_20.baseRadius, endpoint_cottage_roof_20.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-1.6855200000000001, 0], [1.6855200000000001, 0], [0, 3.302]], "depth": 4.2456000000000005});
  if (!endpoint_cottage_roof_20) {
    mesh_cottage_roof_20Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_cottage_roof_20 = new THREE.Mesh(
    mesh_cottage_roof_20Geometry,
    materialMap["roof-red"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cottage_roof_20.name = "cottage gable roof";
  if (endpoint_cottage_roof_20) {
    mesh_cottage_roof_20.position.copy(endpoint_cottage_roof_20.midpoint);
    mesh_cottage_roof_20.quaternion.copy(endpoint_cottage_roof_20.quaternion);
  }
  mesh_cottage_roof_20.castShadow = options.castShadow ?? true;
  mesh_cottage_roof_20.receiveShadow = options.receiveShadow ?? true;
  mesh_cottage_roof_20.userData.sculptComponent = {"id": "cottage-roof", "name": "cottage gable roof", "level": "meso", "role": "body", "importance": 0.85, "confidence": 0.7, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Gable roof = triangle profile extruded along the ridge.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-1.6855200000000001, 0], [1.6855200000000001, 0], [0, 3.302]], "depth": 4.2456000000000005}}, "parent": "cottage-body", "attachment": {"parentSocket": "cottage-body", "contactType": "embed", "localStart": [-2.1228000000000002, 1.2, 0], "localEnd": [-2.1228000000000002, 1.2, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.1228000000000002, 1.2, 0], "rotation": [0, 1.5707963267948966, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cottage-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cottage-roof"}, "material": "roof-red", "materialLayers": ["roof-red"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "roof-planks", "kind": "groove", "mapsTo": "roof-red.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:roof-planks"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "roof-red"}, "materialRegions": [{"regionId": "roof", "materialId": "roof-red", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/material-evidence/05-roof.png", "bbox": {"x": 1612, "y": 510, "width": 100, "height": 60}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0016}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(191, 84, 56, 1.0)", "secondaryAlbedo": "rgba(182, 84, 54, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:roof-planks", "note": ""}};
  node_cottage_roof_20.add(mesh_cottage_roof_20);
  meshes["cottage-roof"] = mesh_cottage_roof_20;
  colliders["cottage-roof"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cottage-roof"] ??= [];
  destructionGroups["cottage-roof"].push(node_cottage_roof_20);

  const endpoint_annex_body_21 = makeAttachmentEndpoint(null);
  const node_annex_body_21 = new THREE.Group();
  node_annex_body_21.name = "annex walls__pivot";
  node_annex_body_21.scale.set(1, 1, 1);
  if (endpoint_annex_body_21) {
    node_annex_body_21.position.copy(endpoint_annex_body_21.start);
    node_annex_body_21.rotation.set(0.0, 0.55, 0.0);
  } else {
    node_annex_body_21.position.set(1.9129999999999994, 1.0, 11.271);
    node_annex_body_21.rotation.set(0.0, 0.55, 0.0);
  }
  node_annex_body_21.userData.sculptComponent = {"id": "annex-body", "name": "annex walls", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of annex walls.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.9129999999999994, 1.0, 11.271], "localEnd": [1.9129999999999994, 1.0, 11.271], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.1192, "height": 2.0, "depth": 2.1192, "units": "world", "confidence": 0.7}, "transform": {"position": [1.9129999999999994, 1.0, 11.271], "rotation": [0, 0.55, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "annex-body"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cottage-annex"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cottage-annex", "note": ""}};
  node_annex_body_21.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "annex-body"};
  (nodes["cliff"] ?? root).add(node_annex_body_21);
  nodes["annex-body"] = node_annex_body_21;
  const mesh_annex_body_21Geometry = endpoint_annex_body_21
    ? new THREE.CylinderGeometry(endpoint_annex_body_21.endRadius, endpoint_annex_body_21.baseRadius, endpoint_annex_body_21.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_annex_body_21) {
    mesh_annex_body_21Geometry.scale(2.1192, 2.0, 2.1192);
  }
  const mesh_annex_body_21 = new THREE.Mesh(
    mesh_annex_body_21Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_body_21.name = "annex walls";
  if (endpoint_annex_body_21) {
    mesh_annex_body_21.position.copy(endpoint_annex_body_21.midpoint);
    mesh_annex_body_21.quaternion.copy(endpoint_annex_body_21.quaternion);
  }
  mesh_annex_body_21.castShadow = options.castShadow ?? true;
  mesh_annex_body_21.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_body_21.userData.sculptComponent = {"id": "annex-body", "name": "annex walls", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of annex walls.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.9129999999999994, 1.0, 11.271], "localEnd": [1.9129999999999994, 1.0, 11.271], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.1192, "height": 2.0, "depth": 2.1192, "units": "world", "confidence": 0.7}, "transform": {"position": [1.9129999999999994, 1.0, 11.271], "rotation": [0, 0.55, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-body", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "annex-body"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cottage-annex"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:cottage-annex", "note": ""}};
  node_annex_body_21.add(mesh_annex_body_21);
  meshes["annex-body"] = mesh_annex_body_21;
  colliders["annex-body"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-body"] ??= [];
  destructionGroups["annex-body"].push(node_annex_body_21);

  const attachment_annex_roof_22 = {"parentSocket": "annex-body", "contactType": "embed", "localStart": [0, 1.8, 0], "localEnd": [0, 1.8, 0], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_annex_roof_22 = makeAttachmentEndpoint(attachment_annex_roof_22);
  const node_annex_roof_22 = new THREE.Group();
  node_annex_roof_22.name = "annex hipped roof__pivot";
  node_annex_roof_22.scale.set(1, 1, 1);
  if (endpoint_annex_roof_22) {
    node_annex_roof_22.position.copy(endpoint_annex_roof_22.start);
    node_annex_roof_22.rotation.set(0.0, 0.7853981633974483, 0.0);
  } else {
    node_annex_roof_22.position.set(0.0, 1.8, 0.0);
    node_annex_roof_22.rotation.set(0.0, 0.7853981633974483, 0.0);
  }
  node_annex_roof_22.userData.sculptComponent = {"id": "annex-roof", "name": "annex hipped roof", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Hipped roof = 4-sided pyramid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 4}, "parent": "annex-body", "attachment": {"parentSocket": "annex-body", "contactType": "embed", "localStart": [0, 1.8, 0], "localEnd": [0, 1.8, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.3112500000000002, "height": 1.6, "depth": 3.3112500000000002, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 1.8, 0], "rotation": [0, 0.7853981633974483, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "annex-roof"}, "material": "roof-grey", "materialLayers": ["roof-grey"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cottage-annex"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "roof-grey"}, "materialRegions": [{"regionId": "roof", "materialId": "roof-grey", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/material-evidence/11-roof.png", "bbox": {"x": 1795, "y": 632, "width": 60, "height": 30}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0005}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 216, 209, 1.0)", "secondaryAlbedo": "rgba(180, 164, 133, 1.0)", "materialClass": "plastic", "materialClassConfidence": 0.75, "evidenceRef": "detail:cottage-annex", "note": ""}};
  node_annex_roof_22.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "annex-roof"};
  (nodes["annex-body"] ?? root).add(node_annex_roof_22);
  nodes["annex-roof"] = node_annex_roof_22;
  const mesh_annex_roof_22Geometry = endpoint_annex_roof_22
    ? new THREE.CylinderGeometry(endpoint_annex_roof_22.endRadius, endpoint_annex_roof_22.baseRadius, endpoint_annex_roof_22.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_annex_roof_22) {
    mesh_annex_roof_22Geometry.scale(3.3112500000000002, 1.6, 3.3112500000000002);
  }
  const mesh_annex_roof_22 = new THREE.Mesh(
    mesh_annex_roof_22Geometry,
    materialMap["roof-grey"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_annex_roof_22.name = "annex hipped roof";
  if (endpoint_annex_roof_22) {
    mesh_annex_roof_22.position.copy(endpoint_annex_roof_22.midpoint);
    mesh_annex_roof_22.quaternion.copy(endpoint_annex_roof_22.quaternion);
  }
  mesh_annex_roof_22.castShadow = options.castShadow ?? true;
  mesh_annex_roof_22.receiveShadow = options.receiveShadow ?? true;
  mesh_annex_roof_22.userData.sculptComponent = {"id": "annex-roof", "name": "annex hipped roof", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Hipped roof = 4-sided pyramid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 4}, "parent": "annex-body", "attachment": {"parentSocket": "annex-body", "contactType": "embed", "localStart": [0, 1.8, 0], "localEnd": [0, 1.8, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.3112500000000002, "height": 1.6, "depth": 3.3112500000000002, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 1.8, 0], "rotation": [0, 0.7853981633974483, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "annex-roof", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "annex-roof"}, "material": "roof-grey", "materialLayers": ["roof-grey"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cottage-annex"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "roof-grey"}, "materialRegions": [{"regionId": "roof", "materialId": "roof-grey", "profileId": "plastic.matte", "crop": {"path": "sky-island-img2/material-evidence/11-roof.png", "bbox": {"x": 1795, "y": 632, "width": 60, "height": 30}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0005}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 216, 209, 1.0)", "secondaryAlbedo": "rgba(180, 164, 133, 1.0)", "materialClass": "plastic", "materialClassConfidence": 0.75, "evidenceRef": "detail:cottage-annex", "note": ""}};
  node_annex_roof_22.add(mesh_annex_roof_22);
  meshes["annex-roof"] = mesh_annex_roof_22;
  colliders["annex-roof"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["annex-roof"] ??= [];
  destructionGroups["annex-roof"].push(node_annex_roof_22);

  const attachment_pond_23 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.3950000000000005, 0.02, 9.419], "localEnd": [-7.3950000000000005, 0.02, 9.419], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_pond_23 = makeAttachmentEndpoint(attachment_pond_23);
  const node_pond_23 = new THREE.Group();
  node_pond_23.name = "Pond__pivot";
  node_pond_23.scale.set(1, 1, 1);
  if (endpoint_pond_23) {
    node_pond_23.position.copy(endpoint_pond_23.start);
    node_pond_23.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_pond_23.position.set(-7.3950000000000005, 0.02, 9.419);
    node_pond_23.rotation.set(0.0, 0.0, 0.0);
  }
  node_pond_23.userData.sculptComponent = {"id": "pond", "name": "Pond", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of Pond.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.3950000000000005, 0.02, 9.419], "localEnd": [-7.3950000000000005, 0.02, 9.419], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5223000000000002, "height": 0.05, "depth": 1.171, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.3950000000000005, 0.02, 9.419], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "pond", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "pond"}, "material": "water", "materialLayers": ["water"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:pond"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "water"}, "materialRegions": [{"regionId": "water", "materialId": "water", "profileId": "plastic.glossy", "crop": {"path": "sky-island-img2/material-evidence/10-water.png", "bbox": {"x": 1346, "y": 900, "width": 45, "height": 15}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0002}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 216, 216, 1.0)", "secondaryAlbedo": "rgba(207, 209, 125, 1.0)", "materialClass": "plastic", "materialClassConfidence": 0.75, "evidenceRef": "detail:pond", "note": ""}};
  node_pond_23.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "pond", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "pond"};
  (nodes["cliff"] ?? root).add(node_pond_23);
  nodes["pond"] = node_pond_23;
  const mesh_pond_23Geometry = endpoint_pond_23
    ? new THREE.CylinderGeometry(endpoint_pond_23.endRadius, endpoint_pond_23.baseRadius, endpoint_pond_23.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_pond_23) {
    mesh_pond_23Geometry.scale(1.5223000000000002, 0.05, 1.171);
  }
  const mesh_pond_23 = new THREE.Mesh(
    mesh_pond_23Geometry,
    materialMap["water"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_pond_23.name = "Pond";
  if (endpoint_pond_23) {
    mesh_pond_23.position.copy(endpoint_pond_23.midpoint);
    mesh_pond_23.quaternion.copy(endpoint_pond_23.quaternion);
  }
  mesh_pond_23.castShadow = options.castShadow ?? true;
  mesh_pond_23.receiveShadow = options.receiveShadow ?? true;
  mesh_pond_23.userData.sculptComponent = {"id": "pond", "name": "Pond", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of Pond.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.3950000000000005, 0.02, 9.419], "localEnd": [-7.3950000000000005, 0.02, 9.419], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5223000000000002, "height": 0.05, "depth": 1.171, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.3950000000000005, 0.02, 9.419], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "pond", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "pond"}, "material": "water", "materialLayers": ["water"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:pond"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "water"}, "materialRegions": [{"regionId": "water", "materialId": "water", "profileId": "plastic.glossy", "crop": {"path": "sky-island-img2/material-evidence/10-water.png", "bbox": {"x": 1346, "y": 900, "width": 45, "height": 15}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0002}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 216, 216, 1.0)", "secondaryAlbedo": "rgba(207, 209, 125, 1.0)", "materialClass": "plastic", "materialClassConfidence": 0.75, "evidenceRef": "detail:pond", "note": ""}};
  node_pond_23.add(mesh_pond_23);
  meshes["pond"] = mesh_pond_23;
  colliders["pond"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["pond"] ??= [];
  destructionGroups["pond"].push(node_pond_23);

  const attachment_parasol_canopy_24 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.624, 1.872, 8.662], "localEnd": [-10.624, 1.872, 8.662], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_parasol_canopy_24 = makeAttachmentEndpoint(attachment_parasol_canopy_24);
  const node_parasol_canopy_24 = new THREE.Group();
  node_parasol_canopy_24.name = "Parasol canopy__pivot";
  node_parasol_canopy_24.scale.set(1, 1, 1);
  if (endpoint_parasol_canopy_24) {
    node_parasol_canopy_24.position.copy(endpoint_parasol_canopy_24.start);
    node_parasol_canopy_24.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_parasol_canopy_24.position.set(-10.624, 1.872, 8.662);
    node_parasol_canopy_24.rotation.set(0.0, 0.0, 0.0);
  }
  node_parasol_canopy_24.userData.sculptComponent = {"id": "parasol-canopy", "name": "Parasol canopy", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "cone chosen from the observed form of Parasol canopy.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.624, 1.872, 8.662], "localEnd": [-10.624, 1.872, 8.662], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.6, "height": 0.5, "depth": 1.6, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.624, 1.872, 8.662], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "parasol-canopy", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "parasol-canopy"}, "material": "cream", "materialLayers": ["cream"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "cream"}, "materialRegions": [{"regionId": "canopy", "materialId": "cream", "profileId": "fabric.woven-matte", "crop": {"path": "sky-island-img2/material-evidence/13-canopy.png", "bbox": {"x": 1173, "y": 857, "width": 45, "height": 25}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0003}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(237, 224, 191, 1.0)", "secondaryAlbedo": "rgba(252, 252, 209, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_parasol_canopy_24.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "parasol-canopy", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "parasol-canopy"};
  (nodes["cliff"] ?? root).add(node_parasol_canopy_24);
  nodes["parasol-canopy"] = node_parasol_canopy_24;
  const mesh_parasol_canopy_24Geometry = endpoint_parasol_canopy_24
    ? new THREE.CylinderGeometry(endpoint_parasol_canopy_24.endRadius, endpoint_parasol_canopy_24.baseRadius, endpoint_parasol_canopy_24.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_parasol_canopy_24) {
    mesh_parasol_canopy_24Geometry.scale(1.6, 0.5, 1.6);
  }
  const mesh_parasol_canopy_24 = new THREE.Mesh(
    mesh_parasol_canopy_24Geometry,
    materialMap["cream"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_parasol_canopy_24.name = "Parasol canopy";
  if (endpoint_parasol_canopy_24) {
    mesh_parasol_canopy_24.position.copy(endpoint_parasol_canopy_24.midpoint);
    mesh_parasol_canopy_24.quaternion.copy(endpoint_parasol_canopy_24.quaternion);
  }
  mesh_parasol_canopy_24.castShadow = options.castShadow ?? true;
  mesh_parasol_canopy_24.receiveShadow = options.receiveShadow ?? true;
  mesh_parasol_canopy_24.userData.sculptComponent = {"id": "parasol-canopy", "name": "Parasol canopy", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "cone chosen from the observed form of Parasol canopy.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.624, 1.872, 8.662], "localEnd": [-10.624, 1.872, 8.662], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.6, "height": 0.5, "depth": 1.6, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.624, 1.872, 8.662], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "parasol-canopy", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "parasol-canopy"}, "material": "cream", "materialLayers": ["cream"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "cream"}, "materialRegions": [{"regionId": "canopy", "materialId": "cream", "profileId": "fabric.woven-matte", "crop": {"path": "sky-island-img2/material-evidence/13-canopy.png", "bbox": {"x": 1173, "y": 857, "width": 45, "height": 25}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0003}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(237, 224, 191, 1.0)", "secondaryAlbedo": "rgba(252, 252, 209, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_parasol_canopy_24.add(mesh_parasol_canopy_24);
  meshes["parasol-canopy"] = mesh_parasol_canopy_24;
  colliders["parasol-canopy"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["parasol-canopy"] ??= [];
  destructionGroups["parasol-canopy"].push(node_parasol_canopy_24);

  const attachment_parasol_pole_25 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.624, 0.8860000000000001, 8.662], "localEnd": [-10.624, 0.8860000000000001, 8.662], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_parasol_pole_25 = makeAttachmentEndpoint(attachment_parasol_pole_25);
  const node_parasol_pole_25 = new THREE.Group();
  node_parasol_pole_25.name = "Parasol pole__pivot";
  node_parasol_pole_25.scale.set(1, 1, 1);
  if (endpoint_parasol_pole_25) {
    node_parasol_pole_25.position.copy(endpoint_parasol_pole_25.start);
    node_parasol_pole_25.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_parasol_pole_25.position.set(-10.624, 0.8860000000000001, 8.662);
    node_parasol_pole_25.rotation.set(0.0, 0.0, 0.0);
  }
  node_parasol_pole_25.userData.sculptComponent = {"id": "parasol-pole", "name": "Parasol pole", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of Parasol pole.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.624, 0.8860000000000001, 8.662], "localEnd": [-10.624, 0.8860000000000001, 8.662], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.08, "height": 1.872, "depth": 0.08, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.624, 0.8860000000000001, 8.662], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "parasol-pole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "parasol-pole"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": ""}};
  node_parasol_pole_25.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "parasol-pole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "parasol-pole"};
  (nodes["cliff"] ?? root).add(node_parasol_pole_25);
  nodes["parasol-pole"] = node_parasol_pole_25;
  const mesh_parasol_pole_25Geometry = endpoint_parasol_pole_25
    ? new THREE.CylinderGeometry(endpoint_parasol_pole_25.endRadius, endpoint_parasol_pole_25.baseRadius, endpoint_parasol_pole_25.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_parasol_pole_25) {
    mesh_parasol_pole_25Geometry.scale(0.08, 1.872, 0.08);
  }
  const mesh_parasol_pole_25 = new THREE.Mesh(
    mesh_parasol_pole_25Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_parasol_pole_25.name = "Parasol pole";
  if (endpoint_parasol_pole_25) {
    mesh_parasol_pole_25.position.copy(endpoint_parasol_pole_25.midpoint);
    mesh_parasol_pole_25.quaternion.copy(endpoint_parasol_pole_25.quaternion);
  }
  mesh_parasol_pole_25.castShadow = options.castShadow ?? true;
  mesh_parasol_pole_25.receiveShadow = options.receiveShadow ?? true;
  mesh_parasol_pole_25.userData.sculptComponent = {"id": "parasol-pole", "name": "Parasol pole", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of Parasol pole.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.624, 0.8860000000000001, 8.662], "localEnd": [-10.624, 0.8860000000000001, 8.662], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.08, "height": 1.872, "depth": 0.08, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.624, 0.8860000000000001, 8.662], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "parasol-pole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "parasol-pole"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": ""}};
  node_parasol_pole_25.add(mesh_parasol_pole_25);
  meshes["parasol-pole"] = mesh_parasol_pole_25;
  colliders["parasol-pole"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["parasol-pole"] ??= [];
  destructionGroups["parasol-pole"].push(node_parasol_pole_25);

  const attachment_table_26 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-0.9240000000000004, 0.45, 0.5960000000000001], "localEnd": [-0.9240000000000004, 0.45, 0.5960000000000001], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_table_26 = makeAttachmentEndpoint(attachment_table_26);
  const node_table_26 = new THREE.Group();
  node_table_26.name = "Round table__pivot";
  node_table_26.scale.set(1, 1, 1);
  if (endpoint_table_26) {
    node_table_26.position.copy(endpoint_table_26.start);
    node_table_26.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_table_26.position.set(-0.9240000000000004, 0.45, 0.5960000000000001);
    node_table_26.rotation.set(0.0, 0.0, 0.0);
  }
  node_table_26.userData.sculptComponent = {"id": "table", "name": "Round table", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of Round table.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-0.9240000000000004, 0.45, 0.5960000000000001], "localEnd": [-0.9240000000000004, 0.45, 0.5960000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.0, "height": 0.9, "depth": 1.0, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9240000000000004, 0.45, 0.5960000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "table", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "table"}, "material": "cream", "materialLayers": ["cream"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(237, 224, 191, 1.0)", "secondaryAlbedo": "rgba(252, 252, 209, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_table_26.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "table", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "table"};
  (nodes["cliff"] ?? root).add(node_table_26);
  nodes["table"] = node_table_26;
  const mesh_table_26Geometry = endpoint_table_26
    ? new THREE.CylinderGeometry(endpoint_table_26.endRadius, endpoint_table_26.baseRadius, endpoint_table_26.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_table_26) {
    mesh_table_26Geometry.scale(1.0, 0.9, 1.0);
  }
  const mesh_table_26 = new THREE.Mesh(
    mesh_table_26Geometry,
    materialMap["cream"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_table_26.name = "Round table";
  if (endpoint_table_26) {
    mesh_table_26.position.copy(endpoint_table_26.midpoint);
    mesh_table_26.quaternion.copy(endpoint_table_26.quaternion);
  }
  mesh_table_26.castShadow = options.castShadow ?? true;
  mesh_table_26.receiveShadow = options.receiveShadow ?? true;
  mesh_table_26.userData.sculptComponent = {"id": "table", "name": "Round table", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of Round table.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-0.9240000000000004, 0.45, 0.5960000000000001], "localEnd": [-0.9240000000000004, 0.45, 0.5960000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.0, "height": 0.9, "depth": 1.0, "units": "world", "confidence": 0.7}, "transform": {"position": [-0.9240000000000004, 0.45, 0.5960000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "table", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "table"}, "material": "cream", "materialLayers": ["cream"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(237, 224, 191, 1.0)", "secondaryAlbedo": "rgba(252, 252, 209, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_table_26.add(mesh_table_26);
  meshes["table"] = mesh_table_26;
  colliders["table"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["table"] ??= [];
  destructionGroups["table"].push(node_table_26);

  const endpoint_bench_27 = makeAttachmentEndpoint(null);
  const node_bench_27 = new THREE.Group();
  node_bench_27.name = "Bench__pivot";
  node_bench_27.scale.set(1, 1, 1);
  if (endpoint_bench_27) {
    node_bench_27.position.copy(endpoint_bench_27.start);
    node_bench_27.rotation.set(0.0, 0.4, 0.0);
  } else {
    node_bench_27.position.set(1.3939999999999992, 0.25, 0.919);
    node_bench_27.rotation.set(0.0, 0.4, 0.0);
  }
  node_bench_27.userData.sculptComponent = {"id": "bench", "name": "Bench", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of Bench.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.3939999999999992, 0.25, 0.919], "localEnd": [1.3939999999999992, 0.25, 0.919], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1, "height": 0.5, "depth": 0.4, "units": "world", "confidence": 0.7}, "transform": {"position": [1.3939999999999992, 0.25, 0.919], "rotation": [0, 0.4, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "bench", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "bench"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": ""}};
  node_bench_27.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "bench", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "bench"};
  (nodes["cliff"] ?? root).add(node_bench_27);
  nodes["bench"] = node_bench_27;
  const mesh_bench_27Geometry = endpoint_bench_27
    ? new THREE.CylinderGeometry(endpoint_bench_27.endRadius, endpoint_bench_27.baseRadius, endpoint_bench_27.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  if (!endpoint_bench_27) {
    mesh_bench_27Geometry.scale(1.1, 0.5, 0.4);
  }
  const mesh_bench_27 = new THREE.Mesh(
    mesh_bench_27Geometry,
    materialMap["wood"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_bench_27.name = "Bench";
  if (endpoint_bench_27) {
    mesh_bench_27.position.copy(endpoint_bench_27.midpoint);
    mesh_bench_27.quaternion.copy(endpoint_bench_27.quaternion);
  }
  mesh_bench_27.castShadow = options.castShadow ?? true;
  mesh_bench_27.receiveShadow = options.receiveShadow ?? true;
  mesh_bench_27.userData.sculptComponent = {"id": "bench", "name": "Bench", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "box chosen from the observed form of Bench.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.3939999999999992, 0.25, 0.919], "localEnd": [1.3939999999999992, 0.25, 0.919], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1, "height": 0.5, "depth": 0.4, "units": "world", "confidence": 0.7}, "transform": {"position": [1.3939999999999992, 0.25, 0.919], "rotation": [0, 0.4, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "bench", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "bench"}, "material": "wood", "materialLayers": ["wood"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:parasol-table-bench"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(140, 96, 61, 1.0)", "secondaryAlbedo": "rgba(211, 159, 114, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:parasol-table-bench", "note": ""}};
  node_bench_27.add(mesh_bench_27);
  meshes["bench"] = mesh_bench_27;
  colliders["bench"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["bench"] ??= [];
  destructionGroups["bench"].push(node_bench_27);

  const endpoint_gardenA_0_28 = makeAttachmentEndpoint(null);
  const node_gardenA_0_28 = new THREE.Group();
  node_gardenA_0_28.name = "gardenA flower clump 0__pivot";
  node_gardenA_0_28.scale.set(1, 1, 1);
  if (endpoint_gardenA_0_28) {
    node_gardenA_0_28.position.copy(endpoint_gardenA_0_28.start);
    node_gardenA_0_28.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenA_0_28.position.set(-9.889000000000001, 0.35, 2.1870000000000003);
    node_gardenA_0_28.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenA_0_28.userData.sculptComponent = {"id": "gardenA-0", "name": "gardenA flower clump 0", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-9.889000000000001, 0.35, 2.1870000000000003], "localEnd": [-9.889000000000001, 0.35, 2.1870000000000003], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-9.889000000000001, 0.35, 2.1870000000000003], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-0"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "flowers"}, "materialRegions": [{"regionId": "flowers", "materialId": "flowers", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/14-flowers.png", "bbox": {"x": 918, "y": 714, "width": 55, "height": 45}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0006}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_0_28.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-0"};
  (nodes["cliff"] ?? root).add(node_gardenA_0_28);
  nodes["gardenA-0"] = node_gardenA_0_28;
  const mesh_gardenA_0_28Geometry = endpoint_gardenA_0_28
    ? new THREE.CylinderGeometry(endpoint_gardenA_0_28.endRadius, endpoint_gardenA_0_28.baseRadius, endpoint_gardenA_0_28.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenA_0_28) {
    mesh_gardenA_0_28Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenA_0_28 = new THREE.Mesh(
    mesh_gardenA_0_28Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenA_0_28.name = "gardenA flower clump 0";
  if (endpoint_gardenA_0_28) {
    mesh_gardenA_0_28.position.copy(endpoint_gardenA_0_28.midpoint);
    mesh_gardenA_0_28.quaternion.copy(endpoint_gardenA_0_28.quaternion);
  }
  mesh_gardenA_0_28.castShadow = options.castShadow ?? true;
  mesh_gardenA_0_28.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenA_0_28.userData.sculptComponent = {"id": "gardenA-0", "name": "gardenA flower clump 0", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-9.889000000000001, 0.35, 2.1870000000000003], "localEnd": [-9.889000000000001, 0.35, 2.1870000000000003], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-9.889000000000001, 0.35, 2.1870000000000003], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-0"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "flowers"}, "materialRegions": [{"regionId": "flowers", "materialId": "flowers", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/14-flowers.png", "bbox": {"x": 918, "y": 714, "width": 55, "height": 45}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0006}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_0_28.add(mesh_gardenA_0_28);
  meshes["gardenA-0"] = mesh_gardenA_0_28;
  colliders["gardenA-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenA-0"] ??= [];
  destructionGroups["gardenA-0"].push(node_gardenA_0_28);

  const endpoint_gardenA_1_29 = makeAttachmentEndpoint(null);
  const node_gardenA_1_29 = new THREE.Group();
  node_gardenA_1_29.name = "gardenA flower clump 1__pivot";
  node_gardenA_1_29.scale.set(1, 1, 1);
  if (endpoint_gardenA_1_29) {
    node_gardenA_1_29.position.copy(endpoint_gardenA_1_29.start);
    node_gardenA_1_29.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenA_1_29.position.set(-10.609439665610903, 0.35, 2.8867015221290537);
    node_gardenA_1_29.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenA_1_29.userData.sculptComponent = {"id": "gardenA-1", "name": "gardenA flower clump 1", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.609439665610903, 0.35, 2.8867015221290537], "localEnd": [-10.609439665610903, 0.35, 2.8867015221290537], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.609439665610903, 0.35, 2.8867015221290537], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-1"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_1_29.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-1"};
  (nodes["cliff"] ?? root).add(node_gardenA_1_29);
  nodes["gardenA-1"] = node_gardenA_1_29;
  const mesh_gardenA_1_29Geometry = endpoint_gardenA_1_29
    ? new THREE.CylinderGeometry(endpoint_gardenA_1_29.endRadius, endpoint_gardenA_1_29.baseRadius, endpoint_gardenA_1_29.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenA_1_29) {
    mesh_gardenA_1_29Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenA_1_29 = new THREE.Mesh(
    mesh_gardenA_1_29Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenA_1_29.name = "gardenA flower clump 1";
  if (endpoint_gardenA_1_29) {
    mesh_gardenA_1_29.position.copy(endpoint_gardenA_1_29.midpoint);
    mesh_gardenA_1_29.quaternion.copy(endpoint_gardenA_1_29.quaternion);
  }
  mesh_gardenA_1_29.castShadow = options.castShadow ?? true;
  mesh_gardenA_1_29.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenA_1_29.userData.sculptComponent = {"id": "gardenA-1", "name": "gardenA flower clump 1", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.609439665610903, 0.35, 2.8867015221290537], "localEnd": [-10.609439665610903, 0.35, 2.8867015221290537], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.609439665610903, 0.35, 2.8867015221290537], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-1"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_1_29.add(mesh_gardenA_1_29);
  meshes["gardenA-1"] = mesh_gardenA_1_29;
  colliders["gardenA-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenA-1"] ??= [];
  destructionGroups["gardenA-1"].push(node_gardenA_1_29);

  const endpoint_gardenA_2_30 = makeAttachmentEndpoint(null);
  const node_gardenA_2_30 = new THREE.Group();
  node_gardenA_2_30.name = "gardenA flower clump 2__pivot";
  node_gardenA_2_30.scale.set(1, 1, 1);
  if (endpoint_gardenA_2_30) {
    node_gardenA_2_30.position.copy(endpoint_gardenA_2_30.start);
    node_gardenA_2_30.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenA_2_30.position.set(-11.287806343056328, 0.35, 2.146138099600694);
    node_gardenA_2_30.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenA_2_30.userData.sculptComponent = {"id": "gardenA-2", "name": "gardenA flower clump 2", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.287806343056328, 0.35, 2.146138099600694], "localEnd": [-11.287806343056328, 0.35, 2.146138099600694], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.287806343056328, 0.35, 2.146138099600694], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-2"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_2_30.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-2"};
  (nodes["cliff"] ?? root).add(node_gardenA_2_30);
  nodes["gardenA-2"] = node_gardenA_2_30;
  const mesh_gardenA_2_30Geometry = endpoint_gardenA_2_30
    ? new THREE.CylinderGeometry(endpoint_gardenA_2_30.endRadius, endpoint_gardenA_2_30.baseRadius, endpoint_gardenA_2_30.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenA_2_30) {
    mesh_gardenA_2_30Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenA_2_30 = new THREE.Mesh(
    mesh_gardenA_2_30Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenA_2_30.name = "gardenA flower clump 2";
  if (endpoint_gardenA_2_30) {
    mesh_gardenA_2_30.position.copy(endpoint_gardenA_2_30.midpoint);
    mesh_gardenA_2_30.quaternion.copy(endpoint_gardenA_2_30.quaternion);
  }
  mesh_gardenA_2_30.castShadow = options.castShadow ?? true;
  mesh_gardenA_2_30.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenA_2_30.userData.sculptComponent = {"id": "gardenA-2", "name": "gardenA flower clump 2", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.287806343056328, 0.35, 2.146138099600694], "localEnd": [-11.287806343056328, 0.35, 2.146138099600694], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.287806343056328, 0.35, 2.146138099600694], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-2"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_2_30.add(mesh_gardenA_2_30);
  meshes["gardenA-2"] = mesh_gardenA_2_30;
  colliders["gardenA-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenA-2"] ??= [];
  destructionGroups["gardenA-2"].push(node_gardenA_2_30);

  const endpoint_gardenA_3_31 = makeAttachmentEndpoint(null);
  const node_gardenA_3_31 = new THREE.Group();
  node_gardenA_3_31.name = "gardenA flower clump 3__pivot";
  node_gardenA_3_31.scale.set(1, 1, 1);
  if (endpoint_gardenA_3_31) {
    node_gardenA_3_31.position.copy(endpoint_gardenA_3_31.start);
    node_gardenA_3_31.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenA_3_31.position.set(-10.527750711592388, 0.35, 1.489684773814912);
    node_gardenA_3_31.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenA_3_31.userData.sculptComponent = {"id": "gardenA-3", "name": "gardenA flower clump 3", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.527750711592388, 0.35, 1.489684773814912], "localEnd": [-10.527750711592388, 0.35, 1.489684773814912], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.527750711592388, 0.35, 1.489684773814912], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-3"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_3_31.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-3"};
  (nodes["cliff"] ?? root).add(node_gardenA_3_31);
  nodes["gardenA-3"] = node_gardenA_3_31;
  const mesh_gardenA_3_31Geometry = endpoint_gardenA_3_31
    ? new THREE.CylinderGeometry(endpoint_gardenA_3_31.endRadius, endpoint_gardenA_3_31.baseRadius, endpoint_gardenA_3_31.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenA_3_31) {
    mesh_gardenA_3_31Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenA_3_31 = new THREE.Mesh(
    mesh_gardenA_3_31Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenA_3_31.name = "gardenA flower clump 3";
  if (endpoint_gardenA_3_31) {
    mesh_gardenA_3_31.position.copy(endpoint_gardenA_3_31.midpoint);
    mesh_gardenA_3_31.quaternion.copy(endpoint_gardenA_3_31.quaternion);
  }
  mesh_gardenA_3_31.castShadow = options.castShadow ?? true;
  mesh_gardenA_3_31.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenA_3_31.userData.sculptComponent = {"id": "gardenA-3", "name": "gardenA flower clump 3", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenA flower clump 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.527750711592388, 0.35, 1.489684773814912], "localEnd": [-10.527750711592388, 0.35, 1.489684773814912], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.527750711592388, 0.35, 1.489684773814912], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenA-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenA-3"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenA_3_31.add(mesh_gardenA_3_31);
  meshes["gardenA-3"] = mesh_gardenA_3_31;
  colliders["gardenA-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenA-3"] ??= [];
  destructionGroups["gardenA-3"].push(node_gardenA_3_31);

  const endpoint_gardenB_0_32 = makeAttachmentEndpoint(null);
  const node_gardenB_0_32 = new THREE.Group();
  node_gardenB_0_32.name = "gardenB flower clump 0__pivot";
  node_gardenB_0_32.scale.set(1, 1, 1);
  if (endpoint_gardenB_0_32) {
    node_gardenB_0_32.position.copy(endpoint_gardenB_0_32.start);
    node_gardenB_0_32.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenB_0_32.position.set(-11.141000000000002, 0.35, 7.973000000000001);
    node_gardenB_0_32.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenB_0_32.userData.sculptComponent = {"id": "gardenB-0", "name": "gardenB flower clump 0", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.141000000000002, 0.35, 7.973000000000001], "localEnd": [-11.141000000000002, 0.35, 7.973000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.141000000000002, 0.35, 7.973000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-0"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_0_32.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-0"};
  (nodes["cliff"] ?? root).add(node_gardenB_0_32);
  nodes["gardenB-0"] = node_gardenB_0_32;
  const mesh_gardenB_0_32Geometry = endpoint_gardenB_0_32
    ? new THREE.CylinderGeometry(endpoint_gardenB_0_32.endRadius, endpoint_gardenB_0_32.baseRadius, endpoint_gardenB_0_32.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenB_0_32) {
    mesh_gardenB_0_32Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenB_0_32 = new THREE.Mesh(
    mesh_gardenB_0_32Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenB_0_32.name = "gardenB flower clump 0";
  if (endpoint_gardenB_0_32) {
    mesh_gardenB_0_32.position.copy(endpoint_gardenB_0_32.midpoint);
    mesh_gardenB_0_32.quaternion.copy(endpoint_gardenB_0_32.quaternion);
  }
  mesh_gardenB_0_32.castShadow = options.castShadow ?? true;
  mesh_gardenB_0_32.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenB_0_32.userData.sculptComponent = {"id": "gardenB-0", "name": "gardenB flower clump 0", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.141000000000002, 0.35, 7.973000000000001], "localEnd": [-11.141000000000002, 0.35, 7.973000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.141000000000002, 0.35, 7.973000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-0"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_0_32.add(mesh_gardenB_0_32);
  meshes["gardenB-0"] = mesh_gardenB_0_32;
  colliders["gardenB-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenB-0"] ??= [];
  destructionGroups["gardenB-0"].push(node_gardenB_0_32);

  const endpoint_gardenB_1_33 = makeAttachmentEndpoint(null);
  const node_gardenB_1_33 = new THREE.Group();
  node_gardenB_1_33.name = "gardenB flower clump 1__pivot";
  node_gardenB_1_33.scale.set(1, 1, 1);
  if (endpoint_gardenB_1_33) {
    node_gardenB_1_33.position.copy(endpoint_gardenB_1_33.start);
    node_gardenB_1_33.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenB_1_33.position.set(-11.861439665610904, 0.35, 8.672701522129055);
    node_gardenB_1_33.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenB_1_33.userData.sculptComponent = {"id": "gardenB-1", "name": "gardenB flower clump 1", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.861439665610904, 0.35, 8.672701522129055], "localEnd": [-11.861439665610904, 0.35, 8.672701522129055], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.861439665610904, 0.35, 8.672701522129055], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-1"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_1_33.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-1"};
  (nodes["cliff"] ?? root).add(node_gardenB_1_33);
  nodes["gardenB-1"] = node_gardenB_1_33;
  const mesh_gardenB_1_33Geometry = endpoint_gardenB_1_33
    ? new THREE.CylinderGeometry(endpoint_gardenB_1_33.endRadius, endpoint_gardenB_1_33.baseRadius, endpoint_gardenB_1_33.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenB_1_33) {
    mesh_gardenB_1_33Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenB_1_33 = new THREE.Mesh(
    mesh_gardenB_1_33Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenB_1_33.name = "gardenB flower clump 1";
  if (endpoint_gardenB_1_33) {
    mesh_gardenB_1_33.position.copy(endpoint_gardenB_1_33.midpoint);
    mesh_gardenB_1_33.quaternion.copy(endpoint_gardenB_1_33.quaternion);
  }
  mesh_gardenB_1_33.castShadow = options.castShadow ?? true;
  mesh_gardenB_1_33.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenB_1_33.userData.sculptComponent = {"id": "gardenB-1", "name": "gardenB flower clump 1", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.861439665610904, 0.35, 8.672701522129055], "localEnd": [-11.861439665610904, 0.35, 8.672701522129055], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.861439665610904, 0.35, 8.672701522129055], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-1"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_1_33.add(mesh_gardenB_1_33);
  meshes["gardenB-1"] = mesh_gardenB_1_33;
  colliders["gardenB-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenB-1"] ??= [];
  destructionGroups["gardenB-1"].push(node_gardenB_1_33);

  const endpoint_gardenB_2_34 = makeAttachmentEndpoint(null);
  const node_gardenB_2_34 = new THREE.Group();
  node_gardenB_2_34.name = "gardenB flower clump 2__pivot";
  node_gardenB_2_34.scale.set(1, 1, 1);
  if (endpoint_gardenB_2_34) {
    node_gardenB_2_34.position.copy(endpoint_gardenB_2_34.start);
    node_gardenB_2_34.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenB_2_34.position.set(-12.539806343056329, 0.35, 7.932138099600695);
    node_gardenB_2_34.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenB_2_34.userData.sculptComponent = {"id": "gardenB-2", "name": "gardenB flower clump 2", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.539806343056329, 0.35, 7.932138099600695], "localEnd": [-12.539806343056329, 0.35, 7.932138099600695], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.539806343056329, 0.35, 7.932138099600695], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-2"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_2_34.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-2"};
  (nodes["cliff"] ?? root).add(node_gardenB_2_34);
  nodes["gardenB-2"] = node_gardenB_2_34;
  const mesh_gardenB_2_34Geometry = endpoint_gardenB_2_34
    ? new THREE.CylinderGeometry(endpoint_gardenB_2_34.endRadius, endpoint_gardenB_2_34.baseRadius, endpoint_gardenB_2_34.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenB_2_34) {
    mesh_gardenB_2_34Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenB_2_34 = new THREE.Mesh(
    mesh_gardenB_2_34Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenB_2_34.name = "gardenB flower clump 2";
  if (endpoint_gardenB_2_34) {
    mesh_gardenB_2_34.position.copy(endpoint_gardenB_2_34.midpoint);
    mesh_gardenB_2_34.quaternion.copy(endpoint_gardenB_2_34.quaternion);
  }
  mesh_gardenB_2_34.castShadow = options.castShadow ?? true;
  mesh_gardenB_2_34.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenB_2_34.userData.sculptComponent = {"id": "gardenB-2", "name": "gardenB flower clump 2", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.539806343056329, 0.35, 7.932138099600695], "localEnd": [-12.539806343056329, 0.35, 7.932138099600695], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.539806343056329, 0.35, 7.932138099600695], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-2"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_2_34.add(mesh_gardenB_2_34);
  meshes["gardenB-2"] = mesh_gardenB_2_34;
  colliders["gardenB-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenB-2"] ??= [];
  destructionGroups["gardenB-2"].push(node_gardenB_2_34);

  const endpoint_gardenB_3_35 = makeAttachmentEndpoint(null);
  const node_gardenB_3_35 = new THREE.Group();
  node_gardenB_3_35.name = "gardenB flower clump 3__pivot";
  node_gardenB_3_35.scale.set(1, 1, 1);
  if (endpoint_gardenB_3_35) {
    node_gardenB_3_35.position.copy(endpoint_gardenB_3_35.start);
    node_gardenB_3_35.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_gardenB_3_35.position.set(-11.779750711592389, 0.35, 7.275684773814913);
    node_gardenB_3_35.rotation.set(0.0, 0.0, 0.0);
  }
  node_gardenB_3_35.userData.sculptComponent = {"id": "gardenB-3", "name": "gardenB flower clump 3", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.779750711592389, 0.35, 7.275684773814913], "localEnd": [-11.779750711592389, 0.35, 7.275684773814913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.779750711592389, 0.35, 7.275684773814913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-3"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_3_35.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-3"};
  (nodes["cliff"] ?? root).add(node_gardenB_3_35);
  nodes["gardenB-3"] = node_gardenB_3_35;
  const mesh_gardenB_3_35Geometry = endpoint_gardenB_3_35
    ? new THREE.CylinderGeometry(endpoint_gardenB_3_35.endRadius, endpoint_gardenB_3_35.baseRadius, endpoint_gardenB_3_35.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_gardenB_3_35) {
    mesh_gardenB_3_35Geometry.scale(0.9, 0.7, 0.9);
  }
  const mesh_gardenB_3_35 = new THREE.Mesh(
    mesh_gardenB_3_35Geometry,
    materialMap["flowers"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_gardenB_3_35.name = "gardenB flower clump 3";
  if (endpoint_gardenB_3_35) {
    mesh_gardenB_3_35.position.copy(endpoint_gardenB_3_35.midpoint);
    mesh_gardenB_3_35.quaternion.copy(endpoint_gardenB_3_35.quaternion);
  }
  mesh_gardenB_3_35.castShadow = options.castShadow ?? true;
  mesh_gardenB_3_35.receiveShadow = options.receiveShadow ?? true;
  mesh_gardenB_3_35.userData.sculptComponent = {"id": "gardenB-3", "name": "gardenB flower clump 3", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of gardenB flower clump 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.779750711592389, 0.35, 7.275684773814913], "localEnd": [-11.779750711592389, 0.35, 7.275684773814913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9, "height": 0.7, "depth": 0.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.779750711592389, 0.35, 7.275684773814913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "gardenB-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "gardenB-3"}, "material": "flowers", "materialLayers": ["flowers"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:flower-garden"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(216, 114, 96, 1.0)", "secondaryAlbedo": "rgba(214, 131, 84, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.75, "evidenceRef": "detail:flower-garden", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_gardenB_3_35.add(mesh_gardenB_3_35);
  meshes["gardenB-3"] = mesh_gardenB_3_35;
  colliders["gardenB-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["gardenB-3"] ??= [];
  destructionGroups["gardenB-3"].push(node_gardenB_3_35);

  const attachment_path_0_36 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_path_0_36 = makeAttachmentEndpoint(attachment_path_0_36);
  const node_path_0_36 = new THREE.Group();
  node_path_0_36.name = "Paver path 0__pivot";
  node_path_0_36.scale.set(1, 1, 1);
  if (endpoint_path_0_36) {
    node_path_0_36.position.copy(endpoint_path_0_36.start);
    node_path_0_36.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_path_0_36.position.set(0.0, 0.0, 0.0);
    node_path_0_36.rotation.set(0.0, 0.0, 0.0);
  }
  node_path_0_36.userData.sculptComponent = {"id": "path-0", "name": "Paver path 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-4.963, -0.33, -4.534], [-4.699, -0.33, -2.959], [-4.794, -0.33, -1.415], [-5.422, -0.33, 0.201], [-5.831, -0.33, 1.796]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-0"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_0_36.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-0"};
  (nodes["cliff"] ?? root).add(node_path_0_36);
  nodes["path-0"] = node_path_0_36;
  const mesh_path_0_36Geometry = endpoint_path_0_36
    ? new THREE.CylinderGeometry(endpoint_path_0_36.endRadius, endpoint_path_0_36.baseRadius, endpoint_path_0_36.length, 32, 12)
    : buildTubeGeometry({"points": [[-4.963, -0.33, -4.534], [-4.699, -0.33, -2.959], [-4.794, -0.33, -1.415], [-5.422, -0.33, 0.201], [-5.831, -0.33, 1.796]], "radius": 0.42, "closed": false});
  if (!endpoint_path_0_36) {
    mesh_path_0_36Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_path_0_36 = new THREE.Mesh(
    mesh_path_0_36Geometry,
    materialMap["path"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_path_0_36.name = "Paver path 0";
  if (endpoint_path_0_36) {
    mesh_path_0_36.position.copy(endpoint_path_0_36.midpoint);
    mesh_path_0_36.quaternion.copy(endpoint_path_0_36.quaternion);
  }
  mesh_path_0_36.castShadow = options.castShadow ?? true;
  mesh_path_0_36.receiveShadow = options.receiveShadow ?? true;
  mesh_path_0_36.userData.sculptComponent = {"id": "path-0", "name": "Paver path 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-4.963, -0.33, -4.534], [-4.699, -0.33, -2.959], [-4.794, -0.33, -1.415], [-5.422, -0.33, 0.201], [-5.831, -0.33, 1.796]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-0"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_0_36.add(mesh_path_0_36);
  meshes["path-0"] = mesh_path_0_36;
  colliders["path-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["path-0"] ??= [];
  destructionGroups["path-0"].push(node_path_0_36);

  const attachment_path_1_37 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_path_1_37 = makeAttachmentEndpoint(attachment_path_1_37);
  const node_path_1_37 = new THREE.Group();
  node_path_1_37.name = "Paver path 1__pivot";
  node_path_1_37.scale.set(1, 1, 1);
  if (endpoint_path_1_37) {
    node_path_1_37.position.copy(endpoint_path_1_37.start);
    node_path_1_37.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_path_1_37.position.set(0.0, 0.0, 0.0);
    node_path_1_37.rotation.set(0.0, 0.0, 0.0);
  }
  node_path_1_37.userData.sculptComponent = {"id": "path-1", "name": "Paver path 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-5.831, -0.33, 1.796], [-3.892, -0.33, 2.566], [-2.029, -0.33, 3.171], [-0.138, -0.33, 3.786], [1.553, -0.33, 4.244]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-1"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_1_37.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-1"};
  (nodes["cliff"] ?? root).add(node_path_1_37);
  nodes["path-1"] = node_path_1_37;
  const mesh_path_1_37Geometry = endpoint_path_1_37
    ? new THREE.CylinderGeometry(endpoint_path_1_37.endRadius, endpoint_path_1_37.baseRadius, endpoint_path_1_37.length, 32, 12)
    : buildTubeGeometry({"points": [[-5.831, -0.33, 1.796], [-3.892, -0.33, 2.566], [-2.029, -0.33, 3.171], [-0.138, -0.33, 3.786], [1.553, -0.33, 4.244]], "radius": 0.42, "closed": false});
  if (!endpoint_path_1_37) {
    mesh_path_1_37Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_path_1_37 = new THREE.Mesh(
    mesh_path_1_37Geometry,
    materialMap["path"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_path_1_37.name = "Paver path 1";
  if (endpoint_path_1_37) {
    mesh_path_1_37.position.copy(endpoint_path_1_37.midpoint);
    mesh_path_1_37.quaternion.copy(endpoint_path_1_37.quaternion);
  }
  mesh_path_1_37.castShadow = options.castShadow ?? true;
  mesh_path_1_37.receiveShadow = options.receiveShadow ?? true;
  mesh_path_1_37.userData.sculptComponent = {"id": "path-1", "name": "Paver path 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-5.831, -0.33, 1.796], [-3.892, -0.33, 2.566], [-2.029, -0.33, 3.171], [-0.138, -0.33, 3.786], [1.553, -0.33, 4.244]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-1"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_1_37.add(mesh_path_1_37);
  meshes["path-1"] = mesh_path_1_37;
  colliders["path-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["path-1"] ??= [];
  destructionGroups["path-1"].push(node_path_1_37);

  const attachment_path_2_38 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_path_2_38 = makeAttachmentEndpoint(attachment_path_2_38);
  const node_path_2_38 = new THREE.Group();
  node_path_2_38.name = "Paver path 2__pivot";
  node_path_2_38.scale.set(1, 1, 1);
  if (endpoint_path_2_38) {
    node_path_2_38.position.copy(endpoint_path_2_38.start);
    node_path_2_38.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_path_2_38.position.set(0.0, 0.0, 0.0);
    node_path_2_38.rotation.set(0.0, 0.0, 0.0);
  }
  node_path_2_38.userData.sculptComponent = {"id": "path-2", "name": "Paver path 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-5.831, -0.33, 1.796], [-6.6, -0.33, 3.714], [-7.186, -0.33, 5.331], [-7.199, -0.33, 6.851], [-6.734, -0.33, 8.25], [-5.639, -0.33, 9.339], [-4.434, -0.33, 10.547], [-3.021, -0.33, 11.49], [-1.424, -0.33, 12.234], [0.567, -0.33, 12.579], [2.744, -0.33, 12.546], [5.0, -0.33, 12.511], [7.163, -0.33, 12.395], [9.496, -0.33, 11.945], [11.294, -0.33, 10.8], [12.304, -0.33, 8.846], [12.527, -0.33, 7.04]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-2"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "path"}, "materialRegions": [{"regionId": "paver", "materialId": "path", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/07-paver.png", "bbox": {"x": 1796, "y": 626, "width": 30, "height": 14}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0001}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_2_38.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-2"};
  (nodes["cliff"] ?? root).add(node_path_2_38);
  nodes["path-2"] = node_path_2_38;
  const mesh_path_2_38Geometry = endpoint_path_2_38
    ? new THREE.CylinderGeometry(endpoint_path_2_38.endRadius, endpoint_path_2_38.baseRadius, endpoint_path_2_38.length, 32, 12)
    : buildTubeGeometry({"points": [[-5.831, -0.33, 1.796], [-6.6, -0.33, 3.714], [-7.186, -0.33, 5.331], [-7.199, -0.33, 6.851], [-6.734, -0.33, 8.25], [-5.639, -0.33, 9.339], [-4.434, -0.33, 10.547], [-3.021, -0.33, 11.49], [-1.424, -0.33, 12.234], [0.567, -0.33, 12.579], [2.744, -0.33, 12.546], [5.0, -0.33, 12.511], [7.163, -0.33, 12.395], [9.496, -0.33, 11.945], [11.294, -0.33, 10.8], [12.304, -0.33, 8.846], [12.527, -0.33, 7.04]], "radius": 0.42, "closed": false});
  if (!endpoint_path_2_38) {
    mesh_path_2_38Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_path_2_38 = new THREE.Mesh(
    mesh_path_2_38Geometry,
    materialMap["path"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_path_2_38.name = "Paver path 2";
  if (endpoint_path_2_38) {
    mesh_path_2_38.position.copy(endpoint_path_2_38.midpoint);
    mesh_path_2_38.quaternion.copy(endpoint_path_2_38.quaternion);
  }
  mesh_path_2_38.castShadow = options.castShadow ?? true;
  mesh_path_2_38.receiveShadow = options.receiveShadow ?? true;
  mesh_path_2_38.userData.sculptComponent = {"id": "path-2", "name": "Paver path 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-5.831, -0.33, 1.796], [-6.6, -0.33, 3.714], [-7.186, -0.33, 5.331], [-7.199, -0.33, 6.851], [-6.734, -0.33, 8.25], [-5.639, -0.33, 9.339], [-4.434, -0.33, 10.547], [-3.021, -0.33, 11.49], [-1.424, -0.33, 12.234], [0.567, -0.33, 12.579], [2.744, -0.33, 12.546], [5.0, -0.33, 12.511], [7.163, -0.33, 12.395], [9.496, -0.33, 11.945], [11.294, -0.33, 10.8], [12.304, -0.33, 8.846], [12.527, -0.33, 7.04]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-2"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "path"}, "materialRegions": [{"regionId": "paver", "materialId": "path", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/07-paver.png", "bbox": {"x": 1796, "y": 626, "width": 30, "height": 14}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0001}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_2_38.add(mesh_path_2_38);
  meshes["path-2"] = mesh_path_2_38;
  colliders["path-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["path-2"] ??= [];
  destructionGroups["path-2"].push(node_path_2_38);

  const attachment_path_3_39 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_path_3_39 = makeAttachmentEndpoint(attachment_path_3_39);
  const node_path_3_39 = new THREE.Group();
  node_path_3_39.name = "Paver path 3__pivot";
  node_path_3_39.scale.set(1, 1, 1);
  if (endpoint_path_3_39) {
    node_path_3_39.position.copy(endpoint_path_3_39.start);
    node_path_3_39.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_path_3_39.position.set(0.0, 0.0, 0.0);
    node_path_3_39.rotation.set(0.0, 0.0, 0.0);
  }
  node_path_3_39.userData.sculptComponent = {"id": "path-3", "name": "Paver path 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-1.229, -0.33, -5.297], [0.455, -0.33, -4.858], [2.075, -0.33, -4.291], [3.943, -0.33, -3.677], [5.234, -0.33, -2.304], [5.452, -0.33, -0.623], [5.409, -0.33, 1.002]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-3"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_3_39.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-3"};
  (nodes["cliff"] ?? root).add(node_path_3_39);
  nodes["path-3"] = node_path_3_39;
  const mesh_path_3_39Geometry = endpoint_path_3_39
    ? new THREE.CylinderGeometry(endpoint_path_3_39.endRadius, endpoint_path_3_39.baseRadius, endpoint_path_3_39.length, 32, 12)
    : buildTubeGeometry({"points": [[-1.229, -0.33, -5.297], [0.455, -0.33, -4.858], [2.075, -0.33, -4.291], [3.943, -0.33, -3.677], [5.234, -0.33, -2.304], [5.452, -0.33, -0.623], [5.409, -0.33, 1.002]], "radius": 0.42, "closed": false});
  if (!endpoint_path_3_39) {
    mesh_path_3_39Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_path_3_39 = new THREE.Mesh(
    mesh_path_3_39Geometry,
    materialMap["path"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_path_3_39.name = "Paver path 3";
  if (endpoint_path_3_39) {
    mesh_path_3_39.position.copy(endpoint_path_3_39.midpoint);
    mesh_path_3_39.quaternion.copy(endpoint_path_3_39.quaternion);
  }
  mesh_path_3_39.castShadow = options.castShadow ?? true;
  mesh_path_3_39.receiveShadow = options.receiveShadow ?? true;
  mesh_path_3_39.userData.sculptComponent = {"id": "path-3", "name": "Paver path 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-1.229, -0.33, -5.297], [0.455, -0.33, -4.858], [2.075, -0.33, -4.291], [3.943, -0.33, -3.677], [5.234, -0.33, -2.304], [5.452, -0.33, -0.623], [5.409, -0.33, 1.002]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-3"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_3_39.add(mesh_path_3_39);
  meshes["path-3"] = mesh_path_3_39;
  colliders["path-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["path-3"] ??= [];
  destructionGroups["path-3"].push(node_path_3_39);

  const attachment_path_4_40 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_path_4_40 = makeAttachmentEndpoint(attachment_path_4_40);
  const node_path_4_40 = new THREE.Group();
  node_path_4_40.name = "Paver path 4__pivot";
  node_path_4_40.scale.set(1, 1, 1);
  if (endpoint_path_4_40) {
    node_path_4_40.position.copy(endpoint_path_4_40.start);
    node_path_4_40.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_path_4_40.position.set(0.0, 0.0, 0.0);
    node_path_4_40.rotation.set(0.0, 0.0, 0.0);
  }
  node_path_4_40.userData.sculptComponent = {"id": "path-4", "name": "Paver path 4", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-6.56, -0.33, 8.586], [-6.522, -0.33, 9.931], [-6.565, -0.33, 11.338], [-6.69, -0.33, 12.676]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-4", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-4"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_4_40.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-4", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-4"};
  (nodes["cliff"] ?? root).add(node_path_4_40);
  nodes["path-4"] = node_path_4_40;
  const mesh_path_4_40Geometry = endpoint_path_4_40
    ? new THREE.CylinderGeometry(endpoint_path_4_40.endRadius, endpoint_path_4_40.baseRadius, endpoint_path_4_40.length, 32, 12)
    : buildTubeGeometry({"points": [[-6.56, -0.33, 8.586], [-6.522, -0.33, 9.931], [-6.565, -0.33, 11.338], [-6.69, -0.33, 12.676]], "radius": 0.42, "closed": false});
  if (!endpoint_path_4_40) {
    mesh_path_4_40Geometry.scale(1.0, 1.0, 1.0);
  }
  const mesh_path_4_40 = new THREE.Mesh(
    mesh_path_4_40Geometry,
    materialMap["path"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_path_4_40.name = "Paver path 4";
  if (endpoint_path_4_40) {
    mesh_path_4_40.position.copy(endpoint_path_4_40.midpoint);
    mesh_path_4_40.quaternion.copy(endpoint_path_4_40.quaternion);
  }
  mesh_path_4_40.castShadow = options.castShadow ?? true;
  mesh_path_4_40.receiveShadow = options.receiveShadow ?? true;
  mesh_path_4_40.userData.sculptComponent = {"id": "path-4", "name": "Paver path 4", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "tube", "topologyClass": "assembled-solid", "topologyRationale": "Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "tubePath": {"points": [[-6.56, -0.33, 8.586], [-6.522, -0.33, 9.931], [-6.565, -0.33, 11.338], [-6.69, -0.33, 12.676]], "radius": 0.42, "closed": false}}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0, 0, 0], "localEnd": [0, 0, 0], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.7}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "path-4", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "path-4"}, "material": "path", "materialLayers": ["path"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "paver-joints", "kind": "groove", "mapsTo": "path.normalPattern"}], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:paver-joints"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(202, 169, 125, 1.0)", "secondaryAlbedo": "rgba(172, 157, 128, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:paver-joints", "note": ""}};
  node_path_4_40.add(mesh_path_4_40);
  meshes["path-4"] = mesh_path_4_40;
  colliders["path-4"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["path-4"] ??= [];
  destructionGroups["path-4"].push(node_path_4_40);

  const attachment_crystal_0_41 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "localEnd": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_0_41 = makeAttachmentEndpoint(attachment_crystal_0_41);
  const node_crystal_0_41 = new THREE.Group();
  node_crystal_0_41.name = "Hanging crystal 0__pivot";
  node_crystal_0_41.scale.set(1, 1, 1);
  if (endpoint_crystal_0_41) {
    node_crystal_0_41.position.copy(endpoint_crystal_0_41.start);
    node_crystal_0_41.rotation.set(3.141592653589793, 0.0, -0.06);
  } else {
    node_crystal_0_41.position.set(-13.79856864640875, -7.323829644689379, -2.907414640715945);
    node_crystal_0_41.rotation.set(3.141592653589793, 0.0, -0.06);
  }
  node_crystal_0_41.userData.sculptComponent = {"id": "crystal-0", "name": "Hanging crystal 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "localEnd": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.2961174016892993, "height": 10.647659289378756, "depth": 2.2961174016892993, "units": "world", "confidence": 0.7}, "transform": {"position": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "rotation": [3.141592653589793, 0, -0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-0"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "crystal"}, "materialRegions": [{"regionId": "crystal", "materialId": "crystal", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/02-crystal.png", "bbox": {"x": 2244, "y": 950, "width": 55, "height": 140}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.002}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_0_41.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-0"};
  (nodes["cliff"] ?? root).add(node_crystal_0_41);
  nodes["crystal-0"] = node_crystal_0_41;
  const mesh_crystal_0_41Geometry = endpoint_crystal_0_41
    ? new THREE.CylinderGeometry(endpoint_crystal_0_41.endRadius, endpoint_crystal_0_41.baseRadius, endpoint_crystal_0_41.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_0_41) {
    mesh_crystal_0_41Geometry.scale(2.2961174016892993, 10.647659289378756, 2.2961174016892993);
  }
  const mesh_crystal_0_41 = new THREE.Mesh(
    mesh_crystal_0_41Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_0_41.name = "Hanging crystal 0";
  if (endpoint_crystal_0_41) {
    mesh_crystal_0_41.position.copy(endpoint_crystal_0_41.midpoint);
    mesh_crystal_0_41.quaternion.copy(endpoint_crystal_0_41.quaternion);
  }
  mesh_crystal_0_41.castShadow = options.castShadow ?? true;
  mesh_crystal_0_41.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_0_41.userData.sculptComponent = {"id": "crystal-0", "name": "Hanging crystal 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "localEnd": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.2961174016892993, "height": 10.647659289378756, "depth": 2.2961174016892993, "units": "world", "confidence": 0.7}, "transform": {"position": [-13.79856864640875, -7.323829644689379, -2.907414640715945], "rotation": [3.141592653589793, 0, -0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-0"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "crystal"}, "materialRegions": [{"regionId": "crystal", "materialId": "crystal", "profileId": "stone.natural", "crop": {"path": "sky-island-img2/material-evidence/02-crystal.png", "bbox": {"x": 2244, "y": 950, "width": 55, "height": 140}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.002}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_0_41.add(mesh_crystal_0_41);
  meshes["crystal-0"] = mesh_crystal_0_41;
  colliders["crystal-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-0"] ??= [];
  destructionGroups["crystal-0"].push(node_crystal_0_41);

  const attachment_crystal_1_42 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "localEnd": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_1_42 = makeAttachmentEndpoint(attachment_crystal_1_42);
  const node_crystal_1_42 = new THREE.Group();
  node_crystal_1_42.name = "Hanging crystal 1__pivot";
  node_crystal_1_42.scale.set(1, 1, 1);
  if (endpoint_crystal_1_42) {
    node_crystal_1_42.position.copy(endpoint_crystal_1_42.start);
    node_crystal_1_42.rotation.set(3.141592653589793, 0.0, 0.0);
  } else {
    node_crystal_1_42.position.set(-15.030215595574672, -4.315695623702842, -4.531999365356615);
    node_crystal_1_42.rotation.set(3.141592653589793, 0.0, 0.0);
  }
  node_crystal_1_42.userData.sculptComponent = {"id": "crystal-1", "name": "Hanging crystal 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "localEnd": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9840503150096999, "height": 4.631391247405685, "depth": 0.9840503150096999, "units": "world", "confidence": 0.7}, "transform": {"position": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "rotation": [3.141592653589793, 0, 0.0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-1"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_1_42.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-1"};
  (nodes["cliff"] ?? root).add(node_crystal_1_42);
  nodes["crystal-1"] = node_crystal_1_42;
  const mesh_crystal_1_42Geometry = endpoint_crystal_1_42
    ? new THREE.CylinderGeometry(endpoint_crystal_1_42.endRadius, endpoint_crystal_1_42.baseRadius, endpoint_crystal_1_42.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_1_42) {
    mesh_crystal_1_42Geometry.scale(0.9840503150096999, 4.631391247405685, 0.9840503150096999);
  }
  const mesh_crystal_1_42 = new THREE.Mesh(
    mesh_crystal_1_42Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_1_42.name = "Hanging crystal 1";
  if (endpoint_crystal_1_42) {
    mesh_crystal_1_42.position.copy(endpoint_crystal_1_42.midpoint);
    mesh_crystal_1_42.quaternion.copy(endpoint_crystal_1_42.quaternion);
  }
  mesh_crystal_1_42.castShadow = options.castShadow ?? true;
  mesh_crystal_1_42.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_1_42.userData.sculptComponent = {"id": "crystal-1", "name": "Hanging crystal 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "localEnd": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9840503150096999, "height": 4.631391247405685, "depth": 0.9840503150096999, "units": "world", "confidence": 0.7}, "transform": {"position": [-15.030215595574672, -4.315695623702842, -4.531999365356615], "rotation": [3.141592653589793, 0, 0.0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-1"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_1_42.add(mesh_crystal_1_42);
  meshes["crystal-1"] = mesh_crystal_1_42;
  colliders["crystal-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-1"] ??= [];
  destructionGroups["crystal-1"].push(node_crystal_1_42);

  const attachment_crystal_2_43 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "localEnd": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_2_43 = makeAttachmentEndpoint(attachment_crystal_2_43);
  const node_crystal_2_43 = new THREE.Group();
  node_crystal_2_43.name = "Hanging crystal 2__pivot";
  node_crystal_2_43.scale.set(1, 1, 1);
  if (endpoint_crystal_2_43) {
    node_crystal_2_43.position.copy(endpoint_crystal_2_43.start);
    node_crystal_2_43.rotation.set(3.141592653589793, 0.0, 0.06);
  } else {
    node_crystal_2_43.position.set(-13.743887126470836, -3.736771717777132, 5.392271888200494);
    node_crystal_2_43.rotation.set(3.141592653589793, 0.0, 0.06);
  }
  node_crystal_2_43.userData.sculptComponent = {"id": "crystal-2", "name": "Hanging crystal 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "localEnd": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.8200419291747497, "height": 3.4735434355542636, "depth": 0.8200419291747497, "units": "world", "confidence": 0.7}, "transform": {"position": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "rotation": [3.141592653589793, 0, 0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-2"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_2_43.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-2"};
  (nodes["cliff"] ?? root).add(node_crystal_2_43);
  nodes["crystal-2"] = node_crystal_2_43;
  const mesh_crystal_2_43Geometry = endpoint_crystal_2_43
    ? new THREE.CylinderGeometry(endpoint_crystal_2_43.endRadius, endpoint_crystal_2_43.baseRadius, endpoint_crystal_2_43.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_2_43) {
    mesh_crystal_2_43Geometry.scale(0.8200419291747497, 3.4735434355542636, 0.8200419291747497);
  }
  const mesh_crystal_2_43 = new THREE.Mesh(
    mesh_crystal_2_43Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_2_43.name = "Hanging crystal 2";
  if (endpoint_crystal_2_43) {
    mesh_crystal_2_43.position.copy(endpoint_crystal_2_43.midpoint);
    mesh_crystal_2_43.quaternion.copy(endpoint_crystal_2_43.quaternion);
  }
  mesh_crystal_2_43.castShadow = options.castShadow ?? true;
  mesh_crystal_2_43.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_2_43.userData.sculptComponent = {"id": "crystal-2", "name": "Hanging crystal 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "localEnd": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.8200419291747497, "height": 3.4735434355542636, "depth": 0.8200419291747497, "units": "world", "confidence": 0.7}, "transform": {"position": [-13.743887126470836, -3.736771717777132, 5.392271888200494], "rotation": [3.141592653589793, 0, 0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-2"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_2_43.add(mesh_crystal_2_43);
  meshes["crystal-2"] = mesh_crystal_2_43;
  colliders["crystal-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-2"] ??= [];
  destructionGroups["crystal-2"].push(node_crystal_2_43);

  const attachment_crystal_3_44 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "localEnd": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_3_44 = makeAttachmentEndpoint(attachment_crystal_3_44);
  const node_crystal_3_44 = new THREE.Group();
  node_crystal_3_44.name = "Hanging crystal 3__pivot";
  node_crystal_3_44.scale.set(1, 1, 1);
  if (endpoint_crystal_3_44) {
    node_crystal_3_44.position.copy(endpoint_crystal_3_44.start);
    node_crystal_3_44.rotation.set(3.141592653589793, 0.0, -0.06);
  } else {
    node_crystal_3_44.position.set(-14.517582647478598, -3.9638007004930964, 4.244953809883984);
    node_crystal_3_44.rotation.set(3.141592653589793, 0.0, -0.06);
  }
  node_crystal_3_44.userData.sculptComponent = {"id": "crystal-3", "name": "Hanging crystal 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "localEnd": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9020461220922248, "height": 3.9276014009861933, "depth": 0.9020461220922248, "units": "world", "confidence": 0.7}, "transform": {"position": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "rotation": [3.141592653589793, 0, -0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-3"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_3_44.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-3"};
  (nodes["cliff"] ?? root).add(node_crystal_3_44);
  nodes["crystal-3"] = node_crystal_3_44;
  const mesh_crystal_3_44Geometry = endpoint_crystal_3_44
    ? new THREE.CylinderGeometry(endpoint_crystal_3_44.endRadius, endpoint_crystal_3_44.baseRadius, endpoint_crystal_3_44.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_3_44) {
    mesh_crystal_3_44Geometry.scale(0.9020461220922248, 3.9276014009861933, 0.9020461220922248);
  }
  const mesh_crystal_3_44 = new THREE.Mesh(
    mesh_crystal_3_44Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_3_44.name = "Hanging crystal 3";
  if (endpoint_crystal_3_44) {
    mesh_crystal_3_44.position.copy(endpoint_crystal_3_44.midpoint);
    mesh_crystal_3_44.quaternion.copy(endpoint_crystal_3_44.quaternion);
  }
  mesh_crystal_3_44.castShadow = options.castShadow ?? true;
  mesh_crystal_3_44.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_3_44.userData.sculptComponent = {"id": "crystal-3", "name": "Hanging crystal 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "localEnd": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9020461220922248, "height": 3.9276014009861933, "depth": 0.9020461220922248, "units": "world", "confidence": 0.7}, "transform": {"position": [-14.517582647478598, -3.9638007004930964, 4.244953809883984], "rotation": [3.141592653589793, 0, -0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-3"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_3_44.add(mesh_crystal_3_44);
  meshes["crystal-3"] = mesh_crystal_3_44;
  colliders["crystal-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-3"] ??= [];
  destructionGroups["crystal-3"].push(node_crystal_3_44);

  const attachment_crystal_4_45 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.339727183393826, -5.246514452838298, 12.45045624919399], "localEnd": [7.339727183393826, -5.246514452838298, 12.45045624919399], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_4_45 = makeAttachmentEndpoint(attachment_crystal_4_45);
  const node_crystal_4_45 = new THREE.Group();
  node_crystal_4_45.name = "Hanging crystal 4__pivot";
  node_crystal_4_45.scale.set(1, 1, 1);
  if (endpoint_crystal_4_45) {
    node_crystal_4_45.position.copy(endpoint_crystal_4_45.start);
    node_crystal_4_45.rotation.set(3.141592653589793, 0.0, 0.0);
  } else {
    node_crystal_4_45.position.set(7.339727183393826, -5.246514452838298, 12.45045624919399);
    node_crystal_4_45.rotation.set(3.141592653589793, 0.0, 0.0);
  }
  node_crystal_4_45.userData.sculptComponent = {"id": "crystal-4", "name": "Hanging crystal 4", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.339727183393826, -5.246514452838298, 12.45045624919399], "localEnd": [7.339727183393826, -5.246514452838298, 12.45045624919399], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9681006300193997, "height": 6.493028905676597, "depth": 1.9681006300193997, "units": "world", "confidence": 0.7}, "transform": {"position": [7.339727183393826, -5.246514452838298, 12.45045624919399], "rotation": [3.141592653589793, 0, 0.0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-4", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-4"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_4_45.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-4", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-4"};
  (nodes["cliff"] ?? root).add(node_crystal_4_45);
  nodes["crystal-4"] = node_crystal_4_45;
  const mesh_crystal_4_45Geometry = endpoint_crystal_4_45
    ? new THREE.CylinderGeometry(endpoint_crystal_4_45.endRadius, endpoint_crystal_4_45.baseRadius, endpoint_crystal_4_45.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_4_45) {
    mesh_crystal_4_45Geometry.scale(1.9681006300193997, 6.493028905676597, 1.9681006300193997);
  }
  const mesh_crystal_4_45 = new THREE.Mesh(
    mesh_crystal_4_45Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_4_45.name = "Hanging crystal 4";
  if (endpoint_crystal_4_45) {
    mesh_crystal_4_45.position.copy(endpoint_crystal_4_45.midpoint);
    mesh_crystal_4_45.quaternion.copy(endpoint_crystal_4_45.quaternion);
  }
  mesh_crystal_4_45.castShadow = options.castShadow ?? true;
  mesh_crystal_4_45.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_4_45.userData.sculptComponent = {"id": "crystal-4", "name": "Hanging crystal 4", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [7.339727183393826, -5.246514452838298, 12.45045624919399], "localEnd": [7.339727183393826, -5.246514452838298, 12.45045624919399], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9681006300193997, "height": 6.493028905676597, "depth": 1.9681006300193997, "units": "world", "confidence": 0.7}, "transform": {"position": [7.339727183393826, -5.246514452838298, 12.45045624919399], "rotation": [3.141592653589793, 0, 0.0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-4", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-4"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_4_45.add(mesh_crystal_4_45);
  meshes["crystal-4"] = mesh_crystal_4_45;
  colliders["crystal-4"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-4"] ??= [];
  destructionGroups["crystal-4"].push(node_crystal_4_45);

  const attachment_crystal_5_46 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [4.643699069316458, -5.246514452838298, 12.293698725826507], "localEnd": [4.643699069316458, -5.246514452838298, 12.293698725826507], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_5_46 = makeAttachmentEndpoint(attachment_crystal_5_46);
  const node_crystal_5_46 = new THREE.Group();
  node_crystal_5_46.name = "Hanging crystal 5__pivot";
  node_crystal_5_46.scale.set(1, 1, 1);
  if (endpoint_crystal_5_46) {
    node_crystal_5_46.position.copy(endpoint_crystal_5_46.start);
    node_crystal_5_46.rotation.set(3.141592653589793, 0.0, 0.06);
  } else {
    node_crystal_5_46.position.set(4.643699069316458, -5.246514452838298, 12.293698725826507);
    node_crystal_5_46.rotation.set(3.141592653589793, 0.0, 0.06);
  }
  node_crystal_5_46.userData.sculptComponent = {"id": "crystal-5", "name": "Hanging crystal 5", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [4.643699069316458, -5.246514452838298, 12.293698725826507], "localEnd": [4.643699069316458, -5.246514452838298, 12.293698725826507], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.4760754725145495, "height": 6.493028905676597, "depth": 1.4760754725145495, "units": "world", "confidence": 0.7}, "transform": {"position": [4.643699069316458, -5.246514452838298, 12.293698725826507], "rotation": [3.141592653589793, 0, 0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-5", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-5"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_5_46.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-5", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-5"};
  (nodes["cliff"] ?? root).add(node_crystal_5_46);
  nodes["crystal-5"] = node_crystal_5_46;
  const mesh_crystal_5_46Geometry = endpoint_crystal_5_46
    ? new THREE.CylinderGeometry(endpoint_crystal_5_46.endRadius, endpoint_crystal_5_46.baseRadius, endpoint_crystal_5_46.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_5_46) {
    mesh_crystal_5_46Geometry.scale(1.4760754725145495, 6.493028905676597, 1.4760754725145495);
  }
  const mesh_crystal_5_46 = new THREE.Mesh(
    mesh_crystal_5_46Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_5_46.name = "Hanging crystal 5";
  if (endpoint_crystal_5_46) {
    mesh_crystal_5_46.position.copy(endpoint_crystal_5_46.midpoint);
    mesh_crystal_5_46.quaternion.copy(endpoint_crystal_5_46.quaternion);
  }
  mesh_crystal_5_46.castShadow = options.castShadow ?? true;
  mesh_crystal_5_46.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_5_46.userData.sculptComponent = {"id": "crystal-5", "name": "Hanging crystal 5", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [4.643699069316458, -5.246514452838298, 12.293698725826507], "localEnd": [4.643699069316458, -5.246514452838298, 12.293698725826507], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.4760754725145495, "height": 6.493028905676597, "depth": 1.4760754725145495, "units": "world", "confidence": 0.7}, "transform": {"position": [4.643699069316458, -5.246514452838298, 12.293698725826507], "rotation": [3.141592653589793, 0, 0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-5", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-5"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_5_46.add(mesh_crystal_5_46);
  meshes["crystal-5"] = mesh_crystal_5_46;
  colliders["crystal-5"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-5"] ??= [];
  destructionGroups["crystal-5"].push(node_crystal_5_46);

  const attachment_crystal_6_47 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "localEnd": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_6_47 = makeAttachmentEndpoint(attachment_crystal_6_47);
  const node_crystal_6_47 = new THREE.Group();
  node_crystal_6_47.name = "Hanging crystal 6__pivot";
  node_crystal_6_47.scale.set(1, 1, 1);
  if (endpoint_crystal_6_47) {
    node_crystal_6_47.position.copy(endpoint_crystal_6_47.start);
    node_crystal_6_47.rotation.set(3.141592653589793, 0.0, -0.06);
  } else {
    node_crystal_6_47.position.set(-5.684469434413917, -5.008134020986535, 12.136190800274766);
    node_crystal_6_47.rotation.set(3.141592653589793, 0.0, -0.06);
  }
  node_crystal_6_47.userData.sculptComponent = {"id": "crystal-6", "name": "Hanging crystal 6", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "localEnd": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.460125787524249, "height": 6.01626804197307, "depth": 2.460125787524249, "units": "world", "confidence": 0.7}, "transform": {"position": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "rotation": [3.141592653589793, 0, -0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-6", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-6"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_6_47.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-6", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-6"};
  (nodes["cliff"] ?? root).add(node_crystal_6_47);
  nodes["crystal-6"] = node_crystal_6_47;
  const mesh_crystal_6_47Geometry = endpoint_crystal_6_47
    ? new THREE.CylinderGeometry(endpoint_crystal_6_47.endRadius, endpoint_crystal_6_47.baseRadius, endpoint_crystal_6_47.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_6_47) {
    mesh_crystal_6_47Geometry.scale(2.460125787524249, 6.01626804197307, 2.460125787524249);
  }
  const mesh_crystal_6_47 = new THREE.Mesh(
    mesh_crystal_6_47Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_6_47.name = "Hanging crystal 6";
  if (endpoint_crystal_6_47) {
    mesh_crystal_6_47.position.copy(endpoint_crystal_6_47.midpoint);
    mesh_crystal_6_47.quaternion.copy(endpoint_crystal_6_47.quaternion);
  }
  mesh_crystal_6_47.castShadow = options.castShadow ?? true;
  mesh_crystal_6_47.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_6_47.userData.sculptComponent = {"id": "crystal-6", "name": "Hanging crystal 6", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "localEnd": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.460125787524249, "height": 6.01626804197307, "depth": 2.460125787524249, "units": "world", "confidence": 0.7}, "transform": {"position": [-5.684469434413917, -5.008134020986535, 12.136190800274766], "rotation": [3.141592653589793, 0, -0.06]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-6", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-6"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_6_47.add(mesh_crystal_6_47);
  meshes["crystal-6"] = mesh_crystal_6_47;
  colliders["crystal-6"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-6"] ??= [];
  destructionGroups["crystal-6"].push(node_crystal_6_47);

  const attachment_crystal_7_48 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "localEnd": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_crystal_7_48 = makeAttachmentEndpoint(attachment_crystal_7_48);
  const node_crystal_7_48 = new THREE.Group();
  node_crystal_7_48.name = "Hanging crystal 7__pivot";
  node_crystal_7_48.scale.set(1, 1, 1);
  if (endpoint_crystal_7_48) {
    node_crystal_7_48.position.copy(endpoint_crystal_7_48.start);
    node_crystal_7_48.rotation.set(3.141592653589793, 0.0, 0.0);
  } else {
    node_crystal_7_48.position.set(-1.1579651972631684, -4.088666640986878, 13.625302358918342);
    node_crystal_7_48.rotation.set(3.141592653589793, 0.0, 0.0);
  }
  node_crystal_7_48.userData.sculptComponent = {"id": "crystal-7", "name": "Hanging crystal 7", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "localEnd": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1480587008446497, "height": 4.177333281973755, "depth": 1.1480587008446497, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "rotation": [3.141592653589793, 0, 0.0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-7", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-7"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_7_48.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-7", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-7"};
  (nodes["cliff"] ?? root).add(node_crystal_7_48);
  nodes["crystal-7"] = node_crystal_7_48;
  const mesh_crystal_7_48Geometry = endpoint_crystal_7_48
    ? new THREE.CylinderGeometry(endpoint_crystal_7_48.endRadius, endpoint_crystal_7_48.baseRadius, endpoint_crystal_7_48.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_crystal_7_48) {
    mesh_crystal_7_48Geometry.scale(1.1480587008446497, 4.177333281973755, 1.1480587008446497);
  }
  const mesh_crystal_7_48 = new THREE.Mesh(
    mesh_crystal_7_48Geometry,
    materialMap["crystal"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_crystal_7_48.name = "Hanging crystal 7";
  if (endpoint_crystal_7_48) {
    mesh_crystal_7_48.position.copy(endpoint_crystal_7_48.midpoint);
    mesh_crystal_7_48.quaternion.copy(endpoint_crystal_7_48.quaternion);
  }
  mesh_crystal_7_48.castShadow = options.castShadow ?? true;
  mesh_crystal_7_48.receiveShadow = options.receiveShadow ?? true;
  mesh_crystal_7_48.userData.sculptComponent = {"id": "crystal-7", "name": "Hanging crystal 7", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward faceted spike measured from top/tip pixels.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 6}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "localEnd": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1480587008446497, "height": 4.177333281973755, "depth": 1.1480587008446497, "units": "world", "confidence": 0.7}, "transform": {"position": [-1.1579651972631684, -4.088666640986878, 13.625302358918342], "rotation": [3.141592653589793, 0, 0.0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "crystal-7", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "crystal-7"}, "material": "crystal", "materialLayers": ["crystal"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:crystal-clusters"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(235, 238, 214, 1.0)", "secondaryAlbedo": "rgba(149, 137, 101, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:crystal-clusters", "note": ""}};
  node_crystal_7_48.add(mesh_crystal_7_48);
  meshes["crystal-7"] = mesh_crystal_7_48;
  colliders["crystal-7"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["crystal-7"] ??= [];
  destructionGroups["crystal-7"].push(node_crystal_7_48);

  const attachment_cliff_keel_49 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "localEnd": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_cliff_keel_49 = makeAttachmentEndpoint(attachment_cliff_keel_49);
  const node_cliff_keel_49 = new THREE.Group();
  node_cliff_keel_49.name = "Front cliff keel__pivot";
  node_cliff_keel_49.scale.set(1, 1, 1);
  if (endpoint_cliff_keel_49) {
    node_cliff_keel_49.position.copy(endpoint_cliff_keel_49.start);
    node_cliff_keel_49.rotation.set(3.141592653589793, 0.0, 0.0);
  } else {
    node_cliff_keel_49.position.set(-4.003052219960985, -5.4807589199710565, 7.858801454249452);
    node_cliff_keel_49.rotation.set(3.141592653589793, 0.0, 0.0);
  }
  node_cliff_keel_49.userData.sculptComponent = {"id": "cliff-keel", "name": "Front cliff keel", "level": "macro", "role": "body", "importance": 0.95, "confidence": 0.55, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward cone whose tip projects onto the measured reference tip pixel (front-centre).", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 9}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "localEnd": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 18.114539999999998, "height": 9.861517839942113, "depth": 17.76555, "units": "world", "confidence": 0.55}, "transform": {"position": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "rotation": [3.141592653589793, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cliff-keel", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cliff-keel"}, "material": "cliff", "materialLayers": ["cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-facets"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(203, 158, 113, 1.0)", "secondaryAlbedo": "rgba(155, 106, 70, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:cliff-facets", "note": ""}};
  node_cliff_keel_49.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cliff-keel", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cliff-keel"};
  (nodes["cliff"] ?? root).add(node_cliff_keel_49);
  nodes["cliff-keel"] = node_cliff_keel_49;
  const mesh_cliff_keel_49Geometry = endpoint_cliff_keel_49
    ? new THREE.CylinderGeometry(endpoint_cliff_keel_49.endRadius, endpoint_cliff_keel_49.baseRadius, endpoint_cliff_keel_49.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 1);
  if (!endpoint_cliff_keel_49) {
    mesh_cliff_keel_49Geometry.scale(18.114539999999998, 9.861517839942113, 17.76555);
  }
  const mesh_cliff_keel_49 = new THREE.Mesh(
    mesh_cliff_keel_49Geometry,
    materialMap["cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cliff_keel_49.name = "Front cliff keel";
  if (endpoint_cliff_keel_49) {
    mesh_cliff_keel_49.position.copy(endpoint_cliff_keel_49.midpoint);
    mesh_cliff_keel_49.quaternion.copy(endpoint_cliff_keel_49.quaternion);
  }
  mesh_cliff_keel_49.castShadow = options.castShadow ?? true;
  mesh_cliff_keel_49.receiveShadow = options.receiveShadow ?? true;
  mesh_cliff_keel_49.userData.sculptComponent = {"id": "cliff-keel", "name": "Front cliff keel", "level": "macro", "role": "body", "importance": 0.95, "confidence": 0.55, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Downward cone whose tip projects onto the measured reference tip pixel (front-centre).", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "radialSegments": 9}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "localEnd": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 18.114539999999998, "height": 9.861517839942113, "depth": 17.76555, "units": "world", "confidence": 0.55}, "transform": {"position": [-4.003052219960985, -5.4807589199710565, 7.858801454249452], "rotation": [3.141592653589793, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cliff-keel", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cliff-keel"}, "material": "cliff", "materialLayers": ["cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-facets"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(203, 158, 113, 1.0)", "secondaryAlbedo": "rgba(155, 106, 70, 1.0)", "materialClass": "stone", "materialClassConfidence": 0.75, "evidenceRef": "detail:cliff-facets", "note": ""}};
  node_cliff_keel_49.add(mesh_cliff_keel_49);
  meshes["cliff-keel"] = mesh_cliff_keel_49;
  colliders["cliff-keel"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cliff-keel"] ??= [];
  destructionGroups["cliff-keel"].push(node_cliff_keel_49);

  const attachment_tree_0_trunk_50 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.4479999999999995, 0.70335, -10.267], "localEnd": [0.4479999999999995, 0.70335, -10.267], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_0_trunk_50 = makeAttachmentEndpoint(attachment_tree_0_trunk_50);
  const node_tree_0_trunk_50 = new THREE.Group();
  node_tree_0_trunk_50.name = "tree 0 trunk__pivot";
  node_tree_0_trunk_50.scale.set(1, 1, 1);
  if (endpoint_tree_0_trunk_50) {
    node_tree_0_trunk_50.position.copy(endpoint_tree_0_trunk_50.start);
    node_tree_0_trunk_50.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_0_trunk_50.position.set(0.4479999999999995, 0.70335, -10.267);
    node_tree_0_trunk_50.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_0_trunk_50.userData.sculptComponent = {"id": "tree-0-trunk", "name": "tree 0 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 0 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.4479999999999995, 0.70335, -10.267], "localEnd": [0.4479999999999995, 0.70335, -10.267], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.4067, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0.4479999999999995, 0.70335, -10.267], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-0-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-0-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "bark"}, "materialRegions": [{"regionId": "bark", "materialId": "bark", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/material-evidence/15-bark.png", "bbox": {"x": 1213, "y": 505, "width": 8, "height": 40}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0001}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_0_trunk_50.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-0-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-0-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_0_trunk_50);
  nodes["tree-0-trunk"] = node_tree_0_trunk_50;
  const mesh_tree_0_trunk_50Geometry = endpoint_tree_0_trunk_50
    ? new THREE.CylinderGeometry(endpoint_tree_0_trunk_50.endRadius, endpoint_tree_0_trunk_50.baseRadius, endpoint_tree_0_trunk_50.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_0_trunk_50) {
    mesh_tree_0_trunk_50Geometry.scale(0.2, 1.4067, 0.2);
  }
  const mesh_tree_0_trunk_50 = new THREE.Mesh(
    mesh_tree_0_trunk_50Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_0_trunk_50.name = "tree 0 trunk";
  if (endpoint_tree_0_trunk_50) {
    mesh_tree_0_trunk_50.position.copy(endpoint_tree_0_trunk_50.midpoint);
    mesh_tree_0_trunk_50.quaternion.copy(endpoint_tree_0_trunk_50.quaternion);
  }
  mesh_tree_0_trunk_50.castShadow = options.castShadow ?? true;
  mesh_tree_0_trunk_50.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_0_trunk_50.userData.sculptComponent = {"id": "tree-0-trunk", "name": "tree 0 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 0 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.4479999999999995, 0.70335, -10.267], "localEnd": [0.4479999999999995, 0.70335, -10.267], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.4067, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0.4479999999999995, 0.70335, -10.267], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-0-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-0-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "bark"}, "materialRegions": [{"regionId": "bark", "materialId": "bark", "profileId": "wood.unfinished", "crop": {"path": "sky-island-img2/material-evidence/15-bark.png", "bbox": {"x": 1213, "y": 505, "width": 8, "height": 40}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0001}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_0_trunk_50.add(mesh_tree_0_trunk_50);
  meshes["tree-0-trunk"] = mesh_tree_0_trunk_50;
  colliders["tree-0-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-0-trunk"] ??= [];
  destructionGroups["tree-0-trunk"].push(node_tree_0_trunk_50);

  const endpoint_tree_0_crown_51 = makeAttachmentEndpoint(null);
  const node_tree_0_crown_51 = new THREE.Group();
  node_tree_0_crown_51.name = "tree 0 crown__pivot";
  node_tree_0_crown_51.scale.set(1, 1, 1);
  if (endpoint_tree_0_crown_51) {
    node_tree_0_crown_51.position.copy(endpoint_tree_0_crown_51.start);
    node_tree_0_crown_51.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_0_crown_51.position.set(0.4479999999999995, 3.0478500000000004, -10.267);
    node_tree_0_crown_51.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_0_crown_51.userData.sculptComponent = {"id": "tree-0-crown", "name": "tree 0 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.4479999999999995, 3.0478500000000004, -10.267], "localEnd": [0.4479999999999995, 3.0478500000000004, -10.267], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.2096, "height": 4.4311050000000005, "depth": 4.2096, "units": "world", "confidence": 0.7}, "transform": {"position": [0.4479999999999995, 3.0478500000000004, -10.267], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-0-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-0-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "foliage"}, "materialRegions": [{"regionId": "crown", "materialId": "foliage", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/08-crown.png", "bbox": {"x": 1255, "y": 200, "width": 55, "height": 85}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0012}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_0_crown_51.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-0-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-0-crown"};
  (nodes["cliff"] ?? root).add(node_tree_0_crown_51);
  nodes["tree-0-crown"] = node_tree_0_crown_51;
  const mesh_tree_0_crown_51Geometry = endpoint_tree_0_crown_51
    ? new THREE.CylinderGeometry(endpoint_tree_0_crown_51.endRadius, endpoint_tree_0_crown_51.baseRadius, endpoint_tree_0_crown_51.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_0_crown_51) {
    mesh_tree_0_crown_51Geometry.scale(4.2096, 4.4311050000000005, 4.2096);
  }
  const mesh_tree_0_crown_51 = new THREE.Mesh(
    mesh_tree_0_crown_51Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_0_crown_51.name = "tree 0 crown";
  if (endpoint_tree_0_crown_51) {
    mesh_tree_0_crown_51.position.copy(endpoint_tree_0_crown_51.midpoint);
    mesh_tree_0_crown_51.quaternion.copy(endpoint_tree_0_crown_51.quaternion);
  }
  mesh_tree_0_crown_51.castShadow = options.castShadow ?? true;
  mesh_tree_0_crown_51.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_0_crown_51.userData.sculptComponent = {"id": "tree-0-crown", "name": "tree 0 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.4479999999999995, 3.0478500000000004, -10.267], "localEnd": [0.4479999999999995, 3.0478500000000004, -10.267], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.2096, "height": 4.4311050000000005, "depth": 4.2096, "units": "world", "confidence": 0.7}, "transform": {"position": [0.4479999999999995, 3.0478500000000004, -10.267], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-0-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-0-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "foliage"}, "materialRegions": [{"regionId": "crown", "materialId": "foliage", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/08-crown.png", "bbox": {"x": 1255, "y": 200, "width": 55, "height": 85}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0012}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_0_crown_51.add(mesh_tree_0_crown_51);
  meshes["tree-0-crown"] = mesh_tree_0_crown_51;
  colliders["tree-0-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-0-crown"] ??= [];
  destructionGroups["tree-0-crown"].push(node_tree_0_crown_51);

  const attachment_tree_1_trunk_52 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.229, 0.23414999999999997, -15.540000000000001], "localEnd": [-3.229, 0.23414999999999997, -15.540000000000001], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_1_trunk_52 = makeAttachmentEndpoint(attachment_tree_1_trunk_52);
  const node_tree_1_trunk_52 = new THREE.Group();
  node_tree_1_trunk_52.name = "tree 1 trunk__pivot";
  node_tree_1_trunk_52.scale.set(1, 1, 1);
  if (endpoint_tree_1_trunk_52) {
    node_tree_1_trunk_52.position.copy(endpoint_tree_1_trunk_52.start);
    node_tree_1_trunk_52.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_1_trunk_52.position.set(-3.229, 0.23414999999999997, -15.540000000000001);
    node_tree_1_trunk_52.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_1_trunk_52.userData.sculptComponent = {"id": "tree-1-trunk", "name": "tree 1 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 1 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.229, 0.23414999999999997, -15.540000000000001], "localEnd": [-3.229, 0.23414999999999997, -15.540000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.46829999999999994, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.229, 0.23414999999999997, -15.540000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-1-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-1-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_1_trunk_52.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-1-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-1-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_1_trunk_52);
  nodes["tree-1-trunk"] = node_tree_1_trunk_52;
  const mesh_tree_1_trunk_52Geometry = endpoint_tree_1_trunk_52
    ? new THREE.CylinderGeometry(endpoint_tree_1_trunk_52.endRadius, endpoint_tree_1_trunk_52.baseRadius, endpoint_tree_1_trunk_52.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_1_trunk_52) {
    mesh_tree_1_trunk_52Geometry.scale(0.2, 0.46829999999999994, 0.2);
  }
  const mesh_tree_1_trunk_52 = new THREE.Mesh(
    mesh_tree_1_trunk_52Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_1_trunk_52.name = "tree 1 trunk";
  if (endpoint_tree_1_trunk_52) {
    mesh_tree_1_trunk_52.position.copy(endpoint_tree_1_trunk_52.midpoint);
    mesh_tree_1_trunk_52.quaternion.copy(endpoint_tree_1_trunk_52.quaternion);
  }
  mesh_tree_1_trunk_52.castShadow = options.castShadow ?? true;
  mesh_tree_1_trunk_52.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_1_trunk_52.userData.sculptComponent = {"id": "tree-1-trunk", "name": "tree 1 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 1 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.229, 0.23414999999999997, -15.540000000000001], "localEnd": [-3.229, 0.23414999999999997, -15.540000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.46829999999999994, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.229, 0.23414999999999997, -15.540000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-1-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-1-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_1_trunk_52.add(mesh_tree_1_trunk_52);
  meshes["tree-1-trunk"] = mesh_tree_1_trunk_52;
  colliders["tree-1-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-1-trunk"] ??= [];
  destructionGroups["tree-1-trunk"].push(node_tree_1_trunk_52);

  const endpoint_tree_1_crown_53 = makeAttachmentEndpoint(null);
  const node_tree_1_crown_53 = new THREE.Group();
  node_tree_1_crown_53.name = "tree 1 crown__pivot";
  node_tree_1_crown_53.scale.set(1, 1, 1);
  if (endpoint_tree_1_crown_53) {
    node_tree_1_crown_53.position.copy(endpoint_tree_1_crown_53.start);
    node_tree_1_crown_53.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_1_crown_53.position.set(-3.229, 1.01465, -15.540000000000001);
    node_tree_1_crown_53.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_1_crown_53.userData.sculptComponent = {"id": "tree-1-crown", "name": "tree 1 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.229, 1.01465, -15.540000000000001], "localEnd": [-3.229, 1.01465, -15.540000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.3212, "height": 1.4751450000000002, "depth": 1.3212, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.229, 1.01465, -15.540000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-1-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-1-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_1_crown_53.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-1-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-1-crown"};
  (nodes["cliff"] ?? root).add(node_tree_1_crown_53);
  nodes["tree-1-crown"] = node_tree_1_crown_53;
  const mesh_tree_1_crown_53Geometry = endpoint_tree_1_crown_53
    ? new THREE.CylinderGeometry(endpoint_tree_1_crown_53.endRadius, endpoint_tree_1_crown_53.baseRadius, endpoint_tree_1_crown_53.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_1_crown_53) {
    mesh_tree_1_crown_53Geometry.scale(1.3212, 1.4751450000000002, 1.3212);
  }
  const mesh_tree_1_crown_53 = new THREE.Mesh(
    mesh_tree_1_crown_53Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_1_crown_53.name = "tree 1 crown";
  if (endpoint_tree_1_crown_53) {
    mesh_tree_1_crown_53.position.copy(endpoint_tree_1_crown_53.midpoint);
    mesh_tree_1_crown_53.quaternion.copy(endpoint_tree_1_crown_53.quaternion);
  }
  mesh_tree_1_crown_53.castShadow = options.castShadow ?? true;
  mesh_tree_1_crown_53.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_1_crown_53.userData.sculptComponent = {"id": "tree-1-crown", "name": "tree 1 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.229, 1.01465, -15.540000000000001], "localEnd": [-3.229, 1.01465, -15.540000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.3212, "height": 1.4751450000000002, "depth": 1.3212, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.229, 1.01465, -15.540000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-1-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-1-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_1_crown_53.add(mesh_tree_1_crown_53);
  meshes["tree-1-crown"] = mesh_tree_1_crown_53;
  colliders["tree-1-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-1-crown"] ??= [];
  destructionGroups["tree-1-crown"].push(node_tree_1_crown_53);

  const attachment_tree_2_trunk_54 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.14199999999999946, 0.49365, -5.466000000000001], "localEnd": [0.14199999999999946, 0.49365, -5.466000000000001], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_2_trunk_54 = makeAttachmentEndpoint(attachment_tree_2_trunk_54);
  const node_tree_2_trunk_54 = new THREE.Group();
  node_tree_2_trunk_54.name = "tree 2 trunk__pivot";
  node_tree_2_trunk_54.scale.set(1, 1, 1);
  if (endpoint_tree_2_trunk_54) {
    node_tree_2_trunk_54.position.copy(endpoint_tree_2_trunk_54.start);
    node_tree_2_trunk_54.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_2_trunk_54.position.set(0.14199999999999946, 0.49365, -5.466000000000001);
    node_tree_2_trunk_54.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_2_trunk_54.userData.sculptComponent = {"id": "tree-2-trunk", "name": "tree 2 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 2 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.14199999999999946, 0.49365, -5.466000000000001], "localEnd": [0.14199999999999946, 0.49365, -5.466000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.9873, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0.14199999999999946, 0.49365, -5.466000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-2-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-2-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_2_trunk_54.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-2-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-2-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_2_trunk_54);
  nodes["tree-2-trunk"] = node_tree_2_trunk_54;
  const mesh_tree_2_trunk_54Geometry = endpoint_tree_2_trunk_54
    ? new THREE.CylinderGeometry(endpoint_tree_2_trunk_54.endRadius, endpoint_tree_2_trunk_54.baseRadius, endpoint_tree_2_trunk_54.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_2_trunk_54) {
    mesh_tree_2_trunk_54Geometry.scale(0.2, 0.9873, 0.2);
  }
  const mesh_tree_2_trunk_54 = new THREE.Mesh(
    mesh_tree_2_trunk_54Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_2_trunk_54.name = "tree 2 trunk";
  if (endpoint_tree_2_trunk_54) {
    mesh_tree_2_trunk_54.position.copy(endpoint_tree_2_trunk_54.midpoint);
    mesh_tree_2_trunk_54.quaternion.copy(endpoint_tree_2_trunk_54.quaternion);
  }
  mesh_tree_2_trunk_54.castShadow = options.castShadow ?? true;
  mesh_tree_2_trunk_54.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_2_trunk_54.userData.sculptComponent = {"id": "tree-2-trunk", "name": "tree 2 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 2 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.14199999999999946, 0.49365, -5.466000000000001], "localEnd": [0.14199999999999946, 0.49365, -5.466000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.9873, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [0.14199999999999946, 0.49365, -5.466000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-2-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-2-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_2_trunk_54.add(mesh_tree_2_trunk_54);
  meshes["tree-2-trunk"] = mesh_tree_2_trunk_54;
  colliders["tree-2-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-2-trunk"] ??= [];
  destructionGroups["tree-2-trunk"].push(node_tree_2_trunk_54);

  const endpoint_tree_2_crown_55 = makeAttachmentEndpoint(null);
  const node_tree_2_crown_55 = new THREE.Group();
  node_tree_2_crown_55.name = "tree 2 crown__pivot";
  node_tree_2_crown_55.scale.set(1, 1, 1);
  if (endpoint_tree_2_crown_55) {
    node_tree_2_crown_55.position.copy(endpoint_tree_2_crown_55.start);
    node_tree_2_crown_55.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_2_crown_55.position.set(0.14199999999999946, 2.13915, -5.466000000000001);
    node_tree_2_crown_55.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_2_crown_55.userData.sculptComponent = {"id": "tree-2-crown", "name": "tree 2 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.14199999999999946, 2.13915, -5.466000000000001], "localEnd": [0.14199999999999946, 2.13915, -5.466000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.6043999999999998, "height": 3.1099950000000005, "depth": 1.6043999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [0.14199999999999946, 2.13915, -5.466000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-2-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-2-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_2_crown_55.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-2-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-2-crown"};
  (nodes["cliff"] ?? root).add(node_tree_2_crown_55);
  nodes["tree-2-crown"] = node_tree_2_crown_55;
  const mesh_tree_2_crown_55Geometry = endpoint_tree_2_crown_55
    ? new THREE.CylinderGeometry(endpoint_tree_2_crown_55.endRadius, endpoint_tree_2_crown_55.baseRadius, endpoint_tree_2_crown_55.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_2_crown_55) {
    mesh_tree_2_crown_55Geometry.scale(1.6043999999999998, 3.1099950000000005, 1.6043999999999998);
  }
  const mesh_tree_2_crown_55 = new THREE.Mesh(
    mesh_tree_2_crown_55Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_2_crown_55.name = "tree 2 crown";
  if (endpoint_tree_2_crown_55) {
    mesh_tree_2_crown_55.position.copy(endpoint_tree_2_crown_55.midpoint);
    mesh_tree_2_crown_55.quaternion.copy(endpoint_tree_2_crown_55.quaternion);
  }
  mesh_tree_2_crown_55.castShadow = options.castShadow ?? true;
  mesh_tree_2_crown_55.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_2_crown_55.userData.sculptComponent = {"id": "tree-2-crown", "name": "tree 2 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [0.14199999999999946, 2.13915, -5.466000000000001], "localEnd": [0.14199999999999946, 2.13915, -5.466000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.6043999999999998, "height": 3.1099950000000005, "depth": 1.6043999999999998, "units": "world", "confidence": 0.7}, "transform": {"position": [0.14199999999999946, 2.13915, -5.466000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-2-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-2-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_2_crown_55.add(mesh_tree_2_crown_55);
  meshes["tree-2-crown"] = mesh_tree_2_crown_55;
  colliders["tree-2-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-2-crown"] ??= [];
  destructionGroups["tree-2-crown"].push(node_tree_2_crown_55);

  const attachment_tree_3_trunk_56 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.0, 0.2346, -3.4439999999999995], "localEnd": [10.0, 0.2346, -3.4439999999999995], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_3_trunk_56 = makeAttachmentEndpoint(attachment_tree_3_trunk_56);
  const node_tree_3_trunk_56 = new THREE.Group();
  node_tree_3_trunk_56.name = "tree 3 trunk__pivot";
  node_tree_3_trunk_56.scale.set(1, 1, 1);
  if (endpoint_tree_3_trunk_56) {
    node_tree_3_trunk_56.position.copy(endpoint_tree_3_trunk_56.start);
    node_tree_3_trunk_56.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_3_trunk_56.position.set(10.0, 0.2346, -3.4439999999999995);
    node_tree_3_trunk_56.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_3_trunk_56.userData.sculptComponent = {"id": "tree-3-trunk", "name": "tree 3 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 3 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.0, 0.2346, -3.4439999999999995], "localEnd": [10.0, 0.2346, -3.4439999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.4692, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [10.0, 0.2346, -3.4439999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-3-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-3-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_3_trunk_56.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-3-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-3-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_3_trunk_56);
  nodes["tree-3-trunk"] = node_tree_3_trunk_56;
  const mesh_tree_3_trunk_56Geometry = endpoint_tree_3_trunk_56
    ? new THREE.CylinderGeometry(endpoint_tree_3_trunk_56.endRadius, endpoint_tree_3_trunk_56.baseRadius, endpoint_tree_3_trunk_56.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_3_trunk_56) {
    mesh_tree_3_trunk_56Geometry.scale(0.2, 0.4692, 0.2);
  }
  const mesh_tree_3_trunk_56 = new THREE.Mesh(
    mesh_tree_3_trunk_56Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_3_trunk_56.name = "tree 3 trunk";
  if (endpoint_tree_3_trunk_56) {
    mesh_tree_3_trunk_56.position.copy(endpoint_tree_3_trunk_56.midpoint);
    mesh_tree_3_trunk_56.quaternion.copy(endpoint_tree_3_trunk_56.quaternion);
  }
  mesh_tree_3_trunk_56.castShadow = options.castShadow ?? true;
  mesh_tree_3_trunk_56.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_3_trunk_56.userData.sculptComponent = {"id": "tree-3-trunk", "name": "tree 3 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 3 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.0, 0.2346, -3.4439999999999995], "localEnd": [10.0, 0.2346, -3.4439999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.4692, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [10.0, 0.2346, -3.4439999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-3-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-3-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_3_trunk_56.add(mesh_tree_3_trunk_56);
  meshes["tree-3-trunk"] = mesh_tree_3_trunk_56;
  colliders["tree-3-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-3-trunk"] ??= [];
  destructionGroups["tree-3-trunk"].push(node_tree_3_trunk_56);

  const endpoint_tree_3_crown_57 = makeAttachmentEndpoint(null);
  const node_tree_3_crown_57 = new THREE.Group();
  node_tree_3_crown_57.name = "tree 3 crown__pivot";
  node_tree_3_crown_57.scale.set(1, 1, 1);
  if (endpoint_tree_3_crown_57) {
    node_tree_3_crown_57.position.copy(endpoint_tree_3_crown_57.start);
    node_tree_3_crown_57.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_3_crown_57.position.set(10.0, 1.0166, -3.4439999999999995);
    node_tree_3_crown_57.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_3_crown_57.userData.sculptComponent = {"id": "tree-3-crown", "name": "tree 3 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.0, 1.0166, -3.4439999999999995], "localEnd": [10.0, 1.0166, -3.4439999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9047999999999999, "height": 1.47798, "depth": 0.9047999999999999, "units": "world", "confidence": 0.7}, "transform": {"position": [10.0, 1.0166, -3.4439999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-3-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-3-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_3_crown_57.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-3-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-3-crown"};
  (nodes["cliff"] ?? root).add(node_tree_3_crown_57);
  nodes["tree-3-crown"] = node_tree_3_crown_57;
  const mesh_tree_3_crown_57Geometry = endpoint_tree_3_crown_57
    ? new THREE.CylinderGeometry(endpoint_tree_3_crown_57.endRadius, endpoint_tree_3_crown_57.baseRadius, endpoint_tree_3_crown_57.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_3_crown_57) {
    mesh_tree_3_crown_57Geometry.scale(0.9047999999999999, 1.47798, 0.9047999999999999);
  }
  const mesh_tree_3_crown_57 = new THREE.Mesh(
    mesh_tree_3_crown_57Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_3_crown_57.name = "tree 3 crown";
  if (endpoint_tree_3_crown_57) {
    mesh_tree_3_crown_57.position.copy(endpoint_tree_3_crown_57.midpoint);
    mesh_tree_3_crown_57.quaternion.copy(endpoint_tree_3_crown_57.quaternion);
  }
  mesh_tree_3_crown_57.castShadow = options.castShadow ?? true;
  mesh_tree_3_crown_57.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_3_crown_57.userData.sculptComponent = {"id": "tree-3-crown", "name": "tree 3 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.0, 1.0166, -3.4439999999999995], "localEnd": [10.0, 1.0166, -3.4439999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9047999999999999, "height": 1.47798, "depth": 0.9047999999999999, "units": "world", "confidence": 0.7}, "transform": {"position": [10.0, 1.0166, -3.4439999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-3-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-3-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_3_crown_57.add(mesh_tree_3_crown_57);
  meshes["tree-3-crown"] = mesh_tree_3_crown_57;
  colliders["tree-3-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-3-crown"] ??= [];
  destructionGroups["tree-3-crown"].push(node_tree_3_crown_57);

  const attachment_tree_4_trunk_58 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.45, 0.30434999999999995, 0.488], "localEnd": [10.45, 0.30434999999999995, 0.488], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_4_trunk_58 = makeAttachmentEndpoint(attachment_tree_4_trunk_58);
  const node_tree_4_trunk_58 = new THREE.Group();
  node_tree_4_trunk_58.name = "tree 4 trunk__pivot";
  node_tree_4_trunk_58.scale.set(1, 1, 1);
  if (endpoint_tree_4_trunk_58) {
    node_tree_4_trunk_58.position.copy(endpoint_tree_4_trunk_58.start);
    node_tree_4_trunk_58.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_4_trunk_58.position.set(10.45, 0.30434999999999995, 0.488);
    node_tree_4_trunk_58.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_4_trunk_58.userData.sculptComponent = {"id": "tree-4-trunk", "name": "tree 4 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 4 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.45, 0.30434999999999995, 0.488], "localEnd": [10.45, 0.30434999999999995, 0.488], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6086999999999999, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [10.45, 0.30434999999999995, 0.488], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-4-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-4-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_4_trunk_58.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-4-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-4-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_4_trunk_58);
  nodes["tree-4-trunk"] = node_tree_4_trunk_58;
  const mesh_tree_4_trunk_58Geometry = endpoint_tree_4_trunk_58
    ? new THREE.CylinderGeometry(endpoint_tree_4_trunk_58.endRadius, endpoint_tree_4_trunk_58.baseRadius, endpoint_tree_4_trunk_58.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_4_trunk_58) {
    mesh_tree_4_trunk_58Geometry.scale(0.2, 0.6086999999999999, 0.2);
  }
  const mesh_tree_4_trunk_58 = new THREE.Mesh(
    mesh_tree_4_trunk_58Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_4_trunk_58.name = "tree 4 trunk";
  if (endpoint_tree_4_trunk_58) {
    mesh_tree_4_trunk_58.position.copy(endpoint_tree_4_trunk_58.midpoint);
    mesh_tree_4_trunk_58.quaternion.copy(endpoint_tree_4_trunk_58.quaternion);
  }
  mesh_tree_4_trunk_58.castShadow = options.castShadow ?? true;
  mesh_tree_4_trunk_58.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_4_trunk_58.userData.sculptComponent = {"id": "tree-4-trunk", "name": "tree 4 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 4 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.45, 0.30434999999999995, 0.488], "localEnd": [10.45, 0.30434999999999995, 0.488], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6086999999999999, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [10.45, 0.30434999999999995, 0.488], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-4-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-4-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_4_trunk_58.add(mesh_tree_4_trunk_58);
  meshes["tree-4-trunk"] = mesh_tree_4_trunk_58;
  colliders["tree-4-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-4-trunk"] ??= [];
  destructionGroups["tree-4-trunk"].push(node_tree_4_trunk_58);

  const endpoint_tree_4_crown_59 = makeAttachmentEndpoint(null);
  const node_tree_4_crown_59 = new THREE.Group();
  node_tree_4_crown_59.name = "tree 4 crown__pivot";
  node_tree_4_crown_59.scale.set(1, 1, 1);
  if (endpoint_tree_4_crown_59) {
    node_tree_4_crown_59.position.copy(endpoint_tree_4_crown_59.start);
    node_tree_4_crown_59.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_4_crown_59.position.set(10.45, 1.3188499999999999, 0.488);
    node_tree_4_crown_59.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_4_crown_59.userData.sculptComponent = {"id": "tree-4-crown", "name": "tree 4 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.45, 1.3188499999999999, 0.488], "localEnd": [10.45, 1.3188499999999999, 0.488], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.452, "height": 1.9174050000000002, "depth": 1.452, "units": "world", "confidence": 0.7}, "transform": {"position": [10.45, 1.3188499999999999, 0.488], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-4-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-4-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_4_crown_59.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-4-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-4-crown"};
  (nodes["cliff"] ?? root).add(node_tree_4_crown_59);
  nodes["tree-4-crown"] = node_tree_4_crown_59;
  const mesh_tree_4_crown_59Geometry = endpoint_tree_4_crown_59
    ? new THREE.CylinderGeometry(endpoint_tree_4_crown_59.endRadius, endpoint_tree_4_crown_59.baseRadius, endpoint_tree_4_crown_59.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_4_crown_59) {
    mesh_tree_4_crown_59Geometry.scale(1.452, 1.9174050000000002, 1.452);
  }
  const mesh_tree_4_crown_59 = new THREE.Mesh(
    mesh_tree_4_crown_59Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_4_crown_59.name = "tree 4 crown";
  if (endpoint_tree_4_crown_59) {
    mesh_tree_4_crown_59.position.copy(endpoint_tree_4_crown_59.midpoint);
    mesh_tree_4_crown_59.quaternion.copy(endpoint_tree_4_crown_59.quaternion);
  }
  mesh_tree_4_crown_59.castShadow = options.castShadow ?? true;
  mesh_tree_4_crown_59.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_4_crown_59.userData.sculptComponent = {"id": "tree-4-crown", "name": "tree 4 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [10.45, 1.3188499999999999, 0.488], "localEnd": [10.45, 1.3188499999999999, 0.488], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.452, "height": 1.9174050000000002, "depth": 1.452, "units": "world", "confidence": 0.7}, "transform": {"position": [10.45, 1.3188499999999999, 0.488], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-4-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-4-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_4_crown_59.add(mesh_tree_4_crown_59);
  meshes["tree-4-crown"] = mesh_tree_4_crown_59;
  colliders["tree-4-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-4-crown"] ??= [];
  destructionGroups["tree-4-crown"].push(node_tree_4_crown_59);

  const attachment_tree_5_trunk_60 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.1609999999999996, 0.30945, -4.803000000000001], "localEnd": [1.1609999999999996, 0.30945, -4.803000000000001], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_5_trunk_60 = makeAttachmentEndpoint(attachment_tree_5_trunk_60);
  const node_tree_5_trunk_60 = new THREE.Group();
  node_tree_5_trunk_60.name = "tree 5 trunk__pivot";
  node_tree_5_trunk_60.scale.set(1, 1, 1);
  if (endpoint_tree_5_trunk_60) {
    node_tree_5_trunk_60.position.copy(endpoint_tree_5_trunk_60.start);
    node_tree_5_trunk_60.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_5_trunk_60.position.set(1.1609999999999996, 0.30945, -4.803000000000001);
    node_tree_5_trunk_60.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_5_trunk_60.userData.sculptComponent = {"id": "tree-5-trunk", "name": "tree 5 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 5 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.1609999999999996, 0.30945, -4.803000000000001], "localEnd": [1.1609999999999996, 0.30945, -4.803000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6189, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [1.1609999999999996, 0.30945, -4.803000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-5-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-5-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_5_trunk_60.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-5-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-5-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_5_trunk_60);
  nodes["tree-5-trunk"] = node_tree_5_trunk_60;
  const mesh_tree_5_trunk_60Geometry = endpoint_tree_5_trunk_60
    ? new THREE.CylinderGeometry(endpoint_tree_5_trunk_60.endRadius, endpoint_tree_5_trunk_60.baseRadius, endpoint_tree_5_trunk_60.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_5_trunk_60) {
    mesh_tree_5_trunk_60Geometry.scale(0.2, 0.6189, 0.2);
  }
  const mesh_tree_5_trunk_60 = new THREE.Mesh(
    mesh_tree_5_trunk_60Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_5_trunk_60.name = "tree 5 trunk";
  if (endpoint_tree_5_trunk_60) {
    mesh_tree_5_trunk_60.position.copy(endpoint_tree_5_trunk_60.midpoint);
    mesh_tree_5_trunk_60.quaternion.copy(endpoint_tree_5_trunk_60.quaternion);
  }
  mesh_tree_5_trunk_60.castShadow = options.castShadow ?? true;
  mesh_tree_5_trunk_60.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_5_trunk_60.userData.sculptComponent = {"id": "tree-5-trunk", "name": "tree 5 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 5 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.1609999999999996, 0.30945, -4.803000000000001], "localEnd": [1.1609999999999996, 0.30945, -4.803000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6189, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [1.1609999999999996, 0.30945, -4.803000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-5-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-5-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_5_trunk_60.add(mesh_tree_5_trunk_60);
  meshes["tree-5-trunk"] = mesh_tree_5_trunk_60;
  colliders["tree-5-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-5-trunk"] ??= [];
  destructionGroups["tree-5-trunk"].push(node_tree_5_trunk_60);

  const endpoint_tree_5_crown_61 = makeAttachmentEndpoint(null);
  const node_tree_5_crown_61 = new THREE.Group();
  node_tree_5_crown_61.name = "tree 5 crown__pivot";
  node_tree_5_crown_61.scale.set(1, 1, 1);
  if (endpoint_tree_5_crown_61) {
    node_tree_5_crown_61.position.copy(endpoint_tree_5_crown_61.start);
    node_tree_5_crown_61.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_5_crown_61.position.set(1.1609999999999996, 1.34095, -4.803000000000001);
    node_tree_5_crown_61.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_5_crown_61.userData.sculptComponent = {"id": "tree-5-crown", "name": "tree 5 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.1609999999999996, 1.34095, -4.803000000000001], "localEnd": [1.1609999999999996, 1.34095, -4.803000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1616, "height": 1.9495350000000002, "depth": 1.1616, "units": "world", "confidence": 0.7}, "transform": {"position": [1.1609999999999996, 1.34095, -4.803000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-5-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-5-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_5_crown_61.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-5-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-5-crown"};
  (nodes["cliff"] ?? root).add(node_tree_5_crown_61);
  nodes["tree-5-crown"] = node_tree_5_crown_61;
  const mesh_tree_5_crown_61Geometry = endpoint_tree_5_crown_61
    ? new THREE.CylinderGeometry(endpoint_tree_5_crown_61.endRadius, endpoint_tree_5_crown_61.baseRadius, endpoint_tree_5_crown_61.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_5_crown_61) {
    mesh_tree_5_crown_61Geometry.scale(1.1616, 1.9495350000000002, 1.1616);
  }
  const mesh_tree_5_crown_61 = new THREE.Mesh(
    mesh_tree_5_crown_61Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_5_crown_61.name = "tree 5 crown";
  if (endpoint_tree_5_crown_61) {
    mesh_tree_5_crown_61.position.copy(endpoint_tree_5_crown_61.midpoint);
    mesh_tree_5_crown_61.quaternion.copy(endpoint_tree_5_crown_61.quaternion);
  }
  mesh_tree_5_crown_61.castShadow = options.castShadow ?? true;
  mesh_tree_5_crown_61.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_5_crown_61.userData.sculptComponent = {"id": "tree-5-crown", "name": "tree 5 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [1.1609999999999996, 1.34095, -4.803000000000001], "localEnd": [1.1609999999999996, 1.34095, -4.803000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1616, "height": 1.9495350000000002, "depth": 1.1616, "units": "world", "confidence": 0.7}, "transform": {"position": [1.1609999999999996, 1.34095, -4.803000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-5-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-5-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_5_crown_61.add(mesh_tree_5_crown_61);
  meshes["tree-5-crown"] = mesh_tree_5_crown_61;
  colliders["tree-5-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-5-crown"] ??= [];
  destructionGroups["tree-5-crown"].push(node_tree_5_crown_61);

  const attachment_tree_6_trunk_62 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.7860000000000005, 0.5565, -1.847], "localEnd": [-3.7860000000000005, 0.5565, -1.847], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_6_trunk_62 = makeAttachmentEndpoint(attachment_tree_6_trunk_62);
  const node_tree_6_trunk_62 = new THREE.Group();
  node_tree_6_trunk_62.name = "tree 6 trunk__pivot";
  node_tree_6_trunk_62.scale.set(1, 1, 1);
  if (endpoint_tree_6_trunk_62) {
    node_tree_6_trunk_62.position.copy(endpoint_tree_6_trunk_62.start);
    node_tree_6_trunk_62.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_6_trunk_62.position.set(-3.7860000000000005, 0.5565, -1.847);
    node_tree_6_trunk_62.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_6_trunk_62.userData.sculptComponent = {"id": "tree-6-trunk", "name": "tree 6 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 6 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.7860000000000005, 0.5565, -1.847], "localEnd": [-3.7860000000000005, 0.5565, -1.847], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.113, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.7860000000000005, 0.5565, -1.847], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-6-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-6-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_6_trunk_62.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-6-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-6-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_6_trunk_62);
  nodes["tree-6-trunk"] = node_tree_6_trunk_62;
  const mesh_tree_6_trunk_62Geometry = endpoint_tree_6_trunk_62
    ? new THREE.CylinderGeometry(endpoint_tree_6_trunk_62.endRadius, endpoint_tree_6_trunk_62.baseRadius, endpoint_tree_6_trunk_62.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_6_trunk_62) {
    mesh_tree_6_trunk_62Geometry.scale(0.2, 1.113, 0.2);
  }
  const mesh_tree_6_trunk_62 = new THREE.Mesh(
    mesh_tree_6_trunk_62Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_6_trunk_62.name = "tree 6 trunk";
  if (endpoint_tree_6_trunk_62) {
    mesh_tree_6_trunk_62.position.copy(endpoint_tree_6_trunk_62.midpoint);
    mesh_tree_6_trunk_62.quaternion.copy(endpoint_tree_6_trunk_62.quaternion);
  }
  mesh_tree_6_trunk_62.castShadow = options.castShadow ?? true;
  mesh_tree_6_trunk_62.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_6_trunk_62.userData.sculptComponent = {"id": "tree-6-trunk", "name": "tree 6 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 6 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.7860000000000005, 0.5565, -1.847], "localEnd": [-3.7860000000000005, 0.5565, -1.847], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.113, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.7860000000000005, 0.5565, -1.847], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-6-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-6-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_6_trunk_62.add(mesh_tree_6_trunk_62);
  meshes["tree-6-trunk"] = mesh_tree_6_trunk_62;
  colliders["tree-6-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-6-trunk"] ??= [];
  destructionGroups["tree-6-trunk"].push(node_tree_6_trunk_62);

  const endpoint_tree_6_crown_63 = makeAttachmentEndpoint(null);
  const node_tree_6_crown_63 = new THREE.Group();
  node_tree_6_crown_63.name = "tree 6 crown__pivot";
  node_tree_6_crown_63.scale.set(1, 1, 1);
  if (endpoint_tree_6_crown_63) {
    node_tree_6_crown_63.position.copy(endpoint_tree_6_crown_63.start);
    node_tree_6_crown_63.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_6_crown_63.position.set(-3.7860000000000005, 2.4115, -1.847);
    node_tree_6_crown_63.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_6_crown_63.userData.sculptComponent = {"id": "tree-6-crown", "name": "tree 6 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.7860000000000005, 2.4115, -1.847], "localEnd": [-3.7860000000000005, 2.4115, -1.847], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5792, "height": 3.5059500000000003, "depth": 1.5792, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.7860000000000005, 2.4115, -1.847], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-6-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-6-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_6_crown_63.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-6-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-6-crown"};
  (nodes["cliff"] ?? root).add(node_tree_6_crown_63);
  nodes["tree-6-crown"] = node_tree_6_crown_63;
  const mesh_tree_6_crown_63Geometry = endpoint_tree_6_crown_63
    ? new THREE.CylinderGeometry(endpoint_tree_6_crown_63.endRadius, endpoint_tree_6_crown_63.baseRadius, endpoint_tree_6_crown_63.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_6_crown_63) {
    mesh_tree_6_crown_63Geometry.scale(1.5792, 3.5059500000000003, 1.5792);
  }
  const mesh_tree_6_crown_63 = new THREE.Mesh(
    mesh_tree_6_crown_63Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_6_crown_63.name = "tree 6 crown";
  if (endpoint_tree_6_crown_63) {
    mesh_tree_6_crown_63.position.copy(endpoint_tree_6_crown_63.midpoint);
    mesh_tree_6_crown_63.quaternion.copy(endpoint_tree_6_crown_63.quaternion);
  }
  mesh_tree_6_crown_63.castShadow = options.castShadow ?? true;
  mesh_tree_6_crown_63.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_6_crown_63.userData.sculptComponent = {"id": "tree-6-crown", "name": "tree 6 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.7860000000000005, 2.4115, -1.847], "localEnd": [-3.7860000000000005, 2.4115, -1.847], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5792, "height": 3.5059500000000003, "depth": 1.5792, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.7860000000000005, 2.4115, -1.847], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-6-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-6-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_6_crown_63.add(mesh_tree_6_crown_63);
  meshes["tree-6-crown"] = mesh_tree_6_crown_63;
  colliders["tree-6-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-6-crown"] ??= [];
  destructionGroups["tree-6-crown"].push(node_tree_6_crown_63);

  const attachment_tree_7_trunk_64 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.6530000000000005, 0.57885, -2.0929999999999995], "localEnd": [-5.6530000000000005, 0.57885, -2.0929999999999995], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_7_trunk_64 = makeAttachmentEndpoint(attachment_tree_7_trunk_64);
  const node_tree_7_trunk_64 = new THREE.Group();
  node_tree_7_trunk_64.name = "tree 7 trunk__pivot";
  node_tree_7_trunk_64.scale.set(1, 1, 1);
  if (endpoint_tree_7_trunk_64) {
    node_tree_7_trunk_64.position.copy(endpoint_tree_7_trunk_64.start);
    node_tree_7_trunk_64.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_7_trunk_64.position.set(-5.6530000000000005, 0.57885, -2.0929999999999995);
    node_tree_7_trunk_64.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_7_trunk_64.userData.sculptComponent = {"id": "tree-7-trunk", "name": "tree 7 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 7 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.6530000000000005, 0.57885, -2.0929999999999995], "localEnd": [-5.6530000000000005, 0.57885, -2.0929999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.1577, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-5.6530000000000005, 0.57885, -2.0929999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-7-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-7-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_7_trunk_64.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-7-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-7-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_7_trunk_64);
  nodes["tree-7-trunk"] = node_tree_7_trunk_64;
  const mesh_tree_7_trunk_64Geometry = endpoint_tree_7_trunk_64
    ? new THREE.CylinderGeometry(endpoint_tree_7_trunk_64.endRadius, endpoint_tree_7_trunk_64.baseRadius, endpoint_tree_7_trunk_64.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_7_trunk_64) {
    mesh_tree_7_trunk_64Geometry.scale(0.2, 1.1577, 0.2);
  }
  const mesh_tree_7_trunk_64 = new THREE.Mesh(
    mesh_tree_7_trunk_64Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_7_trunk_64.name = "tree 7 trunk";
  if (endpoint_tree_7_trunk_64) {
    mesh_tree_7_trunk_64.position.copy(endpoint_tree_7_trunk_64.midpoint);
    mesh_tree_7_trunk_64.quaternion.copy(endpoint_tree_7_trunk_64.quaternion);
  }
  mesh_tree_7_trunk_64.castShadow = options.castShadow ?? true;
  mesh_tree_7_trunk_64.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_7_trunk_64.userData.sculptComponent = {"id": "tree-7-trunk", "name": "tree 7 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 7 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.6530000000000005, 0.57885, -2.0929999999999995], "localEnd": [-5.6530000000000005, 0.57885, -2.0929999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.1577, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-5.6530000000000005, 0.57885, -2.0929999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-7-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-7-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_7_trunk_64.add(mesh_tree_7_trunk_64);
  meshes["tree-7-trunk"] = mesh_tree_7_trunk_64;
  colliders["tree-7-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-7-trunk"] ??= [];
  destructionGroups["tree-7-trunk"].push(node_tree_7_trunk_64);

  const endpoint_tree_7_crown_65 = makeAttachmentEndpoint(null);
  const node_tree_7_crown_65 = new THREE.Group();
  node_tree_7_crown_65.name = "tree 7 crown__pivot";
  node_tree_7_crown_65.scale.set(1, 1, 1);
  if (endpoint_tree_7_crown_65) {
    node_tree_7_crown_65.position.copy(endpoint_tree_7_crown_65.start);
    node_tree_7_crown_65.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_7_crown_65.position.set(-5.6530000000000005, 2.50835, -2.0929999999999995);
    node_tree_7_crown_65.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_7_crown_65.userData.sculptComponent = {"id": "tree-7-crown", "name": "tree 7 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.6530000000000005, 2.50835, -2.0929999999999995], "localEnd": [-5.6530000000000005, 2.50835, -2.0929999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.492, "height": 3.646755, "depth": 3.492, "units": "world", "confidence": 0.7}, "transform": {"position": [-5.6530000000000005, 2.50835, -2.0929999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-7-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-7-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_7_crown_65.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-7-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-7-crown"};
  (nodes["cliff"] ?? root).add(node_tree_7_crown_65);
  nodes["tree-7-crown"] = node_tree_7_crown_65;
  const mesh_tree_7_crown_65Geometry = endpoint_tree_7_crown_65
    ? new THREE.CylinderGeometry(endpoint_tree_7_crown_65.endRadius, endpoint_tree_7_crown_65.baseRadius, endpoint_tree_7_crown_65.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_7_crown_65) {
    mesh_tree_7_crown_65Geometry.scale(3.492, 3.646755, 3.492);
  }
  const mesh_tree_7_crown_65 = new THREE.Mesh(
    mesh_tree_7_crown_65Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_7_crown_65.name = "tree 7 crown";
  if (endpoint_tree_7_crown_65) {
    mesh_tree_7_crown_65.position.copy(endpoint_tree_7_crown_65.midpoint);
    mesh_tree_7_crown_65.quaternion.copy(endpoint_tree_7_crown_65.quaternion);
  }
  mesh_tree_7_crown_65.castShadow = options.castShadow ?? true;
  mesh_tree_7_crown_65.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_7_crown_65.userData.sculptComponent = {"id": "tree-7-crown", "name": "tree 7 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-5.6530000000000005, 2.50835, -2.0929999999999995], "localEnd": [-5.6530000000000005, 2.50835, -2.0929999999999995], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.492, "height": 3.646755, "depth": 3.492, "units": "world", "confidence": 0.7}, "transform": {"position": [-5.6530000000000005, 2.50835, -2.0929999999999995], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-7-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-7-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_7_crown_65.add(mesh_tree_7_crown_65);
  meshes["tree-7-crown"] = mesh_tree_7_crown_65;
  colliders["tree-7-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-7-crown"] ??= [];
  destructionGroups["tree-7-crown"].push(node_tree_7_crown_65);

  const attachment_tree_8_trunk_66 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [12.66, 0.3141, 7.036], "localEnd": [12.66, 0.3141, 7.036], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_8_trunk_66 = makeAttachmentEndpoint(attachment_tree_8_trunk_66);
  const node_tree_8_trunk_66 = new THREE.Group();
  node_tree_8_trunk_66.name = "tree 8 trunk__pivot";
  node_tree_8_trunk_66.scale.set(1, 1, 1);
  if (endpoint_tree_8_trunk_66) {
    node_tree_8_trunk_66.position.copy(endpoint_tree_8_trunk_66.start);
    node_tree_8_trunk_66.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_8_trunk_66.position.set(12.66, 0.3141, 7.036);
    node_tree_8_trunk_66.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_8_trunk_66.userData.sculptComponent = {"id": "tree-8-trunk", "name": "tree 8 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 8 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [12.66, 0.3141, 7.036], "localEnd": [12.66, 0.3141, 7.036], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6282, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [12.66, 0.3141, 7.036], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-8-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-8-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_8_trunk_66.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-8-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-8-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_8_trunk_66);
  nodes["tree-8-trunk"] = node_tree_8_trunk_66;
  const mesh_tree_8_trunk_66Geometry = endpoint_tree_8_trunk_66
    ? new THREE.CylinderGeometry(endpoint_tree_8_trunk_66.endRadius, endpoint_tree_8_trunk_66.baseRadius, endpoint_tree_8_trunk_66.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_8_trunk_66) {
    mesh_tree_8_trunk_66Geometry.scale(0.2, 0.6282, 0.2);
  }
  const mesh_tree_8_trunk_66 = new THREE.Mesh(
    mesh_tree_8_trunk_66Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_8_trunk_66.name = "tree 8 trunk";
  if (endpoint_tree_8_trunk_66) {
    mesh_tree_8_trunk_66.position.copy(endpoint_tree_8_trunk_66.midpoint);
    mesh_tree_8_trunk_66.quaternion.copy(endpoint_tree_8_trunk_66.quaternion);
  }
  mesh_tree_8_trunk_66.castShadow = options.castShadow ?? true;
  mesh_tree_8_trunk_66.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_8_trunk_66.userData.sculptComponent = {"id": "tree-8-trunk", "name": "tree 8 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 8 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [12.66, 0.3141, 7.036], "localEnd": [12.66, 0.3141, 7.036], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6282, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [12.66, 0.3141, 7.036], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-8-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-8-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_8_trunk_66.add(mesh_tree_8_trunk_66);
  meshes["tree-8-trunk"] = mesh_tree_8_trunk_66;
  colliders["tree-8-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-8-trunk"] ??= [];
  destructionGroups["tree-8-trunk"].push(node_tree_8_trunk_66);

  const endpoint_tree_8_crown_67 = makeAttachmentEndpoint(null);
  const node_tree_8_crown_67 = new THREE.Group();
  node_tree_8_crown_67.name = "tree 8 crown__pivot";
  node_tree_8_crown_67.scale.set(1, 1, 1);
  if (endpoint_tree_8_crown_67) {
    node_tree_8_crown_67.position.copy(endpoint_tree_8_crown_67.start);
    node_tree_8_crown_67.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_8_crown_67.position.set(12.66, 1.3611, 7.036);
    node_tree_8_crown_67.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_8_crown_67.userData.sculptComponent = {"id": "tree-8-crown", "name": "tree 8 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [12.66, 1.3611, 7.036], "localEnd": [12.66, 1.3611, 7.036], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9324, "height": 1.9788299999999999, "depth": 0.9324, "units": "world", "confidence": 0.7}, "transform": {"position": [12.66, 1.3611, 7.036], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-8-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-8-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_8_crown_67.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-8-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-8-crown"};
  (nodes["cliff"] ?? root).add(node_tree_8_crown_67);
  nodes["tree-8-crown"] = node_tree_8_crown_67;
  const mesh_tree_8_crown_67Geometry = endpoint_tree_8_crown_67
    ? new THREE.CylinderGeometry(endpoint_tree_8_crown_67.endRadius, endpoint_tree_8_crown_67.baseRadius, endpoint_tree_8_crown_67.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_8_crown_67) {
    mesh_tree_8_crown_67Geometry.scale(0.9324, 1.9788299999999999, 0.9324);
  }
  const mesh_tree_8_crown_67 = new THREE.Mesh(
    mesh_tree_8_crown_67Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_8_crown_67.name = "tree 8 crown";
  if (endpoint_tree_8_crown_67) {
    mesh_tree_8_crown_67.position.copy(endpoint_tree_8_crown_67.midpoint);
    mesh_tree_8_crown_67.quaternion.copy(endpoint_tree_8_crown_67.quaternion);
  }
  mesh_tree_8_crown_67.castShadow = options.castShadow ?? true;
  mesh_tree_8_crown_67.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_8_crown_67.userData.sculptComponent = {"id": "tree-8-crown", "name": "tree 8 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [12.66, 1.3611, 7.036], "localEnd": [12.66, 1.3611, 7.036], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.9324, "height": 1.9788299999999999, "depth": 0.9324, "units": "world", "confidence": 0.7}, "transform": {"position": [12.66, 1.3611, 7.036], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-8-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-8-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_8_crown_67.add(mesh_tree_8_crown_67);
  meshes["tree-8-crown"] = mesh_tree_8_crown_67;
  colliders["tree-8-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-8-crown"] ??= [];
  destructionGroups["tree-8-crown"].push(node_tree_8_crown_67);

  const attachment_tree_9_trunk_68 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [5.232999999999999, 0.5256, 5.737], "localEnd": [5.232999999999999, 0.5256, 5.737], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_9_trunk_68 = makeAttachmentEndpoint(attachment_tree_9_trunk_68);
  const node_tree_9_trunk_68 = new THREE.Group();
  node_tree_9_trunk_68.name = "tree 9 trunk__pivot";
  node_tree_9_trunk_68.scale.set(1, 1, 1);
  if (endpoint_tree_9_trunk_68) {
    node_tree_9_trunk_68.position.copy(endpoint_tree_9_trunk_68.start);
    node_tree_9_trunk_68.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_9_trunk_68.position.set(5.232999999999999, 0.5256, 5.737);
    node_tree_9_trunk_68.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_9_trunk_68.userData.sculptComponent = {"id": "tree-9-trunk", "name": "tree 9 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 9 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [5.232999999999999, 0.5256, 5.737], "localEnd": [5.232999999999999, 0.5256, 5.737], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.0512, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [5.232999999999999, 0.5256, 5.737], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-9-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-9-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_9_trunk_68.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-9-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-9-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_9_trunk_68);
  nodes["tree-9-trunk"] = node_tree_9_trunk_68;
  const mesh_tree_9_trunk_68Geometry = endpoint_tree_9_trunk_68
    ? new THREE.CylinderGeometry(endpoint_tree_9_trunk_68.endRadius, endpoint_tree_9_trunk_68.baseRadius, endpoint_tree_9_trunk_68.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_9_trunk_68) {
    mesh_tree_9_trunk_68Geometry.scale(0.2, 1.0512, 0.2);
  }
  const mesh_tree_9_trunk_68 = new THREE.Mesh(
    mesh_tree_9_trunk_68Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_9_trunk_68.name = "tree 9 trunk";
  if (endpoint_tree_9_trunk_68) {
    mesh_tree_9_trunk_68.position.copy(endpoint_tree_9_trunk_68.midpoint);
    mesh_tree_9_trunk_68.quaternion.copy(endpoint_tree_9_trunk_68.quaternion);
  }
  mesh_tree_9_trunk_68.castShadow = options.castShadow ?? true;
  mesh_tree_9_trunk_68.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_9_trunk_68.userData.sculptComponent = {"id": "tree-9-trunk", "name": "tree 9 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 9 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [5.232999999999999, 0.5256, 5.737], "localEnd": [5.232999999999999, 0.5256, 5.737], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.0512, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [5.232999999999999, 0.5256, 5.737], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-9-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-9-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_9_trunk_68.add(mesh_tree_9_trunk_68);
  meshes["tree-9-trunk"] = mesh_tree_9_trunk_68;
  colliders["tree-9-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-9-trunk"] ??= [];
  destructionGroups["tree-9-trunk"].push(node_tree_9_trunk_68);

  const endpoint_tree_9_crown_69 = makeAttachmentEndpoint(null);
  const node_tree_9_crown_69 = new THREE.Group();
  node_tree_9_crown_69.name = "tree 9 crown__pivot";
  node_tree_9_crown_69.scale.set(1, 1, 1);
  if (endpoint_tree_9_crown_69) {
    node_tree_9_crown_69.position.copy(endpoint_tree_9_crown_69.start);
    node_tree_9_crown_69.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_9_crown_69.position.set(5.232999999999999, 2.2775999999999996, 5.737);
    node_tree_9_crown_69.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_9_crown_69.userData.sculptComponent = {"id": "tree-9-crown", "name": "tree 9 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [5.232999999999999, 2.2775999999999996, 5.737], "localEnd": [5.232999999999999, 2.2775999999999996, 5.737], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.1844, "height": 3.31128, "depth": 4.1844, "units": "world", "confidence": 0.7}, "transform": {"position": [5.232999999999999, 2.2775999999999996, 5.737], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-9-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-9-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_9_crown_69.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-9-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-9-crown"};
  (nodes["cliff"] ?? root).add(node_tree_9_crown_69);
  nodes["tree-9-crown"] = node_tree_9_crown_69;
  const mesh_tree_9_crown_69Geometry = endpoint_tree_9_crown_69
    ? new THREE.CylinderGeometry(endpoint_tree_9_crown_69.endRadius, endpoint_tree_9_crown_69.baseRadius, endpoint_tree_9_crown_69.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_9_crown_69) {
    mesh_tree_9_crown_69Geometry.scale(4.1844, 3.31128, 4.1844);
  }
  const mesh_tree_9_crown_69 = new THREE.Mesh(
    mesh_tree_9_crown_69Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_9_crown_69.name = "tree 9 crown";
  if (endpoint_tree_9_crown_69) {
    mesh_tree_9_crown_69.position.copy(endpoint_tree_9_crown_69.midpoint);
    mesh_tree_9_crown_69.quaternion.copy(endpoint_tree_9_crown_69.quaternion);
  }
  mesh_tree_9_crown_69.castShadow = options.castShadow ?? true;
  mesh_tree_9_crown_69.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_9_crown_69.userData.sculptComponent = {"id": "tree-9-crown", "name": "tree 9 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [5.232999999999999, 2.2775999999999996, 5.737], "localEnd": [5.232999999999999, 2.2775999999999996, 5.737], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.1844, "height": 3.31128, "depth": 4.1844, "units": "world", "confidence": 0.7}, "transform": {"position": [5.232999999999999, 2.2775999999999996, 5.737], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-9-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-9-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_9_crown_69.add(mesh_tree_9_crown_69);
  meshes["tree-9-crown"] = mesh_tree_9_crown_69;
  colliders["tree-9-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-9-crown"] ??= [];
  destructionGroups["tree-9-crown"].push(node_tree_9_crown_69);

  const attachment_tree_10_trunk_70 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [8.049, 0.5559, 9.734], "localEnd": [8.049, 0.5559, 9.734], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_10_trunk_70 = makeAttachmentEndpoint(attachment_tree_10_trunk_70);
  const node_tree_10_trunk_70 = new THREE.Group();
  node_tree_10_trunk_70.name = "tree 10 trunk__pivot";
  node_tree_10_trunk_70.scale.set(1, 1, 1);
  if (endpoint_tree_10_trunk_70) {
    node_tree_10_trunk_70.position.copy(endpoint_tree_10_trunk_70.start);
    node_tree_10_trunk_70.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_10_trunk_70.position.set(8.049, 0.5559, 9.734);
    node_tree_10_trunk_70.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_10_trunk_70.userData.sculptComponent = {"id": "tree-10-trunk", "name": "tree 10 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 10 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [8.049, 0.5559, 9.734], "localEnd": [8.049, 0.5559, 9.734], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.1118, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [8.049, 0.5559, 9.734], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-10-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-10-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_10_trunk_70.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-10-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-10-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_10_trunk_70);
  nodes["tree-10-trunk"] = node_tree_10_trunk_70;
  const mesh_tree_10_trunk_70Geometry = endpoint_tree_10_trunk_70
    ? new THREE.CylinderGeometry(endpoint_tree_10_trunk_70.endRadius, endpoint_tree_10_trunk_70.baseRadius, endpoint_tree_10_trunk_70.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_10_trunk_70) {
    mesh_tree_10_trunk_70Geometry.scale(0.2, 1.1118, 0.2);
  }
  const mesh_tree_10_trunk_70 = new THREE.Mesh(
    mesh_tree_10_trunk_70Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_10_trunk_70.name = "tree 10 trunk";
  if (endpoint_tree_10_trunk_70) {
    mesh_tree_10_trunk_70.position.copy(endpoint_tree_10_trunk_70.midpoint);
    mesh_tree_10_trunk_70.quaternion.copy(endpoint_tree_10_trunk_70.quaternion);
  }
  mesh_tree_10_trunk_70.castShadow = options.castShadow ?? true;
  mesh_tree_10_trunk_70.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_10_trunk_70.userData.sculptComponent = {"id": "tree-10-trunk", "name": "tree 10 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 10 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [8.049, 0.5559, 9.734], "localEnd": [8.049, 0.5559, 9.734], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.1118, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [8.049, 0.5559, 9.734], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-10-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-10-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_10_trunk_70.add(mesh_tree_10_trunk_70);
  meshes["tree-10-trunk"] = mesh_tree_10_trunk_70;
  colliders["tree-10-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-10-trunk"] ??= [];
  destructionGroups["tree-10-trunk"].push(node_tree_10_trunk_70);

  const endpoint_tree_10_crown_71 = makeAttachmentEndpoint(null);
  const node_tree_10_crown_71 = new THREE.Group();
  node_tree_10_crown_71.name = "tree 10 crown__pivot";
  node_tree_10_crown_71.scale.set(1, 1, 1);
  if (endpoint_tree_10_crown_71) {
    node_tree_10_crown_71.position.copy(endpoint_tree_10_crown_71.start);
    node_tree_10_crown_71.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_10_crown_71.position.set(8.049, 2.4089, 9.734);
    node_tree_10_crown_71.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_10_crown_71.userData.sculptComponent = {"id": "tree-10-crown", "name": "tree 10 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [8.049, 2.4089, 9.734], "localEnd": [8.049, 2.4089, 9.734], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5108, "height": 3.50217, "depth": 1.5108, "units": "world", "confidence": 0.7}, "transform": {"position": [8.049, 2.4089, 9.734], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-10-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-10-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_10_crown_71.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-10-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-10-crown"};
  (nodes["cliff"] ?? root).add(node_tree_10_crown_71);
  nodes["tree-10-crown"] = node_tree_10_crown_71;
  const mesh_tree_10_crown_71Geometry = endpoint_tree_10_crown_71
    ? new THREE.CylinderGeometry(endpoint_tree_10_crown_71.endRadius, endpoint_tree_10_crown_71.baseRadius, endpoint_tree_10_crown_71.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_10_crown_71) {
    mesh_tree_10_crown_71Geometry.scale(1.5108, 3.50217, 1.5108);
  }
  const mesh_tree_10_crown_71 = new THREE.Mesh(
    mesh_tree_10_crown_71Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_10_crown_71.name = "tree 10 crown";
  if (endpoint_tree_10_crown_71) {
    mesh_tree_10_crown_71.position.copy(endpoint_tree_10_crown_71.midpoint);
    mesh_tree_10_crown_71.quaternion.copy(endpoint_tree_10_crown_71.quaternion);
  }
  mesh_tree_10_crown_71.castShadow = options.castShadow ?? true;
  mesh_tree_10_crown_71.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_10_crown_71.userData.sculptComponent = {"id": "tree-10-crown", "name": "tree 10 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [8.049, 2.4089, 9.734], "localEnd": [8.049, 2.4089, 9.734], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.5108, "height": 3.50217, "depth": 1.5108, "units": "world", "confidence": 0.7}, "transform": {"position": [8.049, 2.4089, 9.734], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-10-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-10-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_10_crown_71.add(mesh_tree_10_crown_71);
  meshes["tree-10-crown"] = mesh_tree_10_crown_71;
  colliders["tree-10-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-10-crown"] ??= [];
  destructionGroups["tree-10-crown"].push(node_tree_10_crown_71);

  const attachment_tree_11_trunk_72 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [9.642999999999999, 0.37575, 10.121], "localEnd": [9.642999999999999, 0.37575, 10.121], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_11_trunk_72 = makeAttachmentEndpoint(attachment_tree_11_trunk_72);
  const node_tree_11_trunk_72 = new THREE.Group();
  node_tree_11_trunk_72.name = "tree 11 trunk__pivot";
  node_tree_11_trunk_72.scale.set(1, 1, 1);
  if (endpoint_tree_11_trunk_72) {
    node_tree_11_trunk_72.position.copy(endpoint_tree_11_trunk_72.start);
    node_tree_11_trunk_72.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_11_trunk_72.position.set(9.642999999999999, 0.37575, 10.121);
    node_tree_11_trunk_72.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_11_trunk_72.userData.sculptComponent = {"id": "tree-11-trunk", "name": "tree 11 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 11 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [9.642999999999999, 0.37575, 10.121], "localEnd": [9.642999999999999, 0.37575, 10.121], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.7515, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [9.642999999999999, 0.37575, 10.121], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-11-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-11-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_11_trunk_72.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-11-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-11-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_11_trunk_72);
  nodes["tree-11-trunk"] = node_tree_11_trunk_72;
  const mesh_tree_11_trunk_72Geometry = endpoint_tree_11_trunk_72
    ? new THREE.CylinderGeometry(endpoint_tree_11_trunk_72.endRadius, endpoint_tree_11_trunk_72.baseRadius, endpoint_tree_11_trunk_72.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_11_trunk_72) {
    mesh_tree_11_trunk_72Geometry.scale(0.2, 0.7515, 0.2);
  }
  const mesh_tree_11_trunk_72 = new THREE.Mesh(
    mesh_tree_11_trunk_72Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_11_trunk_72.name = "tree 11 trunk";
  if (endpoint_tree_11_trunk_72) {
    mesh_tree_11_trunk_72.position.copy(endpoint_tree_11_trunk_72.midpoint);
    mesh_tree_11_trunk_72.quaternion.copy(endpoint_tree_11_trunk_72.quaternion);
  }
  mesh_tree_11_trunk_72.castShadow = options.castShadow ?? true;
  mesh_tree_11_trunk_72.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_11_trunk_72.userData.sculptComponent = {"id": "tree-11-trunk", "name": "tree 11 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 11 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [9.642999999999999, 0.37575, 10.121], "localEnd": [9.642999999999999, 0.37575, 10.121], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.7515, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [9.642999999999999, 0.37575, 10.121], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-11-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-11-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_11_trunk_72.add(mesh_tree_11_trunk_72);
  meshes["tree-11-trunk"] = mesh_tree_11_trunk_72;
  colliders["tree-11-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-11-trunk"] ??= [];
  destructionGroups["tree-11-trunk"].push(node_tree_11_trunk_72);

  const endpoint_tree_11_crown_73 = makeAttachmentEndpoint(null);
  const node_tree_11_crown_73 = new THREE.Group();
  node_tree_11_crown_73.name = "tree 11 crown__pivot";
  node_tree_11_crown_73.scale.set(1, 1, 1);
  if (endpoint_tree_11_crown_73) {
    node_tree_11_crown_73.position.copy(endpoint_tree_11_crown_73.start);
    node_tree_11_crown_73.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_11_crown_73.position.set(9.642999999999999, 1.62825, 10.121);
    node_tree_11_crown_73.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_11_crown_73.userData.sculptComponent = {"id": "tree-11-crown", "name": "tree 11 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [9.642999999999999, 1.62825, 10.121], "localEnd": [9.642999999999999, 1.62825, 10.121], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.182, "height": 2.367225, "depth": 1.182, "units": "world", "confidence": 0.7}, "transform": {"position": [9.642999999999999, 1.62825, 10.121], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-11-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-11-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_11_crown_73.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-11-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-11-crown"};
  (nodes["cliff"] ?? root).add(node_tree_11_crown_73);
  nodes["tree-11-crown"] = node_tree_11_crown_73;
  const mesh_tree_11_crown_73Geometry = endpoint_tree_11_crown_73
    ? new THREE.CylinderGeometry(endpoint_tree_11_crown_73.endRadius, endpoint_tree_11_crown_73.baseRadius, endpoint_tree_11_crown_73.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_11_crown_73) {
    mesh_tree_11_crown_73Geometry.scale(1.182, 2.367225, 1.182);
  }
  const mesh_tree_11_crown_73 = new THREE.Mesh(
    mesh_tree_11_crown_73Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_11_crown_73.name = "tree 11 crown";
  if (endpoint_tree_11_crown_73) {
    mesh_tree_11_crown_73.position.copy(endpoint_tree_11_crown_73.midpoint);
    mesh_tree_11_crown_73.quaternion.copy(endpoint_tree_11_crown_73.quaternion);
  }
  mesh_tree_11_crown_73.castShadow = options.castShadow ?? true;
  mesh_tree_11_crown_73.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_11_crown_73.userData.sculptComponent = {"id": "tree-11-crown", "name": "tree 11 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [9.642999999999999, 1.62825, 10.121], "localEnd": [9.642999999999999, 1.62825, 10.121], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.182, "height": 2.367225, "depth": 1.182, "units": "world", "confidence": 0.7}, "transform": {"position": [9.642999999999999, 1.62825, 10.121], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-11-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-11-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_11_crown_73.add(mesh_tree_11_crown_73);
  meshes["tree-11-crown"] = mesh_tree_11_crown_73;
  colliders["tree-11-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-11-crown"] ??= [];
  destructionGroups["tree-11-crown"].push(node_tree_11_crown_73);

  const attachment_tree_12_trunk_74 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.706, 0.2859, -3.813], "localEnd": [-12.706, 0.2859, -3.813], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_12_trunk_74 = makeAttachmentEndpoint(attachment_tree_12_trunk_74);
  const node_tree_12_trunk_74 = new THREE.Group();
  node_tree_12_trunk_74.name = "tree 12 trunk__pivot";
  node_tree_12_trunk_74.scale.set(1, 1, 1);
  if (endpoint_tree_12_trunk_74) {
    node_tree_12_trunk_74.position.copy(endpoint_tree_12_trunk_74.start);
    node_tree_12_trunk_74.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_12_trunk_74.position.set(-12.706, 0.2859, -3.813);
    node_tree_12_trunk_74.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_12_trunk_74.userData.sculptComponent = {"id": "tree-12-trunk", "name": "tree 12 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 12 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.706, 0.2859, -3.813], "localEnd": [-12.706, 0.2859, -3.813], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5718, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.706, 0.2859, -3.813], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-12-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-12-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_12_trunk_74.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-12-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-12-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_12_trunk_74);
  nodes["tree-12-trunk"] = node_tree_12_trunk_74;
  const mesh_tree_12_trunk_74Geometry = endpoint_tree_12_trunk_74
    ? new THREE.CylinderGeometry(endpoint_tree_12_trunk_74.endRadius, endpoint_tree_12_trunk_74.baseRadius, endpoint_tree_12_trunk_74.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_12_trunk_74) {
    mesh_tree_12_trunk_74Geometry.scale(0.2, 0.5718, 0.2);
  }
  const mesh_tree_12_trunk_74 = new THREE.Mesh(
    mesh_tree_12_trunk_74Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_12_trunk_74.name = "tree 12 trunk";
  if (endpoint_tree_12_trunk_74) {
    mesh_tree_12_trunk_74.position.copy(endpoint_tree_12_trunk_74.midpoint);
    mesh_tree_12_trunk_74.quaternion.copy(endpoint_tree_12_trunk_74.quaternion);
  }
  mesh_tree_12_trunk_74.castShadow = options.castShadow ?? true;
  mesh_tree_12_trunk_74.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_12_trunk_74.userData.sculptComponent = {"id": "tree-12-trunk", "name": "tree 12 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 12 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.706, 0.2859, -3.813], "localEnd": [-12.706, 0.2859, -3.813], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5718, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.706, 0.2859, -3.813], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-12-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-12-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_12_trunk_74.add(mesh_tree_12_trunk_74);
  meshes["tree-12-trunk"] = mesh_tree_12_trunk_74;
  colliders["tree-12-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-12-trunk"] ??= [];
  destructionGroups["tree-12-trunk"].push(node_tree_12_trunk_74);

  const endpoint_tree_12_crown_75 = makeAttachmentEndpoint(null);
  const node_tree_12_crown_75 = new THREE.Group();
  node_tree_12_crown_75.name = "tree 12 crown__pivot";
  node_tree_12_crown_75.scale.set(1, 1, 1);
  if (endpoint_tree_12_crown_75) {
    node_tree_12_crown_75.position.copy(endpoint_tree_12_crown_75.start);
    node_tree_12_crown_75.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_12_crown_75.position.set(-12.706, 1.2389000000000001, -3.813);
    node_tree_12_crown_75.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_12_crown_75.userData.sculptComponent = {"id": "tree-12-crown", "name": "tree 12 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.706, 1.2389000000000001, -3.813], "localEnd": [-12.706, 1.2389000000000001, -3.813], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.888, "height": 1.8011700000000002, "depth": 0.888, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.706, 1.2389000000000001, -3.813], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-12-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-12-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_12_crown_75.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-12-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-12-crown"};
  (nodes["cliff"] ?? root).add(node_tree_12_crown_75);
  nodes["tree-12-crown"] = node_tree_12_crown_75;
  const mesh_tree_12_crown_75Geometry = endpoint_tree_12_crown_75
    ? new THREE.CylinderGeometry(endpoint_tree_12_crown_75.endRadius, endpoint_tree_12_crown_75.baseRadius, endpoint_tree_12_crown_75.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_12_crown_75) {
    mesh_tree_12_crown_75Geometry.scale(0.888, 1.8011700000000002, 0.888);
  }
  const mesh_tree_12_crown_75 = new THREE.Mesh(
    mesh_tree_12_crown_75Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_12_crown_75.name = "tree 12 crown";
  if (endpoint_tree_12_crown_75) {
    mesh_tree_12_crown_75.position.copy(endpoint_tree_12_crown_75.midpoint);
    mesh_tree_12_crown_75.quaternion.copy(endpoint_tree_12_crown_75.quaternion);
  }
  mesh_tree_12_crown_75.castShadow = options.castShadow ?? true;
  mesh_tree_12_crown_75.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_12_crown_75.userData.sculptComponent = {"id": "tree-12-crown", "name": "tree 12 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.706, 1.2389000000000001, -3.813], "localEnd": [-12.706, 1.2389000000000001, -3.813], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.888, "height": 1.8011700000000002, "depth": 0.888, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.706, 1.2389000000000001, -3.813], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-12-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-12-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_12_crown_75.add(mesh_tree_12_crown_75);
  meshes["tree-12-crown"] = mesh_tree_12_crown_75;
  colliders["tree-12-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-12-crown"] ??= [];
  destructionGroups["tree-12-crown"].push(node_tree_12_crown_75);

  const attachment_tree_13_trunk_76 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.0380000000000003, 0.6192, 11.705], "localEnd": [-3.0380000000000003, 0.6192, 11.705], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_13_trunk_76 = makeAttachmentEndpoint(attachment_tree_13_trunk_76);
  const node_tree_13_trunk_76 = new THREE.Group();
  node_tree_13_trunk_76.name = "tree 13 trunk__pivot";
  node_tree_13_trunk_76.scale.set(1, 1, 1);
  if (endpoint_tree_13_trunk_76) {
    node_tree_13_trunk_76.position.copy(endpoint_tree_13_trunk_76.start);
    node_tree_13_trunk_76.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_13_trunk_76.position.set(-3.0380000000000003, 0.6192, 11.705);
    node_tree_13_trunk_76.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_13_trunk_76.userData.sculptComponent = {"id": "tree-13-trunk", "name": "tree 13 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 13 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.0380000000000003, 0.6192, 11.705], "localEnd": [-3.0380000000000003, 0.6192, 11.705], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.2384, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.0380000000000003, 0.6192, 11.705], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-13-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-13-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_13_trunk_76.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-13-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-13-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_13_trunk_76);
  nodes["tree-13-trunk"] = node_tree_13_trunk_76;
  const mesh_tree_13_trunk_76Geometry = endpoint_tree_13_trunk_76
    ? new THREE.CylinderGeometry(endpoint_tree_13_trunk_76.endRadius, endpoint_tree_13_trunk_76.baseRadius, endpoint_tree_13_trunk_76.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_13_trunk_76) {
    mesh_tree_13_trunk_76Geometry.scale(0.2, 1.2384, 0.2);
  }
  const mesh_tree_13_trunk_76 = new THREE.Mesh(
    mesh_tree_13_trunk_76Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_13_trunk_76.name = "tree 13 trunk";
  if (endpoint_tree_13_trunk_76) {
    mesh_tree_13_trunk_76.position.copy(endpoint_tree_13_trunk_76.midpoint);
    mesh_tree_13_trunk_76.quaternion.copy(endpoint_tree_13_trunk_76.quaternion);
  }
  mesh_tree_13_trunk_76.castShadow = options.castShadow ?? true;
  mesh_tree_13_trunk_76.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_13_trunk_76.userData.sculptComponent = {"id": "tree-13-trunk", "name": "tree 13 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 13 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.0380000000000003, 0.6192, 11.705], "localEnd": [-3.0380000000000003, 0.6192, 11.705], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 1.2384, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.0380000000000003, 0.6192, 11.705], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-13-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-13-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_13_trunk_76.add(mesh_tree_13_trunk_76);
  meshes["tree-13-trunk"] = mesh_tree_13_trunk_76;
  colliders["tree-13-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-13-trunk"] ??= [];
  destructionGroups["tree-13-trunk"].push(node_tree_13_trunk_76);

  const endpoint_tree_13_crown_77 = makeAttachmentEndpoint(null);
  const node_tree_13_crown_77 = new THREE.Group();
  node_tree_13_crown_77.name = "tree 13 crown__pivot";
  node_tree_13_crown_77.scale.set(1, 1, 1);
  if (endpoint_tree_13_crown_77) {
    node_tree_13_crown_77.position.copy(endpoint_tree_13_crown_77.start);
    node_tree_13_crown_77.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_13_crown_77.position.set(-3.0380000000000003, 2.6832000000000003, 11.705);
    node_tree_13_crown_77.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_13_crown_77.userData.sculptComponent = {"id": "tree-13-crown", "name": "tree 13 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.0380000000000003, 2.6832000000000003, 11.705], "localEnd": [-3.0380000000000003, 2.6832000000000003, 11.705], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.32, "height": 3.9009600000000004, "depth": 4.32, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.0380000000000003, 2.6832000000000003, 11.705], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-13-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-13-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_13_crown_77.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-13-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-13-crown"};
  (nodes["cliff"] ?? root).add(node_tree_13_crown_77);
  nodes["tree-13-crown"] = node_tree_13_crown_77;
  const mesh_tree_13_crown_77Geometry = endpoint_tree_13_crown_77
    ? new THREE.CylinderGeometry(endpoint_tree_13_crown_77.endRadius, endpoint_tree_13_crown_77.baseRadius, endpoint_tree_13_crown_77.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_13_crown_77) {
    mesh_tree_13_crown_77Geometry.scale(4.32, 3.9009600000000004, 4.32);
  }
  const mesh_tree_13_crown_77 = new THREE.Mesh(
    mesh_tree_13_crown_77Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_13_crown_77.name = "tree 13 crown";
  if (endpoint_tree_13_crown_77) {
    mesh_tree_13_crown_77.position.copy(endpoint_tree_13_crown_77.midpoint);
    mesh_tree_13_crown_77.quaternion.copy(endpoint_tree_13_crown_77.quaternion);
  }
  mesh_tree_13_crown_77.castShadow = options.castShadow ?? true;
  mesh_tree_13_crown_77.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_13_crown_77.userData.sculptComponent = {"id": "tree-13-crown", "name": "tree 13 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-3.0380000000000003, 2.6832000000000003, 11.705], "localEnd": [-3.0380000000000003, 2.6832000000000003, 11.705], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.32, "height": 3.9009600000000004, "depth": 4.32, "units": "world", "confidence": 0.7}, "transform": {"position": [-3.0380000000000003, 2.6832000000000003, 11.705], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-13-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-13-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_13_crown_77.add(mesh_tree_13_crown_77);
  meshes["tree-13-crown"] = mesh_tree_13_crown_77;
  colliders["tree-13-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-13-crown"] ??= [];
  destructionGroups["tree-13-crown"].push(node_tree_13_crown_77);

  const attachment_tree_14_trunk_78 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "localEnd": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_14_trunk_78 = makeAttachmentEndpoint(attachment_tree_14_trunk_78);
  const node_tree_14_trunk_78 = new THREE.Group();
  node_tree_14_trunk_78.name = "tree 14 trunk__pivot";
  node_tree_14_trunk_78.scale.set(1, 1, 1);
  if (endpoint_tree_14_trunk_78) {
    node_tree_14_trunk_78.position.copy(endpoint_tree_14_trunk_78.start);
    node_tree_14_trunk_78.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_14_trunk_78.position.set(-11.817985249704861, -2.7203657021514105, -6.068331232798188);
    node_tree_14_trunk_78.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_14_trunk_78.userData.sculptComponent = {"id": "tree-14-trunk", "name": "tree 14 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 14 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "localEnd": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5592685956971793, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-14-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-14-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_14_trunk_78.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-14-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-14-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_14_trunk_78);
  nodes["tree-14-trunk"] = node_tree_14_trunk_78;
  const mesh_tree_14_trunk_78Geometry = endpoint_tree_14_trunk_78
    ? new THREE.CylinderGeometry(endpoint_tree_14_trunk_78.endRadius, endpoint_tree_14_trunk_78.baseRadius, endpoint_tree_14_trunk_78.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_14_trunk_78) {
    mesh_tree_14_trunk_78Geometry.scale(0.2, 0.5592685956971793, 0.2);
  }
  const mesh_tree_14_trunk_78 = new THREE.Mesh(
    mesh_tree_14_trunk_78Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_14_trunk_78.name = "tree 14 trunk";
  if (endpoint_tree_14_trunk_78) {
    mesh_tree_14_trunk_78.position.copy(endpoint_tree_14_trunk_78.midpoint);
    mesh_tree_14_trunk_78.quaternion.copy(endpoint_tree_14_trunk_78.quaternion);
  }
  mesh_tree_14_trunk_78.castShadow = options.castShadow ?? true;
  mesh_tree_14_trunk_78.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_14_trunk_78.userData.sculptComponent = {"id": "tree-14-trunk", "name": "tree 14 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 14 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "localEnd": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5592685956971793, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.817985249704861, -2.7203657021514105, -6.068331232798188], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-14-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-14-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_14_trunk_78.add(mesh_tree_14_trunk_78);
  meshes["tree-14-trunk"] = mesh_tree_14_trunk_78;
  colliders["tree-14-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-14-trunk"] ??= [];
  destructionGroups["tree-14-trunk"].push(node_tree_14_trunk_78);

  const endpoint_tree_14_crown_79 = makeAttachmentEndpoint(null);
  const node_tree_14_crown_79 = new THREE.Group();
  node_tree_14_crown_79.name = "tree 14 crown__pivot";
  node_tree_14_crown_79.scale.set(1, 1, 1);
  if (endpoint_tree_14_crown_79) {
    node_tree_14_crown_79.position.copy(endpoint_tree_14_crown_79.start);
    node_tree_14_crown_79.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_14_crown_79.position.set(-11.817985249704861, -1.7882513759894445, -6.068331232798188);
    node_tree_14_crown_79.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_14_crown_79.userData.sculptComponent = {"id": "tree-14-crown", "name": "tree 14 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.817985249704861, -1.7882513759894445, -6.068331232798188], "localEnd": [-11.817985249704861, -1.7882513759894445, -6.068331232798188], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.536663034247226, "height": 1.7616960764461154, "depth": 2.536663034247226, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.817985249704861, -1.7882513759894445, -6.068331232798188], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-14-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-14-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "foliage-cliff"}, "materialRegions": [{"regionId": "crown", "materialId": "foliage-cliff", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/16-crown.png", "bbox": {"x": 1755, "y": 1112, "width": 50, "height": 45}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0006}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_14_crown_79.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-14-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-14-crown"};
  (nodes["cliff"] ?? root).add(node_tree_14_crown_79);
  nodes["tree-14-crown"] = node_tree_14_crown_79;
  const mesh_tree_14_crown_79Geometry = endpoint_tree_14_crown_79
    ? new THREE.CylinderGeometry(endpoint_tree_14_crown_79.endRadius, endpoint_tree_14_crown_79.baseRadius, endpoint_tree_14_crown_79.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_14_crown_79) {
    mesh_tree_14_crown_79Geometry.scale(2.536663034247226, 1.7616960764461154, 2.536663034247226);
  }
  const mesh_tree_14_crown_79 = new THREE.Mesh(
    mesh_tree_14_crown_79Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_14_crown_79.name = "tree 14 crown";
  if (endpoint_tree_14_crown_79) {
    mesh_tree_14_crown_79.position.copy(endpoint_tree_14_crown_79.midpoint);
    mesh_tree_14_crown_79.quaternion.copy(endpoint_tree_14_crown_79.quaternion);
  }
  mesh_tree_14_crown_79.castShadow = options.castShadow ?? true;
  mesh_tree_14_crown_79.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_14_crown_79.userData.sculptComponent = {"id": "tree-14-crown", "name": "tree 14 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-11.817985249704861, -1.7882513759894445, -6.068331232798188], "localEnd": [-11.817985249704861, -1.7882513759894445, -6.068331232798188], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 2.536663034247226, "height": 1.7616960764461154, "depth": 2.536663034247226, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.817985249704861, -1.7882513759894445, -6.068331232798188], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-14-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-14-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "foliage-cliff"}, "materialRegions": [{"regionId": "crown", "materialId": "foliage-cliff", "profileId": "fabric.velvet", "crop": {"path": "sky-island-img2/material-evidence/16-crown.png", "bbox": {"x": 1755, "y": 1112, "width": 50, "height": 45}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0006}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_14_crown_79.add(mesh_tree_14_crown_79);
  meshes["tree-14-crown"] = mesh_tree_14_crown_79;
  colliders["tree-14-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-14-crown"] ??= [];
  destructionGroups["tree-14-crown"].push(node_tree_14_crown_79);

  const attachment_tree_15_trunk_80 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "localEnd": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_15_trunk_80 = makeAttachmentEndpoint(attachment_tree_15_trunk_80);
  const node_tree_15_trunk_80 = new THREE.Group();
  node_tree_15_trunk_80.name = "tree 15 trunk__pivot";
  node_tree_15_trunk_80.scale.set(1, 1, 1);
  if (endpoint_tree_15_trunk_80) {
    node_tree_15_trunk_80.position.copy(endpoint_tree_15_trunk_80.start);
    node_tree_15_trunk_80.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_15_trunk_80.position.set(2.66449652858374, -2.6842838572677215, 11.749365383988218);
    node_tree_15_trunk_80.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_15_trunk_80.userData.sculptComponent = {"id": "tree-15-trunk", "name": "tree 15 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 15 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "localEnd": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6314322854645574, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-15-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-15-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_15_trunk_80.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-15-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-15-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_15_trunk_80);
  nodes["tree-15-trunk"] = node_tree_15_trunk_80;
  const mesh_tree_15_trunk_80Geometry = endpoint_tree_15_trunk_80
    ? new THREE.CylinderGeometry(endpoint_tree_15_trunk_80.endRadius, endpoint_tree_15_trunk_80.baseRadius, endpoint_tree_15_trunk_80.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_15_trunk_80) {
    mesh_tree_15_trunk_80Geometry.scale(0.2, 0.6314322854645574, 0.2);
  }
  const mesh_tree_15_trunk_80 = new THREE.Mesh(
    mesh_tree_15_trunk_80Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_15_trunk_80.name = "tree 15 trunk";
  if (endpoint_tree_15_trunk_80) {
    mesh_tree_15_trunk_80.position.copy(endpoint_tree_15_trunk_80.midpoint);
    mesh_tree_15_trunk_80.quaternion.copy(endpoint_tree_15_trunk_80.quaternion);
  }
  mesh_tree_15_trunk_80.castShadow = options.castShadow ?? true;
  mesh_tree_15_trunk_80.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_15_trunk_80.userData.sculptComponent = {"id": "tree-15-trunk", "name": "tree 15 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 15 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "localEnd": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.6314322854645574, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [2.66449652858374, -2.6842838572677215, 11.749365383988218], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-15-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-15-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_15_trunk_80.add(mesh_tree_15_trunk_80);
  meshes["tree-15-trunk"] = mesh_tree_15_trunk_80;
  colliders["tree-15-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-15-trunk"] ??= [];
  destructionGroups["tree-15-trunk"].push(node_tree_15_trunk_80);

  const endpoint_tree_15_crown_81 = makeAttachmentEndpoint(null);
  const node_tree_15_crown_81 = new THREE.Group();
  node_tree_15_crown_81.name = "tree 15 crown__pivot";
  node_tree_15_crown_81.scale.set(1, 1, 1);
  if (endpoint_tree_15_crown_81) {
    node_tree_15_crown_81.position.copy(endpoint_tree_15_crown_81.start);
    node_tree_15_crown_81.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_15_crown_81.position.set(2.66449652858374, -1.6318967148267922, 11.749365383988218);
    node_tree_15_crown_81.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_15_crown_81.userData.sculptComponent = {"id": "tree-15-crown", "name": "tree 15 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [2.66449652858374, -1.6318967148267922, 11.749365383988218], "localEnd": [2.66449652858374, -1.6318967148267922, 11.749365383988218], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9243650604634126, "height": 1.9890116992133557, "depth": 1.9243650604634126, "units": "world", "confidence": 0.7}, "transform": {"position": [2.66449652858374, -1.6318967148267922, 11.749365383988218], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-15-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-15-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_15_crown_81.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-15-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-15-crown"};
  (nodes["cliff"] ?? root).add(node_tree_15_crown_81);
  nodes["tree-15-crown"] = node_tree_15_crown_81;
  const mesh_tree_15_crown_81Geometry = endpoint_tree_15_crown_81
    ? new THREE.CylinderGeometry(endpoint_tree_15_crown_81.endRadius, endpoint_tree_15_crown_81.baseRadius, endpoint_tree_15_crown_81.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_15_crown_81) {
    mesh_tree_15_crown_81Geometry.scale(1.9243650604634126, 1.9890116992133557, 1.9243650604634126);
  }
  const mesh_tree_15_crown_81 = new THREE.Mesh(
    mesh_tree_15_crown_81Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_15_crown_81.name = "tree 15 crown";
  if (endpoint_tree_15_crown_81) {
    mesh_tree_15_crown_81.position.copy(endpoint_tree_15_crown_81.midpoint);
    mesh_tree_15_crown_81.quaternion.copy(endpoint_tree_15_crown_81.quaternion);
  }
  mesh_tree_15_crown_81.castShadow = options.castShadow ?? true;
  mesh_tree_15_crown_81.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_15_crown_81.userData.sculptComponent = {"id": "tree-15-crown", "name": "tree 15 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [2.66449652858374, -1.6318967148267922, 11.749365383988218], "localEnd": [2.66449652858374, -1.6318967148267922, 11.749365383988218], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.9243650604634126, "height": 1.9890116992133557, "depth": 1.9243650604634126, "units": "world", "confidence": 0.7}, "transform": {"position": [2.66449652858374, -1.6318967148267922, 11.749365383988218], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-15-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-15-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_15_crown_81.add(mesh_tree_15_crown_81);
  meshes["tree-15-crown"] = mesh_tree_15_crown_81;
  colliders["tree-15-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-15-crown"] ??= [];
  destructionGroups["tree-15-crown"].push(node_tree_15_crown_81);

  const attachment_tree_16_trunk_82 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.889000000000001, 0.24375, 7.838000000000001], "localEnd": [-12.889000000000001, 0.24375, 7.838000000000001], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_16_trunk_82 = makeAttachmentEndpoint(attachment_tree_16_trunk_82);
  const node_tree_16_trunk_82 = new THREE.Group();
  node_tree_16_trunk_82.name = "tree 16 trunk__pivot";
  node_tree_16_trunk_82.scale.set(1, 1, 1);
  if (endpoint_tree_16_trunk_82) {
    node_tree_16_trunk_82.position.copy(endpoint_tree_16_trunk_82.start);
    node_tree_16_trunk_82.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_16_trunk_82.position.set(-12.889000000000001, 0.24375, 7.838000000000001);
    node_tree_16_trunk_82.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_16_trunk_82.userData.sculptComponent = {"id": "tree-16-trunk", "name": "tree 16 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 16 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.889000000000001, 0.24375, 7.838000000000001], "localEnd": [-12.889000000000001, 0.24375, 7.838000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.4875, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.889000000000001, 0.24375, 7.838000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-16-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-16-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_16_trunk_82.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-16-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-16-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_16_trunk_82);
  nodes["tree-16-trunk"] = node_tree_16_trunk_82;
  const mesh_tree_16_trunk_82Geometry = endpoint_tree_16_trunk_82
    ? new THREE.CylinderGeometry(endpoint_tree_16_trunk_82.endRadius, endpoint_tree_16_trunk_82.baseRadius, endpoint_tree_16_trunk_82.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_16_trunk_82) {
    mesh_tree_16_trunk_82Geometry.scale(0.2, 0.4875, 0.2);
  }
  const mesh_tree_16_trunk_82 = new THREE.Mesh(
    mesh_tree_16_trunk_82Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_16_trunk_82.name = "tree 16 trunk";
  if (endpoint_tree_16_trunk_82) {
    mesh_tree_16_trunk_82.position.copy(endpoint_tree_16_trunk_82.midpoint);
    mesh_tree_16_trunk_82.quaternion.copy(endpoint_tree_16_trunk_82.quaternion);
  }
  mesh_tree_16_trunk_82.castShadow = options.castShadow ?? true;
  mesh_tree_16_trunk_82.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_16_trunk_82.userData.sculptComponent = {"id": "tree-16-trunk", "name": "tree 16 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 16 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.889000000000001, 0.24375, 7.838000000000001], "localEnd": [-12.889000000000001, 0.24375, 7.838000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.4875, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.889000000000001, 0.24375, 7.838000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-16-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-16-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_16_trunk_82.add(mesh_tree_16_trunk_82);
  meshes["tree-16-trunk"] = mesh_tree_16_trunk_82;
  colliders["tree-16-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-16-trunk"] ??= [];
  destructionGroups["tree-16-trunk"].push(node_tree_16_trunk_82);

  const endpoint_tree_16_crown_83 = makeAttachmentEndpoint(null);
  const node_tree_16_crown_83 = new THREE.Group();
  node_tree_16_crown_83.name = "tree 16 crown__pivot";
  node_tree_16_crown_83.scale.set(1, 1, 1);
  if (endpoint_tree_16_crown_83) {
    node_tree_16_crown_83.position.copy(endpoint_tree_16_crown_83.start);
    node_tree_16_crown_83.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_16_crown_83.position.set(-12.889000000000001, 1.05625, 7.838000000000001);
    node_tree_16_crown_83.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_16_crown_83.userData.sculptComponent = {"id": "tree-16-crown", "name": "tree 16 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.889000000000001, 1.05625, 7.838000000000001], "localEnd": [-12.889000000000001, 1.05625, 7.838000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.4256, "height": 1.535625, "depth": 1.4256, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.889000000000001, 1.05625, 7.838000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-16-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-16-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_16_crown_83.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-16-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-16-crown"};
  (nodes["cliff"] ?? root).add(node_tree_16_crown_83);
  nodes["tree-16-crown"] = node_tree_16_crown_83;
  const mesh_tree_16_crown_83Geometry = endpoint_tree_16_crown_83
    ? new THREE.CylinderGeometry(endpoint_tree_16_crown_83.endRadius, endpoint_tree_16_crown_83.baseRadius, endpoint_tree_16_crown_83.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_16_crown_83) {
    mesh_tree_16_crown_83Geometry.scale(1.4256, 1.535625, 1.4256);
  }
  const mesh_tree_16_crown_83 = new THREE.Mesh(
    mesh_tree_16_crown_83Geometry,
    materialMap["foliage"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_16_crown_83.name = "tree 16 crown";
  if (endpoint_tree_16_crown_83) {
    mesh_tree_16_crown_83.position.copy(endpoint_tree_16_crown_83.midpoint);
    mesh_tree_16_crown_83.quaternion.copy(endpoint_tree_16_crown_83.quaternion);
  }
  mesh_tree_16_crown_83.castShadow = options.castShadow ?? true;
  mesh_tree_16_crown_83.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_16_crown_83.userData.sculptComponent = {"id": "tree-16-crown", "name": "tree 16 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.889000000000001, 1.05625, 7.838000000000001], "localEnd": [-12.889000000000001, 1.05625, 7.838000000000001], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.4256, "height": 1.535625, "depth": 1.4256, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.889000000000001, 1.05625, 7.838000000000001], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-16-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-16-crown"}, "material": "foliage", "materialLayers": ["foliage"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(156, 180, 60, 1.0)", "secondaryAlbedo": "rgba(142, 154, 42, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:foliage-tone", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_16_crown_83.add(mesh_tree_16_crown_83);
  meshes["tree-16-crown"] = mesh_tree_16_crown_83;
  colliders["tree-16-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-16-crown"] ??= [];
  destructionGroups["tree-16-crown"].push(node_tree_16_crown_83);

  const attachment_tree_17_trunk_84 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "localEnd": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_17_trunk_84 = makeAttachmentEndpoint(attachment_tree_17_trunk_84);
  const node_tree_17_trunk_84 = new THREE.Group();
  node_tree_17_trunk_84.name = "tree 17 trunk__pivot";
  node_tree_17_trunk_84.scale.set(1, 1, 1);
  if (endpoint_tree_17_trunk_84) {
    node_tree_17_trunk_84.position.copy(endpoint_tree_17_trunk_84.start);
    node_tree_17_trunk_84.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_17_trunk_84.position.set(-10.662599238053867, -2.831618057209451, 3.708539898281286);
    node_tree_17_trunk_84.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_17_trunk_84.userData.sculptComponent = {"id": "tree-17-trunk", "name": "tree 17 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 17 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "localEnd": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.33676388558109727, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-17-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-17-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_17_trunk_84.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-17-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-17-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_17_trunk_84);
  nodes["tree-17-trunk"] = node_tree_17_trunk_84;
  const mesh_tree_17_trunk_84Geometry = endpoint_tree_17_trunk_84
    ? new THREE.CylinderGeometry(endpoint_tree_17_trunk_84.endRadius, endpoint_tree_17_trunk_84.baseRadius, endpoint_tree_17_trunk_84.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_17_trunk_84) {
    mesh_tree_17_trunk_84Geometry.scale(0.2, 0.33676388558109727, 0.2);
  }
  const mesh_tree_17_trunk_84 = new THREE.Mesh(
    mesh_tree_17_trunk_84Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_17_trunk_84.name = "tree 17 trunk";
  if (endpoint_tree_17_trunk_84) {
    mesh_tree_17_trunk_84.position.copy(endpoint_tree_17_trunk_84.midpoint);
    mesh_tree_17_trunk_84.quaternion.copy(endpoint_tree_17_trunk_84.quaternion);
  }
  mesh_tree_17_trunk_84.castShadow = options.castShadow ?? true;
  mesh_tree_17_trunk_84.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_17_trunk_84.userData.sculptComponent = {"id": "tree-17-trunk", "name": "tree 17 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 17 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "localEnd": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.33676388558109727, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.662599238053867, -2.831618057209451, 3.708539898281286], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-17-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-17-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_17_trunk_84.add(mesh_tree_17_trunk_84);
  meshes["tree-17-trunk"] = mesh_tree_17_trunk_84;
  colliders["tree-17-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-17-trunk"] ??= [];
  destructionGroups["tree-17-trunk"].push(node_tree_17_trunk_84);

  const endpoint_tree_17_crown_85 = makeAttachmentEndpoint(null);
  const node_tree_17_crown_85 = new THREE.Group();
  node_tree_17_crown_85.name = "tree 17 crown__pivot";
  node_tree_17_crown_85.scale.set(1, 1, 1);
  if (endpoint_tree_17_crown_85) {
    node_tree_17_crown_85.position.copy(endpoint_tree_17_crown_85.start);
    node_tree_17_crown_85.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_17_crown_85.position.set(-10.662599238053867, -2.2703449145742893, 3.708539898281286);
    node_tree_17_crown_85.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_17_crown_85.userData.sculptComponent = {"id": "tree-17-crown", "name": "tree 17 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.662599238053867, -2.2703449145742893, 3.708539898281286], "localEnd": [-10.662599238053867, -2.2703449145742893, 3.708539898281286], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.421406010569566, "height": 1.0608062395804565, "depth": 1.421406010569566, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.662599238053867, -2.2703449145742893, 3.708539898281286], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-17-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-17-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_17_crown_85.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-17-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-17-crown"};
  (nodes["cliff"] ?? root).add(node_tree_17_crown_85);
  nodes["tree-17-crown"] = node_tree_17_crown_85;
  const mesh_tree_17_crown_85Geometry = endpoint_tree_17_crown_85
    ? new THREE.CylinderGeometry(endpoint_tree_17_crown_85.endRadius, endpoint_tree_17_crown_85.baseRadius, endpoint_tree_17_crown_85.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_17_crown_85) {
    mesh_tree_17_crown_85Geometry.scale(1.421406010569566, 1.0608062395804565, 1.421406010569566);
  }
  const mesh_tree_17_crown_85 = new THREE.Mesh(
    mesh_tree_17_crown_85Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_17_crown_85.name = "tree 17 crown";
  if (endpoint_tree_17_crown_85) {
    mesh_tree_17_crown_85.position.copy(endpoint_tree_17_crown_85.midpoint);
    mesh_tree_17_crown_85.quaternion.copy(endpoint_tree_17_crown_85.quaternion);
  }
  mesh_tree_17_crown_85.castShadow = options.castShadow ?? true;
  mesh_tree_17_crown_85.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_17_crown_85.userData.sculptComponent = {"id": "tree-17-crown", "name": "tree 17 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.662599238053867, -2.2703449145742893, 3.708539898281286], "localEnd": [-10.662599238053867, -2.2703449145742893, 3.708539898281286], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.421406010569566, "height": 1.0608062395804565, "depth": 1.421406010569566, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.662599238053867, -2.2703449145742893, 3.708539898281286], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-17-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-17-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_17_crown_85.add(mesh_tree_17_crown_85);
  meshes["tree-17-crown"] = mesh_tree_17_crown_85;
  colliders["tree-17-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-17-crown"] ??= [];
  destructionGroups["tree-17-crown"].push(node_tree_17_crown_85);

  const attachment_tree_18_trunk_86 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "localEnd": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_18_trunk_86 = makeAttachmentEndpoint(attachment_tree_18_trunk_86);
  const node_tree_18_trunk_86 = new THREE.Group();
  node_tree_18_trunk_86.name = "tree 18 trunk__pivot";
  node_tree_18_trunk_86.scale.set(1, 1, 1);
  if (endpoint_tree_18_trunk_86) {
    node_tree_18_trunk_86.position.copy(endpoint_tree_18_trunk_86.start);
    node_tree_18_trunk_86.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_18_trunk_86.position.set(-10.245554506463437, -2.714352061337462, 6.83727376618586);
    node_tree_18_trunk_86.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_18_trunk_86.userData.sculptComponent = {"id": "tree-18-trunk", "name": "tree 18 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 18 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "localEnd": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5712958773250757, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-18-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-18-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_18_trunk_86.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-18-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-18-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_18_trunk_86);
  nodes["tree-18-trunk"] = node_tree_18_trunk_86;
  const mesh_tree_18_trunk_86Geometry = endpoint_tree_18_trunk_86
    ? new THREE.CylinderGeometry(endpoint_tree_18_trunk_86.endRadius, endpoint_tree_18_trunk_86.baseRadius, endpoint_tree_18_trunk_86.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_18_trunk_86) {
    mesh_tree_18_trunk_86Geometry.scale(0.2, 0.5712958773250757, 0.2);
  }
  const mesh_tree_18_trunk_86 = new THREE.Mesh(
    mesh_tree_18_trunk_86Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_18_trunk_86.name = "tree 18 trunk";
  if (endpoint_tree_18_trunk_86) {
    mesh_tree_18_trunk_86.position.copy(endpoint_tree_18_trunk_86.midpoint);
    mesh_tree_18_trunk_86.quaternion.copy(endpoint_tree_18_trunk_86.quaternion);
  }
  mesh_tree_18_trunk_86.castShadow = options.castShadow ?? true;
  mesh_tree_18_trunk_86.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_18_trunk_86.userData.sculptComponent = {"id": "tree-18-trunk", "name": "tree 18 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 18 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "localEnd": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5712958773250757, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.245554506463437, -2.714352061337462, 6.83727376618586], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-18-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-18-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_18_trunk_86.add(mesh_tree_18_trunk_86);
  meshes["tree-18-trunk"] = mesh_tree_18_trunk_86;
  colliders["tree-18-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-18-trunk"] ??= [];
  destructionGroups["tree-18-trunk"].push(node_tree_18_trunk_86);

  const endpoint_tree_18_crown_87 = makeAttachmentEndpoint(null);
  const node_tree_18_crown_87 = new THREE.Group();
  node_tree_18_crown_87.name = "tree 18 crown__pivot";
  node_tree_18_crown_87.scale.set(1, 1, 1);
  if (endpoint_tree_18_crown_87) {
    node_tree_18_crown_87.position.copy(endpoint_tree_18_crown_87.start);
    node_tree_18_crown_87.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_18_crown_87.position.set(-10.245554506463437, -1.7621922657956692, 6.83727376618586);
    node_tree_18_crown_87.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_18_crown_87.userData.sculptComponent = {"id": "tree-18-crown", "name": "tree 18 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.245554506463437, -1.7621922657956692, 6.83727376618586], "localEnd": [-10.245554506463437, -1.7621922657956692, 6.83727376618586], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.137124808455653, "height": 1.7995820135739886, "depth": 1.137124808455653, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.245554506463437, -1.7621922657956692, 6.83727376618586], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-18-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-18-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_18_crown_87.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-18-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-18-crown"};
  (nodes["cliff"] ?? root).add(node_tree_18_crown_87);
  nodes["tree-18-crown"] = node_tree_18_crown_87;
  const mesh_tree_18_crown_87Geometry = endpoint_tree_18_crown_87
    ? new THREE.CylinderGeometry(endpoint_tree_18_crown_87.endRadius, endpoint_tree_18_crown_87.baseRadius, endpoint_tree_18_crown_87.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_18_crown_87) {
    mesh_tree_18_crown_87Geometry.scale(1.137124808455653, 1.7995820135739886, 1.137124808455653);
  }
  const mesh_tree_18_crown_87 = new THREE.Mesh(
    mesh_tree_18_crown_87Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_18_crown_87.name = "tree 18 crown";
  if (endpoint_tree_18_crown_87) {
    mesh_tree_18_crown_87.position.copy(endpoint_tree_18_crown_87.midpoint);
    mesh_tree_18_crown_87.quaternion.copy(endpoint_tree_18_crown_87.quaternion);
  }
  mesh_tree_18_crown_87.castShadow = options.castShadow ?? true;
  mesh_tree_18_crown_87.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_18_crown_87.userData.sculptComponent = {"id": "tree-18-crown", "name": "tree 18 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-10.245554506463437, -1.7621922657956692, 6.83727376618586], "localEnd": [-10.245554506463437, -1.7621922657956692, 6.83727376618586], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.137124808455653, "height": 1.7995820135739886, "depth": 1.137124808455653, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.245554506463437, -1.7621922657956692, 6.83727376618586], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-18-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-18-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_18_crown_87.add(mesh_tree_18_crown_87);
  meshes["tree-18-crown"] = mesh_tree_18_crown_87;
  colliders["tree-18-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-18-crown"] ??= [];
  destructionGroups["tree-18-crown"].push(node_tree_18_crown_87);

  const attachment_tree_19_trunk_88 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "localEnd": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_19_trunk_88 = makeAttachmentEndpoint(attachment_tree_19_trunk_88);
  const node_tree_19_trunk_88 = new THREE.Group();
  node_tree_19_trunk_88.name = "tree 19 trunk__pivot";
  node_tree_19_trunk_88.scale.set(1, 1, 1);
  if (endpoint_tree_19_trunk_88) {
    node_tree_19_trunk_88.position.copy(endpoint_tree_19_trunk_88.start);
    node_tree_19_trunk_88.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_19_trunk_88.position.set(-2.2867961461482174, -2.780502110290892, 15.133215435763432);
    node_tree_19_trunk_88.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_19_trunk_88.userData.sculptComponent = {"id": "tree-19-trunk", "name": "tree 19 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 19 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "localEnd": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.43899577941821605, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-19-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-19-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_19_trunk_88.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-19-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-19-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_19_trunk_88);
  nodes["tree-19-trunk"] = node_tree_19_trunk_88;
  const mesh_tree_19_trunk_88Geometry = endpoint_tree_19_trunk_88
    ? new THREE.CylinderGeometry(endpoint_tree_19_trunk_88.endRadius, endpoint_tree_19_trunk_88.baseRadius, endpoint_tree_19_trunk_88.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_19_trunk_88) {
    mesh_tree_19_trunk_88Geometry.scale(0.2, 0.43899577941821605, 0.2);
  }
  const mesh_tree_19_trunk_88 = new THREE.Mesh(
    mesh_tree_19_trunk_88Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_19_trunk_88.name = "tree 19 trunk";
  if (endpoint_tree_19_trunk_88) {
    mesh_tree_19_trunk_88.position.copy(endpoint_tree_19_trunk_88.midpoint);
    mesh_tree_19_trunk_88.quaternion.copy(endpoint_tree_19_trunk_88.quaternion);
  }
  mesh_tree_19_trunk_88.castShadow = options.castShadow ?? true;
  mesh_tree_19_trunk_88.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_19_trunk_88.userData.sculptComponent = {"id": "tree-19-trunk", "name": "tree 19 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 19 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "localEnd": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.43899577941821605, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.2867961461482174, -2.780502110290892, 15.133215435763432], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-19-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-19-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_19_trunk_88.add(mesh_tree_19_trunk_88);
  meshes["tree-19-trunk"] = mesh_tree_19_trunk_88;
  colliders["tree-19-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-19-trunk"] ??= [];
  destructionGroups["tree-19-trunk"].push(node_tree_19_trunk_88);

  const endpoint_tree_19_crown_89 = makeAttachmentEndpoint(null);
  const node_tree_19_crown_89 = new THREE.Group();
  node_tree_19_crown_89.name = "tree 19 crown__pivot";
  node_tree_19_crown_89.scale.set(1, 1, 1);
  if (endpoint_tree_19_crown_89) {
    node_tree_19_crown_89.position.copy(endpoint_tree_19_crown_89.start);
    node_tree_19_crown_89.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_19_crown_89.position.set(-2.2867961461482174, -2.0488424779271988, 15.133215435763432);
    node_tree_19_crown_89.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_19_crown_89.userData.sculptComponent = {"id": "tree-19-crown", "name": "tree 19 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-2.2867961461482174, -2.0488424779271988, 15.133215435763432], "localEnd": [-2.2867961461482174, -2.0488424779271988, 15.133215435763432], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1152570236776596, "height": 1.3828367051673809, "depth": 1.1152570236776596, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.2867961461482174, -2.0488424779271988, 15.133215435763432], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-19-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-19-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_19_crown_89.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-19-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-19-crown"};
  (nodes["cliff"] ?? root).add(node_tree_19_crown_89);
  nodes["tree-19-crown"] = node_tree_19_crown_89;
  const mesh_tree_19_crown_89Geometry = endpoint_tree_19_crown_89
    ? new THREE.CylinderGeometry(endpoint_tree_19_crown_89.endRadius, endpoint_tree_19_crown_89.baseRadius, endpoint_tree_19_crown_89.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_19_crown_89) {
    mesh_tree_19_crown_89Geometry.scale(1.1152570236776596, 1.3828367051673809, 1.1152570236776596);
  }
  const mesh_tree_19_crown_89 = new THREE.Mesh(
    mesh_tree_19_crown_89Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_19_crown_89.name = "tree 19 crown";
  if (endpoint_tree_19_crown_89) {
    mesh_tree_19_crown_89.position.copy(endpoint_tree_19_crown_89.midpoint);
    mesh_tree_19_crown_89.quaternion.copy(endpoint_tree_19_crown_89.quaternion);
  }
  mesh_tree_19_crown_89.castShadow = options.castShadow ?? true;
  mesh_tree_19_crown_89.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_19_crown_89.userData.sculptComponent = {"id": "tree-19-crown", "name": "tree 19 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-2.2867961461482174, -2.0488424779271988, 15.133215435763432], "localEnd": [-2.2867961461482174, -2.0488424779271988, 15.133215435763432], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.1152570236776596, "height": 1.3828367051673809, "depth": 1.1152570236776596, "units": "world", "confidence": 0.7}, "transform": {"position": [-2.2867961461482174, -2.0488424779271988, 15.133215435763432], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-19-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-19-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_19_crown_89.add(mesh_tree_19_crown_89);
  meshes["tree-19-crown"] = mesh_tree_19_crown_89;
  colliders["tree-19-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-19-crown"] ??= [];
  destructionGroups["tree-19-crown"].push(node_tree_19_crown_89);

  const attachment_tree_20_trunk_90 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "localEnd": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_20_trunk_90 = makeAttachmentEndpoint(attachment_tree_20_trunk_90);
  const node_tree_20_trunk_90 = new THREE.Group();
  node_tree_20_trunk_90.name = "tree 20 trunk__pivot";
  node_tree_20_trunk_90.scale.set(1, 1, 1);
  if (endpoint_tree_20_trunk_90) {
    node_tree_20_trunk_90.position.copy(endpoint_tree_20_trunk_90.start);
    node_tree_20_trunk_90.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_20_trunk_90.position.set(-7.413850338064388, -2.732392983779307, 12.44846046368937);
    node_tree_20_trunk_90.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_20_trunk_90.userData.sculptComponent = {"id": "tree-20-trunk", "name": "tree 20 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 20 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "localEnd": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5352140324413867, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-20-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-20-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_20_trunk_90.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-20-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-20-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_20_trunk_90);
  nodes["tree-20-trunk"] = node_tree_20_trunk_90;
  const mesh_tree_20_trunk_90Geometry = endpoint_tree_20_trunk_90
    ? new THREE.CylinderGeometry(endpoint_tree_20_trunk_90.endRadius, endpoint_tree_20_trunk_90.baseRadius, endpoint_tree_20_trunk_90.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_20_trunk_90) {
    mesh_tree_20_trunk_90Geometry.scale(0.2, 0.5352140324413867, 0.2);
  }
  const mesh_tree_20_trunk_90 = new THREE.Mesh(
    mesh_tree_20_trunk_90Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_20_trunk_90.name = "tree 20 trunk";
  if (endpoint_tree_20_trunk_90) {
    mesh_tree_20_trunk_90.position.copy(endpoint_tree_20_trunk_90.midpoint);
    mesh_tree_20_trunk_90.quaternion.copy(endpoint_tree_20_trunk_90.quaternion);
  }
  mesh_tree_20_trunk_90.castShadow = options.castShadow ?? true;
  mesh_tree_20_trunk_90.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_20_trunk_90.userData.sculptComponent = {"id": "tree-20-trunk", "name": "tree 20 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 20 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "localEnd": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5352140324413867, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.413850338064388, -2.732392983779307, 12.44846046368937], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-20-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-20-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_20_trunk_90.add(mesh_tree_20_trunk_90);
  meshes["tree-20-trunk"] = mesh_tree_20_trunk_90;
  colliders["tree-20-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-20-trunk"] ??= [];
  destructionGroups["tree-20-trunk"].push(node_tree_20_trunk_90);

  const endpoint_tree_20_crown_91 = makeAttachmentEndpoint(null);
  const node_tree_20_crown_91 = new THREE.Group();
  node_tree_20_crown_91.name = "tree 20 crown__pivot";
  node_tree_20_crown_91.scale.set(1, 1, 1);
  if (endpoint_tree_20_crown_91) {
    node_tree_20_crown_91.position.copy(endpoint_tree_20_crown_91.start);
    node_tree_20_crown_91.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_20_crown_91.position.set(-7.413850338064388, -1.8403695963769955, 12.44846046368937);
    node_tree_20_crown_91.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_20_crown_91.userData.sculptComponent = {"id": "tree-20-crown", "name": "tree 20 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.413850338064388, -1.8403695963769955, 12.44846046368937], "localEnd": [-7.413850338064388, -1.8403695963769955, 12.44846046368937], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.421406010569566, "height": 1.685924202190368, "depth": 1.421406010569566, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.413850338064388, -1.8403695963769955, 12.44846046368937], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-20-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-20-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_20_crown_91.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-20-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-20-crown"};
  (nodes["cliff"] ?? root).add(node_tree_20_crown_91);
  nodes["tree-20-crown"] = node_tree_20_crown_91;
  const mesh_tree_20_crown_91Geometry = endpoint_tree_20_crown_91
    ? new THREE.CylinderGeometry(endpoint_tree_20_crown_91.endRadius, endpoint_tree_20_crown_91.baseRadius, endpoint_tree_20_crown_91.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_20_crown_91) {
    mesh_tree_20_crown_91Geometry.scale(1.421406010569566, 1.685924202190368, 1.421406010569566);
  }
  const mesh_tree_20_crown_91 = new THREE.Mesh(
    mesh_tree_20_crown_91Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_20_crown_91.name = "tree 20 crown";
  if (endpoint_tree_20_crown_91) {
    mesh_tree_20_crown_91.position.copy(endpoint_tree_20_crown_91.midpoint);
    mesh_tree_20_crown_91.quaternion.copy(endpoint_tree_20_crown_91.quaternion);
  }
  mesh_tree_20_crown_91.castShadow = options.castShadow ?? true;
  mesh_tree_20_crown_91.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_20_crown_91.userData.sculptComponent = {"id": "tree-20-crown", "name": "tree 20 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-7.413850338064388, -1.8403695963769955, 12.44846046368937], "localEnd": [-7.413850338064388, -1.8403695963769955, 12.44846046368937], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.421406010569566, "height": 1.685924202190368, "depth": 1.421406010569566, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.413850338064388, -1.8403695963769955, 12.44846046368937], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-20-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-20-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_20_crown_91.add(mesh_tree_20_crown_91);
  meshes["tree-20-crown"] = mesh_tree_20_crown_91;
  colliders["tree-20-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-20-crown"] ??= [];
  destructionGroups["tree-20-crown"].push(node_tree_20_crown_91);

  const attachment_tree_21_trunk_92 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "localEnd": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_21_trunk_92 = makeAttachmentEndpoint(attachment_tree_21_trunk_92);
  const node_tree_21_trunk_92 = new THREE.Group();
  node_tree_21_trunk_92.name = "tree 21 trunk__pivot";
  node_tree_21_trunk_92.scale.set(1, 1, 1);
  if (endpoint_tree_21_trunk_92) {
    node_tree_21_trunk_92.position.copy(endpoint_tree_21_trunk_92.start);
    node_tree_21_trunk_92.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_21_trunk_92.position.set(-4.088390655908708, -2.7263793429653584, 14.928670221215404);
    node_tree_21_trunk_92.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_21_trunk_92.userData.sculptComponent = {"id": "tree-21-trunk", "name": "tree 21 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 21 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "localEnd": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.547241314069283, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-21-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-21-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_21_trunk_92.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-21-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-21-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_21_trunk_92);
  nodes["tree-21-trunk"] = node_tree_21_trunk_92;
  const mesh_tree_21_trunk_92Geometry = endpoint_tree_21_trunk_92
    ? new THREE.CylinderGeometry(endpoint_tree_21_trunk_92.endRadius, endpoint_tree_21_trunk_92.baseRadius, endpoint_tree_21_trunk_92.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_21_trunk_92) {
    mesh_tree_21_trunk_92Geometry.scale(0.2, 0.547241314069283, 0.2);
  }
  const mesh_tree_21_trunk_92 = new THREE.Mesh(
    mesh_tree_21_trunk_92Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_21_trunk_92.name = "tree 21 trunk";
  if (endpoint_tree_21_trunk_92) {
    mesh_tree_21_trunk_92.position.copy(endpoint_tree_21_trunk_92.midpoint);
    mesh_tree_21_trunk_92.quaternion.copy(endpoint_tree_21_trunk_92.quaternion);
  }
  mesh_tree_21_trunk_92.castShadow = options.castShadow ?? true;
  mesh_tree_21_trunk_92.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_21_trunk_92.userData.sculptComponent = {"id": "tree-21-trunk", "name": "tree 21 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 21 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "localEnd": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.547241314069283, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-4.088390655908708, -2.7263793429653584, 14.928670221215404], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-21-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-21-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_21_trunk_92.add(mesh_tree_21_trunk_92);
  meshes["tree-21-trunk"] = mesh_tree_21_trunk_92;
  colliders["tree-21-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-21-trunk"] ??= [];
  destructionGroups["tree-21-trunk"].push(node_tree_21_trunk_92);

  const endpoint_tree_21_crown_93 = makeAttachmentEndpoint(null);
  const node_tree_21_crown_93 = new THREE.Group();
  node_tree_21_crown_93.name = "tree 21 crown__pivot";
  node_tree_21_crown_93.scale.set(1, 1, 1);
  if (endpoint_tree_21_crown_93) {
    node_tree_21_crown_93.position.copy(endpoint_tree_21_crown_93.start);
    node_tree_21_crown_93.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_21_crown_93.position.set(-4.088390655908708, -1.81431048618322, 14.928670221215404);
    node_tree_21_crown_93.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_21_crown_93.userData.sculptComponent = {"id": "tree-21-crown", "name": "tree 21 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.088390655908708, -1.81431048618322, 14.928670221215404], "localEnd": [-4.088390655908708, -1.81431048618322, 14.928670221215404], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.8587617061294328, "height": 1.7238101393182417, "depth": 1.8587617061294328, "units": "world", "confidence": 0.7}, "transform": {"position": [-4.088390655908708, -1.81431048618322, 14.928670221215404], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-21-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-21-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_21_crown_93.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-21-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-21-crown"};
  (nodes["cliff"] ?? root).add(node_tree_21_crown_93);
  nodes["tree-21-crown"] = node_tree_21_crown_93;
  const mesh_tree_21_crown_93Geometry = endpoint_tree_21_crown_93
    ? new THREE.CylinderGeometry(endpoint_tree_21_crown_93.endRadius, endpoint_tree_21_crown_93.baseRadius, endpoint_tree_21_crown_93.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_21_crown_93) {
    mesh_tree_21_crown_93Geometry.scale(1.8587617061294328, 1.7238101393182417, 1.8587617061294328);
  }
  const mesh_tree_21_crown_93 = new THREE.Mesh(
    mesh_tree_21_crown_93Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_21_crown_93.name = "tree 21 crown";
  if (endpoint_tree_21_crown_93) {
    mesh_tree_21_crown_93.position.copy(endpoint_tree_21_crown_93.midpoint);
    mesh_tree_21_crown_93.quaternion.copy(endpoint_tree_21_crown_93.quaternion);
  }
  mesh_tree_21_crown_93.castShadow = options.castShadow ?? true;
  mesh_tree_21_crown_93.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_21_crown_93.userData.sculptComponent = {"id": "tree-21-crown", "name": "tree 21 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-4.088390655908708, -1.81431048618322, 14.928670221215404], "localEnd": [-4.088390655908708, -1.81431048618322, 14.928670221215404], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.8587617061294328, "height": 1.7238101393182417, "depth": 1.8587617061294328, "units": "world", "confidence": 0.7}, "transform": {"position": [-4.088390655908708, -1.81431048618322, 14.928670221215404], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-21-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-21-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_21_crown_93.add(mesh_tree_21_crown_93);
  meshes["tree-21-crown"] = mesh_tree_21_crown_93;
  colliders["tree-21-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-21-crown"] ??= [];
  destructionGroups["tree-21-crown"].push(node_tree_21_crown_93);

  const attachment_tree_22_trunk_94 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "localEnd": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_22_trunk_94 = makeAttachmentEndpoint(attachment_tree_22_trunk_94);
  const node_tree_22_trunk_94 = new THREE.Group();
  node_tree_22_trunk_94.name = "tree 22 trunk__pivot";
  node_tree_22_trunk_94.scale.set(1, 1, 1);
  if (endpoint_tree_22_trunk_94) {
    node_tree_22_trunk_94.position.copy(endpoint_tree_22_trunk_94.start);
    node_tree_22_trunk_94.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_22_trunk_94.position.set(-12.94625716705747, -2.735399804186281, 9.223061087212006);
    node_tree_22_trunk_94.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_22_trunk_94.userData.sculptComponent = {"id": "tree-22-trunk", "name": "tree 22 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 22 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "localEnd": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5292003916274385, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-22-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-22-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_22_trunk_94.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-22-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-22-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_22_trunk_94);
  nodes["tree-22-trunk"] = node_tree_22_trunk_94;
  const mesh_tree_22_trunk_94Geometry = endpoint_tree_22_trunk_94
    ? new THREE.CylinderGeometry(endpoint_tree_22_trunk_94.endRadius, endpoint_tree_22_trunk_94.baseRadius, endpoint_tree_22_trunk_94.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_22_trunk_94) {
    mesh_tree_22_trunk_94Geometry.scale(0.2, 0.5292003916274385, 0.2);
  }
  const mesh_tree_22_trunk_94 = new THREE.Mesh(
    mesh_tree_22_trunk_94Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_22_trunk_94.name = "tree 22 trunk";
  if (endpoint_tree_22_trunk_94) {
    mesh_tree_22_trunk_94.position.copy(endpoint_tree_22_trunk_94.midpoint);
    mesh_tree_22_trunk_94.quaternion.copy(endpoint_tree_22_trunk_94.quaternion);
  }
  mesh_tree_22_trunk_94.castShadow = options.castShadow ?? true;
  mesh_tree_22_trunk_94.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_22_trunk_94.userData.sculptComponent = {"id": "tree-22-trunk", "name": "tree 22 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 22 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "localEnd": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.5292003916274385, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.94625716705747, -2.735399804186281, 9.223061087212006], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-22-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-22-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_22_trunk_94.add(mesh_tree_22_trunk_94);
  meshes["tree-22-trunk"] = mesh_tree_22_trunk_94;
  colliders["tree-22-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-22-trunk"] ??= [];
  destructionGroups["tree-22-trunk"].push(node_tree_22_trunk_94);

  const endpoint_tree_22_crown_95 = makeAttachmentEndpoint(null);
  const node_tree_22_crown_95 = new THREE.Group();
  node_tree_22_crown_95.name = "tree 22 crown__pivot";
  node_tree_22_crown_95.scale.set(1, 1, 1);
  if (endpoint_tree_22_crown_95) {
    node_tree_22_crown_95.position.copy(endpoint_tree_22_crown_95.start);
    node_tree_22_crown_95.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_22_crown_95.position.set(-12.94625716705747, -1.8533991514738832, 9.223061087212006);
    node_tree_22_crown_95.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_22_crown_95.userData.sculptComponent = {"id": "tree-22-crown", "name": "tree 22 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.94625716705747, -1.8533991514738832, 9.223061087212006], "localEnd": [-12.94625716705747, -1.8533991514738832, 9.223061087212006], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.7275549974614728, "height": 1.6669812336264318, "depth": 1.7275549974614728, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.94625716705747, -1.8533991514738832, 9.223061087212006], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-22-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-22-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_22_crown_95.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-22-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-22-crown"};
  (nodes["cliff"] ?? root).add(node_tree_22_crown_95);
  nodes["tree-22-crown"] = node_tree_22_crown_95;
  const mesh_tree_22_crown_95Geometry = endpoint_tree_22_crown_95
    ? new THREE.CylinderGeometry(endpoint_tree_22_crown_95.endRadius, endpoint_tree_22_crown_95.baseRadius, endpoint_tree_22_crown_95.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_22_crown_95) {
    mesh_tree_22_crown_95Geometry.scale(1.7275549974614728, 1.6669812336264318, 1.7275549974614728);
  }
  const mesh_tree_22_crown_95 = new THREE.Mesh(
    mesh_tree_22_crown_95Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_22_crown_95.name = "tree 22 crown";
  if (endpoint_tree_22_crown_95) {
    mesh_tree_22_crown_95.position.copy(endpoint_tree_22_crown_95.midpoint);
    mesh_tree_22_crown_95.quaternion.copy(endpoint_tree_22_crown_95.quaternion);
  }
  mesh_tree_22_crown_95.castShadow = options.castShadow ?? true;
  mesh_tree_22_crown_95.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_22_crown_95.userData.sculptComponent = {"id": "tree-22-crown", "name": "tree 22 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.94625716705747, -1.8533991514738832, 9.223061087212006], "localEnd": [-12.94625716705747, -1.8533991514738832, 9.223061087212006], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.7275549974614728, "height": 1.6669812336264318, "depth": 1.7275549974614728, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.94625716705747, -1.8533991514738832, 9.223061087212006], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-22-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-22-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_22_crown_95.add(mesh_tree_22_crown_95);
  meshes["tree-22-crown"] = mesh_tree_22_crown_95;
  colliders["tree-22-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-22-crown"] ??= [];
  destructionGroups["tree-22-crown"].push(node_tree_22_crown_95);

  const attachment_tree_23_trunk_96 = {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "localEnd": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "embedDepth": 0.05, "gapTolerance": 0.05};
  const endpoint_tree_23_trunk_96 = makeAttachmentEndpoint(attachment_tree_23_trunk_96);
  const node_tree_23_trunk_96 = new THREE.Group();
  node_tree_23_trunk_96.name = "tree 23 trunk__pivot";
  node_tree_23_trunk_96.scale.set(1, 1, 1);
  if (endpoint_tree_23_trunk_96) {
    node_tree_23_trunk_96.position.copy(endpoint_tree_23_trunk_96.start);
    node_tree_23_trunk_96.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_23_trunk_96.position.set(-12.51574077287364, -2.855672620465244, 12.617344846433888);
    node_tree_23_trunk_96.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_23_trunk_96.userData.sculptComponent = {"id": "tree-23-trunk", "name": "tree 23 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 23 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "localEnd": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.28865475906951193, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-23-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-23-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_23_trunk_96.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-23-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-23-trunk"};
  (nodes["cliff"] ?? root).add(node_tree_23_trunk_96);
  nodes["tree-23-trunk"] = node_tree_23_trunk_96;
  const mesh_tree_23_trunk_96Geometry = endpoint_tree_23_trunk_96
    ? new THREE.CylinderGeometry(endpoint_tree_23_trunk_96.endRadius, endpoint_tree_23_trunk_96.baseRadius, endpoint_tree_23_trunk_96.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  if (!endpoint_tree_23_trunk_96) {
    mesh_tree_23_trunk_96Geometry.scale(0.2, 0.28865475906951193, 0.2);
  }
  const mesh_tree_23_trunk_96 = new THREE.Mesh(
    mesh_tree_23_trunk_96Geometry,
    materialMap["bark"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_23_trunk_96.name = "tree 23 trunk";
  if (endpoint_tree_23_trunk_96) {
    mesh_tree_23_trunk_96.position.copy(endpoint_tree_23_trunk_96.midpoint);
    mesh_tree_23_trunk_96.quaternion.copy(endpoint_tree_23_trunk_96.quaternion);
  }
  mesh_tree_23_trunk_96.castShadow = options.castShadow ?? true;
  mesh_tree_23_trunk_96.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_23_trunk_96.userData.sculptComponent = {"id": "tree-23-trunk", "name": "tree 23 trunk", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "cylinder chosen from the observed form of tree 23 trunk.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "localEnd": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 0.2, "height": 0.28865475906951193, "depth": 0.2, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.51574077287364, -2.855672620465244, 12.617344846433888], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-23-trunk", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-23-trunk"}, "material": "bark", "materialLayers": ["bark"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:foliage-tone"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(102, 68, 43, 1.0)", "secondaryAlbedo": "rgba(68, 43, 35, 1.0)", "materialClass": "wood", "materialClassConfidence": 0.75, "evidenceRef": "detail:foliage-tone", "note": ""}};
  node_tree_23_trunk_96.add(mesh_tree_23_trunk_96);
  meshes["tree-23-trunk"] = mesh_tree_23_trunk_96;
  colliders["tree-23-trunk"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-23-trunk"] ??= [];
  destructionGroups["tree-23-trunk"].push(node_tree_23_trunk_96);

  const endpoint_tree_23_crown_97 = makeAttachmentEndpoint(null);
  const node_tree_23_crown_97 = new THREE.Group();
  node_tree_23_crown_97.name = "tree 23 crown__pivot";
  node_tree_23_crown_97.scale.set(1, 1, 1);
  if (endpoint_tree_23_crown_97) {
    node_tree_23_crown_97.position.copy(endpoint_tree_23_crown_97.start);
    node_tree_23_crown_97.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_tree_23_crown_97.position.set(-12.51574077287364, -2.374581355349391, 12.617344846433888);
    node_tree_23_crown_97.rotation.set(0.0, 0.0, 0.0);
  }
  node_tree_23_crown_97.userData.sculptComponent = {"id": "tree-23-crown", "name": "tree 23 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.51574077287364, -2.374581355349391, 12.617344846433888], "localEnd": [-12.51574077287364, -2.374581355349391, 12.617344846433888], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.268331517123613, "height": 0.9092624910689627, "depth": 1.268331517123613, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.51574077287364, -2.374581355349391, 12.617344846433888], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-23-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-23-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_23_crown_97.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-23-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-23-crown"};
  (nodes["cliff"] ?? root).add(node_tree_23_crown_97);
  nodes["tree-23-crown"] = node_tree_23_crown_97;
  const mesh_tree_23_crown_97Geometry = endpoint_tree_23_crown_97
    ? new THREE.CylinderGeometry(endpoint_tree_23_crown_97.endRadius, endpoint_tree_23_crown_97.baseRadius, endpoint_tree_23_crown_97.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_tree_23_crown_97) {
    mesh_tree_23_crown_97Geometry.scale(1.268331517123613, 0.9092624910689627, 1.268331517123613);
  }
  const mesh_tree_23_crown_97 = new THREE.Mesh(
    mesh_tree_23_crown_97Geometry,
    materialMap["foliage-cliff"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_tree_23_crown_97.name = "tree 23 crown";
  if (endpoint_tree_23_crown_97) {
    mesh_tree_23_crown_97.position.copy(endpoint_tree_23_crown_97.midpoint);
    mesh_tree_23_crown_97.quaternion.copy(endpoint_tree_23_crown_97.quaternion);
  }
  mesh_tree_23_crown_97.castShadow = options.castShadow ?? true;
  mesh_tree_23_crown_97.receiveShadow = options.receiveShadow ?? true;
  mesh_tree_23_crown_97.userData.sculptComponent = {"id": "tree-23-crown", "name": "tree 23 crown", "level": "micro", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "ellipsoid", "topologyClass": "continuous-sculpt", "topologyRationale": "Egg-shaped crown observed; ellipsoid.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "embed", "localStart": [-12.51574077287364, -2.374581355349391, 12.617344846433888], "localEnd": [-12.51574077287364, -2.374581355349391, 12.617344846433888], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 1.268331517123613, "height": 0.9092624910689627, "depth": 1.268331517123613, "units": "world", "confidence": 0.7}, "transform": {"position": [-12.51574077287364, -2.374581355349391, 12.617344846433888], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "tree-23-crown", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "tree-23-crown"}, "material": "foliage-cliff", "materialLayers": ["foliage-cliff"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cliff-trees"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(107, 158, 45, 1.0)", "secondaryAlbedo": "rgba(106, 139, 39, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cliff-trees", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_tree_23_crown_97.add(mesh_tree_23_crown_97);
  meshes["tree-23-crown"] = mesh_tree_23_crown_97;
  colliders["tree-23-crown"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["tree-23-crown"] ??= [];
  destructionGroups["tree-23-crown"].push(node_tree_23_crown_97);

  const endpoint_cloud_0_0_98 = makeAttachmentEndpoint(null);
  const node_cloud_0_0_98 = new THREE.Group();
  node_cloud_0_0_98.name = "cloud 0 puff 0__pivot";
  node_cloud_0_0_98.scale.set(1, 1, 1);
  if (endpoint_cloud_0_0_98) {
    node_cloud_0_0_98.position.copy(endpoint_cloud_0_0_98.start);
    node_cloud_0_0_98.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_0_0_98.position.set(-11.495464328241688, 7.0, -8.944849930187017);
    node_cloud_0_0_98.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_0_0_98.userData.sculptComponent = {"id": "cloud-0-0", "name": "cloud 0 puff 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-11.495464328241688, 7.0, -8.944849930187017], "localEnd": [-11.495464328241688, 7.0, -8.944849930187017], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 5.46, "height": 4.368, "depth": 5.46, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.495464328241688, 7.0, -8.944849930187017], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-0"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_0_98.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-0"};
  (nodes["cliff"] ?? root).add(node_cloud_0_0_98);
  nodes["cloud-0-0"] = node_cloud_0_0_98;
  const mesh_cloud_0_0_98Geometry = endpoint_cloud_0_0_98
    ? new THREE.CylinderGeometry(endpoint_cloud_0_0_98.endRadius, endpoint_cloud_0_0_98.baseRadius, endpoint_cloud_0_0_98.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_0_0_98) {
    mesh_cloud_0_0_98Geometry.scale(5.46, 4.368, 5.46);
  }
  const mesh_cloud_0_0_98 = new THREE.Mesh(
    mesh_cloud_0_0_98Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_0_0_98.name = "cloud 0 puff 0";
  if (endpoint_cloud_0_0_98) {
    mesh_cloud_0_0_98.position.copy(endpoint_cloud_0_0_98.midpoint);
    mesh_cloud_0_0_98.quaternion.copy(endpoint_cloud_0_0_98.quaternion);
  }
  mesh_cloud_0_0_98.castShadow = options.castShadow ?? true;
  mesh_cloud_0_0_98.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_0_0_98.userData.sculptComponent = {"id": "cloud-0-0", "name": "cloud 0 puff 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-11.495464328241688, 7.0, -8.944849930187017], "localEnd": [-11.495464328241688, 7.0, -8.944849930187017], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 5.46, "height": 4.368, "depth": 5.46, "units": "world", "confidence": 0.7}, "transform": {"position": [-11.495464328241688, 7.0, -8.944849930187017], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-0"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_0_98.add(mesh_cloud_0_0_98);
  meshes["cloud-0-0"] = mesh_cloud_0_0_98;
  colliders["cloud-0-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-0-0"] ??= [];
  destructionGroups["cloud-0-0"].push(node_cloud_0_0_98);

  const endpoint_cloud_0_1_99 = makeAttachmentEndpoint(null);
  const node_cloud_0_1_99 = new THREE.Group();
  node_cloud_0_1_99.name = "cloud 0 puff 1__pivot";
  node_cloud_0_1_99.scale.set(1, 1, 1);
  if (endpoint_cloud_0_1_99) {
    node_cloud_0_1_99.position.copy(endpoint_cloud_0_1_99.start);
    node_cloud_0_1_99.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_0_1_99.position.set(-7.595464328241688, 6.22, -8.294849930187016);
    node_cloud_0_1_99.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_0_1_99.userData.sculptComponent = {"id": "cloud-0-1", "name": "cloud 0 puff 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-7.595464328241688, 6.22, -8.294849930187016], "localEnd": [-7.595464328241688, 6.22, -8.294849930187016], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.9, "height": 3.12, "depth": 3.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.595464328241688, 6.22, -8.294849930187016], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-1"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_1_99.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-1"};
  (nodes["cliff"] ?? root).add(node_cloud_0_1_99);
  nodes["cloud-0-1"] = node_cloud_0_1_99;
  const mesh_cloud_0_1_99Geometry = endpoint_cloud_0_1_99
    ? new THREE.CylinderGeometry(endpoint_cloud_0_1_99.endRadius, endpoint_cloud_0_1_99.baseRadius, endpoint_cloud_0_1_99.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_0_1_99) {
    mesh_cloud_0_1_99Geometry.scale(3.9, 3.12, 3.9);
  }
  const mesh_cloud_0_1_99 = new THREE.Mesh(
    mesh_cloud_0_1_99Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_0_1_99.name = "cloud 0 puff 1";
  if (endpoint_cloud_0_1_99) {
    mesh_cloud_0_1_99.position.copy(endpoint_cloud_0_1_99.midpoint);
    mesh_cloud_0_1_99.quaternion.copy(endpoint_cloud_0_1_99.quaternion);
  }
  mesh_cloud_0_1_99.castShadow = options.castShadow ?? true;
  mesh_cloud_0_1_99.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_0_1_99.userData.sculptComponent = {"id": "cloud-0-1", "name": "cloud 0 puff 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-7.595464328241688, 6.22, -8.294849930187016], "localEnd": [-7.595464328241688, 6.22, -8.294849930187016], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.9, "height": 3.12, "depth": 3.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-7.595464328241688, 6.22, -8.294849930187016], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-1"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_1_99.add(mesh_cloud_0_1_99);
  meshes["cloud-0-1"] = mesh_cloud_0_1_99;
  colliders["cloud-0-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-0-1"] ??= [];
  destructionGroups["cloud-0-1"].push(node_cloud_0_1_99);

  const endpoint_cloud_0_2_100 = makeAttachmentEndpoint(null);
  const node_cloud_0_2_100 = new THREE.Group();
  node_cloud_0_2_100.name = "cloud 0 puff 2__pivot";
  node_cloud_0_2_100.scale.set(1, 1, 1);
  if (endpoint_cloud_0_2_100) {
    node_cloud_0_2_100.position.copy(endpoint_cloud_0_2_100.start);
    node_cloud_0_2_100.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_0_2_100.position.set(-15.395464328241689, 6.09, -9.594849930187017);
    node_cloud_0_2_100.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_0_2_100.userData.sculptComponent = {"id": "cloud-0-2", "name": "cloud 0 puff 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-15.395464328241689, 6.09, -9.594849930187017], "localEnd": [-15.395464328241689, 6.09, -9.594849930187017], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.9, "height": 3.12, "depth": 3.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-15.395464328241689, 6.09, -9.594849930187017], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-2"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_2_100.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-2"};
  (nodes["cliff"] ?? root).add(node_cloud_0_2_100);
  nodes["cloud-0-2"] = node_cloud_0_2_100;
  const mesh_cloud_0_2_100Geometry = endpoint_cloud_0_2_100
    ? new THREE.CylinderGeometry(endpoint_cloud_0_2_100.endRadius, endpoint_cloud_0_2_100.baseRadius, endpoint_cloud_0_2_100.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_0_2_100) {
    mesh_cloud_0_2_100Geometry.scale(3.9, 3.12, 3.9);
  }
  const mesh_cloud_0_2_100 = new THREE.Mesh(
    mesh_cloud_0_2_100Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_0_2_100.name = "cloud 0 puff 2";
  if (endpoint_cloud_0_2_100) {
    mesh_cloud_0_2_100.position.copy(endpoint_cloud_0_2_100.midpoint);
    mesh_cloud_0_2_100.quaternion.copy(endpoint_cloud_0_2_100.quaternion);
  }
  mesh_cloud_0_2_100.castShadow = options.castShadow ?? true;
  mesh_cloud_0_2_100.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_0_2_100.userData.sculptComponent = {"id": "cloud-0-2", "name": "cloud 0 puff 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-15.395464328241689, 6.09, -9.594849930187017], "localEnd": [-15.395464328241689, 6.09, -9.594849930187017], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.9, "height": 3.12, "depth": 3.9, "units": "world", "confidence": 0.7}, "transform": {"position": [-15.395464328241689, 6.09, -9.594849930187017], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-2"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_2_100.add(mesh_cloud_0_2_100);
  meshes["cloud-0-2"] = mesh_cloud_0_2_100;
  colliders["cloud-0-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-0-2"] ??= [];
  destructionGroups["cloud-0-2"].push(node_cloud_0_2_100);

  const endpoint_cloud_0_3_101 = makeAttachmentEndpoint(null);
  const node_cloud_0_3_101 = new THREE.Group();
  node_cloud_0_3_101.name = "cloud 0 puff 3__pivot";
  node_cloud_0_3_101.scale.set(1, 1, 1);
  if (endpoint_cloud_0_3_101) {
    node_cloud_0_3_101.position.copy(endpoint_cloud_0_3_101.start);
    node_cloud_0_3_101.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_0_3_101.position.set(-10.845464328241688, 8.56, -8.684849930187017);
    node_cloud_0_3_101.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_0_3_101.userData.sculptComponent = {"id": "cloud-0-3", "name": "cloud 0 puff 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-10.845464328241688, 8.56, -8.684849930187017], "localEnd": [-10.845464328241688, 8.56, -8.684849930187017], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.6400000000000006, "height": 2.912000000000001, "depth": 3.6400000000000006, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.845464328241688, 8.56, -8.684849930187017], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-3"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_3_101.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-3"};
  (nodes["cliff"] ?? root).add(node_cloud_0_3_101);
  nodes["cloud-0-3"] = node_cloud_0_3_101;
  const mesh_cloud_0_3_101Geometry = endpoint_cloud_0_3_101
    ? new THREE.CylinderGeometry(endpoint_cloud_0_3_101.endRadius, endpoint_cloud_0_3_101.baseRadius, endpoint_cloud_0_3_101.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_0_3_101) {
    mesh_cloud_0_3_101Geometry.scale(3.6400000000000006, 2.912000000000001, 3.6400000000000006);
  }
  const mesh_cloud_0_3_101 = new THREE.Mesh(
    mesh_cloud_0_3_101Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_0_3_101.name = "cloud 0 puff 3";
  if (endpoint_cloud_0_3_101) {
    mesh_cloud_0_3_101.position.copy(endpoint_cloud_0_3_101.midpoint);
    mesh_cloud_0_3_101.quaternion.copy(endpoint_cloud_0_3_101.quaternion);
  }
  mesh_cloud_0_3_101.castShadow = options.castShadow ?? true;
  mesh_cloud_0_3_101.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_0_3_101.userData.sculptComponent = {"id": "cloud-0-3", "name": "cloud 0 puff 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 0 puff 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [-10.845464328241688, 8.56, -8.684849930187017], "localEnd": [-10.845464328241688, 8.56, -8.684849930187017], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.6400000000000006, "height": 2.912000000000001, "depth": 3.6400000000000006, "units": "world", "confidence": 0.7}, "transform": {"position": [-10.845464328241688, 8.56, -8.684849930187017], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-0-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-0-3"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_0_3_101.add(mesh_cloud_0_3_101);
  meshes["cloud-0-3"] = mesh_cloud_0_3_101;
  colliders["cloud-0-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-0-3"] ??= [];
  destructionGroups["cloud-0-3"].push(node_cloud_0_3_101);

  const endpoint_cloud_1_0_102 = makeAttachmentEndpoint(null);
  const node_cloud_1_0_102 = new THREE.Group();
  node_cloud_1_0_102.name = "cloud 1 puff 0__pivot";
  node_cloud_1_0_102.scale.set(1, 1, 1);
  if (endpoint_cloud_1_0_102) {
    node_cloud_1_0_102.position.copy(endpoint_cloud_1_0_102.start);
    node_cloud_1_0_102.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_1_0_102.position.set(11.396575535020855, 7.0, 4.261662323007913);
    node_cloud_1_0_102.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_1_0_102.userData.sculptComponent = {"id": "cloud-1-0", "name": "cloud 1 puff 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [11.396575535020855, 7.0, 4.261662323007913], "localEnd": [11.396575535020855, 7.0, 4.261662323007913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.62, "height": 3.696, "depth": 4.62, "units": "world", "confidence": 0.7}, "transform": {"position": [11.396575535020855, 7.0, 4.261662323007913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-0"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "cloud"}, "materialRegions": [{"regionId": "cloud", "materialId": "cloud", "profileId": "fabric.woven-matte", "crop": {"path": "sky-island-img2/material-evidence/09-cloud.png", "bbox": {"x": 1887, "y": 153, "width": 150, "height": 100}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0039}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_0_102.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-0"};
  (nodes["cliff"] ?? root).add(node_cloud_1_0_102);
  nodes["cloud-1-0"] = node_cloud_1_0_102;
  const mesh_cloud_1_0_102Geometry = endpoint_cloud_1_0_102
    ? new THREE.CylinderGeometry(endpoint_cloud_1_0_102.endRadius, endpoint_cloud_1_0_102.baseRadius, endpoint_cloud_1_0_102.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_1_0_102) {
    mesh_cloud_1_0_102Geometry.scale(4.62, 3.696, 4.62);
  }
  const mesh_cloud_1_0_102 = new THREE.Mesh(
    mesh_cloud_1_0_102Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_1_0_102.name = "cloud 1 puff 0";
  if (endpoint_cloud_1_0_102) {
    mesh_cloud_1_0_102.position.copy(endpoint_cloud_1_0_102.midpoint);
    mesh_cloud_1_0_102.quaternion.copy(endpoint_cloud_1_0_102.quaternion);
  }
  mesh_cloud_1_0_102.castShadow = options.castShadow ?? true;
  mesh_cloud_1_0_102.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_1_0_102.userData.sculptComponent = {"id": "cloud-1-0", "name": "cloud 1 puff 0", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 0.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [11.396575535020855, 7.0, 4.261662323007913], "localEnd": [11.396575535020855, 7.0, 4.261662323007913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 4.62, "height": 3.696, "depth": 4.62, "units": "world", "confidence": 0.7}, "transform": {"position": [11.396575535020855, 7.0, 4.261662323007913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-0", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-0"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "uvContract": {"status": "unwrapped", "strategy": "generated procedural coordinates", "materialId": "cloud"}, "materialRegions": [{"regionId": "cloud", "materialId": "cloud", "profileId": "fabric.woven-matte", "crop": {"path": "sky-island-img2/material-evidence/09-cloud.png", "bbox": {"x": 1887, "y": 153, "width": 150, "height": 100}, "sourceWidth": 2626, "sourceHeight": 1472, "loaderWarnings": [], "coverage": 0.0039}}], "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_0_102.add(mesh_cloud_1_0_102);
  meshes["cloud-1-0"] = mesh_cloud_1_0_102;
  colliders["cloud-1-0"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-1-0"] ??= [];
  destructionGroups["cloud-1-0"].push(node_cloud_1_0_102);

  const endpoint_cloud_1_1_103 = makeAttachmentEndpoint(null);
  const node_cloud_1_1_103 = new THREE.Group();
  node_cloud_1_1_103.name = "cloud 1 puff 1__pivot";
  node_cloud_1_1_103.scale.set(1, 1, 1);
  if (endpoint_cloud_1_1_103) {
    node_cloud_1_1_103.position.copy(endpoint_cloud_1_1_103.start);
    node_cloud_1_1_103.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_1_1_103.position.set(14.696575535020855, 6.34, 4.811662323007913);
    node_cloud_1_1_103.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_1_1_103.userData.sculptComponent = {"id": "cloud-1-1", "name": "cloud 1 puff 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [14.696575535020855, 6.34, 4.811662323007913], "localEnd": [14.696575535020855, 6.34, 4.811662323007913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.3, "height": 2.64, "depth": 3.3, "units": "world", "confidence": 0.7}, "transform": {"position": [14.696575535020855, 6.34, 4.811662323007913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-1"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_1_103.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-1"};
  (nodes["cliff"] ?? root).add(node_cloud_1_1_103);
  nodes["cloud-1-1"] = node_cloud_1_1_103;
  const mesh_cloud_1_1_103Geometry = endpoint_cloud_1_1_103
    ? new THREE.CylinderGeometry(endpoint_cloud_1_1_103.endRadius, endpoint_cloud_1_1_103.baseRadius, endpoint_cloud_1_1_103.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_1_1_103) {
    mesh_cloud_1_1_103Geometry.scale(3.3, 2.64, 3.3);
  }
  const mesh_cloud_1_1_103 = new THREE.Mesh(
    mesh_cloud_1_1_103Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_1_1_103.name = "cloud 1 puff 1";
  if (endpoint_cloud_1_1_103) {
    mesh_cloud_1_1_103.position.copy(endpoint_cloud_1_1_103.midpoint);
    mesh_cloud_1_1_103.quaternion.copy(endpoint_cloud_1_1_103.quaternion);
  }
  mesh_cloud_1_1_103.castShadow = options.castShadow ?? true;
  mesh_cloud_1_1_103.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_1_1_103.userData.sculptComponent = {"id": "cloud-1-1", "name": "cloud 1 puff 1", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 1.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [14.696575535020855, 6.34, 4.811662323007913], "localEnd": [14.696575535020855, 6.34, 4.811662323007913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.3, "height": 2.64, "depth": 3.3, "units": "world", "confidence": 0.7}, "transform": {"position": [14.696575535020855, 6.34, 4.811662323007913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-1", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-1"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_1_103.add(mesh_cloud_1_1_103);
  meshes["cloud-1-1"] = mesh_cloud_1_1_103;
  colliders["cloud-1-1"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-1-1"] ??= [];
  destructionGroups["cloud-1-1"].push(node_cloud_1_1_103);

  const endpoint_cloud_1_2_104 = makeAttachmentEndpoint(null);
  const node_cloud_1_2_104 = new THREE.Group();
  node_cloud_1_2_104.name = "cloud 1 puff 2__pivot";
  node_cloud_1_2_104.scale.set(1, 1, 1);
  if (endpoint_cloud_1_2_104) {
    node_cloud_1_2_104.position.copy(endpoint_cloud_1_2_104.start);
    node_cloud_1_2_104.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_1_2_104.position.set(8.096575535020854, 6.23, 3.7116623230079133);
    node_cloud_1_2_104.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_1_2_104.userData.sculptComponent = {"id": "cloud-1-2", "name": "cloud 1 puff 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [8.096575535020854, 6.23, 3.7116623230079133], "localEnd": [8.096575535020854, 6.23, 3.7116623230079133], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.3, "height": 2.64, "depth": 3.3, "units": "world", "confidence": 0.7}, "transform": {"position": [8.096575535020854, 6.23, 3.7116623230079133], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-2"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_2_104.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-2"};
  (nodes["cliff"] ?? root).add(node_cloud_1_2_104);
  nodes["cloud-1-2"] = node_cloud_1_2_104;
  const mesh_cloud_1_2_104Geometry = endpoint_cloud_1_2_104
    ? new THREE.CylinderGeometry(endpoint_cloud_1_2_104.endRadius, endpoint_cloud_1_2_104.baseRadius, endpoint_cloud_1_2_104.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_1_2_104) {
    mesh_cloud_1_2_104Geometry.scale(3.3, 2.64, 3.3);
  }
  const mesh_cloud_1_2_104 = new THREE.Mesh(
    mesh_cloud_1_2_104Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_1_2_104.name = "cloud 1 puff 2";
  if (endpoint_cloud_1_2_104) {
    mesh_cloud_1_2_104.position.copy(endpoint_cloud_1_2_104.midpoint);
    mesh_cloud_1_2_104.quaternion.copy(endpoint_cloud_1_2_104.quaternion);
  }
  mesh_cloud_1_2_104.castShadow = options.castShadow ?? true;
  mesh_cloud_1_2_104.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_1_2_104.userData.sculptComponent = {"id": "cloud-1-2", "name": "cloud 1 puff 2", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 2.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [8.096575535020854, 6.23, 3.7116623230079133], "localEnd": [8.096575535020854, 6.23, 3.7116623230079133], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.3, "height": 2.64, "depth": 3.3, "units": "world", "confidence": 0.7}, "transform": {"position": [8.096575535020854, 6.23, 3.7116623230079133], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-2", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-2"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_2_104.add(mesh_cloud_1_2_104);
  meshes["cloud-1-2"] = mesh_cloud_1_2_104;
  colliders["cloud-1-2"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-1-2"] ??= [];
  destructionGroups["cloud-1-2"].push(node_cloud_1_2_104);

  const endpoint_cloud_1_3_105 = makeAttachmentEndpoint(null);
  const node_cloud_1_3_105 = new THREE.Group();
  node_cloud_1_3_105.name = "cloud 1 puff 3__pivot";
  node_cloud_1_3_105.scale.set(1, 1, 1);
  if (endpoint_cloud_1_3_105) {
    node_cloud_1_3_105.position.copy(endpoint_cloud_1_3_105.start);
    node_cloud_1_3_105.rotation.set(0.0, 0.0, 0.0);
  } else {
    node_cloud_1_3_105.position.set(11.946575535020855, 8.32, 4.481662323007913);
    node_cloud_1_3_105.rotation.set(0.0, 0.0, 0.0);
  }
  node_cloud_1_3_105.userData.sculptComponent = {"id": "cloud-1-3", "name": "cloud 1 puff 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [11.946575535020855, 8.32, 4.481662323007913], "localEnd": [11.946575535020855, 8.32, 4.481662323007913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.08, "height": 2.4640000000000004, "depth": 3.08, "units": "world", "confidence": 0.7}, "transform": {"position": [11.946575535020855, 8.32, 4.481662323007913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-3"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_3_105.userData.actionProfile = {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-3"};
  (nodes["cliff"] ?? root).add(node_cloud_1_3_105);
  nodes["cloud-1-3"] = node_cloud_1_3_105;
  const mesh_cloud_1_3_105Geometry = endpoint_cloud_1_3_105
    ? new THREE.CylinderGeometry(endpoint_cloud_1_3_105.endRadius, endpoint_cloud_1_3_105.baseRadius, endpoint_cloud_1_3_105.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  if (!endpoint_cloud_1_3_105) {
    mesh_cloud_1_3_105Geometry.scale(3.08, 2.4640000000000004, 3.08);
  }
  const mesh_cloud_1_3_105 = new THREE.Mesh(
    mesh_cloud_1_3_105Geometry,
    materialMap["cloud"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_cloud_1_3_105.name = "cloud 1 puff 3";
  if (endpoint_cloud_1_3_105) {
    mesh_cloud_1_3_105.position.copy(endpoint_cloud_1_3_105.midpoint);
    mesh_cloud_1_3_105.quaternion.copy(endpoint_cloud_1_3_105.quaternion);
  }
  mesh_cloud_1_3_105.castShadow = options.castShadow ?? true;
  mesh_cloud_1_3_105.receiveShadow = options.receiveShadow ?? true;
  mesh_cloud_1_3_105.userData.sculptComponent = {"id": "cloud-1-3", "name": "cloud 1 puff 3", "level": "meso", "role": "body", "importance": 0.6, "confidence": 0.7, "primitive": "sphere", "topologyClass": "assembled-solid", "topologyRationale": "sphere chosen from the observed form of cloud 1 puff 3.", "geometryDescriptor": {"topologyIntent": "low-poly blockout with bevel-ready edges", "edgeTreatment": {"type": "none", "bevelRadius": 0.0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "widthSegments": 7}, "parent": "cliff", "attachment": {"parentSocket": "cliff", "contactType": "floating", "localStart": [11.946575535020855, 8.32, 4.481662323007913], "localEnd": [11.946575535020855, 8.32, 4.481662323007913], "embedDepth": 0.05, "gapTolerance": 0.05}, "dimensions": {"width": 3.08, "height": 2.4640000000000004, "depth": 3.08, "units": "world", "confidence": 0.7}, "transform": {"position": [11.946575535020855, 8.32, 4.481662323007913], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static-part", "pivot": {"mode": "center", "localPosition": [0, 0, 0], "axis": [0, 1, 0], "confidence": 0.5}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "cloud-1-3", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}, "fractureGroup": "cloud-1-3"}, "material": "cloud", "materialLayers": ["cloud"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.0, "microRoughness": 0.0, "bumpAmplitude": 0.0, "normalPattern": "", "displacementPattern": "", "occlusionPattern": "", "edgeWearPattern": "", "notes": ""}, "evidenceRefs": ["detail:cloud-pair"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(242, 237, 224, 1.0)", "secondaryAlbedo": "rgba(240, 224, 190, 1.0)", "materialClass": "fabric", "materialClassConfidence": 0.6, "evidenceRef": "detail:cloud-pair", "note": "registry has no terrain/vegetation class; nearest analogue"}};
  node_cloud_1_3_105.add(mesh_cloud_1_3_105);
  meshes["cloud-1-3"] = mesh_cloud_1_3_105;
  colliders["cloud-1-3"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["cloud-1-3"] ??= [];
  destructionGroups["cloud-1-3"].push(node_cloud_1_3_105);
  // repetition system "traced-trees" describes 24 parts that are already built individually; not instanced.
  // repetition system "crystal-set" describes 8 parts that are already built individually; not instanced.

  root.userData.sculptRuntime = { nodes, meshes, sockets, colliders, destructionGroups } satisfies ProceduralModelRuntime;
  root.userData.lookDevTargets = {"qualityPriority": "reference-fidelity", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "minimumTextureResolution": 1024, "preferredTextureResolution": 2048, "independentMapChannels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "referencePbrExtraction": {"requiredWhenSourceImagePresent": true, "targetThreshold": 0.7, "stopOnLowConfidence": true, "script": "forge/stage1_intake/extract_pbr_evidence.py", "acceptedLimitation": "single-image extraction is reference-derived inference, not exact photogrammetry"}, "mustAvoid": ["single flat albedo per material", "uniform roughness", "albedo texture reused as roughness/height/normal/AO", "single-frequency random noise", "plastic-looking smooth bark, stone, cloth, foliage, or aged material", "local color/detail described only in prose without material masks", "claiming exact PBR recovery when confidence is below the target threshold"]}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim or environment light", "exposure", "tone mapping", "background", "contact shadow"], "mustAvoid": ["ambient-only lighting", "flat value range", "missing contact shadow", "reference lighting copied without separating material readability"]}, "screenshotReview": ["Compare albedo palette and local color zones.", "Compare roughness/normal/bump response under light.", "Compare cavity dirt, edge wear, stains, moss, scratches, or other local masks.", "Compare key/fill/rim structure, exposure, tone mapping, background, and contact shadows.", "Capture a neutral-light render to verify material readability without reference lighting.", "Capture a grazing-light close-up to expose flat normals, uniform roughness, tiling, and plastic highlights.", "Capture a reference-matched render from the same camera framing as the source."]};
  root.userData.actionReadiness = {
    note: 'Use root.userData.sculptRuntime.nodes for transforms, sockets for attachments, colliders for physics proxies, and destructionGroups for breakable sets.',
  };
  return root;
}

export function createFloatingSkyIslandDioramaLookDevLights(
  mode: 'neutral' | 'grazing' | 'reference' = 'neutral',
): THREE.Group {
  const lights = new THREE.Group();
  lights.name = "Floating Sky Island Diorama look-dev lights";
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
  lights.userData.lightingFromPhoto = [{"type": "directional", "role": "key", "direction": [-0.55, 0.72, 0.42], "color": "#FFF1DC", "intensity": 3.0, "shadow": "soft PCF ground shadow and contact shadow under houses/trees", "note": "warm key from upper-left (observed highlight side)"}, {"type": "hemisphere", "role": "fill", "sky": "#CDEBE4", "ground": "#B39A6B", "intensity": 1.4, "note": "teal sky fill, warm bounce"}, {"type": "directional", "role": "rim", "direction": [0.6, 0.3, -0.7], "color": "#E8FFF6", "intensity": 0.6, "note": "cool back rim on crowns"}, {"type": "tone", "toneMapping": "Neutral (exposure 1.0)", "note": "tone mapping + ambient occlusion (SSAO/contact shadow) intent; teal background gradient"}];
  lights.userData.lookDevTargets = {"qualityPriority": "reference-fidelity", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "minimumTextureResolution": 1024, "preferredTextureResolution": 2048, "independentMapChannels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "referencePbrExtraction": {"requiredWhenSourceImagePresent": true, "targetThreshold": 0.7, "stopOnLowConfidence": true, "script": "forge/stage1_intake/extract_pbr_evidence.py", "acceptedLimitation": "single-image extraction is reference-derived inference, not exact photogrammetry"}, "mustAvoid": ["single flat albedo per material", "uniform roughness", "albedo texture reused as roughness/height/normal/AO", "single-frequency random noise", "plastic-looking smooth bark, stone, cloth, foliage, or aged material", "local color/detail described only in prose without material masks", "claiming exact PBR recovery when confidence is below the target threshold"]}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim or environment light", "exposure", "tone mapping", "background", "contact shadow"], "mustAvoid": ["ambient-only lighting", "flat value range", "missing contact shadow", "reference lighting copied without separating material readability"]}, "screenshotReview": ["Compare albedo palette and local color zones.", "Compare roughness/normal/bump response under light.", "Compare cavity dirt, edge wear, stains, moss, scratches, or other local masks.", "Compare key/fill/rim structure, exposure, tone mapping, background, and contact shadows.", "Capture a neutral-light render to verify material readability without reference lighting.", "Capture a grazing-light close-up to expose flat normals, uniform roughness, tiling, and plastic highlights.", "Capture a reference-matched render from the same camera framing as the source."]};
  return lights;
}

// PBR materials (clearcoat/iridescence/transmission/anisotropy) need an environment
// map to visually behave as intended — call this once per renderer and assign the
// result to scene.environment before rendering. No external HDR asset required.
export function createFloatingSkyIslandDioramaEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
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
export function frameFloatingSkyIslandDioramaCamera(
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
export function createFloatingSkyIslandDioramaPresentationComposer(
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

export function configureFloatingSkyIslandDioramaRenderer(renderer: THREE.WebGLRenderer): void {
  // Load-bearing for view-dependent finishes (anodized / Doppler): without ACES + sRGB
  // the environment reflection reads flat/washed instead of a believable metal response.
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
}

export function createFloatingSkyIslandDioramaInspectControls(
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
