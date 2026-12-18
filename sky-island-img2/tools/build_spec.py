"""Fill object-sculpt-spec.json (img2threejs ObjectSculptSpec) for the sky island.

Positions come from notes/traced-measurements.json: the round-2 trace of THIS reference image
through a fixed camera (fov 22, az -36, el 28). They are observations of the one image, not a
catalogue or another image. World frame: y up, grass top at y = 0, units ~ metres-ish (island ~22 wide).

Usage: python3 tools/build_spec.py   (run from sky-island-img2/)
"""
import copy, json, math

SPEC = 'object-sculpt-spec.json'
spec = json.load(open(SPEC))
M = json.load(open('notes/traced-measurements.json'))
CX, CZ = M['centre']
_T = json.load(open('notes/spec-templates.json'))
TEMPLATE = _T['component']
marks = M['marks']


def hexc(rgb):
    return '#%02X%02X%02X' % tuple(int(max(0, min(1, c)) * 255) for c in rgb)


def comp(cid, name, primitive, level, parent, pos, dims, material, rot=(0, 0, 0), importance=0.6,
         confidence=0.7, topology='assembled-solid', why='', desc=None, evidence='full-object',
         features=None, contact='embed'):
    c = copy.deepcopy(TEMPLATE)
    c.update(id=cid, name=name, primitive=primitive, level=level, parent=parent,
             importance=importance, confidence=confidence, topologyClass=topology,
             topologyRationale=why or f'{primitive} chosen from the observed form of {name}.',
             material=material, materialLayers=[material], evidenceRefs=[evidence],
             fidelityTier='blockout')
    c['dimensions'] = dict(width=dims[0], height=dims[1], depth=dims[2], units='world', confidence=confidence)
    c['transform'] = dict(position=list(pos), rotation=list(rot))
    c['actionProfile']['animationRole'] = 'root' if parent is None else 'static-part'
    c['actionProfile']['fractureGroup'] = cid
    c['actionProfile']['destruction']['fractureGroup'] = cid
    if desc:
        c['geometryDescriptor'].update(desc)
    if parent is not None:
        c['attachment'] = dict(parentSocket=parent, contactType=contact, localStart=list(pos),
                               localEnd=list(pos), embedDepth=0.05, gapTolerance=0.05)
    if features:
        c['localFeatures'] = features
    return c


comps = []
xs = [p[0] for p in M['outline']]; zs = [p[1] for p in M['outline']]
W = max(xs) - min(xs); D = max(zs) - min(zs)
depth = max(d[2] for d in M['cliffDepth'])
# ---- macro root: cliff underside (lathe cone, stretched to the outline), top flush at y = -0.55 --
# Root is unrotated so children keep world axes (blockout-1 review: a rotated root tipped every child).
_top = -0.55 / (depth * 1.1)   # profile is scaled by the height dimension; top sits 0.55 below the grass
lathe = {'points': [[r, round(y + _top, 4)] for r, y in [[0.0, -1.0], [0.08, -0.9], [0.22, -0.72], [0.36, -0.5], [0.45, -0.3], [0.48, -0.12], [0.5, 0.0]]],
         'segments': 9}
comps.append(comp('cliff', 'Faceted earth underside', 'lathe', 'macro', None,
                  (CX, 0.0, CZ), (W * 0.98, depth * 1.1, D * 0.98), 'cliff', importance=1.0,
                  confidence=0.6, topology='continuous-sculpt',
                  why='Inverted faceted cone; decision D1: revolved profile, stretched to rim extents, 9 facets.',
                  desc={'latheProfile': lathe},
                  features=[{'id': 'cliff-facets', 'kind': 'ridge', 'mapsTo': 'cliff.latheProfile.segments'}]))
# ---- grass plate: extruded traced outline, rotated flat (child of the cliff) --------------------
outline = M['outline'][::3]
prof = [[round(x - CX, 3), round(-(z - CZ), 3)] for x, z in outline]
comps.append(comp('island', 'Grass top plate', 'extrude', 'macro', 'cliff', (0, -0.6, 0), (1, 1, 1), 'grass',
                  rot=(-math.pi / 2, 0, 0), importance=1.0, confidence=0.85, topology='assembled-solid',
                  why='Planar plate with an organic traced outline: extrude the observed rim polygon.',
                  desc={'profile2D': {'points': prof, 'depth': 0.6}},
                  features=[{'id': 'rim-lip', 'kind': 'ridge', 'mapsTo': 'island.edgeTreatment'}], contact='butt'))
comps[-1]['geometryDescriptor']['edgeTreatment'] = {'type': 'round', 'bevelRadius': 0.15, 'segments': 2}

# ---- crystals: measured in the reference (top pixel, tip pixel, width px); placed after ray_to_plane ---
CRYSTAL_PX = [((530, 918), (556, 1387), 140), ((408, 898), (403, 1102), 60), ((806, 1173), (806, 1326), 50),
              ((714, 1153), (734, 1326), 55), ((2275, 918), (2259, 1204), 120), ((2142, 969), (2127, 1255), 90),
              ((1591, 1204), (1601, 1469), 150), ((1918, 1142), (1918, 1326), 70)]
# ---- rock spire + outcrops -----------------------------------------------------------------
m = marks['mountain']
comps.append(comp('rock-spire', 'Back rock spire', 'cone', 'macro', 'cliff', (m['x'] - CX, m['h'] / 2, m['z'] - CZ),
                  (m['span'], m['h'] * 1.15, m['span'] * 0.8), 'rock', importance=0.9, evidence='detail:rock-spire'))
for k in ('rockL1', 'rockL2', 'rockR'):
    o = marks[k]
    for j in range(3):
        a = j * 2.1
        comps.append(comp(f'{k}-{j}', f'Outcrop {k} boulder {j}', 'sphere', 'meso', 'cliff',
                          (o['x'] - CX + 0.6 * math.cos(a), o['h'] * 0.35, o['z'] - CZ + 0.6 * math.sin(a)),
                          (o['span'] * 0.75, o['h'] * (1.0 - 0.2 * j), o['span'] * 0.7), 'rock',
                          evidence='detail:side-outcrops'))


# ---- houses ----------------------------------------------------------------------------------
def house(prefix, mk, rot, wall_h, roof_mat, w_scale=1.0, stilts=False):
    x, z, span = mk['x'] - CX, mk['z'] - CZ, mk['span'] * w_scale
    base = 0.9 if stilts else 0
    out = [comp(f'{prefix}-body', f'{prefix} walls', 'box', 'meso', 'cliff', (x, base + wall_h / 2, z),
                (span * 0.8, wall_h, span * 0.6), 'wood', rot=(0, rot, 0), importance=0.85,
                evidence=('detail:cabin-stilts' if prefix == 'cabin' else 'detail:cottage-annex'))]
    rh = mk['h'] - wall_h - base
    # triangle in the body's local ZY plane (gable ends face +/-X), extruded along local X; the extrude
    # runs 0..depth, so start it at -L/2 to centre it on the body (blockout-2 review: roof was off-axis)
    L = span * 0.8 + 0.5
    tri = {'points': [[-span * 0.36, 0], [span * 0.36, 0], [0, rh]], 'depth': L}
    out.append(comp(f'{prefix}-roof', f'{prefix} gable roof', 'extrude', 'meso', f'{prefix}-body',
                    (-L / 2, wall_h / 2, 0), (1, 1, 1), roof_mat, rot=(0, math.pi / 2, 0), importance=0.85,
                    topology='assembled-solid', why='Gable roof = triangle profile extruded along the ridge.',
                    desc={'profile2D': tri}, evidence='detail:roof-planks',
                    features=[{'id': 'roof-planks', 'kind': 'groove', 'mapsTo': f'{roof_mat}.normalPattern'}]))
    if stilts:
        for j, (sx, sz) in enumerate([(-1, -1), (1, -1), (-1, 1), (1, 1)]):
            out.append(comp(f'{prefix}-stilt-{j}', f'{prefix} stilt {j}', 'cylinder', 'micro', f'{prefix}-body',
                            (sx * span * 0.35, -wall_h / 2 - base / 2, sz * span * 0.25), (0.18, base, 0.18), 'wood',
                            evidence='detail:cabin-stilts'))
    return out


comps += house('cabin', marks['cabin'], -0.35, 2.2, 'roof-orange', stilts=True)
comps.append(comp('cabin-chimney', 'cabin chimney', 'box', 'micro', 'cabin-body', (-0.9, 2.6, 0.0), (0.45, 1.6, 0.45),
                  'brick', evidence='detail:cabin-chimney'))
comps += house('cottage', marks['cottage'], 0.55, 2.4, 'roof-red')
an = marks['annex']
comps.append(comp('annex-body', 'annex walls', 'box', 'meso', 'cliff', (an['x'] - CX, 1.0, an['z'] - CZ),
                  (an['span'] * 0.8, 2.0, an['span'] * 0.8), 'wood', rot=(0, 0.55, 0), evidence='detail:cottage-annex'))
comps.append(comp('annex-roof', 'annex hipped roof', 'cone', 'meso', 'annex-body', (0, 1.0 + 0.8, 0),
                  (an['span'] * 1.25, 1.6, an['span'] * 1.25), 'roof-grey', rot=(0, math.pi / 4, 0),
                  topology='assembled-solid', why='Hipped roof = 4-sided pyramid.', evidence='detail:cottage-annex'))
comps[-1]['geometryDescriptor']['radialSegments'] = 4
# ---- props -------------------------------------------------------------------------------------
p = marks['pond']
comps.append(comp('pond', 'Pond', 'cylinder', 'meso', 'cliff', (p['x'] - CX, 0.02, p['z'] - CZ), (p['span'] * 1.3, 0.05, p['span']),
                  'water', evidence='detail:pond'))
pa = marks['parasol']
comps.append(comp('parasol-canopy', 'Parasol canopy', 'cone', 'micro', 'cliff', (pa['x'] - CX, pa['h'] - 0.3, pa['z'] - CZ),
                  (1.6, 0.5, 1.6), 'cream', evidence='detail:parasol-table-bench'))
comps.append(comp('parasol-pole', 'Parasol pole', 'cylinder', 'micro', 'cliff', (pa['x'] - CX, pa['h'] / 2 - 0.2, pa['z'] - CZ),
                  (0.08, pa['h'] - 0.3, 0.08), 'wood', evidence='detail:parasol-table-bench'))
t = marks['table']
comps.append(comp('table', 'Round table', 'cylinder', 'micro', 'cliff', (t['x'] - CX, 0.45, t['z'] - CZ), (1.0, 0.9, 1.0),
                  'cream', evidence='detail:parasol-table-bench'))
b = marks['bench']
comps.append(comp('bench', 'Bench', 'box', 'micro', 'cliff', (b['x'] - CX, 0.25, b['z'] - CZ), (1.1, 0.5, 0.4), 'wood',
                  rot=(0, 0.4, 0), evidence='detail:parasol-table-bench'))
for k in ('gardenA', 'gardenB'):
    g = marks[k]
    for j in range(4):
        a = j * 1.6
        comps.append(comp(f'{k}-{j}', f'{k} flower clump {j}', 'sphere', 'micro', 'cliff',
                          (g['x'] - CX + 0.7 * math.cos(a), 0.35, g['z'] - CZ + 0.7 * math.sin(a)), (0.9, 0.7, 0.9),
                          'flowers', evidence='detail:flower-garden'))
# ---- paths (tubes sunk into the plate) -----------------------------------------------------------
for i, path in enumerate(M['paths']):
    pts = [[round(x - CX, 3), -0.33, round(z - CZ, 3)] for x, z in path]
    comps.append(comp(f'path-{i}', f'Paver path {i}', 'tube', 'meso', 'cliff', (0, 0, 0), (1, 1, 1), 'path',
                      topology='assembled-solid', why='Path ribbon = tube swept along the traced centreline, sunk so a low strip shows.',
                      desc={'tubePath': {'points': pts, 'radius': 0.42, 'closed': False}}, evidence='detail:paver-joints',
                      features=[{'id': 'paver-joints', 'kind': 'groove', 'mapsTo': 'path.normalPattern'}]))
# ---- trees ----------------------------------------------------------------------------------------
cam = M['camera']
az, el = math.radians(cam['az']), math.radians(cam['el'])
EYE = (cam['dist'] * math.cos(el) * math.sin(az), cam['dist'] * math.sin(el), cam['dist'] * math.cos(el) * math.cos(az))
IW, IH = 2626, 1472
UPP = 2 * cam['dist'] * math.tan(math.radians(cam['fov'] / 2)) / IH   # world units per pixel at the target


def ray_to_plane(px, py, yplane):
    """Same camera as sky-island/tools/trace.py basis()/p2plane (three.js lookAt convention)."""
    def cross(p, q): return [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]]
    def norm(p): l = math.sqrt(sum(c * c for c in p)); return [c / l for c in p]
    d = [math.sin(az) * math.cos(el), math.sin(el), math.cos(az) * math.cos(el)]
    C = [d[i] * cam['dist'] for i in range(3)]
    f = [-c for c in d]; r = norm(cross(f, [0, 1, 0])); u = cross(r, f)
    fy = (IH / 2) / math.tan(math.radians(cam['fov']) / 2)
    v = norm([f[i] + r[i] * (px - IW / 2) / fy - u[i] * (py - IH / 2) / fy for i in range(3)])
    t = (yplane - C[1]) / v[1]
    return C[0] + v[0] * t, C[2] + v[2] * t


for i, ((tx, ty), (bx, by), wpx) in enumerate(CRYSTAL_PX):
    x, z = ray_to_plane(tx, ty, -3.0)
    x, z = CX + (x - CX) * 0.82, CZ + (z - CZ) * 0.82          # pull in so the root sits inside the cliff
    L = (by - ty) * UPP / math.cos(el) * 1.1
    r = wpx * UPP * 0.9
    comps.append(comp(f'crystal-{i}', f'Hanging crystal {i}', 'cone', 'meso', 'cliff',
                      (x - CX, -3.0 - L / 2 + 1.0, z - CZ), (r, L, r), 'crystal', rot=(math.pi, 0, 0.06 * (i % 3 - 1)),
                      topology='assembled-solid', why='Downward faceted spike measured from top/tip pixels.',
                      evidence='detail:crystal-clusters', contact='embed'))
    comps[-1]['geometryDescriptor']['radialSegments'] = 6
crys = CRYSTAL_PX
# ---- front keel: the reference's deepest point is below the FRONT rim, not the centre ------------
# rim pixel above the tip (1560, 1040) -> ground point; tip pixel (1560, 1469, cropped by the frame).
rx, rz = ray_to_plane(1560, 1040, 0.0)
def _py_of(x, y, z):
    def cross(p, q): return [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]]
    def norm(p): l = math.sqrt(sum(c * c for c in p)); return [c / l for c in p]
    d = [math.sin(az) * math.cos(el), math.sin(el), math.cos(az) * math.cos(el)]
    C = [d[i] * cam['dist'] for i in range(3)]
    f = [-c for c in d]; r = norm(cross(f, [0, 1, 0])); u = cross(r, f)
    fy = (IH / 2) / math.tan(math.radians(cam['fov']) / 2)
    Y = [x - C[0], y - C[1], z - C[2]]
    zc = sum(Y[i] * f[i] for i in range(3))
    return IH / 2 - fy * sum(Y[i] * u[i] for i in range(3)) / zc
kx, kz = CX + (rx - CX) * 0.55, CZ + (rz - CZ) * 0.55     # keel axis sits inside the front wall
lo, hi = -40.0, 0.0
for _ in range(60):                                       # depth whose projection lands on the tip pixel
    mid = (lo + hi) / 2
    if _py_of(rx, mid, rz) > 1469: lo = mid
    else: hi = mid
KEEL_DEPTH = -hi * 1.15                                    # tip is cut by the frame: lower bound, +15%
comps.append(comp('cliff-keel', 'Front cliff keel', 'cone', 'macro', 'cliff',
                  (kx - CX, -0.55 - KEEL_DEPTH / 2, kz - CZ), (W * 0.62, KEEL_DEPTH, D * 0.55), 'cliff',
                  rot=(math.pi, 0, 0), importance=0.95, confidence=0.55, topology='assembled-solid',
                  why='Downward cone whose tip projects onto the measured reference tip pixel (front-centre).',
                  evidence='detail:cliff-facets'))
comps[-1]['geometryDescriptor']['radialSegments'] = 9
CLOUD_PX = [((612, 255), 13.0), ((1989, 204), 11.0)]
for tr in M['trees']:
    if 'w' in tr:
        tr['w'] = min(tr['w'], 3.6)       # one blob (w 6.2) is a merged crown cluster; clamp (blockout-2 review)
    if 'x' not in tr:
        yp = -3.0
        x, z = ray_to_plane(tr['px'][0], tr['px'][1] + tr['hpx'] / 2, yp)
        tr.update(x=CX + (x - CX) * 0.92, z=CZ + (z - CZ) * 0.92, h=tr['hpx'] * UPP * 1.1, w=tr['wpx'] * UPP, y=yp)
n = 0
for tr in M['trees']:
    x, z, h, w = tr['x'] - CX, tr['z'] - CZ, tr['h'], tr['w']
    y0 = tr.get('y', 0.0)
    trunk = h * 0.3
    comps.append(comp(f'tree-{n}-trunk', f'tree {n} trunk', 'cylinder', 'micro', 'cliff', (x, y0 + trunk / 2, z),
                      (0.2, trunk, 0.2), 'bark', evidence='detail:foliage-tone'))
    comps.append(comp(f'tree-{n}-crown', f'tree {n} crown', 'ellipsoid', 'micro', 'cliff',
                      (x, y0 + trunk + (h - trunk) / 2, z), (w * 1.2, (h - trunk) * 1.35, w * 1.2),
                      'foliage-cliff' if tr['cliff'] else 'foliage', topology='continuous-sculpt',
                      why='Egg-shaped crown observed; ellipsoid.', evidence='detail:cliff-trees' if tr['cliff'] else 'detail:foliage-tone'))
    n += 1
# ---- clouds (outside the island root, environment) ----------------------------------------------
for ci, ((px, py), width) in enumerate(CLOUD_PX):
    cx, cz = ray_to_plane(px, py, 7.0)
    for j, (dx, dy, dz, k) in enumerate([(0, 0, 0, 0.42), (0.3, -0.06, 0.05, 0.3), (-0.3, -0.07, -0.05, 0.3), (0.05, 0.12, 0.02, 0.28)]):
        sz = width * k
        comps.append(comp(f'cloud-{ci}-{j}', f'cloud {ci} puff {j}', 'sphere', 'meso', 'cliff',
                          (cx - CX + dx * width, 7.0 + dy * width, cz - CZ + dz * width), (sz, sz * 0.8, sz), 'cloud',
                          evidence='detail:cloud-pair', contact='floating'))
        comps[-1]['geometryDescriptor']['widthSegments'] = 7
spec['componentTree'] = comps
A = json.load(open('assessment.json'))['preSpecAssessment']['detailInventory']['details']
spec['viewEvidence'] = spec['viewEvidence'][:1] + [
    {'id': 'detail:' + d['id'], 'view': 'primary', 'imageRegion': {'x': d['region']['x0'], 'y': d['region']['y0'],
     'width': d['region']['x1'] - d['region']['x0'], 'height': d['region']['y1'] - d['region']['y0'], 'units': 'normalized'},
     'observations': [d['description']], 'confidence': d['confidence']} for d in A]

# ---- materials ------------------------------------------------------------------------------------
C = M['colors']
mtpl = _T['material']


def mat(mid, name, rgb, rough=0.9, flat=False, alts=None):
    m_ = copy.deepcopy(mtpl)
    h = hexc(rgb)
    alts = alts or [hexc([c * 0.8 for c in rgb]), hexc([min(1, c * 1.15) for c in rgb])]
    m_.update(id=mid, name=name, baseColor=h, color=h, roughness=rough, metalness=0.0, flatShading=flat)
    m_['albedo'] = {'dominant': h, 'secondary': alts, 'samplingNotes': 'From round-2 colour trace of the reference.'}
    m_['colorVariation']['palette'] = [h] + alts
    return m_


spec['materials'] = [
    mat('grass', 'Grass', C['grass'], 0.95), mat('cliff', 'Earth cliff', C['cliffLit'], 0.95, True, [hexc(C['cliffShade'])]),
    mat('crystal', 'Crystal', C['light'], 0.6, True), mat('rock', 'Grey rock', [0.72, 0.74, 0.70], 0.9, True),
    mat('wood', 'Wood', [0.55, 0.38, 0.24], 0.85), mat('roof-orange', 'Cabin roof', [0.80, 0.45, 0.25], 0.8),
    mat('roof-red', 'Cottage roof', [0.75, 0.33, 0.22], 0.8), mat('roof-grey', 'Annex roof', [0.85, 0.85, 0.82], 0.8),
    mat('brick', 'Chimney brick', [0.70, 0.40, 0.30], 0.9), mat('water', 'Pond water', [0.55, 0.85, 0.85], 0.3),
    mat('cream', 'Parasol/table', [0.93, 0.88, 0.75], 0.8), mat('flowers', 'Flower clumps', [0.85, 0.45, 0.38], 0.9),
    mat('path', 'Paver path', C['path'], 0.9), mat('bark', 'Bark', [0.40, 0.27, 0.17], 0.95),
    mat('foliage', 'Foliage', C['treeLit'], 0.9, False, [hexc(C['treeShade'])]),
    mat('foliage-cliff', 'Cliff foliage', [0.42, 0.62, 0.18], 0.9), mat('cloud', 'Cloud', [0.95, 0.93, 0.88], 0.95, True),
]
spec['referenceCamera'] = {'solved': False, 'fovDegrees': 22.0, 'aspect': 2626 / 1472,
                           'orientation': {'yaw': -36.0, 'pitch': -28.0, 'roll': 0.0},
                           'positionHint': [69 * math.cos(math.radians(28)) * math.sin(math.radians(-36)),
                                            69 * math.sin(math.radians(28)),
                                            69 * math.cos(math.radians(28)) * math.cos(math.radians(-36))],
                           'note': 'Fixed plausible camera from the round-2 trace; a 4-corner solve was inconsistent (AI perspective).'}
spec['coordinateFrame'] = {'front': '+Z toward the reference camera (az -36)', 'up': '+Y', 'scaleReference': 'island ~22 units wide'}
spec['silhouette'] = {'boundingShape': 'rounded-quad slab over inverted faceted cone', 'aspectRatios': [W / D, depth / W],
                      'symmetry': 'asymmetric', 'dominantCurves': ['rim outline'], 'negativeSpaces': ['gaps between hanging crystals'],
                      'landmarks': ['cone tip front-centre', 'rock spire back-centre', 'clouds top corners']}
spec['lightingFromPhoto'] = [{'type': 'directional', 'direction': [-0.55, 0.72, 0.42], 'color': '#FFF1DC', 'intensity': 3.0,
                              'note': 'warm key upper-left'},
                             {'type': 'hemisphere', 'sky': '#CDEBE4', 'ground': '#B39A6B', 'intensity': 1.4}]
spec['repetitionSystems'] = [
    {'id': 'traced-trees', 'level': 'micro', 'parent': 'cliff', 'count': n, 'primitive': 'ellipsoid',
     'elementComponentIds': [f'tree-{i}-crown' for i in range(n)], 'placement': {'mode': 'traced-points'}},
    {'id': 'crystal-set', 'level': 'meso', 'parent': 'cliff', 'count': len(crys), 'primitive': 'cone',
     'elementComponentIds': [f'crystal-{i}' for i in range(len(crys))], 'placement': {'mode': 'traced-points'}},
]
json.dump(spec, open(SPEC, 'w'), indent=1)  # reviewHistory/visualEvidence are carried over (spec is loaded, not recreated)
print(len(comps), 'components;', len(spec['materials']), 'materials')
