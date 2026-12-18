// Fit placement (x, z, yaw, scale) of the generated cottage to the reference crop mask by coordinate search.
//   node tools/fit_place.mjs   -> prints best params + IoU, writes review/fit-place.json
import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 2626, height: 1472 }, deviceScaleFactor: 1 });
await page.goto('http://localhost:8790/sky-island-img2/objects/cottage/?scene');
await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
let p = { x: 4.951, z: 4.735, yaw: 0, s: 1 };
const f = (q) => page.evaluate((q) => window.__place(q), q);
let best = await f(p);
const steps = { x: 0.6, z: 0.6, yaw: 0.3, s: 0.12 };
for (let round = 0; round < 6; round++) {
  for (const k of Object.keys(steps)) {
    for (const dir of [1, -1]) {
      let improved = true;
      while (improved) {
        const q = { ...p, [k]: p[k] + dir * steps[k] };
        if (Math.abs(q.yaw) > 0.15) break;   // keep the observed orientation (gable window must stay visible)
        const v = await f(q);
        improved = v > best + 1e-4; if (improved) { best = v; p = q; }
      }
    }
  }
  for (const k in steps) steps[k] /= 2;
}
await f(p);
console.log(JSON.stringify({ iou: +best.toFixed(4), place: p }));
writeFileSync('review/fit-place.json', JSON.stringify({ iou: best, place: p }, null, 1));
await browser.close();
