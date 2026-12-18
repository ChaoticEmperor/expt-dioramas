# Trace the lake outline in the reference's top view: rays from the lake centre, stop at the white floor.
# Prints [px, py, kind] per degree; kind 'w' = the last pixel before the floor was water (a true shoreline),
# 'r' = rock/land (the island covers the lake edge there).
import sys, math, json
from PIL import Image
import numpy as np
im = np.asarray(Image.open(sys.argv[1]).convert('RGB')).astype(float)
H, W, _ = im.shape
r, g, b = im[..., 0], im[..., 1], im[..., 2]
mx = im.max(-1); mn = im.min(-1); sat = (mx - mn) / (mx + 1e-3)
water = (b > r + 25) & (g > r + 25) & (sat > 0.18)
bg = (mx > 215) & (sat < 0.10)
cx, cy = 700, 480
out = []
for a in range(0, 360, 2):
    t = math.radians(a)
    dx, dy = math.cos(t), math.sin(t)
    last = None; run = 0; kind = None
    for s in range(5, 900):
        x, y = int(cx + dx * s), int(cy + dy * s)
        if x < 0 or y < 0 or x >= W or y >= H: break
        if bg[y, x]:
            run += 1
            if run >= 6: break
        else:
            run = 0; last = (x, y); kind = 'w' if water[y, x] else 'r'
    out.append([a, last[0] if last else None, last[1] if last else None, kind])
json.dump(out, sys.stdout)
