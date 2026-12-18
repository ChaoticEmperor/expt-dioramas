# Trial F: linegel/threejs-complete-set-of-skill

Scene: sky-island round 4 copy. Scorer: `tools/score.py`, lower total is better. Camera, lighting, post, grade and scorer were not changed.

- **Baseline** (review/0): `{"iou": 0.8099, "chamfer": 6.82, "dE": 7.68, "lpips": 0.4424, "total": 2.7118}`
- **Final** (review/final, all 9 views, errors []): `{"iou": 0.8121, "chamfer": 6.67, "dE": 7.56, "lpips": 0.4423, "total": 2.6810}`
- **Net:** -0.0308

## Changes kept

| # | What | Skill / section | Total | Delta vs previous kept |
|---|------|-----------------|-------|------------------------|
| 1 | Replaced the 70 random `cliffBlocks` with long vertical prism columns (`cliffColumns()` in island.js): an outer ring of 120 tapered 5/6-sided prisms running from the lip to feet at varied depths, plus 80 shorter underside columns hanging toward the tip, so the lower silhouette is ragged column tips. Old blocks remain behind `?oldblocks`. | object-sculptor stage 2 ("repeated rhythm" identity anchor) and procedural-patterns "Repeated detail"; procedural-geometry table row "cliffs: explicit walls/band meshes" | 2.6908 (r1) | -0.0210 (score) |
| 2 | Column trees changed from stacked balls to one tall tapered "felt bullet" crown with 2–4 lobes clinging to its flanks. It draws the same sequence from the shared generator as the old version, so no other placement moves. Crown width x1.2, taper 0.25. | sculptor stage 4 (silhouette before micro detail); vegetation section 3 (keep placement identity stable; seed variation must not change species) | 2.6946 (r6) | +0.0038: kept on visual grounds (≤ +0.005; the shape is clearly closer to the reference's bullet trees) |
| 3 | Grey spire rebuilt as a cluster of 7 pillars: straight-walled 5/6-sided prisms that round in over their top third, with large flat vertical faces and a paler grey. Old version behind `?oldspire`. | sculptor stage 2 (decompose into identity anchors) and stage 3 (cheapest representation per part) | 2.6919 (r7) | -0.0027 (score) |
| 4 | Cliff columns made narrower and more numerous (n1 120→180, radius 0.55–1.0 → 0.4–0.75) and given a warmer brown/tan palette, matching the reference's smaller interlocking orange-tan columns. | sculptor stage 5 "Material" (base colour per region); stage 6 verify (repeated rhythm) | 2.6810 (r11) | -0.0109 (score) |

## Tried and reverted

| Review | Change | Total | Why reverted |
|--------|--------|-------|--------------|
| r2 | Cliff body row jitter x0.3 plus longer column feet (len 0.9–1.3) | 2.6999 | worse |
| r3 | Row jitter x0.3 alone | 2.6985 | worse (the body's facets help between the columns) |
| r4 | Bullet column trees, first version | 2.6993 | the shared random stream changed, so every tree moved (confounded); fixed in r5 |
| r5 | Bullet trees with the stream preserved, sharper taper 0.35, width x1.0 | 2.6962 | +0.0054, slightly too conifer-like; superseded by r6 |
| r8 | Crystals as prism body plus pyramid tip | 2.7648 | bug: tips pointed up |
| r9 | Same with orientation fixed | 2.7134 | worse; blunt, boxy shards that look less like the reference |
| r10 | Lime colour ramp for the column trees | 2.6944 | +0.0025 and not clearly closer visually |
| r12 | Even denser columns (n1 240, n2 120, radius 0.35–0.65) | 2.6861 | worse than r11 |

12 scored iterations plus the final capture.

**Final renders:** `skill-trials/f-linegel/review/final/` (9 views, `cmp.png` = scorer comparison of the default view).

## How useful was the pack

Moderately useful as a method, not as a source of ready-made recipes. The value came from **threejs-object-sculptor**. Its decompose step ("mark identity anchors: repeated rhythms, silhouette breaks; a later average that erases one fails") pointed straight at the main problem: the cliff's random small facets erased the "long vertical columns" anchor. Its "pick the cheapest representation per part" step led to repeated tapered prisms rather than a smarter displaced skin. That framing produced both of the clear score wins (cliff columns and the spire as pillars). **procedural-vegetation** contributed one real lesson in practice: placement identity must not depend on seed variation. Breaking that in r4 reshuffled every tree, and keeping the shared random stream unchanged fixed it.

Accuracy for r187 WebGPU: nothing here conflicted with r187. The r185-specific notes (Uint16 index 65535 restart, `computeAsync` is not a GPU fence, BatchedMesh still multi-draws, MikkTSpace de-indexing) look correct but are irrelevant to a static diorama.

What it lacked: the skills are written as abstract compiler-style contracts (owners, revisions, error bounds, hysteresis). None of them has concrete stylised or low-poly shape recipes, such as how to build a felt bullet tree, a faceted crystal, or columnar cliff strata, or what proportions read as "cute diorama". The vegetation skill is about L-system growth, dense grass and wind, not stylised crowns. The geometry skill is about writers, capacities and LOD. A large share of the text (performance, lifecycle, LOD transitions, physics handoffs) doesn't apply to matching a reference image. The router plus the sculptor's six stages is the part worth keeping.
