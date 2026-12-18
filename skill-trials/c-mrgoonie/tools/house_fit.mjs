// Fit one house's yaw and scale to a hand-traced reference mask, using the ID pass (houses render flat cyan).
//   node tools/house_fit.mjs <L|R> <mask.png> <cropX> <cropY> <yaws csv> <scales csv>
// Prints IoU per combo (house pixels in the crop vs the mask) and the best one.
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [which, maskPath, cx, cy, yawsCsv, scalesCsv] = process.argv.slice(2);
const mask = 'data:image/png;base64,' + readFileSync(maskPath).toString('base64');
const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const p = await b.newPage({ viewport: { width: 2626, height: 1472 }, deviceScaleFactor: 1 });
const res = [];
for (const y of yawsCsv.split(',').map(Number)) for (const s of scalesCsv.split(',').map(Number)) {
  await p.goto(`http://localhost:8790/sky-island/?capture&ids&rot${which}=${y}&s${which}=${s}`);
  await p.waitForFunction(() => window.__ready, null, { timeout: 180000 });
  await p.waitForTimeout(800);
  const shot = 'data:image/png;base64,' + (await p.screenshot({ clip: { x: +cx, y: +cy, width: 410, height: 370 } })).toString('base64');
  const iou = await p.evaluate(async ([a, m]) => {
    const load = async (src) => { const i = new Image(); i.src = src; await i.decode(); const c = new OffscreenCanvas(i.width, i.height); const g = c.getContext('2d'); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };
    const A = await load(a), M = await load(m); let I = 0, U = 0;
    for (let k = 0; k < A.length; k += 4) { const h = A[k] < 60 && A[k + 1] > 200 && A[k + 2] > 200 ? 1 : 0; const r = M[k] > 127 ? 1 : 0; I += h & r; U += h | r; }
    return I / U;
  }, [shot, mask]);
  res.push({ yaw: y, s, iou: +iou.toFixed(4) });
}
res.sort((a, b) => b.iou - a.iou);
console.log(JSON.stringify(res.slice(0, 6)));
await b.close();
