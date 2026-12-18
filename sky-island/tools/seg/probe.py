"""print the SAM regions under given reference pixels: area, score, colour fractions, mean HSV"""
import sys, pickle, numpy as np, cv2
D = pickle.load(open('reference/seg/masks.pkl', 'rb'))
im = cv2.imread('reference/reference.png'); hsv = cv2.cvtColor(im, cv2.COLOR_BGR2HSV)
pts = [tuple(map(int, a.split(','))) for a in sys.argv[1:]]
for (px, py) in pts:
    print(f'== {px},{py}')
    for k, m in enumerate(D['masks']):
        x0, y0, x1, y1 = m['bbox']
        if not (x0 <= px <= x1 and y0 <= py <= y1): continue
        crop = np.unpackbits(m['crop'], axis=1)[:, :m['cw']].astype(bool)
        if not crop[py - y0, px - x0]: continue
        h = hsv[y0:y0 + crop.shape[0], x0:x0 + crop.shape[1]][crop]
        print(f'  k{k:3d} area {m["area"]:7d} bbox {m["bbox"]} score {m["score"]:.2f} meanHSV {h.mean(0).round(0)} sdV {h[:,2].std():.0f}')
