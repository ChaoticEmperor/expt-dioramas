// The map, traced from the reference's top view (calib.js). Every outline is given in top-view panel pixels
// together with the world height its pixels sit at, and converted to world x/z through the calibrated camera.
//
// Datum: the white floor is y = 0, the lake surface is WL. Rock heights read off the left view are measured from
// the waterline, so a tier "h" stands at WL + h.
import { px2w } from './calib.js';
import { makeNoise2D } from './noise.js';

export const WL = 0.25;                      // lake surface
export const BOUNDS = { x0: -19, x1: 19, z0: -18, z1: 13.5 };

const conv = (pts, h) => pts.map(([px, py, hh]) => px2w(px, py, WL + (hh ?? h)));

// closed Catmull-Rom through traced points, so outlines are smooth curves, not polylines
function smoothClosed(P, k = 5) {
  const out = [], n = P.length;
  for (let i = 0; i < n; i++) {
    const p0 = P[(i - 1 + n) % n], p1 = P[i], p2 = P[(i + 1) % n], p3 = P[(i + 2) % n];
    for (let s = 0; s < k; s++) {
      const t = s / k, t2 = t * t, t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  return out;
}

// ---------------------------------------------------------------- lake (where the water meets the floor)
export const LAKE = smoothClosed(conv([
  [1215, 490], [1216, 534], [1209, 569], [1194, 603], [1173, 633], [1147, 660], [1116, 682], [1080, 699], [1042, 710],
  [999, 713], [960, 714], [914, 718], [876, 723], [843, 728], [812, 732], [783, 736], [755, 740], [727, 744], [700, 749],
  [660, 757], [620, 765], [584, 772], [560, 776], [527, 778], [496, 781], [462, 783], [430, 783], [400, 781], [369, 777],
  [331, 767], [297, 751], [264, 731], [233, 707], [209, 678], [192, 645], [183, 608], [184, 575], [190, 540], [202, 500],
  [222, 460], [250, 420], [300, 380], [380, 345], [460, 305], [530, 262], [575, 228], [600, 212], [630, 192], [660, 180],
  [690, 168], [720, 160], [760, 150], [811, 135], [852, 137], [894, 143], [935, 155], [975, 174], [1012, 198], [1046, 209],
  [1078, 232], [1115, 262], [1150, 300], [1182, 350], [1203, 410], [1213, 455],
], -WL), 4);

// ---------------------------------------------------------------- island ground (sand, soil), at the waterline
// Generous under the rock (the tiers cover it); exact where sand meets water: the beach, the spit, the right beach.
export const LAND = conv([
  [168, 548], [182, 582], [210, 600], [240, 622], [285, 630], [312, 612], [322, 575], [328, 540], [345, 505],
  [400, 500], [470, 500], [520, 494], [560, 492], [600, 486], [650, 476], [700, 472], [740, 482], [768, 500], [788, 528],
  [800, 562], [812, 592], [826, 616], [832, 652], [840, 684], [862, 692], [892, 688], [915, 670], [938, 648], [956, 626],
  [962, 600], [950, 578], [932, 556], [926, 528], [934, 500], [955, 478], [985, 466], [1008, 460], [1020, 490],
  [1045, 520], [1080, 530], [1110, 538], [1140, 522], [1175, 508], [1205, 498], [1220, 482], [1226, 455], [1215, 420],
  [1188, 382], [1150, 352], [1110, 332], [1075, 312], [1040, 300], [1000, 298], [950, 296], [910, 290], [885, 285],
  [862, 290], [838, 312], [812, 330], [782, 344], [742, 350], [705, 345], [678, 334], [655, 314], [632, 287],
  [612, 258], [596, 240], [572, 252], [545, 268], [505, 290], [450, 305], [400, 310], [340, 312], [300, 318], [270, 330],
  [240, 345], [210, 368], [188, 400], [172, 440], [165, 500],
], 0.1);

// low mounds of soil and grass that the land rises into: [px, py, height above the waterline, radius in world units]
const MOUNDS = [
  [810, 330, 2.5, 3.2], [860, 310, 2.8, 2.4], [760, 345, 1.6, 2.4], [560, 370, 1.5, 2.6], [610, 400, 1.0, 2.2],
  [880, 420, 1.1, 2.0], [930, 400, 1.2, 1.8], [1000, 400, 1.6, 1.6], [520, 300, 2.4, 2.6], [470, 250, 3.0, 2.8],
  [330, 260, 3.0, 3.0], [230, 380, 1.4, 2.2], [1110, 300, 3.0, 2.6],
];
// mound centres are given at their own height
export const MOUND_W = MOUNDS.map(([px, py, h, r]) => [...px2w(px, py, WL + h), h, r]);

// ---------------------------------------------------------------- granite tiers
// Each tier: the outline of its top face as the top view shows it, and its height above the waterline. The rock
// is the maximum of all tiers (vertical walls); the worker cuts it into jointed blocks and rounds them.
const TIERS_PX = [
  // left tor: nested levels, widths from the left view, front edges and back extents from the top view
  { h: 9.5, yaw: 0.1, pts: [[350, 262], [385, 246], [440, 245], [455, 262], [452, 300], [425, 308], [380, 304], [352, 292]] },
  { h: 8.4, yaw: 0.1, pts: [[340, 240], [372, 224], [448, 226], [470, 246], [472, 300], [458, 322], [400, 326], [344, 318], [338, 280]] },
  { h: 6.1, yaw: 0.1, pts: [[312, 248], [350, 226], [462, 228], [490, 250], [494, 320], [484, 362], [400, 368], [318, 362], [310, 320]] },
  { h: 7.2, yaw: 0.1, pts: [[330, 232], [370, 214], [450, 216], [478, 236], [482, 300], [470, 340], [400, 346], [338, 338], [328, 290]] },
  { h: 5.0, yaw: 0.1, pts: [[300, 262], [340, 238], [465, 240], [488, 262], [492, 330], [480, 385], [400, 392], [310, 388], [298, 340]] },
  { h: 4.0, yaw: 0.1, pts: [[315, 360], [478, 362], [488, 395], [476, 428], [400, 435], [330, 428], [312, 400]] },
  { h: 3.3, yaw: 0.1, pts: [[470, 345], [520, 335], [545, 355], [548, 420], [535, 470], [490, 475], [470, 440]] },
  { h: 2.6, yaw: 0.1, pts: [[235, 330], [285, 320], [300, 380], [290, 440], [240, 450], [220, 400]] },
  { h: 1.6, yaw: 0.1, pts: [[170, 420], [230, 395], [300, 400], [330, 425], [400, 435], [480, 445], [530, 462], [522, 480], [440, 480], [350, 478], [320, 470], [250, 465], [190, 468], [165, 450]] },
  // left front rocks
  { h: 2.2, yaw: 0.25, pts: [[258, 475], [300, 470], [330, 480], [332, 515], [315, 530], [270, 525], [255, 500]] },
  { h: 1.2, yaw: 0.35, pts: [[215, 575], [260, 560], [300, 565], [322, 590], [318, 615], [290, 625], [245, 622], [220, 605]] },
  { h: 1.6, yaw: 0.3, pts: [[175, 500], [215, 488], [255, 498], [262, 540], [240, 575], [200, 580], [170, 560], [165, 525]] },
  { h: 0.6, pts: [[140, 540], [160, 535], [170, 548], [158, 560], [143, 556]], boulder: true },
  // right massif
  { h: 8.4, yaw: -0.08, pts: [[945, 212], [975, 196], [1015, 190], [1045, 200], [1052, 225], [1035, 250], [985, 255], [950, 245]] },
  { h: 7.5, yaw: -0.08, pts: [[925, 232], [955, 216], [1045, 214], [1066, 236], [1062, 300], [1040, 326], [985, 330], [935, 322], [922, 290]] },
  { h: 6.5, yaw: -0.08, pts: [[895, 250], [935, 228], [1060, 224], [1086, 248], [1084, 305], [1060, 335], [1000, 350], [925, 350], [893, 318]] },
  { h: 4.5, yaw: -0.08, pts: [[875, 260], [905, 250], [912, 340], [880, 345], [868, 300]] },
  { h: 5.0, yaw: -0.08, pts: [[1060, 240], [1110, 250], [1160, 280], [1180, 320], [1130, 322], [1080, 300]] },
  { h: 3.2, yaw: -0.08, pts: [[880, 330], [1000, 345], [1010, 385], [960, 395], [900, 390], [875, 365]] },
  { h: 3.8, yaw: -0.05, pts: [[1040, 300], [1110, 290], [1160, 300], [1200, 330], [1230, 380], [1238, 430], [1210, 455], [1150, 470], [1090, 480], [1050, 470], [1030, 420], [1035, 350]] },
  { h: 1.5, yaw: 0.2, pts: [[1000, 450], [1040, 440], [1060, 470], [1055, 510], [1030, 515], [1005, 495]] },
  // the spit's flat slabs
  { h: 0.55, yaw: 0.3, pts: [[835, 615], [880, 605], [930, 612], [958, 600], [960, 625], [935, 650], [905, 675], [880, 690], [845, 688], [830, 660]], slab: true },
  { h: 0.75, yaw: 0.5, pts: [[892, 540], [930, 545], [958, 575], [955, 605], [925, 608], [895, 590]], slab: true },
  // boulders
  { h: 2.1, pts: [[720, 95], [755, 80], [790, 85], [808, 110], [800, 130], [760, 135], [725, 125]], boulder: true },
  { h: 1.1, pts: [[388, 775], [410, 768], [438, 772], [445, 795], [425, 800], [395, 795]], boulder: true },
  { h: 1.7, pts: [[588, 728], [620, 715], [690, 714], [718, 730], [712, 748], [650, 752], [600, 748]], boulder: true },
  { h: 2.3, pts: [[950, 750], [985, 738], [1040, 738], [1062, 758], [1055, 775], [1000, 778], [955, 770]], boulder: true },
];
export const TIERS = TIERS_PX.map((t) => ({ ...t, top: WL + t.h, poly: conv(t.pts, t.h) }));

// ---------------------------------------------------------------- grass and moss (top-view px at a height)
const GRASS_PX = [
  { h: 3.3, pts: [[440, 420], [470, 410], [500, 425], [490, 445], [450, 450]] },
  { h: 2.2, pts: [[262, 478], [300, 472], [322, 490], [300, 505], [270, 500]] },
  { h: 1.6, pts: [[180, 505], [215, 498], [240, 510], [230, 530], [190, 530]] },
  { h: 1.2, pts: [[225, 560], [260, 555], [275, 575], [250, 590], [228, 582]] },
  { h: 3.8, pts: [[1050, 330], [1120, 320], [1190, 345], [1222, 395], [1215, 430], [1150, 440], [1080, 445], [1045, 410]] },
  { h: 2.4, pts: [[740, 335], [800, 315], [860, 300], [900, 330], [880, 370], [820, 380], [760, 365]] },
  { h: 1.3, pts: [[515, 380], [560, 360], [620, 380], [650, 410], [600, 440], [540, 430]] },
  { h: 8.4, pts: [[1000, 192], [1030, 190], [1040, 205], [1010, 212]] },
  { h: 6.5, pts: [[1040, 240], [1080, 245], [1090, 270], [1060, 275]] },
  { h: 1.6, pts: [[190, 420], [240, 405], [260, 430], [215, 445]] },
];
export const GRASS = GRASS_PX.map((g) => conv(g.pts, g.h));

// scree fields (loose slabs on the sand), at the ground
export const SCREE = [
  conv([[590, 330], [650, 330], [700, 360], [740, 370], [720, 420], [690, 460], [640, 470], [600, 460], [575, 420], [560, 380]], 0.5),
  conv([[740, 360], [800, 375], [860, 400], [900, 450], [930, 500], [930, 560], [900, 600], [860, 620], [830, 600], [800, 540], [780, 480], [745, 430]], 0.4),
  conv([[930, 380], [1000, 380], [1010, 430], [980, 460], [940, 450]], 0.6),
  conv([[520, 470], [570, 465], [580, 500], [535, 505]], 0.2),
];
// dark stones lying on the bed in the shallows: [px, py, size] at the bed (~0.15 below the surface)
export const SUNK_PX = [
  [555, 500, 0.35], [575, 492, 0.25], [592, 505, 0.3], [610, 520, 0.4], [638, 510, 0.3], [660, 525, 0.45], [585, 530, 0.3],
  [620, 545, 0.35], [650, 560, 0.3], [700, 500, 0.25], [712, 530, 0.3], [740, 520, 0.35], [760, 555, 0.3], [735, 575, 0.3],
  [768, 595, 0.25], [790, 630, 0.3], [796, 672, 0.3], [960, 525, 0.35], [985, 520, 0.3], [1000, 545, 0.35],
  // the submerged block field in front of the left tor (the reference's darkest water)
  [352, 590, 1.3], [392, 600, 1.1], [432, 588, 1.0], [418, 632, 1.3], [372, 648, 1.0], [452, 640, 0.9],
  [395, 680, 0.8], [338, 625, 0.7], [470, 600, 0.7], [482, 668, 0.6], [345, 680, 0.6], [430, 705, 0.5],
  [500, 625, 0.5], [318, 600, 0.6],
  [1005, 625, 0.6], [1020, 645, 0.5], [1080, 590, 0.45], [990, 690, 0.35], [1000, 560, 0.45],
];
// dark holes in the bed (deep water) [px, py, rx, rz] at the bed
export const HOLES_PX = [
  [720, 245, 1.2, 0.6], [755, 270, 1.5, 0.8], [700, 285, 0.6, 0.4], [770, 230, 0.4, 0.3], [690, 210, 0.5, 0.3],
  [1020, 600, 1.8, 1.4], [1090, 620, 1.6, 1.4], [600, 650, 2.6, 1.8],
  [1080, 560, 1.2, 1.0], [300, 690, 1.4, 1.0], [700, 690, 2.0, 1.2], [960, 670, 1.6, 1.0], [850, 250, 1.0, 0.7],
];

// ---------------------------------------------------------------- geometry helpers
export function inPoly(x, z, P) {
  let inside = false;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, zi] = P[i], [xj, zj] = P[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
// signed distance to a polygon: > 0 inside
export function polyDist(x, z, P) {
  let d = Infinity;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [ax, az] = P[j], [bx, bz] = P[i];
    const ex = bx - ax, ez = bz - az, wx = x - ax, wz = z - az;
    const t = Math.max(0, Math.min(1, (wx * ex + wz * ez) / (ex * ex + ez * ez)));
    d = Math.min(d, Math.hypot(wx - ex * t, wz - ez * t));
  }
  return inPoly(x, z, P) ? d : -d;
}

const nA = makeNoise2D(11), nB = makeNoise2D(12);
const HOLES = HOLES_PX.map(([px, py, rx, rz]) => [...px2w(px, py, -0.6), rx, rz]);

// the island ground (and lake bed) height; null outside both (the floor shows there)
export function groundAt(x, z) { return groundFrom(x, z, polyDist(x, z, LAND), polyDist(x, z, LAKE)); }
// the same, from precomputed signed distances to the island (dl) and the lake (dw) outlines
export function groundFrom(x, z, dl, dw) {
  const wob = 0.12 * nA(x * 0.6, z * 0.6);
  if (dl > 0) {                                               // land: beach rising inland, into the mounds
    let g = WL + 0.06 + 0.4 * Math.min(1, dl / 1.6) + wob * Math.min(1, dl);
    for (const [mx, mz, h, r] of MOUND_W) {
      const d = Math.hypot(x - mx, z - mz) / r;
      // mounds fade out toward every shoreline, so the island never ends in a soil bank
      if (d < 1.6) g = Math.max(g, WL + h * Math.exp(-d * d * 1.4) * Math.min(1, Math.max(0, dl) / 1.8) + 0.05);
    }
    // outside the lake the island meets the floor: taper down to it instead of ending in a wall
    if (dw < 0.6) g *= Math.min(1, Math.max(0, (dl + 0.05) / 1.4)) * Math.min(1, Math.max(0.15, (dw + 0.6) / 1.2));
    return g;
  }
  if (dw < 0) return 0;                                       // the floor (outside the lake and the island)
  // the lake bed: shelves down from the shore, deeper toward the middle, with dark holes
  const off = -dl;
  // continuous with the beach at the waterline (a jump there drew the shore as a saw-tooth on the grid)
  let bed = WL + 0.06 - 0.22 * Math.min(1, off / 0.5) - 1.45 * Math.pow(Math.min(1, off / 5.5), 0.75) + 0.1 * nB(x * 0.35, z * 0.35) * Math.min(1, off);
  for (const [hx, hz, rx, rz] of HOLES) {
    const d = Math.hypot((x - hx) / rx, (z - hz) / rz);
    if (d < 1.5) bed -= 1.3 * Math.exp(-d * d * 2.0);
  }
  bed = Math.max(bed, -2.6 * dw);                             // up to the floor at the lake's outer rim
  return bed;
}

// rock top from the tiers; -99 where there is no rock
export function rockAt(x, z) {
  let t = -99;
  for (const tier of TIERS) if (tier.top > t && inPoly(x, z, tier.poly)) t = tier.top;
  return t;
}
export function tierAt(x, z) {
  let best = null;
  for (const tier of TIERS) if ((!best || tier.top > best.top) && inPoly(x, z, tier.poly)) best = tier;
  return best;
}
const GRASS_BOX = GRASS.map((P) => P.reduce((b, [x, z]) => [Math.min(b[0], x), Math.max(b[1], x), Math.min(b[2], z), Math.max(b[3], z)], [1e9, -1e9, 1e9, -1e9]));
export function grassAt(x, z) {
  let g = 0;
  GRASS.forEach((P, i) => {
    const b = GRASS_BOX[i];
    if (x < b[0] - 0.5 || x > b[1] + 0.5 || z < b[2] - 0.5 || z > b[3] + 0.5) return;
    const d = polyDist(x, z, P); if (d > -0.5) g = Math.max(g, Math.min(1, (d + 0.5) / 0.7));
  });
  return g;
}
export const inLake = (x, z) => inPoly(x, z, LAKE);
export const onLand = (x, z) => inPoly(x, z, LAND);
