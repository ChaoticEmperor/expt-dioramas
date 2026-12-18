# Reference | before | after, one row per view.   python3.11 tools/compare3.py <before-dir> <after-dir> <out-dir> [labels]
import sys, os
from PIL import Image, ImageDraw, ImageFont
HERE = os.path.dirname(os.path.abspath(__file__))
REF = Image.open(os.path.join(HERE, '..', 'reference', 'reference.png')).convert('RGB')
BOX = {'top': (0, 0, 1344, 820), 'persp': (1344, 0, 2688, 820), 'left': (0, 900, 1344, 1420), 'right': (1344, 900, 2688, 1420)}
bdir, adir, out = sys.argv[1:4]
lb = sys.argv[4] if len(sys.argv) > 4 else 'Round 1'; la = sys.argv[5] if len(sys.argv) > 5 else 'Round 2'
f = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 26)
for v, box in BOX.items():
    r = REF.crop(box); W, H = r.size
    b = Image.open(os.path.join(bdir, v + '.png')).convert('RGB').resize(r.size)
    a = Image.open(os.path.join(adir, v + '.png')).convert('RGB').resize(r.size)
    img = Image.new('RGB', (W * 3 + 24, H + 44), (255, 255, 255))
    d = ImageDraw.Draw(img)
    for k, (im, t) in enumerate([(r, f'Reference ({v})'), (b, f'{lb} ({v})'), (a, f'{la} ({v})')]):
        img.paste(im, (k * (W + 12), 44)); d.text((k * (W + 12) + 10, 8), t, fill=(30, 30, 30), font=f)
    img.save(os.path.join(out, f'compare-{v}.png'))
    Image.blend(r, a, 0.5).save(os.path.join(out, f'overlay-{v}.png'))
