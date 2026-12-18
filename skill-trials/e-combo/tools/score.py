"""Score a render against the reference: silhouette IoU, edge chamfer, per-region colour (CIEDE2000), LPIPS.

    ../tools-venv/bin/python tools/score.py <render.png> [--ref reference/reference.png] [--out compare.png] [--json]

Both images are resized to the render's size. The "silhouette" is everything that is not teal sky (island, clouds),
cleaned of petals. Lower is better for chamfer, dE and LPIPS; higher for IoU. `total` folds them into one number
(lower is better) so a fitting loop can minimise it.
"""
import argparse, json, sys
import numpy as np
import cv2
from skimage.color import rgb2lab, deltaE_ciede2000

def load(p, size=None):
    im = cv2.cvtColor(cv2.imread(p, cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)
    if size is not None and (im.shape[1], im.shape[0]) != size:
        im = cv2.resize(im, size, interpolation=cv2.INTER_AREA)
    return im

def sky_mask(im):
    f = im.astype(np.float32) / 255
    r, g, b = f[..., 0], f[..., 1], f[..., 2]
    sky = ((b - r) > 0.10) & ((g - r) > 0.08) & (np.abs(g - b) < 0.16)
    return sky

def silhouette(im):
    m = (~sky_mask(im)).astype(np.uint8)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    m = cv2.morphologyEx(m, cv2.MORPH_OPEN, k)            # drop petals and specks
    m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, k)
    return m.astype(bool)

def edges(im, mask):
    g = cv2.GaussianBlur(cv2.cvtColor(im, cv2.COLOR_RGB2GRAY), (5, 5), 1.2)
    e = cv2.Canny(g, 40, 110) > 0
    return e & cv2.dilate(mask.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)

def chamfer(ea, eb):
    if ea.sum() == 0 or eb.sum() == 0: return 99.0
    da = cv2.distanceTransform((~ea).astype(np.uint8), cv2.DIST_L2, 3)
    db = cv2.distanceTransform((~eb).astype(np.uint8), cv2.DIST_L2, 3)
    return float(0.5 * (np.minimum(db[ea], 40).mean() + np.minimum(da[eb], 40).mean()))

def region_de(a, b, ma, mb, n=(6, 4)):
    """mean CIEDE2000 between region-average colours (inside both silhouettes) on an n[0] x n[1] grid"""
    H, W = a.shape[:2]
    la, lb = rgb2lab(a / 255.0), rgb2lab(b / 255.0)
    both = ma & mb
    out = []
    for j in range(n[1]):
        for i in range(n[0]):
            sl = (slice(j * H // n[1], (j + 1) * H // n[1]), slice(i * W // n[0], (i + 1) * W // n[0]))
            m = both[sl]
            if m.sum() < 200: continue
            ca, cb = la[sl][m].mean(0), lb[sl][m].mean(0)
            out.append(((i, j), float(deltaE_ciede2000(ca[None], cb[None])[0]), ca.tolist(), cb.tolist()))
    return out

_lp = None
def lpips_score(a, b):
    global _lp
    import torch, lpips
    if _lp is None:
        # lpips ships its own small linear-layer weights in torch's legacy format; allow that one bundled file
        _orig = torch.load
        torch.load = lambda f, *k, **kw: _orig(f, *k, **{**kw, 'weights_only': False}) if str(f).startswith(lpips.__path__[0]) else _orig(f, *k, **kw)
        try: _lp = lpips.LPIPS(net='alex', verbose=False)
        finally: torch.load = _orig
    t = lambda x: torch.from_numpy(cv2.resize(x, (512, 288)).astype(np.float32) / 127.5 - 1).permute(2, 0, 1)[None]
    with torch.no_grad(): return float(_lp(t(a), t(b)).item())

def score(render_p, ref_p, out_p=None, use_lpips=True):
    b = load(render_p)
    size = (b.shape[1], b.shape[0])
    a = load(ref_p, size)
    ma, mb = silhouette(a), silhouette(b)
    iou = float((ma & mb).sum() / max(1, (ma | mb).sum()))
    ch = chamfer(edges(a, ma), edges(b, mb))
    reg = region_de(a, b, ma, mb)
    de = float(np.mean([r[1] for r in reg])) if reg else 99.0
    lp = lpips_score(a, b) if use_lpips else None
    total = (1 - iou) * 4 + ch / 10 + de / 20 + (lp or 0) * 2
    res = {"iou": round(iou, 4), "chamfer": round(ch, 2), "dE": round(de, 2), "lpips": None if lp is None else round(lp, 4),
           "total": round(total, 4), "regions": [{"cell": r[0], "dE": round(r[1], 1)} for r in reg]}
    if out_p:
        ov = (0.5 * a + 0.5 * b).astype(np.uint8)
        xor = np.zeros_like(a); xor[ma & ~mb] = (230, 60, 60); xor[mb & ~ma] = (60, 120, 230); xor[ma & mb] = (200, 200, 200)
        top = np.concatenate([a, b], 1); bot = np.concatenate([ov, xor], 1)
        cv2.imwrite(out_p, cv2.cvtColor(np.concatenate([top, bot], 0), cv2.COLOR_RGB2BGR))
    return res

if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('render'); ap.add_argument('--ref', default='reference/reference.png'); ap.add_argument('--out')
    ap.add_argument('--no-lpips', action='store_true')
    a = ap.parse_args()
    r = score(a.render, a.ref, a.out, not a.no_lpips)
    print(json.dumps({k: v for k, v in r.items() if k != 'regions'}))
