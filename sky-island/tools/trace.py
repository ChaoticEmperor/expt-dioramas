"""Trace the reference image into a layout the procedural scene is built from (no generated geometry).

A fixed, plausible camera (the reference is an AI image: its perspective is not consistent enough to solve one
exactly, see fit_camera.py) maps every reference pixel to a ray; rays are intersected with the island's top plane
(y = 0) or with the cliff below a rim point. From the reference we read:
  - the grass-top outline (visible rim by colour, hidden back edges completed as a parallelogram, then rounded)
  - the cliff depth under each rim point (lowest cliff/crystal pixel in that column)
  - a plan-space path mask (path-coloured pixels projected onto the ground), written as a PNG
  - tree crowns (connected blobs of tree green), with height and crown size
  - hand-read ground points of the cottages, mountain, rocks, table, bench, pond, parasol tree, garden
  - mean colours of grass, path, cliff, foliage, rock, crystal, cloud, sky (for material calibration)
Writes js/traced.js and traced/paths.png, plus an overlay check image.

    ../tools-venv/bin/python tools/trace.py [check.png]
"""
import json, sys
import numpy as np, cv2

REF = 'reference/reference.png'
W, H = 2626, 1472
CAM = {'fov': 22.0, 'az': -36.0, 'el': 28.0, 'dist': 69.0, 'target': [0.0, 0.0, 0.0]}

# ------------------------------------------------------------------ camera (matches three.js PerspectiveCamera.lookAt)
def basis():
    a, e = np.radians(CAM['az']), np.radians(CAM['el'])
    d = np.array([np.sin(a) * np.cos(e), np.sin(e), np.cos(a) * np.cos(e)])
    T = np.array(CAM['target'], float)
    C = T + d * CAM['dist']
    f = -d
    r = np.cross(f, [0, 1, 0]); r /= np.linalg.norm(r)
    u = np.cross(r, f)
    fy = (H / 2) / np.tan(np.radians(CAM['fov']) / 2)
    return C, r, u, f, fy
C, Rv, Uv, Fv, FY = basis()

def w2p(X):
    X = np.atleast_2d(X).astype(float)
    Y = X - C; z = Y @ Fv
    return np.stack([W / 2 + FY * (Y @ Rv) / z, H / 2 - FY * (Y @ Uv) / z], 1)

def ray(px, py):
    d = Fv + Rv * (px - W / 2) / FY - Uv * (py - H / 2) / FY
    return d / np.linalg.norm(d)

def p2plane(px, py, y=0.0):
    d = ray(px, py)
    t = (y - C[1]) / d[1]
    return C + d * t

def height_above(ground, py_top):
    """world height of a vertical segment from a ground point up to image row py_top"""
    lo, hi = 0.0, 40.0
    for _ in range(40):
        m = (lo + hi) / 2
        if w2p(ground + [0, m, 0])[0, 1] > py_top: lo = m
        else: hi = m
    return (lo + hi) / 2

# ------------------------------------------------------------------ masks
im = cv2.imread(REF)
rgb = cv2.cvtColor(im, cv2.COLOR_BGR2RGB)
hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV).astype(int)
Hh, Ss, Vv = hsv[..., 0], hsv[..., 1], hsv[..., 2]
f = rgb.astype(np.float32) / 255
sky = ((f[..., 2] - f[..., 0]) > 0.10) & ((f[..., 1] - f[..., 0]) > 0.08) & (np.abs(f[..., 1] - f[..., 2]) < 0.16)
grass = (Hh >= 30) & (Hh <= 44) & (Ss > 110) & (Vv > 140)
cliff = (Hh >= 5) & (Hh <= 22) & (Ss > 60) & (Vv > 90) & (Vv < 235)
path = (Hh >= 12) & (Hh <= 26) & (Ss >= 55) & (Ss <= 165) & (Vv >= 125) & (Vv <= 245)
treeg = (Hh >= 33) & (Hh <= 52) & (Ss > 120) & (Vv > 50)
light = (Ss < 45) & (Vv > 170) & ~sky                     # crystals, clouds, parasol, pale roof

# ------------------------------------------------------------------ the outline
LEFT, FRONT, RIGHT = np.array([585, 735.]), np.array([1190, 1062.]), np.array([2322, 705.])
BACK = LEFT + (RIGHT - FRONT)                              # hidden: complete the parallelogram

def rim_scan(x0, x1, step=6, ref_line=None, tol=45):
    pts = []
    for x in range(int(x0), int(x1), step):
        ys = np.where(grass[:, x])[0]
        for y in ys[::-1]:
            if cliff[y + 5:y + 60, x].mean() > 0.5:
                if ref_line is None or abs(y - ref_line(x)) < tol: pts.append((x, y))
                break
    return np.array(pts, float)

lineFL = lambda x: LEFT[1] + (FRONT[1] - LEFT[1]) * (x - LEFT[0]) / (FRONT[0] - LEFT[0])
lineFR = lambda x: FRONT[1] + (RIGHT[1] - FRONT[1]) * (x - FRONT[0]) / (RIGHT[0] - FRONT[0])
xs_ = np.arange(LEFT[0] + 30, FRONT[0] - 20, 30.0)
fl = np.stack([xs_, lineFL(xs_) + 18 * np.sin(np.pi * (xs_ - LEFT[0]) / (FRONT[0] - LEFT[0]))], 1)   # hidden by trees: straight, bowed out
fr = rim_scan(FRONT[0] + 10, RIGHT[0] - 6, ref_line=lambda x: lineFR(x) + 40, tol=80)

def smooth_pts(p, k=5):
    if len(p) < k: return p
    out = p.copy()
    for i in range(len(p)):
        out[i, 1] = np.median(p[max(0, i - k):i + k + 1, 1])
    return out
fr = smooth_pts(fr)

# plan points: visible rim back-projected; hidden back edges straight in plan
def plan(px): return p2plane(px[0], px[1])[[0, 2]]
front_chain = [LEFT] + list(fl) + [FRONT] + list(fr) + [RIGHT]
P = [plan(p) for p in front_chain]
HIDDEN_BACK = [(2150, 560), (1960, 455), (1700, 345), (1300, 290), (950, 330), (690, 450), (600, 590)]
for q in HIDDEN_BACK: P.append(plan(np.array(q, float)))
P = np.array(P)
# resample evenly and round the corners (Chaikin)
def resample(poly, n):
    seg = np.r_[np.linalg.norm(np.diff(np.vstack([poly, poly[:1]]), axis=0), axis=1)]
    s = np.r_[0, np.cumsum(seg)]
    t = np.linspace(0, s[-1], n, endpoint=False)
    closed = np.vstack([poly, poly[:1]])
    return np.stack([np.interp(t, s, closed[:, 0]), np.interp(t, s, closed[:, 1])], 1)
P = resample(P, 240)
for _ in range(3):
    Q = []
    for i in range(len(P)):
        a, b = P[i], P[(i + 1) % len(P)]
        Q += [a * 0.75 + b * 0.25, a * 0.25 + b * 0.75]
    P = np.array(Q)
P = resample(P, 360)
center = P.mean(0)

# ------------------------------------------------------------------ cliff depth under the front rim
BODY = cv2.morphologyEx((~sky & ~light).astype(np.uint8), cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))).astype(bool)
depth = []
for (px, py) in front_chain[1:-1:2]:
    col_x = int(px)
    col = np.where(BODY[int(py):, col_x])[0]
    if len(col) == 0: continue
    bottom = int(py) + int(col.max())                      # the lowest solid pixel in the column (cliff and its trees)
    g = p2plane(px, py)
    # depth D such that (g.x, -D, g.z) lands on the bottom row
    lo, hi = 0.0, 40.0
    for _ in range(40):
        m = (lo + hi) / 2
        if w2p(g + [0, -m, 0])[0, 1] < bottom: lo = m
        else: hi = m
    depth.append([float(g[0]), float(g[2]), round((lo + hi) / 2, 2), bottom >= H - 3])

# ------------------------------------------------------------------ hand-read ground points (full-res px)
HAND = {
    'cabin':   {'px': [935, 600], 'top': 330, 'w': [800, 1045]},       # stilts' foot; roof ridge top; roof span
    'cottage': {'px': [1690, 760], 'top': 470, 'w': [1540, 1800]},
    'annex':   {'px': [1855, 800], 'top': 600, 'w': [1780, 1930]},
    'mountain': {'px': [1500, 420], 'top': 25, 'w': [1340, 1640]},
    'rockL1':  {'px': [840, 665], 'top': 535, 'w': [770, 910]},
    'rockL2':  {'px': [750, 530], 'top': 430, 'w': [700, 800]},
    'rockR':   {'px': [1965, 690], 'top': 470, 'w': [1880, 2060]},
    'table':   {'px': [1365, 625], 'top': 585, 'w': [1335, 1395]},
    'bench':   {'px': [1470, 600], 'top': 580, 'w': [1445, 1500]},
    'pond':    {'px': [1370, 915], 'top': 905, 'w': [1335, 1405]},
    'parasol': {'px': [1185, 955], 'top': 840, 'w': [1150, 1250]},
    'gardenA': {'px': [980, 800], 'top': 650, 'w': [890, 1020]},
    'gardenB': {'px': [1100, 960], 'top': 880, 'w': [1050, 1150]},
    'sign':    {'px': [2110, 735], 'top': 690, 'w': [2100, 2120]},
}
marks = {}
for k, v in HAND.items():
    g = p2plane(*v['px'])
    a, b = p2plane(v['w'][0], v['px'][1]), p2plane(v['w'][1], v['px'][1])
    marks[k] = {'x': round(float(g[0]), 3), 'z': round(float(g[2]), 3), 'h': round(height_above(g, v['top']), 3),
                'span': round(float(np.linalg.norm(a - b)), 3)}

# ------------------------------------------------------------------ paths: centrelines read between the curb pairs of
# the path-colour mask (tools/pathgrid view), back-projected onto the top
PATHS_PX = [   # re-traced round 6 from 3x crops: three raised lawn pads (table lawn, wedge, cottage lawn) ringed by sunken flagstone paths
    [(1020, 560), (1080, 590), (1130, 613), (1150, 645), (1150, 662), (1135, 690), (1112, 715), (1105, 740),
     (1117, 772), (1150, 805), (1200, 826), (1250, 832)],                                               # cabin porch, down the wedge's left side
    [(1150, 662), (1200, 665), (1260, 663), (1320, 663), (1380, 668), (1430, 678), (1480, 678), (1520, 670), (1560, 660)],  # band under the table lawn
    [(1430, 678), (1373, 703), (1320, 722), (1273, 743), (1247, 772), (1243, 803), (1260, 830), (1300, 850), (1353, 858),
     (1433, 855), (1507, 865), (1587, 877), (1667, 882), (1750, 878), (1850, 852), (1940, 815), (2030, 778),
     (2110, 742), (2180, 698), (2200, 650), (2160, 600), (2100, 565)],                                  # round the cottage lawn
    [(1060, 548), (1130, 528), (1200, 515), (1267, 509), (1373, 502), (1433, 492), (1507, 497), (1573, 517), (1610, 545)],  # the back path
    [(1335, 860), (1395, 884), (1448, 910), (1488, 940), (1515, 978)],                                  # spur to the front rim
]
PATHS_W = [1.05, 0.88, 1.1, 0.88, 0.92]
paths = [[[round(float(q[0]), 3), round(float(q[2]), 3)] for q in (p2plane(*pt) for pt in line)] for line in PATHS_PX]

# ------------------------------------------------------------------ tree crowns: blobs of tree green on the top and the cliff
tg = (treeg & ~grass).astype(np.uint8)
tg = cv2.morphologyEx(tg, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
n, lab, stats, cent = cv2.connectedComponentsWithStats(tg)
trees = []
rimFn = lambda x: np.interp(x, [p[0] for p in front_chain], [p[1] for p in front_chain])
for i in range(1, n):
    x, y, w, h, area = stats[i]
    if area < 900 or w > 420: continue
    cx = x + w / 2
    foot = y + h * 1.25                                      # trunk below the crown
    on_cliff = foot > rimFn(cx) + 25 and LEFT[0] < cx < RIGHT[0]
    if on_cliff:
        trees.append({'cliff': True, 'px': [float(cx), float(y + h / 2)], 'wpx': int(w), 'hpx': int(h)})
        continue
    g = p2plane(cx, foot)
    if cv2.pointPolygonTest(P.astype(np.float32).reshape(-1, 1, 2), (float(g[0]), float(g[2])), True) < 0.3: continue
    top_h = height_above(g, y)
    if not (1.2 < top_h < 9): continue
    a, b = p2plane(x, foot), p2plane(x + w, foot)
    trees.append({'cliff': False, 'x': round(float(g[0]), 3), 'z': round(float(g[2]), 3), 'h': round(top_h, 3),
                  'w': round(float(np.linalg.norm(a - b)), 3), 'px': [float(cx), float(foot)]})

# ------------------------------------------------------------------ colours (sRGB means)
def mean(mask, region=None):
    m = mask if region is None else mask & region
    c = rgb[m].mean(0) / 255 if m.any() else np.zeros(3)
    return [round(float(v), 4) for v in c]
top_region = np.zeros_like(grass); top_region[:1000, :] = True
cols = {
    'grass': mean(grass, top_region), 'path': mean(path, top_region),
    'cliffLit': mean(cliff & (Vv > 170)), 'cliffShade': mean(cliff & (Vv <= 150)),
    'treeLit': mean(treeg & (Vv > 150)), 'treeShade': mean(treeg & (Vv <= 110)),
    'light': mean(light), 'skyCentre': mean(sky[500:900, 1000:1600] if False else sky, None),
}
yy, xx = np.mgrid[0:H, 0:W]
cols['skyInner'] = mean(sky & (np.hypot(xx - W / 2, yy - H * 0.42) < 500))
cols['skyOuter'] = mean(sky & (np.hypot(xx - W / 2, yy - H * 0.42) > 1300))

# ------------------------------------------------------------------ round 3: tree-green density grid (160 x 90),
# so filler trees are only planted where the reference actually shows crowns (0..9 per cell, one string per row)
GW, GH = 160, 90
tgrid = cv2.resize((treeg & ~grass).astype(np.float32), (GW, GH), interpolation=cv2.INTER_AREA)
treeGrid = [''.join(str(min(9, int(v * 10))) for v in row) for row in tgrid]
# ------------------------------------------------------------------ round 3: the hanging crystals, read off the image:
# (top pixel, tip pixel, width in px); the tip of the big front one is cut by the frame
CRYSTALS_PX = [((530, 918), (556, 1387), 140), ((408, 898), (403, 1102), 60), ((806, 1173), (806, 1326), 50),
               ((714, 1153), (734, 1326), 55), ((2275, 918), (2259, 1204), 120), ((2142, 969), (2127, 1255), 90),
               ((1591, 1204), (1601, 1469), 150), ((1918, 1142), (1918, 1326), 70)]

out = {
    'camera': CAM, 'treeGrid': treeGrid, 'crystalsPx': CRYSTALS_PX, 'image': [W, H],
    'outline': [[round(float(a), 3), round(float(b), 3)] for a, b in P], 'centre': [round(float(center[0]), 3), round(float(center[1]), 3)],
    'cliffDepth': depth, 'paths': paths, 'pathW': PATHS_W,
    'marks': marks, 'trees': trees, 'colors': cols,
}
with open('js/traced.js', 'w') as fh:
    fh.write('// GENERATED by tools/trace.py from reference/reference.png — do not edit by hand\n')
    fh.write('export const TRACED = ' + json.dumps(out) + ';\n')

# ------------------------------------------------------------------ check image: traced things drawn back onto the reference
chk = im.copy()
o = w2p(np.c_[P[:, 0], np.zeros(len(P)), P[:, 1]]).astype(np.int32)
cv2.polylines(chk, [o], True, (255, 255, 0), 3)
for k, v in marks.items():
    p = w2p([v['x'], 0, v['z']])[0].astype(int); q = w2p([v['x'], v['h'], v['z']])[0].astype(int)
    cv2.line(chk, tuple(p), tuple(q), (255, 0, 255), 3); cv2.putText(chk, k, tuple(p + [6, 0]), 0, 0.9, (255, 0, 255), 2)
for t in trees:
    if t['cliff']: cv2.circle(chk, (int(t['px'][0]), int(t['px'][1])), 10, (0, 140, 255), 3); continue
    p = w2p([t['x'], 0, t['z']])[0].astype(int); q = w2p([t['x'], t['h'], t['z']])[0].astype(int)
    cv2.line(chk, tuple(p), tuple(q), (0, 0, 255), 3)
for gx_, gz_, d, cropped in depth:
    p = w2p([gx_, -d, gz_])[0].astype(int); cv2.circle(chk, tuple(p), 7, (0, 255, 0) if not cropped else (0, 120, 0), -1)
for line in paths:
    q = w2p(np.c_[[p[0] for p in line], np.zeros(len(line)), [p[1] for p in line]]).astype(np.int32)
    cv2.polylines(chk, [q], False, (0, 220, 255), 5)
cv2.imwrite(sys.argv[1] if len(sys.argv) > 1 else 'trace_check.png', cv2.resize(chk, (1313, 736)))
print(json.dumps({'outline': len(P), 'span': [round(float(v), 2) for v in (P.max(0) - P.min(0))], 'centre': out['centre'],
                  'cliffDepth': len(depth), 'trees': len(trees), 'cliffTrees': sum(t['cliff'] for t in trees),
                  'marks': {k: [v['x'], v['z'], v['h'], v['span']] for k, v in marks.items()}, 'colors': cols}, indent=None))
