// Rock is part of the terrain heightfield (layout.js rockAt); this module keeps the surface lookup in one place.
import { sampleGround } from './terrain.js';
export const surfaceAt = (x, z) => sampleGround(x, z);
export const rockTopAt = surfaceAt;
