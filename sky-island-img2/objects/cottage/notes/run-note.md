# Cottage run note (procedural-generic, standalone, vision authorized)
local-spec-search: D1 gable roof construction. Check: gable/roof silhouette IoU on the crop.
  core.construction.plate -> APPLY (extrude profile2D from Z=0..depth for the gable infill; "keep observed offsets");
  core.pbr-ambient-occlusion-ao -> APPLY as lighting intent (contact AO under eaves); 3rd hit not relevant.
Orientation: house built in its own frame (ridge along X, window gable +X, lean-to +Z, annex at +X/+Z);
  yaw fitted to the crop silhouette; camera = scene camera direction (az -36, el 28, fov 22).
