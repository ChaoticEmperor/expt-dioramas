# Reference suitability — verdict: CONDITIONAL

Rubric: grimoire/intake/validation_rubric.md (standalone one-image lane).

Pass criteria met: one obvious target (the floating island as a bounded diorama prop), occupies
~75% of the frame, strong silhouette against flat teal sky, all major materials visible, can be
approximated with procedural primitives (low-poly stylisation is the source style).

Reject criterion triggered and how it is handled: "photo is a scene, not an object reference".
The island is treated as ONE composite object (a tabletop diorama prop) whose sub-assemblies are
houses, trees, rocks, crystals, paths. This is a deliberate scope stretch requested by the user
(Paul asked to run this skill on the diorama). Clouds and sky are kept as separate environment
parts outside the object root.

Conditional criteria: one view only; back half occluded by trees (macro shape still clear);
fine surface detail via procedural texture; stylisation accepted (source is stylised low-poly);
no brand/logo/text.

Hidden/unknown: back rim and back cliff, house interiors and back walls -> inferred, labelled.

## Admission
- original reference/reference.png: REJECTED by check_reference_admission.py — foreground 0.996
  (the teal gradient sky is read as foreground; the check expects a flat background).
- derived reference/reference-isolated.png: same pixels, sky replaced by white using the round-2
  sky rule (b-r>0.10, g-r>0.08, |g-b|<0.16; 7px open/close; components >0.2%). ADMITTED, fg 0.578.
  Known artefacts: small holes on teal-lit shadow sides of cliff trees. No new information added.
