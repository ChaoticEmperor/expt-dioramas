"""Stage 3 of trace-to-shape: inventory the SAM regions, place each in 3D, sculpt it, write traced/sculpt.json.

  classify  each region by the reference colours inside it (foliage, rock, light = cloud / crystal, skip the rest:
            lawns, paths, cliff and houses are built elsewhere)
  select    one region per object: biggest compact (solid) region first, then smaller ones that add new pixels
  place     every object gets a view depth from where it touches something known:
              top trees / rocks: the foot (lowest pixel) projected onto the island's top
              cliff trees, crystals: the ray hitting the cliff curtain (the traced outline extruded down)
              clouds: a fixed depth behind the island
  sculpt    tools/seg/sculpt.py: outline -> solid pushed along the camera rays (outline exact from the reference view)

    ../tools-venv/bin/python tools/seg/build_scene.py [overlay.png]
"""
import sys, os, json, pickle
sys.path.insert(0, os.path.dirname(__file__))
import numpy as np, cv2
import cam
from sculpt import sculpt

REF = 'reference/reference.png'
im = cv2.imread(REF); rgb = cv2.cvtColor(im, cv2.COLOR_BGR2RGB)
hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV).astype(int)
Hh, Ss, Vv = hsv[..., 0], hsv[..., 1], hsv[..., 2]
f = rgb.astype(np.float32) / 255
W, H = cam.W, cam.H
sky = ((f[..., 2] - f[..., 0]) > 0.10) & ((f[..., 1] - f[..., 0]) > 0.08) & (np.abs(f[..., 1] - f[..., 2]) < 0.16)
grass = (Hh >= 30) & (Hh <= 44) & (Ss > 110) & (Vv > 140)
treeg = (Hh >= 33) & (Hh <= 60) & (Ss > 90) & (Vv > 40)
cliffc = (Hh >= 5) & (Hh <= 22) & (Ss > 60) & (Vv > 80) & (Vv < 235)
light = (Ss < 50) & (Vv > 165) & ~sky
grey = (Ss < 45) & (Vv > 90) & (Vv <= 225) & ~sky
roof = (Hh <= 12) & (Ss > 120) & (Vv > 120)

TR = json.loads(open('js/traced.js').read().split('=', 1)[1].rstrip().rstrip(';'))
OUTLINE = np.array(TR['outline'])                     # plan (x, z) of the grass top's edge
HOUSES = [(780, 300, 1060, 620), (1500, 460, 1900, 820)]   # house boxes (px), built by the house fitter instead

# ------------------------------------------------------------------ regions
D = pickle.load(open('reference/seg/masks.pkl', 'rb'))
regs = []
for k, m in enumerate(D['masks']):
    x0, y0, x1, y1 = m['bbox']
    crop = np.unpackbits(m['crop'], axis=1)[:, :m['cw']].astype(bool)
    crop = crop[:y1 - y0 + 1, :x1 - x0 + 1]
    sl = (slice(y0, y0 + crop.shape[0]), slice(x0, x0 + crop.shape[1]))
    a = crop.sum()
    if a < 150: continue
    frac = {n: float(mk[sl][crop].mean()) for n, mk in
            (('sky', sky), ('grass', grass), ('tree', treeg), ('cliff', cliffc), ('light', light), ('grey', grey), ('roof', roof))}
    hsvm = hsv[sl][crop].mean(0)
    regs.append({'hsv': hsvm, 'k': k, 'bbox': (x0, y0, x0 + crop.shape[1] - 1, y0 + crop.shape[0] - 1), 'crop': crop, 'area': int(a), 'score': m['score'], 'frac': frac})
print('regions', len(regs))


def solidity(crop):
    r = max(2, int(min(crop.shape) * 0.07))
    o = cv2.morphologyEx(crop.astype(np.uint8), cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1)))
    cs, _ = cv2.findContours(o, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cs: return 0, o
    c = max(cs, key=cv2.contourArea)
    hull = cv2.contourArea(cv2.convexHull(c))
    return (cv2.contourArea(c) / hull if hull > 0 else 0), o


def in_house(b):
    cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    return any(x0 < cx < x1 and y0 < cy < y1 for x0, y0, x1, y1 in HOUSES)


def classify(r):
    """by the region's mean colour (probed: tools/seg/probe.py): clouds H~24 S~50 V>210, rock and crystal are a
    greenish grey H~40 S~58, lit crowns H~40 S>120, shaded crowns turn blue-green H 64-80 S>160 V<90, sky H>75 V>150"""
    fr = r['frac']; x0, y0, x1, y1 = r['bbox']
    if r['area'] > 250000: return None
    h, s, v = r['hsv']
    if h > 72 and v > 140: return None                                     # sky
    if y0 > 860 and s < 95 and v > 120 and h < 60 and fr['cliff'] < 0.3: return 'crystal'   # pale, hanging under the cliff
    rocky = s < 85 and 100 < v <= 215 and 26 <= h <= 55
    if in_house(r['bbox']) and not rocky and not (s > 90 and h > 36): return None
    if s < 80 and v > 195 and h < 34:
        if y1 < 720: return 'cloud'
        if y0 > 860: return 'crystal'
        return None
    if rocky and y0 > 860: return 'crystal'
    if rocky and not in_house(r['bbox']) or (rocky and fr['roof'] < 0.05 and v < 200):
        return 'rock'
    if s > 90 and 30 <= h <= 88 and fr['cliff'] < 0.2:
        if fr['grass'] > 0.5 and (x1 - x0) > 1.6 * (y1 - y0): return None    # lawns: wide, low, lime
        return 'foliage'
    return None


for r in regs: r['cls'] = classify(r)
LIM = {'foliage': (0.84, 220, 90000), 'rock': (0.62, 400, 200000), 'cloud': (0.70, 2000, 250000), 'crystal': (0.80, 300, 120000)}
taken = np.zeros((H, W), np.int32)
objs = []
for cls in ('cloud', 'rock', 'crystal', 'foliage'):
    cand = [r for r in regs if r['cls'] == cls and LIM[cls][1] <= r['area'] <= LIM[cls][2]]
    for r in cand: r['sol'], r['open'] = solidity(r['crop'])
    cand = [r for r in cand if r['sol'] >= LIM[cls][0]]
    cand.sort(key=lambda r: -r['area'])
    for r in cand:
        x0, y0, x1, y1 = r['bbox']
        sl = (slice(y0, y1 + 1), slice(x0, x1 + 1))
        new = r['crop'] & (taken[sl] == 0)
        if new.sum() < 0.7 * r['area']: continue
        taken[sl][r['crop']] = len(objs) + 1
        objs.append(r)
print({c: sum(o['cls'] == c for o in objs) for c in LIM})

# ------------------------------------------------------------------ placement
def inside_top(x, z):
    return cv2.pointPolygonTest(OUTLINE.astype(np.float32).reshape(-1, 1, 2), (float(x), float(z)), True)


def curtain_hit(px, py):
    """depth where the pixel ray meets the cliff curtain (the outline extruded vertically), nearest hit"""
    d = cam.rays([px], [py])[0]
    best = None
    A = OUTLINE; B = np.roll(OUTLINE, -1, 0)
    o = cam.C[[0, 2]]; v = d[[0, 2]]
    e = B - A
    den = v[0] * e[:, 1] - v[1] * e[:, 0]
    ok = np.abs(den) > 1e-9
    w = A - o
    t = (w[:, 0] * e[:, 1] - w[:, 1] * e[:, 0]) / np.where(ok, den, 1)
    s = (w[:, 0] * v[1] - w[:, 1] * v[0]) / np.where(ok, den, 1)
    hit = ok & (t > 0) & (s >= 0) & (s <= 1)
    if not hit.any(): return None
    return float(t[hit].min())          # rays() has unit forward component, so t is the view depth


def above_foot(foot, px, py):
    """point on the vertical through foot that the ray (px, py) passes closest to"""
    d = cam.rays([px], [py])[0]; d = d / np.linalg.norm(d)
    # minimise |C + d s - (foot + up h)| over s, h
    A_ = np.stack([d, -np.array([0, 1.0, 0])], 1)
    sol, *_ = np.linalg.lstsq(A_, foot - cam.C, rcond=None)
    return cam.C + d * sol[0]


placed = []
for o in objs:
    x0, y0, x1, y1 = o['bbox']
    crop = o['crop']
    ys, xs = np.where(crop)
    cx, cy = xs.mean() + x0, ys.mean() + y0
    foot_py = ys.max() + y0
    foot_px = xs[ys == ys.max()].mean() + x0
    cls = o['cls']
    wpx = max(x1 - x0, y1 - y0)
    if cls == 'cloud':
        z = 78.0 if o['area'] > 30000 else 105.0
    elif cls == 'crystal':
        top_px = xs[ys == ys.min()].mean() + x0
        z = curtain_hit(top_px, y0 + 2) or 70.0
        z += 0.5
    else:
        g = cam.p2plane(foot_px, foot_py + (0.25 * (y1 - y0) if cls == 'foliage' and o['open'].sum() > 0.9 * o['area'] else 0))[0]
        on_top = inside_top(g[0], g[2]) > 0.2
        if cls == 'rock' and y0 < 120:                        # the spire: its foot is hidden behind the back trees
            g = np.array([TR['marks']['mountain']['x'], 0, TR['marks']['mountain']['z']]); on_top = True
        if on_top:
            z = float(cam.depth(above_foot(g, cx, cy))[0])
        else:
            zc = curtain_hit(cx, cy)
            rad0 = wpx / 2 * 69 / cam.FY
            if zc is None:                                  # ray misses the curtain (crowns overhanging the edge):
                # the depth along the ray that comes closest (in plan) to the island; drop it if that is still off the island
                d_ = cam.rays([cx], [cy])[0]
                zs = np.linspace(50, 90, 161)
                P_ = cam.C[None] + d_[None] * zs[:, None]
                dist = np.array([-inside_top(p_[0], p_[2]) for p_ in P_])
                j = int(np.argmin(dist))
                if dist[j] > rad0 + 0.6: o['drop'] = 'off-island'; continue
                zc = float(zs[j])
            rad = wpx / 2 * zc / cam.FY
            z = zc - rad * 0.9
            cls = 'foliage' if cls == 'foliage' else cls
    o['z'] = z
    o['top'] = cls == 'foliage' and on_top if cls in ('foliage', 'rock') else False
    if o['top']: o['foot'] = g
    placed.append(o)

# ------------------------------------------------------------------ sculpt + colours
blur = cv2.GaussianBlur(rgb, (0, 0), 2.0).astype(np.float32)
PROFILE = {'foliage': 'round', 'cloud': 'round', 'rock': 'ridge', 'crystal': 'ridge'}
DEPTHS = {'foliage': 1.0, 'cloud': 0.9, 'rock': 0.85, 'crystal': 0.7}
OUTCLS = {'foliage': 'foliage', 'cloud': 'light', 'rock': 'rock', 'crystal': 'light'}
out = []
for o in placed:
    x0, y0, x1, y1 = o['bbox']
    mask = o['crop']
    if o['cls'] in ('foliage', 'cloud', 'crystal'):                     # amodal guess: these bodies are convex-ish
        cs, _ = cv2.findContours(mask.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        hull = np.zeros_like(mask, np.uint8)
        cv2.fillPoly(hull, [cv2.convexHull(np.vstack(cs))], 1)
        # keep the trunk-free crown hull but not where the hull would swallow sky
        hb = hull.astype(bool) & ~(sky[y0:y1 + 1, x0:x1 + 1] & ~mask) if o['cls'] != 'foliage' else hull.astype(bool)
        if hb.sum() < 1.3 * mask.sum(): mask = hb                        # only a small completion, never a wrap of a cluster
    s = sculpt(mask, x0, y0, o['z'], PROFILE[o['cls']], depth_scale=DEPTHS[o['cls']])
    if s is None: continue
    px = np.clip(s['px'], 0, [W - 1, H - 1])
    own = o['crop'].astype(np.float32)
    sub = rgb[y0:y1 + 1, x0:x1 + 1].astype(np.float32)
    sg = max(1.5, min(6.0, max(own.shape) / 40))
    num = cv2.GaussianBlur(sub * own[..., None], (0, 0), sg); den = cv2.GaussianBlur(own, (0, 0), sg)[..., None]
    fill = num / np.maximum(den, 1e-4)
    # beyond the blur reach (hull regions): nearest own colour by repeated dilation of the filled image
    known = den[..., 0] > 0.05
    for _ in range(40):
        if known.all(): break
        dil = cv2.dilate(fill * known[..., None], np.ones((5, 5), np.uint8)); kd = cv2.dilate(known.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
        cnt = cv2.dilate(known.astype(np.float32), np.ones((5, 5), np.uint8))
        fill = np.where(known[..., None], fill, dil); known = kd
    lx = np.clip(px[:, 0] - x0, 0, fill.shape[1] - 1).astype(int); ly = np.clip(px[:, 1] - y0, 0, fill.shape[0] - 1).astype(int)
    ref = fill[ly, lx]
    L = ref.mean(1, keepdims=True) + 1
    Lm = np.percentile(L, 70)
    alb = np.clip(ref * (Lm / L) ** 0.65, 0, 255)
    out.append({'cls': OUTCLS[o['cls']], 'kind': o['cls'], 'k': o['k'], 'z': round(o['z'], 2),
                'pos': np.round(s['pos'], 3).ravel().tolist(), 'idx': s['idx'].ravel().astype(int).tolist(),
                'ref': np.round(ref).astype(int).ravel().tolist(), 'alb': np.round(alb).astype(int).ravel().tolist()})
# trunks for crowns standing on the top: a tapered 6-sided post from the foot up into the crown
def trunk(foot, top, r):
    n = 6; V = []; I = []
    for j, (y, rr) in enumerate(((0.0, r), (top, r * 0.7))):
        for i in range(n):
            a = 2 * np.pi * i / n
            V.append([foot[0] + rr * np.cos(a), foot[1] + y, foot[2] + rr * np.sin(a)])
    for i in range(n):
        a, b = i, (i + 1) % n
        I += [[a, n + b, b], [a, n + a, n + b]]
    return np.array(V), np.array(I)
for o in placed:
    if not o.get('top'): continue
    x0, y0, x1, y1 = o['bbox']
    ys, xs = np.where(o['crop'])
    cxp, cyp = xs.mean() + x0, ys.mean() + y0
    c3 = above_foot(o['foot'], cxp, cyp)
    hgt = float(c3[1] - o['foot'][1])
    if hgt < 0.3: continue
    wpx = x1 - x0
    r = max(0.06, min(0.16, wpx * o['z'] / cam.FY * 0.06))
    V, I = trunk(o['foot'] - np.array([0, 0.25, 0]), hgt + 0.25, r)
    col = [[96, 70, 48]] * len(V)
    out.append({'cls': 'trunk', 'kind': 'trunk', 'k': o['k'], 'z': o['z'], 'pos': np.round(V, 3).ravel().tolist(),
                'idx': I.ravel().tolist(), 'ref': np.array(col).ravel().tolist(), 'alb': np.array(col).ravel().tolist()})
print('dropped', [o['k'] for o in objs if o.get('drop')])
os.makedirs('traced', exist_ok=True)
json.dump({'objects': out}, open('traced/sculpt.json', 'w'), separators=(',', ':'))
print('sculpted', len(out), {c: sum(o['kind'] == c for o in out) for c in LIM}, 'bytes', os.path.getsize('traced/sculpt.json'))

# ------------------------------------------------------------------ overlay: every selected region in a colour by class
ov = im.copy()
COL = {'foliage': (60, 200, 60), 'rock': (200, 120, 200), 'cloud': (255, 200, 0), 'crystal': (0, 200, 255)}
rng = np.random.default_rng(1)
for o in placed:
    x0, y0, x1, y1 = o['bbox']
    c = np.array(COL[o['cls']]) * rng.uniform(0.55, 1.0)
    sub = ov[y0:y1 + 1, x0:x1 + 1]
    sub[o['crop']] = (sub[o['crop']] * 0.35 + c * 0.65).astype(np.uint8)
    cs, _ = cv2.findContours(o['crop'].astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    cv2.drawContours(sub, cs, -1, (0, 0, 0), 2)
cv2.imwrite(sys.argv[1] if len(sys.argv) > 1 else 'reference/seg/overlay.png', cv2.resize(ov, (1313, 736), interpolation=cv2.INTER_AREA))

# ------------------------------------------------------------------ debug: PROBE="x,y x,y" prints the decision for regions under each pixel
if os.environ.get('PROBE'):
    for q in os.environ['PROBE'].split():
        px, py = map(int, q.split(','))
        print('==', px, py)
        for r in regs:
            x0, y0, x1, y1 = r['bbox']
            if x0 <= px <= x1 and y0 <= py <= y1 and r['crop'][py - y0, px - x0]:
                print('  k', r['k'], 'area', r['area'], 'hsv', np.round(r['hsv']), 'cls', r['cls'], 'sol', round(r.get('sol', -1), 2),
                      'chosen', any(r is o for o in objs), 'placed', any(r is o for o in placed))
