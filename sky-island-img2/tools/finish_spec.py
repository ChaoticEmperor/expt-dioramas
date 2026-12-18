"""Second half of spec authoring, run AFTER apply_material_analysis.py.

Fills the strict-quality fields the img2threejs validator requires: per-component
colorMaterialRecipe, roughness maps, detail -> mapsTo links, object-specific featureReviewTargets,
lighting intent, material local overrides. Values come from material-analysis.json (reference
pixels) and the assessment; nothing here is invented beyond what is labelled inferred.

Pipeline:  python3 tools/build_spec.py && python3 $SKILL/forge/stage2_spec/apply_material_analysis.py \
           object-sculpt-spec.json material-analysis.json --in-place && python3 tools/finish_spec.py
"""
import json

spec = json.load(open('object-sculpt-spec.json'))
ana = json.load(open('material-analysis.json'))
assess = json.load(open('assessment.json'))

# ---- per material: roughness map from the extracted reference PBR -----------------------------
maps = {}
for r in ana['regions']:
    pbr = r['assignment']['evidence']['pbr']
    maps[r['materialSpecId']] = pbr


def rgba(h, a=1.0):
    h = h.lstrip('#')
    return f'rgba({int(h[0:2], 16)}, {int(h[2:4], 16)}, {int(h[4:6], 16)}, {a})'


CLASS = {'grass': 'fabric', 'foliage': 'fabric', 'foliage-cliff': 'fabric', 'flowers': 'fabric', 'cloud': 'fabric',
         'cream': 'fabric', 'cliff': 'stone', 'rock': 'stone', 'crystal': 'stone', 'path': 'stone', 'brick': 'stone',
         'wood': 'wood', 'bark': 'wood', 'roof-orange': 'wood', 'roof-red': 'wood', 'roof-grey': 'plastic',
         'water': 'plastic'}
mats = {m['id']: m for m in spec['materials']}
for mid, m in mats.items():
    base = m['roughness'] if isinstance(m.get('roughness'), (int, float)) else (m.get('roughness') or {}).get('base', 0.9)
    pbr = maps.get(mid)
    rmap = pbr['maps']['roughness']['path'] if pbr else f'procedural:{mid}-roughness-fbm'
    m['roughness'] = {'base': base, 'map': rmap, 'variation': 0.08}
# local overrides (material-pass locality): cavity AO on cliff, patches on grass, lit tops on crowns
mats['cliff']['ambientOcclusion'] = {'cavityStrength': 0.45, 'note': 'darker crevices between facet columns'}
mats['cliff']['localOverrides'] = [{'id': 'cliff-shade-band', 'kind': 'stain', 'dirtAmount': 0.35, 'cavityBias': True,
                                    'region': 'lower facets and recesses', 'evidenceRef': 'detail:cliff-tone-banding'}]
mats['grass']['localOverrides'] = [{'id': 'grass-patches', 'kind': 'stain', 'fadedMask': 'lighter lawn patches',
                                    'region': 'lawn interiors', 'evidenceRef': 'detail:rim-lip'}]
mats['foliage']['localOverrides'] = [{'id': 'crown-lit-top', 'kind': 'stain', 'fadedMask': 'yellow-green lit top',
                                      'region': 'upper crown', 'evidenceRef': 'detail:foliage-tone'}]
mats['path']['localOverrides'] = [{'id': 'paver-joints', 'kind': 'groove', 'region': 'cross joints every ~0.5',
                                   'evidenceRef': 'detail:paver-joints'}]

# ---- per component colorMaterialRecipe ----------------------------------------------------------
for c in spec['componentTree']:
    m = mats[c['material']]
    pal = (maps.get(c['material']) or {}).get('palette') or m['albedo']['secondary']
    dom = m['albedo']['dominant']
    c['colorMaterialRecipe'] = {'dominantAlbedo': rgba(dom), 'secondaryAlbedo': rgba(pal[1] if len(pal) > 1 else pal[0]),
                                'materialClass': CLASS[c['material']],
                                'materialClassConfidence': 0.6 if c['material'] in ('grass', 'foliage', 'foliage-cliff', 'cloud') else 0.75,
                                'evidenceRef': c['evidenceRefs'][0],
                                'note': 'registry has no terrain/vegetation class; nearest analogue' if CLASS[c['material']] == 'fabric' else ''}
    if c['id'] in ('rock-spire', 'cabin-body', 'cottage-body'):
        c['level'] = 'macro'

# ---- detail inventory -> mapsTo ------------------------------------------------------------------
MAP = {'cliff-facets': 'cliff', 'cliff-tone-banding': 'cliff-shade-band', 'rim-lip': 'island', 'crystal-clusters': 'crystal-0',
       'cliff-trees': 'tree-14-crown', 'paver-joints': 'paver-joints', 'cabin-stilts': 'cabin-stilt-0', 'cabin-chimney': 'cabin-chimney',
       'roof-planks': 'cabin-roof', 'cottage-annex': 'annex-body', 'rock-spire': 'rock-spire', 'side-outcrops': 'rockL1-0',
       'flower-garden': 'gardenA-0', 'pond': 'pond', 'parasol-table-bench': 'parasol-canopy', 'cloud-pair': 'cloud-0-0',
       'foliage-tone': 'crown-lit-top', 'petals': 'cloud'}
for d in spec['preSpecAssessment']['detailInventory']['details']:
    d['mapsTo'] = {'ref': MAP[d['id']], 'field': 'component.localFeatures' if d['kind'] in ('ridge', 'groove', 'hole', 'chip') else 'material.localOverrides'}
    d['realization'] = 'unreported'

# ---- object-specific feature review targets (<=5 critical, <=3 important per pass) -------------
def tgt(i, name, tier, passes, refs, ev, score=0.75):
    return {'id': i, 'name': name, 'tier': tier, 'passIds': passes, 'minimumScore': score, 'mustPass': tier == 'critical',
            'componentRefs': refs, 'evidenceRefs': [ev]}


spec['featureReviewTargets'] = [
    tgt('island-silhouette', 'Island slab + cone silhouette', 'critical', ['blockout', 'structural-pass'], ['island', 'cliff'], 'full-object', 0.8),
    tgt('cliff-depth-profile', 'Cliff depth, tip at front-centre', 'critical', ['blockout', 'form-refinement'], ['cliff'], 'detail:cliff-facets'),
    tgt('corner-crystals', 'White crystals at front corners', 'critical', ['blockout', 'structural-pass'], ['crystal-0', 'crystal-3'], 'detail:crystal-clusters'),
    tgt('two-cottages', 'Cabin back-left, cottage+annex right', 'critical', ['structural-pass', 'form-refinement'], ['cabin-body', 'cottage-body', 'annex-body'], 'detail:cottage-annex'),
    tgt('rock-spire', 'Back rock spire with column trees', 'important', ['blockout', 'structural-pass'], ['rock-spire'], 'detail:rock-spire'),
    tgt('path-network', 'Y-branching paver paths', 'important', ['structural-pass'], ['path-0', 'path-2'], 'detail:paver-joints'),
    tgt('palette', 'Grass/cliff/foliage palette', 'critical', ['material-pass', 'surface-pass'], ['island', 'cliff', 'tree-0-crown'], 'detail:foliage-tone'),
    tgt('clouds', 'Two faceted clouds at top corners', 'important', ['material-pass'], ['cloud-0-0', 'cloud-1-0'], 'detail:cloud-pair'),
]

# ---- lighting intent -------------------------------------------------------------------------------
spec['lightingFromPhoto'] = [
    {'type': 'directional', 'role': 'key', 'direction': [-0.55, 0.72, 0.42], 'color': '#FFF1DC', 'intensity': 3.0,
     'shadow': 'soft PCF ground shadow and contact shadow under houses/trees', 'note': 'warm key from upper-left (observed highlight side)'},
    {'type': 'hemisphere', 'role': 'fill', 'sky': '#CDEBE4', 'ground': '#B39A6B', 'intensity': 1.4, 'note': 'teal sky fill, warm bounce'},
    {'type': 'directional', 'role': 'rim', 'direction': [0.6, 0.3, -0.7], 'color': '#E8FFF6', 'intensity': 0.6, 'note': 'cool back rim on crowns'},
    {'type': 'tone', 'toneMapping': 'Neutral (exposure 1.0)', 'note': 'tone mapping + ambient occlusion (SSAO/contact shadow) intent; teal background gradient'},
]
json.dump(spec, open('object-sculpt-spec.json', 'w'), indent=1)
print('finished spec:', len(spec['componentTree']), 'components')
