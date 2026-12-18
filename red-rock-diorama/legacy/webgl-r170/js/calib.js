// Camera calibration against the reference image (735 x 554 px).
// Measured from the slab's cut edges in the reference: an orthographic view,
//   top-front corner (10, 0, 10)  -> pixel (352, 514)
//   +1 world x                    -> (+23.0, +11.55) px
//   +1 world z                    -> (-23.0, +11.75) px
//   +1 world y                    -> (0, -28.0) px
// => elevation 30.5 deg, azimuth 45 deg, 32.5 px per world unit.
export const REF_W = 735, REF_H = 554;
export const VIEW_DIR = [0.6094, 0.5071, 0.6094];        // from target toward camera
export const TARGET = [0.254, 0, -0.42];                  // world point at the reference image centre
export const FRUSTUM_H = REF_H / 32.5;                    // world units visible vertically
const RISE = 0.6094 / 0.5071;                             // xz shift per unit of height along a view ray

// world (x, z) on the plane y = h that the reference pixel (px, py) shows
export function pixelToWorld(px, py, h = 0) {
  const dx = px - 352, dy = py + 28.0 * h - 514;
  const Z = (dy - 0.5022 * dx) / 23.3;
  const X = Z + dx / 23.0;
  return [10 + X, 10 + Z];
}

// march a view ray down through a height function; returns the first surface hit [x, y, z]
export function pixelHit(px, py, surface, top = 13, bottom = -1) {
  let prev = null;
  for (let h = top; h >= bottom; h -= 0.03) {
    const [x, z] = pixelToWorld(px, py, h);
    const s = surface(x, z);
    if (h <= s) {
      if (!prev) return [x, s, z];
      return [x, Math.max(s, h), z];
    }
    prev = [x, h, z];
  }
  const [x, z] = pixelToWorld(px, py, bottom);
  return [x, bottom, z];
}
export { RISE };
