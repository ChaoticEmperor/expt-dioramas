# Notes

## What the sheet allows
- The sheet is generated: its four views do not agree. Top and left share azimuth and scale (front boulders 135 / 133 px
  wide, gaps within a few px), so the plan is traced in the top view and heights read off the left view (~8 deg).
- Even those two disagree in places: the front boulders sit ~165 px further right in the left view while the island
  does not move. The top view wins for plan positions.
- The perspective and right views are fitted on the island only; the right view's boulders cannot be matched.
- Elevation: pines read 0.63-0.65 as tall in the top view (=> ~50 deg); the left tor's front setback wants ~57 deg; 55 is used.

## Decisions (round 1)
- Granite as stacked blocks, not a height field cut by joints: the first approach (red-rock's strata worker with granite
  jointing) gave flat walls covered in small bricks.
- The floor is opaque under a shadow catcher: a transparent floor showed the lake bowl below it from the side.
- Ground distances come from scanline + distance transform (99 ms) instead of per-cell polygon distance (2.2 s).

## Decisions (round 2)
- Outcrops are one mass again (per-level distance transform, then a wide blur), cut by thin joint slots with rounded lips
  (a rounded intersection of the mass and each block); boulders and the spit's slabs stay explicit blocks.
- Pines are whorls of flat sprays with normals bent up and out, so whorl tops catch the sun like the reference's.
- The ground is continuous across the waterline; a jump there drew the shore as a saw-tooth on the 0.08 grid.

## Open issues (after round 2)
- Tor silhouettes are straighter and more columnar than the reference's leaning domes; the big stepped foot blocks are small.
- The perspective panel draws the tors lower relative to the lake than the left view does (the sheet disagrees with itself).
- The sunken block field is fainter and smaller than the reference's.
