// Camera calibration against the reference sheet (reference/reference.png, 2688 x 1512, four panels).
//
// The TOP view (panel 0..1344 x 0..820) and the LEFT view (panel 0..1344 x 900..1420) share the azimuth and the
// horizontal scale: the front boulders are 135 / 133 px wide in both and the gaps between them agree within a few px.
// So the plan is traced in the top view and the heights are read off the left view (a near-level front elevation).
//
//   top view:  orthographic, azimuth 0 (camera on the +z side), elevation E, S px per world unit,
//              world (0, 0, 0) at panel pixel (CX, CY)
//              px = CX + S x            py = CY + S (z sin E - y cos E)
//   left view: orthographic, same azimuth and scale, elevation 8 deg (from the water band's thickness)
//
// E: pines read 0.63-0.65 as tall in the top view as in the left view (cos E => 50 deg), the left tor's front
// needs a setback that a steeper view gives (=> ~57 deg): 55 deg is the compromise, checked by overlay.
export const S = 30;
export const E = 55 * Math.PI / 180;
export const CX = 700, CY = 520;
const cE = Math.cos(E), sE = Math.sin(E);

// world (x, z) at height y that the top-view pixel (px, py) shows
export function px2w(px, py, y = 0) {
  return [(px - CX) / S, ((py - CY) / S + y * cE) / sE];
}
// top-view pixel of a world point
export function w2px(x, y, z) {
  return [CX + S * x, CY + S * (z * sE - y * cE)];
}

// march a top-view pixel's ray down onto a surface: the first point where the ray is at or below the surface
export function pixelHit(px, py, surface, top = 14, bottom = -2) {
  for (let y = top; y >= bottom; y -= 0.02) {
    const [x, z] = px2w(px, py, y);
    const s = surface(x, z);
    if (y <= s) return [x, s, z];
  }
  const [x, z] = px2w(px, py, bottom);
  return [x, bottom, z];
}

// the reference views as cameras: panel size in px and how to place the camera
export const VIEWS = {
  top:   { w: 1344, h: 820, ortho: true, el: 55, az: 0, center: [672, 410] },
  left:  { w: 1344, h: 520, ortho: true, el: 8, az: 0, origin: [730, 436] },        // world (0,0,0) -> panel px
  // the right view is not consistent with the others (the front boulders move); fitted by eye on the island
  right: { w: 1344, h: 520, ortho: true, el: 8, az: -18, origin: [760, 432] },
  persp: { w: 1344, h: 820, ortho: false, el: 30, az: -2, fov: 26, target: [0.0, 1.4, -2.6], dist: 56 },
};
export const cosE = cE, sinE = sE;
