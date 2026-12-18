"""Strict-quality fields for the cottage spec; run after apply_material_analysis.py (see tools/spec.sh)."""
import json
spec = json.load(open('object-sculpt-spec.json')); ana = json.load(open('material-analysis.json'))
pbr = {r['materialSpecId']: r['assignment']['evidence']['pbr'] for r in ana['regions']}
mats = {m['id']: m for m in spec['materials']}
CLASS = {'red-roof': 'wood', 'gable': 'wood', 'wall-wood': 'wood', 'wall-dark': 'wood', 'shingle': 'wood',
         'annex-roof': 'wood', 'fascia': 'wood', 'window-dark': 'unknown'}
def rgba(h): h = h.lstrip('#'); return f'rgba({int(h[0:2],16)}, {int(h[2:4],16)}, {int(h[4:6],16)}, 1.0)'
for mid, m in mats.items():
    base = m['roughness'] if isinstance(m.get('roughness'), (int, float)) else m['roughness'].get('base', 0.85)
    m['roughness'] = {'base': base, 'map': pbr[mid]['maps']['roughness']['path'] if mid in pbr else f'procedural:{mid}-fbm', 'variation': 0.08}
mats['red-roof']['localOverrides'] = [{'id': 'roof-plank-seams', 'kind': 'groove', 'region': 'vertical seams every ~0.3', 'evidenceRef': 'detail:red-roof-seams'}]
mats['shingle']['localOverrides'] = [{'id': 'shingle-rows', 'kind': 'groove', 'region': 'horizontal rows', 'evidenceRef': 'detail:lean-to-shingles'}]
mats['wall-wood']['ambientOcclusion'] = {'cavityStrength': 0.4, 'note': 'dark under eaves and annex deck'}
for c in spec['componentTree']:
    m = mats[c['material']]
    pal = (pbr.get(c['material']) or {}).get('palette') or m['albedo']['secondary']
    c['colorMaterialRecipe'] = {'dominantAlbedo': rgba(m['albedo']['dominant']), 'secondaryAlbedo': rgba(pal[1] if len(pal) > 1 else pal[0]),
                                'materialClass': CLASS[c['material']], 'materialClassConfidence': 0.75, 'evidenceRef': c['evidenceRefs'][0]}
ids = {c['id'] for c in spec['componentTree']}
for d in spec['preSpecAssessment']['detailInventory']['details']:
    assert d['component'] in ids, d['component']
    d['mapsTo'] = {'ref': d['component'], 'field': 'component.localFeatures' if d['kind'] in ('ridge', 'hole') else 'material.localOverrides'}
    d['realization'] = 'unreported'
def tgt(i, n, tier, passes, refs, ev, s=0.75):
    return {'id': i, 'name': n, 'tier': tier, 'passIds': passes, 'minimumScore': s, 'mustPass': tier == 'critical', 'componentRefs': refs, 'evidenceRefs': [ev]}
spec['featureReviewTargets'] = [
    tgt('house-silhouette', 'L-shaped house + pavilion silhouette', 'critical', ['blockout', 'structural-pass'], ['main-body', 'annex-deck'], 'full-object', 0.8),
    tgt('steep-red-gable', 'Steep red gable roof', 'critical', ['blockout', 'form-refinement'], ['main-roof-front', 'gable-infill'], 'detail:red-roof-seams'),
    tgt('shingle-leanto', 'Low shingle lean-to', 'critical', ['structural-pass', 'form-refinement'], ['leanto-roof'], 'detail:lean-to-shingles'),
    tgt('raised-pavilion', 'Raised hipped pavilion', 'critical', ['blockout', 'structural-pass'], ['annex-roof', 'annex-deck'], 'detail:annex-hipped-roof'),
    tgt('palette', 'Roof/wall/annex palette', 'critical', ['material-pass', 'surface-pass'], ['main-roof-front', 'annex-roof'], 'detail:red-roof-seams'),
    tgt('small-details', 'Window, hatch, finials, crate', 'important', ['form-refinement'], ['gable-window', 'roof-hatch', 'finial-0'], 'detail:annex-finials'),
]
spec['lightingFromPhoto'] = [
    {'type': 'directional', 'role': 'key', 'direction': [-0.55, 0.72, 0.42], 'color': '#FFF1DC', 'intensity': 3.0, 'shadow': 'soft ground shadow + contact shadow under eaves'},
    {'type': 'hemisphere', 'role': 'fill', 'sky': '#CDEBE4', 'ground': '#B39A6B', 'intensity': 1.4},
    {'type': 'directional', 'role': 'rim', 'direction': [0.6, 0.3, -0.7], 'color': '#E8FFF6', 'intensity': 0.6},
    {'type': 'tone', 'toneMapping': 'Neutral, exposure 1.0', 'note': 'ambient occlusion intent under eaves'}]
json.dump(spec, open('object-sculpt-spec.json', 'w'), indent=1)
print('finished', len(spec['componentTree']))
