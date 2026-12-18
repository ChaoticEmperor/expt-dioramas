"""Stage 2 of trace-to-shape: turn one traced 2D outline into a closed low-poly solid.

The outline is triangulated (coarse, so the result is faceted like the reference), then every vertex is pushed
toward and away from the camera ALONG ITS OWN PIXEL RAY by a thickness that grows with its distance from the
outline (round for foliage and clouds, ridged for rocks and crystals). Because vertices only move along their own
rays, the solid's outline from the reference camera is exactly the traced outline; from any other view it is a
plausible rounded body.

sculpt(mask, z_mid, profile, ...) -> dict(pos=[...], idx=[...], px=[...]) in world units
"""
import numpy as np, cv2
from scipy.spatial import Delaunay
import cam


def sculpt(mask, ox, oy, z_mid, profile='round', facet=None, depth_scale=1.0, z_tilt=None):
    """mask: bool crop; (ox, oy): crop origin in reference px; z_mid: view depth of the body's mid-plane.
    z_tilt: optional (dz/dpx, dz/dpy) so the mid-plane can lean (e.g. ground-hugging bushes)."""
    m = mask.astype(np.uint8)
    h_, w_ = m.shape
    pad = 4
    mp = np.zeros((h_ + 2 * pad, w_ + 2 * pad), np.uint8); mp[pad:-pad, pad:-pad] = m
    dt = cv2.distanceTransform(mp, cv2.DIST_L2, 5)
    dmax = float(dt.max())
    if dmax < 1.5: return None
    size = max(h_, w_)
    step = facet or max(5.0, min(60.0, size / 7.0))
    cs, _ = cv2.findContours(mp, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    c = max(cs, key=cv2.contourArea)
    c = cv2.approxPolyDP(c, max(1.2, step * 0.12), True)[:, 0, :].astype(float)
    # resample the outline at ~step/2.2 so the rim is smooth enough
    seg = np.linalg.norm(np.diff(np.vstack([c, c[:1]]), axis=0), axis=1)
    s = np.r_[0, np.cumsum(seg)]
    n = max(8, int(s[-1] / (step / 2.2)))
    t = np.linspace(0, s[-1], n, endpoint=False)
    cc = np.vstack([c, c[:1]])
    rim = np.stack([np.interp(t, s, cc[:, 0]), np.interp(t, s, cc[:, 1])], 1)
    # interior: jittered grid, kept a little inside the outline
    rng = np.random.default_rng(int(ox * 7 + oy * 13) % 2**31)
    gy, gx = np.mgrid[step / 2:mp.shape[0]:step, step / 2:mp.shape[1]:step]
    pts = np.stack([gx.ravel(), gy.ravel()], 1) + rng.uniform(-0.3, 0.3, (gx.size, 2)) * step
    pts = pts[(pts[:, 0] >= 0) & (pts[:, 1] >= 0) & (pts[:, 0] < mp.shape[1]) & (pts[:, 1] < mp.shape[0])]
    keep = dt[pts[:, 1].astype(int), pts[:, 0].astype(int)] > step * 0.35
    inner = pts[keep]
    P2 = np.vstack([rim, inner])
    if len(P2) < 4: return None
    tri = Delaunay(P2).simplices
    cen = P2[tri].mean(1)
    inside = mp[np.clip(cen[:, 1].astype(int), 0, mp.shape[0] - 1), np.clip(cen[:, 0].astype(int), 0, mp.shape[1] - 1)] > 0
    tri = tri[inside]
    if len(tri) == 0: return None
    # thickness from the distance to the outline (px), as a profile of the normalised distance
    d = np.where(np.arange(len(P2)) < len(rim), 0.0, dt[P2[:, 1].astype(int).clip(0, mp.shape[0] - 1), P2[:, 0].astype(int).clip(0, mp.shape[1] - 1)])
    u = np.clip(d / dmax, 0, 1)
    if profile == 'round': hpx = dmax * np.sqrt(np.clip(2 * u - u * u, 0, 1))
    elif profile == 'ridge': hpx = dmax * (0.25 * u + 0.75 * np.sqrt(np.clip(2 * u - u * u, 0, 1))) * 0.8
    elif profile == 'flat': hpx = dmax * np.clip(u * 3, 0, 1) * 0.5
    else: raise ValueError(profile)
    hpx = hpx * depth_scale
    px = P2[:, 0] - pad + ox; py = P2[:, 1] - pad + oy
    zc = z_mid if z_tilt is None else z_mid + z_tilt[0] * (px - px.mean()) + z_tilt[1] * (py - py.mean())
    zc = np.broadcast_to(zc, px.shape).astype(float)
    world_per_px = zc / cam.FY
    hz = hpx * world_per_px                       # thickness in view depth
    dr = cam.rays(px, py)
    front = cam.C[None] + dr * (zc - hz)[:, None]
    back = cam.C[None] + dr * (zc + hz)[:, None]
    nR = len(rim)
    # rim vertices shared: back sheet reuses them
    V = np.vstack([front, back[nR:]])
    bmap = np.r_[np.arange(nR), len(P2) + np.arange(len(P2) - nR)]
    F1 = tri.copy()
    # orient: front faces must face the camera, the back sheet the other way
    a, b, c_ = V[F1[:, 0]], V[F1[:, 1]], V[F1[:, 2]]
    nrm = np.cross(b - a, c_ - a)
    if (np.einsum('ij,ij->i', nrm, cam.C[None] - a) < 0).mean() > 0.5: F1 = F1[:, [0, 2, 1]]
    F2 = bmap[F1][:, [0, 2, 1]]
    return {'pos': V, 'idx': np.vstack([F1, F2]), 'px': np.vstack([np.stack([px, py], 1), np.stack([px, py], 1)[nR:]]), 'nfront': len(F1)}
