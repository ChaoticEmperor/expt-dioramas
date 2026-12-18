# img2threejs run note — sky-island (procedural-generic, standalone, vision: authorized)

## local-spec-search (3 queries, 9 hits, corpus core_3d)
- D1 cliff underside construction. Check that can fail: rim-to-tip depth profile per angle matches
  the traced cliffDepth within 15%. Hits: core.shader-mapping-lathegeometry (APPLY-as-estimate: the
  cliff is a revolved profile around the vertical axis with angle-varying depth, not radially
  symmetric -> polar loft, not LatheGeometry); core.construction.plate (REJECT: mechanical cover);
  core.procedural.axial-fit (REJECT: needs two circular rims).
- D2 foliage crowns. Check: crown lit/shade tones within dE 10 of the reference foliage class.
  Hits: core.pbr-hand-painted-vs-pbr-texture (APPLY: baked vertex-colour gradient, lit top, shaded
  base, PBR roughness ~0.9); core.pbr-roughness (APPLY: matte roughness 0.85-0.95 for all
  terrain); weathering TSL / wearness alpha (REJECT: skin-wear specific).
- Finding: the corpus has no entries for terrain, foliage, environment dioramas or clouds.
