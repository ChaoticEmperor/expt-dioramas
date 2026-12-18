"""Stage 1 of trace-to-shape: cut the reference into object regions with SAM 2 (2D segmentation only).

Tiles the full-res reference, prompts SAM 2 with a point grid, keeps confident masks, removes duplicates,
and writes every surviving mask (bbox crop, packed) to reference/seg/masks.pkl.

    ../tools-venv/bin/python tools/seg/segment.py [stride]
"""
import sys, os, json, time
sys.path.insert(0, os.path.dirname(__file__)); import nohb  # noqa
import numpy as np, torch
from PIL import Image
from transformers import Sam2Model, Sam2Processor

STRIDE = int(sys.argv[1]) if len(sys.argv) > 1 else 44
REF = 'reference/reference.png'
OUT = 'reference/seg'
os.makedirs(OUT, exist_ok=True)
M = 'facebook/sam2.1-hiera-large'
proc = Sam2Processor.from_pretrained(M)
model = Sam2Model.from_pretrained(M).to('mps').eval()
im = Image.open(REF).convert('RGB')
W, H = im.size
TS = 1024
tiles = sorted(set([(0, 0), (801, 0), (W - TS, 0), (0, H - TS), (801, H - TS), (W - TS, H - TS)]))
# plus one downscaled whole-image pass for the big things (clouds, spire, cliff, lawns)
t0 = time.time()
cands = []   # (score, area, bbox, packed full-res mask)

def run(img, ox, oy, scale, pts):
    for b in range(0, len(pts), 32):
        chunk = pts[b:b + 32]
        inp = proc(images=img, input_points=[[[p] for p in chunk]], input_labels=[[[1]] * len(chunk)], return_tensors='pt').to('mps')
        with torch.no_grad():
            out = model(**inp, multimask_output=True)
        masks = proc.post_process_masks(out.pred_masks.cpu(), inp['original_sizes'].cpu())[0]  # n,3,h,w
        ious = out.iou_scores[0].float().cpu().numpy()                                           # n,3
        for i in range(masks.shape[0]):
            for k in range(3):
                if ious[i, k] < 0.84: continue
                m = masks[i, k].numpy().astype(bool)
                a = int(m.sum())
                if a < 120 * scale * scale: continue
                if scale != 1:
                    m = np.array(Image.fromarray(m).resize((round(m.shape[1] / scale), round(m.shape[0] / scale)), Image.NEAREST))
                ys, xs = np.where(m)
                if len(xs) == 0: continue
                X0, Y0, X1, Y1 = xs.min(), ys.min(), xs.max(), ys.max()
                crop = m[Y0:Y1 + 1, X0:X1 + 1]
                X0 += ox; Y0 += oy
                if X0 + crop.shape[1] > W or Y0 + crop.shape[0] > H: crop = crop[:H - Y0, :W - X0]
                cands.append((float(ious[i, k]), int(crop.sum()), (int(X0), int(Y0), int(X0 + crop.shape[1] - 1), int(Y0 + crop.shape[0] - 1)), crop))

for (x, y) in tiles:
    tile = im.crop((x, y, x + TS, y + TS))
    pts = [[px, py] for py in range(STRIDE // 2, TS, STRIDE) for px in range(STRIDE // 2, TS, STRIDE)]
    run(tile, x, y, 1, pts)
    print('tile', x, y, len(cands), round(time.time() - t0), flush=True)
small = im.resize((1313, 736))
s = 1313 / W
run(small, 0, 0, s, [[px, py] for py in range(20, 736, 40) for px in range(20, 1313, 40)])
print('global', len(cands), round(time.time() - t0), flush=True)

# de-duplicate: greedy by score, drop masks with IoU > 0.75 to a kept one
cands.sort(key=lambda c: -c[0])
kept = []
def iou(c, k):
    x0, y0, x1, y1 = c[2]; X0, Y0, X1, Y1 = k[2]
    ix0, iy0, ix1, iy1 = max(x0, X0), max(y0, Y0), min(x1, X1), min(y1, Y1)
    if ix1 < ix0 or iy1 < iy0: return 0.0
    a = c[3][iy0 - y0:iy1 - y0 + 1, ix0 - x0:ix1 - x0 + 1]
    b = k[3][iy0 - Y0:iy1 - Y0 + 1, ix0 - X0:ix1 - X0 + 1]
    inter = int((a & b).sum())
    return inter / (c[1] + k[1] - inter)
for c in cands:
    if not any(iou(c, k) > 0.75 for k in kept): kept.append(c)
print('kept', len(kept), round(time.time() - t0), flush=True)
import pickle
pickle.dump({'shape': (H, W), 'masks': [{'score': k[0], 'area': k[1], 'bbox': k[2], 'crop': np.packbits(k[3], axis=1), 'cw': k[3].shape[1]} for k in kept]},
            open(f'{OUT}/masks.pkl', 'wb'))
