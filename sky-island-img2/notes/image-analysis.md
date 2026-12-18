# Image analysis — reference/reference.png (2626x1472, AI-generated)

Protocol: grimoire/intake/image_analysis.md. O = observation, I = inference.

## L1 Identification
- O: a stylised low-poly floating island diorama (scene, not a single object). Category: environment
  diorama / landscape prop. primaryDomain: object (scene-scale hybrid of many props). Confidence 0.95.
- O: no characters. This is outside the skill's designed scope (single object); interior/environment
  plugins are private or not installed, so the generic object lane is applied to the whole island.

## L2 Overall form & silhouette
- O: footprint is a rounded-quad slab (four soft corners), seen from ~3/4 elevated view (~28 deg).
  Top: near-planar grass plate. Underside: an inverted, faceted cone/wedge of earth, deepest at the
  front-centre (tip ~2.4x the plate thickness below the rim), lateral sides shallower.
- O: radial-ish asymmetry; tallest mass (grey rock spire + column trees) at the back-centre.
- I: the rim outline is a superellipse-like quad; the back edge is occluded by trees.

## L3 Macro -> meso -> micro
- Macro: (1) grass top plate, (2) earth cliff underside, (3) hanging white crystals, (4) back rock
  spire, (5) left cabin, (6) right cottage + annex, (7) tree population, (8) clouds, (9) sky.
- Meso: paths (paver ribbons, 5 branches), lawn patches, side rock outcrops (left pair, right group),
  flower garden front-left, small pond front-centre, parasol, table, bench, cliff trees (egg crowns
  stuck on the cliff face), cabin stilts/porch/chimney, cottage lean-to & hipped-roof annex.
- Micro: paver joints, roof shingle/plank lines, window slots, flower clumps, lawn flowers, reeds,
  white petals drifting at the right/bottom, cliff facet slabs.

## L4 Spatial relationships
- <grass plate, sits-on, cliff>, contact: flush rim with a thin dark lip.
- <crystals, embedded-in, cliff underside>, hang downward, emerging at the cliff's lower face.
- <cliff trees, attached-to, cliff face>, crowns stand proud of the wall, trunks short/hidden.
- <cabin, behind-left-of, central lawn>; <cottage, right-of, path fork>; <annex, attached-to, cottage front-right>.
- <rock spire, behind, back tree wall>; <side outcrops, embedded-in, grass plate at rim>.
- <paths, flush-with, grass plate> (slightly raised paver ribbons).
- <clouds, floating, upper-left and upper-right of island>, not touching.

## L5 Materials (PBR)
- grass: matte dielectric, roughness ~0.9, albedo yellow-green, soft velvet appearance.
- cliff: matte dielectric, roughness ~0.95, faceted flat-shaded, albedo tan-brown (multi-tone).
- crystals: near-white faceted, roughness ~0.6, opaque (I: not translucent — no refraction visible).
- rock: pale grey, flat-shaded facets, roughness ~0.9.
- foliage: matte green, soft lumpy (I: subtle noise/bump), crowns lighter at top.
- wood: warm brown planks; roofs: orange-red terracotta (cabin orange, cottage red); annex roof grey-white.
- clouds: off-white, faceted, soft.
- Baked/visible lighting: warm key from upper-left, strong ambient, soft contact shadows, warm-teal grade.

## L6 Colour & finish (sRGB, measured in round 2 trace)
- sky: teal gradient, lighter centre-top, darker at the bottom corners.
- grass ~ (150,190,60); cliff ~ (170,120,85) light facets to (110,75,50) shaded; foliage
  (55,105,25) shade -> (175,205,70) lit top; crystals (235,230,220); roofs (205,105,60) / (190,80,55).
- finish: all matte; no metallic.

## L7 Identity-defining features
1. Deep faceted earth cone with the front-centre tip.
2. Large white crystals hanging at left-front and right-front corners.
3. Two cottages (orange cabin on stilts at back-left; red cottage + grey hipped annex at right).
4. Paver paths branching into a Y across the lawn.
5. Back-centre grey rock spire framed by tall column trees.
6. Egg-shaped trees on the cliff face.
7. Two big faceted clouds framing the top corners.

## L8 Uncertainty
- hidden: back half of the rim and underside behind the front cone; interiors of houses; back walls.
- uncertain: exact rim shape at the back (occluded); camera focal length (AI image has
  inconsistent perspective — the round-2 four-corner fit could not fit a single camera).
- needs-another-view: none available (one-image lane); back is inferred and labelled inferred.
