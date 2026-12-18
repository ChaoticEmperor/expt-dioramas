"""ObjectSculptSpec for the sky-island cottage + annex (img2threejs procedural-generic run).

House frame: y up, ground at y = 0, ridge along X, window gable at +X, lean-to on the +Z long side,
annex at the +X end shifted toward +Z. The root carries the fitted yaw (P['yaw']).
All dimensions are world units of the island scene (trace: cottage span 4.68, height 5.7; annex 2.65, 3.9).

Run:  sh tools/spec.sh   (build -> material analysis -> apply -> finish fields)
"""
import copy, json, math, sys

P = json.load(open('params.json'))          # fitted proportions (see tools/fit.py); edited by hand or the fitter
SPEC = 'object-sculpt-spec.json'
spec = json.load(open(SPEC))
_T = json.load(open('../../notes/spec-templates.json'))
TPL, MTPL = _T['component'], _T['material']
assess = json.load(open('assessment.json'))


def comp(cid, name, prim, level, parent, pos, dims, mat, rot=(0, 0, 0), ev='full-object', desc=None, why=''):
    c = copy.deepcopy(TPL)
    c.update(id=cid, name=name, primitive=prim, level=level, parent=parent, importance=0.7, confidence=0.7,
             topologyClass='assembled-solid', topologyRationale=why or f'{prim} from the observed form',
             material=mat, materialLayers=[mat], evidenceRefs=[ev], fidelityTier='blockout')
    c['dimensions'] = dict(width=dims[0], height=dims[1], depth=dims[2], units='world', confidence=0.7)
    c['transform'] = dict(position=list(pos), rotation=list(rot))
    c['actionProfile']['animationRole'] = 'root' if parent is None else 'static-part'
    c['actionProfile']['destruction']['fractureGroup'] = cid
    if desc:
        c['geometryDescriptor'].update(desc)
    if parent is not None:
        c['attachment'] = dict(parentSocket=parent, contactType='embed', localStart=list(pos), localEnd=list(pos),
                               embedDepth=0.03, gapTolerance=0.03)
    return c


W, D, H = P['mainW'], P['mainD'], P['wallH']           # main block (X length, Z depth, wall height)
R = P['roofRise']; OV = P['overhang']
C = []
# root: main body (box centred at y = H/2); the root carries the scene yaw
C.append(comp('main-body', 'Main house walls', 'box', 'macro', None, (0, H / 2, 0), (W, H, D), 'wall-wood',
              rot=(0, P['yaw'], 0), ev='detail:wall-boards'))
# gable infill: triangle in the body's ZY plane, extruded along X (Ry(pi/2) maps profile Z->X, X->-Z)
tri = {'points': [[-D / 2, 0], [D / 2, 0], [0, R]], 'depth': W}
C.append(comp('gable-infill', 'Gable infill (orange)', 'extrude', 'meso', 'main-body', (-W / 2, H / 2, 0), (1, 1, 1),
              'gable', rot=(0, math.pi / 2, 0), ev='detail:gable-window', desc={'profile2D': tri},
              why='Asymmetric plate: triangle profile extruded along the ridge (core.construction.plate).'))
# roof slabs: thin boxes tilted by the pitch, one per side, with overhang
pitch = math.atan2(R, D / 2)
slope = math.hypot(R, D / 2) + OV
for side, sgn in (('front', 1), ('back', -1)):
    cz = sgn * (D / 4 + OV * 0.5 * math.cos(pitch)) ; cy = H / 2 + R / 2 - OV * 0.5 * math.sin(pitch)
    C.append(comp(f'main-roof-{side}', f'Red roof slab {side}', 'box', 'meso', 'main-body', (0, cy + 0.08, cz),
                  (W + 2 * OV, 0.16, slope), 'red-roof', rot=(sgn * pitch, 0, 0), ev='detail:red-roof-seams'))
C.append(comp('roof-hatch', 'Roof hatch', 'box', 'micro', 'main-body',
              (-W * 0.15, H / 2 + R * 0.45 + 0.2, D * 0.22), (0.45, 0.3, 0.35), 'shingle', rot=(pitch, 0, 0),
              ev='detail:roof-hatch'))
C.append(comp('gable-window', 'Gable window', 'box', 'micro', 'main-body', (W / 2 + 0.02, H / 2 + R * 0.3, D * 0.1),
              (0.06, 0.55, 0.35), 'window-dark', ev='detail:gable-window'))
# lean-to on +Z: low walls + shingle roof sweeping from under the main eave
LD, LH = P['leanD'], P['leanH']
C.append(comp('leanto-body', 'Lean-to walls', 'box', 'macro', 'main-body', (-W * 0.08, -H / 2 + LH / 2, D / 2 + LD / 2),
              (W * 0.84, LH, LD), 'wall-dark', ev='detail:leanto-vertical-boards'))
lp = math.atan2(H - LH + 0.2, LD)                    # pitch from main eave down to the lean-to eave
ll = math.hypot(H - LH + 0.2, LD) + P['leanOv']
C.append(comp('leanto-roof', 'Lean-to shingle roof', 'box', 'meso', 'main-body',
              (-W * 0.08, -H / 2 + (H + LH) / 2 + 0.1 - P['leanOv'] * 0.5 * math.sin(lp), D / 2 + LD / 2 + P['leanOv'] * 0.5 * math.cos(lp)),
              (W * 0.84 + 0.5, 0.14, ll), 'shingle', rot=(lp, 0, 0), ev='detail:lean-to-shingles'))
# annex: raised deck pavilion at the +X end, shifted toward +Z
AW, AH, DH = P['annexW'], P['annexH'], P['deckH']
ax, az = W / 2 + AW / 2 - 0.15, D / 2 - AW / 2 + P['annexZ']
C.append(comp('annex-deck', 'Annex deck', 'box', 'macro', 'main-body', (ax, -H / 2 + DH, az), (AW + 0.3, 0.18, AW + 0.3),
              'shingle', ev='detail:annex-deck-stilts'))
for i, (sx, sz) in enumerate([(-1, -1), (1, -1), (-1, 1), (1, 1)]):
    C.append(comp(f'annex-stilt-{i}', f'Annex stilt {i}', 'cylinder', 'meso', 'annex-deck',
                  (sx * AW * 0.42, -DH / 2, sz * AW * 0.42), (0.16, DH, 0.16), 'fascia', ev='detail:annex-deck-stilts'))
    C.append(comp(f'annex-post-{i}', f'Annex post {i}', 'box', 'meso', 'annex-deck',
                  (sx * AW * 0.45, AH / 2, sz * AW * 0.45), (0.14, AH, 0.14), 'fascia', ev='detail:annex-posts'))
C.append(comp('annex-walls', 'Annex back walls', 'box', 'meso', 'annex-deck', (-AW * 0.1, AH * 0.42, -AW * 0.1),
              (AW * 0.75, AH * 0.84, AW * 0.75), 'wall-wood', ev='detail:annex-posts'))
C.append(comp('crate-window', 'Crate window', 'box', 'micro', 'annex-walls', (AW * 0.2, 0.0, AW * 0.38),
              (0.55, 0.55, 0.12), 'shingle', ev='detail:crate-window'))
C.append(comp('annex-fascia', 'Annex fascia band', 'box', 'meso', 'annex-deck', (0, AH + 0.15, 0), (AW + 0.45, 0.3, AW + 0.45),
              'fascia', ev='detail:annex-fascia'))
RW = (AW + 0.7) * math.sqrt(2)
# 4-segment lathe = square pyramid (the generator's cone ignores radialSegments; blockout-1 review)
C.append(comp('annex-roof', 'Annex hipped roof', 'lathe', 'macro', 'annex-deck', (0, AH + 0.3, 0),
              (RW, P['annexRise'], RW), 'annex-roof', rot=(0, math.pi / 4, 0), ev='detail:annex-hipped-roof',
              desc={'latheProfile': {'points': [[0.0, 0.0], [0.5, 0.0], [0.0, 1.0]], 'segments': 4}},
              why='Hipped roof = square pyramid: lathe with 4 segments, rotated 45 deg.'))
for i, (fx, fz, fy) in enumerate([(0, 0, AH + 0.3 + P['annexRise']), (AW * 0.25, AW * 0.25, AH + 0.3 + P['annexRise'] * 0.55)]):
    C.append(comp(f'finial-{i}', f'Finial {i}', 'box', 'micro', 'annex-deck', (fx, fy + 0.2, fz), (0.2, 0.5, 0.2), 'fascia',
                  ev='detail:annex-finials'))
LF = {'main-roof-front': [('roof-plank-seams', 'groove', 'vertical seams every ~0.3')],
      'main-roof-back': [('roof-plank-seams-back', 'groove', 'vertical seams every ~0.3')],
      'leanto-roof': [('shingle-rows', 'groove', 'overlapping rows every ~0.35')],
      'main-body': [('wall-boards', 'groove', 'horizontal boards every ~0.25')],
      'leanto-body': [('vertical-boards', 'groove', 'vertical boards every ~0.3')],
      'annex-deck': [('deck-planks', 'groove', 'planks along X')]}
for c in C:
    c['localFeatures'] = [{'id': i, 'kind': k, 'description': d, 'evidenceRef': c['evidenceRefs'][0]} for i, k, d in LF.get(c['id'], [])]
spec['componentTree'] = C

# ---- materials (palette sampled from the crop; see notes/image-analysis.md L6) -------------------
def mat(mid, name, hexc, alts, rough=0.85, flat=True):
    m = copy.deepcopy(MTPL)
    m.update(id=mid, name=name, baseColor=hexc, color=hexc, roughness=rough, metalness=0.0, flatShading=flat)
    m['albedo'] = {'dominant': hexc, 'secondary': alts, 'samplingNotes': 'sampled from the cottage crop'}
    m['colorVariation']['palette'] = [hexc] + alts
    return m


spec['materials'] = [
    mat('red-roof', 'Red plank roof', '#C85F3C', ['#AA4B32', '#D8704A']),
    mat('gable', 'Orange gable boards', '#B45F37', ['#8F4A2B']),
    mat('wall-wood', 'Wall boards', '#966E4B', ['#7A5A3C', '#A9805A']),
    mat('wall-dark', 'Dark lean-to boards', '#5F4632', ['#4A3627']),
    mat('shingle', 'Light shingles / deck', '#CDAA82', ['#B8946C', '#DDBE98']),
    mat('annex-roof', 'Pale annex roof', '#E1DED7', ['#CDCDC8']),
    mat('fascia', 'Brown fascia / posts', '#AA643C', ['#8C5030']),
    mat('window-dark', 'Window opening', '#2E2219', ['#1E1610'], 0.95),
]
spec['preSpecAssessment'] = assess['preSpecAssessment']
spec['qualityContract'].update(assess['qualityContract'])
evid = spec['viewEvidence'][:1]
for d in assess['preSpecAssessment']['detailInventory']['details']:
    r = d['region']
    evid.append({'id': 'detail:' + d['id'], 'view': 'primary', 'imageRegion': {'x': r['x0'], 'y': r['y0'], 'width': r['x1'] - r['x0'],
                 'height': r['y1'] - r['y0'], 'units': 'normalized'}, 'observations': [d['description']], 'confidence': d['confidence']})
spec['viewEvidence'] = evid
spec['referenceCamera'] = {'solved': False, 'fovDegrees': 22.0, 'aspect': 410 / 370, 'orientation': {'yaw': -36.0, 'pitch': -28.0, 'roll': 0.0},
                           'positionHint': [0, 0, 0], 'note': 'scene camera direction; framed on the object (crop of the scene view)'}
spec['coordinateFrame'] = {'front': 'lean-to side (+Z) before yaw', 'up': '+Y', 'scaleReference': 'island scene units'}
spec['silhouette'] = {'boundingShape': 'L-shaped house with tall gable and raised pavilion', 'aspectRatios': [410 / 370],
                      'symmetry': 'asymmetric', 'dominantCurves': [], 'negativeSpaces': ['under the annex deck'],
                      'landmarks': ['ridge', 'annex apex finial', 'lean-to eave']}
spec['repetitionSystems'] = [{'id': 'annex-stilts', 'level': 'micro', 'parent': 'annex-deck', 'count': 4, 'primitive': 'cylinder',
                              'elementComponentIds': [f'annex-stilt-{i}' for i in range(4)], 'placement': {'mode': 'corners'}},
                             {'id': 'annex-posts', 'level': 'micro', 'parent': 'annex-deck', 'count': 4, 'primitive': 'box',
                              'elementComponentIds': [f'annex-post-{i}' for i in range(4)], 'placement': {'mode': 'corners'}}]
json.dump(spec, open(SPEC, 'w'), indent=1)
print(len(C), 'components')
