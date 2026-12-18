# Side-by-side and overlay of a render against its reference panel.
#   python3.11 tools/compare.py <render-dir> <out-dir> [view ...]
import sys, os
from PIL import Image, ImageDraw, ImageFont
HERE = os.path.dirname(os.path.abspath(__file__))
REF = Image.open(os.path.join(HERE, '..', 'reference', 'reference.png')).convert('RGB')
BOX = {'top': (0, 0, 1344, 820), 'persp': (1344, 0, 2688, 820), 'left': (0, 900, 1344, 1420), 'right': (1344, 900, 2688, 1420)}
src, out, *views = sys.argv[1:]
views = views or list(BOX)
os.makedirs(out, exist_ok=True)
f = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 26)
for v in views:
    p = os.path.join(src, v + '.png')
    if not os.path.exists(p): continue
    a = REF.crop(BOX[v]); b = Image.open(p).convert('RGB').resize(a.size)
    W, H = a.size
    side = Image.new('RGB', (W * 2 + 12, H + 44), (255, 255, 255))
    side.paste(a, (0, 44)); side.paste(b, (W + 12, 44))
    d = ImageDraw.Draw(side)
    d.text((10, 8), f'Reference ({v})', fill=(30, 30, 30), font=f); d.text((W + 22, 8), f'Ours ({v})', fill=(30, 30, 30), font=f)
    side.save(os.path.join(out, f'compare-{v}.png'))
    Image.blend(a, b, 0.5).save(os.path.join(out, f'overlay-{v}.png'))
