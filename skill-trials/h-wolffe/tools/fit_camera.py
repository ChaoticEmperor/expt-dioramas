"""Fit the camera and the island's top outline to the reference's visible grass rim.

The reference is one AI image, so the camera is unknown. The grass top is a flat rounded rectangle; its visible front
rim (extracted by colour: lowest grass pixel with cliff right below it) and its left/right extremes pin the camera's
azimuth, elevation, distance and the rectangle's proportions for a fixed field of view. The long half-size is fixed
(A = 13 units) to set the scale.

    ../tools-venv/bin/python tools/fit_camera.py   -> prints JSON for js/calib.js and writes a check image
"""
import json, sys
import numpy as np, cv2
from scipy.optimize import minimize

REF = 'reference/reference.png'
W, H = 2626, 1472
FOV = 30.0                       # vertical, degrees (the image reads as a long lens; trades off with distance)
A = 13.0                         # long half-size of the top (along world x), sets the scale

def rim_points():
    im = cv2.imread(REF)
    hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV).astype(int)
    h, s, v = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    grass = (h >= 30) & (h <= 44) & (s > 110) & (v > 140)
    cliff = (h >= 5) & (h <= 22) & (s > 60) & (v > 90) & (v < 235)
    pts = []
    for x in range(1180, 2330, 6):               # the front-right edge: unobstructed
        ys = np.where(grass[:, x])[0]
        for y in ys[::-1]:
            if cliff[y + 5:y + 60, x].mean() > 0.5: pts.append((x, y)); break
    pts = np.array(pts, float)
    med = np.array([np.median(pts[max(0, i - 6):i + 7, 1]) for i in range(len(pts))])
    pts = pts[np.abs(pts[:, 1] - med) < 18]
    return pts

# hand-read from the reference (full-res px): the far-left rim corner and the near (front) corner
LEFT = (585, 735)
FRONT = (1190, 1062)
RIGHT = (2322, 705)
BACK = (1710, 350)      # hidden behind trees: from the parallelogram the visible edges make (front->right ~ left->back)

def camera(p):
    az, el, dist, tx, tz = p[:5]
    a, e = np.radians(az), np.radians(el)
    d = np.array([np.sin(a) * np.cos(e), np.sin(e), np.cos(a) * np.cos(e)])
    T = np.array([tx, -3.0, tz])
    C = T + d * dist
    f = -d                                       # forward
    r = np.cross(f, [0, 1, 0]); r /= np.linalg.norm(r)
    u = np.cross(r, f)
    fy = (H / 2) / np.tan(np.radians(FOV) / 2)
    return C, r, u, f, fy

def project(p, X):
    C, r, u, f, fy = camera(p)
    Y = X - C
    z = Y @ f
    return np.stack([W / 2 + fy * (Y @ r) / z, H / 2 - fy * (Y @ u) / z], 1)

def outline(B, rad, n=400):
    """rounded rectangle |x| <= A, |z| <= B with corner radius rad, on y = 0"""
    t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    c, s = np.cos(t), np.sin(t)
    # superellipse approximates a rounded rectangle; exponent from the radius
    k = 2 + 18 * (1 - min(rad / min(A, B), 1))
    x = A * np.sign(c) * np.abs(c) ** (2 / k); z = B * np.sign(s) * np.abs(s) ** (2 / k)
    return np.stack([x, np.zeros_like(x), z], 1)

def loss(q, pts):
    """three visible corners of the sharp rectangle (front = (-A, B), right = (A, B), left = (-A, -B)) land on the
    hand-read corner pixels; six equations, six unknowns at a fixed fov"""
    global FOV
    p, B = q[:5], q[5]
    FOV = q[6]
    if not (1 < B < A * 1.5 and 5 < q[1] < 70 and 10 < q[2] < 400 and 8 < FOV < 60): return 1e9
    P = project(p, np.array([[-A, 0, B], [A, 0, B], [-A, 0, -B], [A, 0, -B]]))
    d = 0
    for got, want in zip(P, (FRONT, RIGHT, LEFT, BACK)):
        d += (got[0] - want[0]) ** 2 + (got[1] - want[1]) ** 2
    return d / 100

if __name__ == '__main__':
    pts = rim_points()
    best = None
    for az0 in (-50, -36, -25):
        for el0 in (22, 28, 35):
            q0 = np.array([az0, el0, 60, 0, 0, 8.8, 30])
            r = minimize(loss, q0, args=(pts,), method='Nelder-Mead', options={'maxiter': 6000, 'xatol': 1e-3, 'fatol': 1e-4})
            if best is None or r.fun < best.fun: best = r
    q = best.x
    loss(q, pts)
    P = project(q[:5], outline(q[5], 2.5))
    res = {'fov': round(FOV, 2), 'az': round(q[0], 3), 'el': round(q[1], 3), 'dist': round(q[2], 3), 'target': [round(q[3], 3), -3.0, round(q[4], 3)],
           'A': A, 'B': round(q[5], 3), 'loss': round(best.fun, 3), 'rimPoints': len(pts)}
    D = np.sqrt(((pts[:, None, :] - P[None, :, :]) ** 2).sum(-1)).min(1)
    res['rimErrPx'] = [round(float(np.median(D)), 1), round(float(np.percentile(D, 90)), 1)]
    print(json.dumps(res))
    im = cv2.imread(REF)
    for x, y in pts.astype(int): cv2.circle(im, (x, y), 6, (0, 0, 255), -1)
    cv2.polylines(im, [P.astype(np.int32)], True, (255, 255, 0), 3)
    for c in (LEFT, FRONT, RIGHT, BACK): cv2.circle(im, c, 12, (255, 0, 255), 3)
    out = sys.argv[1] if len(sys.argv) > 1 else 'fit_camera.png'
    cv2.imwrite(out, cv2.resize(im, (1313, 736)))
