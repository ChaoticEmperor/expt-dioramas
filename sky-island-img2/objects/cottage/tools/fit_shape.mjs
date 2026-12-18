// Bounded analysis-by-synthesis fit of the cottage proportions (params.json) against the crop mask.
// Every candidate goes through the real pipeline: build_spec -> skill generator -> esbuild -> render -> IoU.
// Bounds keep the observed structure (steep gable, low lean-to, raised pavilion) so IoU cannot buy a wrong shape.
//   node tools/fit_shape.mjs [rounds]
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const BOUNDS = {
  mainW: [2.6, 4.6], mainD: [2.4, 3.6], wallH: [1.4, 2.4], roofRise: [2.2, 3.6],
  leanD: [1.0, 2.2], leanH: [0.9, 1.6], annexW: [1.8, 3.0], annexH: [1.0, 1.8],
  deckH: [0.5, 1.1], annexZ: [0.0, 1.4], annexRise: [1.2, 2.2], yaw: [-2.0, -1.6],
};
const STEP0 = { mainW: 0.3, mainD: 0.25, wallH: 0.2, roofRise: 0.25, leanD: 0.2, leanH: 0.15, annexW: 0.2,
  annexH: 0.15, deckH: 0.1, annexZ: 0.2, annexRise: 0.2, yaw: 0.06 };
const rounds = +(process.argv[2] || 2);
let P = JSON.parse(readFileSync('params.json', 'utf8'));
let place = JSON.parse(readFileSync('review/fit-place.json', 'utf8')).place;

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 2626, height: 1472 }, deviceScaleFactor: 1 });
const URL = 'http://localhost:8790/sky-island-img2/objects/cottage/?scene';

async function evalParams(p, refitPlace = false) {
  writeFileSync('params.json', JSON.stringify(p));
  execSync('sh tools/spec.sh >/dev/null && sh tools/build.sh blockout >/dev/null');
  await page.goto(URL + '&t=' + Date.now());
  await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
  if (!refitPlace) return page.evaluate((q) => window.__place(q), place);
  // small placement refit (x, z, s; extra yaw fixed at 0 — yaw lives in params now)
  let best = await page.evaluate((q) => window.__place(q), place);
  const st = { x: 0.3, z: 0.3, s: 0.05 };
  for (let r = 0; r < 3; r++) {
    for (const k of Object.keys(st)) for (const d of [1, -1]) {
      let go = true;
      while (go) {
        const q = { ...place, [k]: place[k] + d * st[k] };
        const v = await page.evaluate((qq) => window.__place(qq), q);
        go = v > best + 1e-4; if (go) { best = v; place = q; }
      }
    }
    for (const k in st) st[k] /= 2;
  }
  return best;
}

place.yaw = 0;
let best = await evalParams(P, true);
const log = [{ step: 'start', iou: best }];
console.log('start', best.toFixed(4));
const step = { ...STEP0 };
for (let r = 0; r < rounds; r++) {
  for (const k of Object.keys(BOUNDS)) {
    for (const d of [1, -1]) {
      const v0 = +(P[k] + d * step[k]).toFixed(3);
      if (v0 < BOUNDS[k][0] || v0 > BOUNDS[k][1]) continue;
      const cand = { ...P, [k]: v0 };
      const v = await evalParams(cand);
      if (v > best + 1e-3) { best = v; P = cand; log.push({ k, v: v0, iou: v }); console.log(k, v0, v.toFixed(4)); break; }
    }
  }
  best = await evalParams(P, true);           // re-centre placement after each round
  console.log('round', r, best.toFixed(4));
  for (const k in step) step[k] /= 2;
}
writeFileSync('params.json', JSON.stringify(P, null, 1));
writeFileSync('review/fit-place.json', JSON.stringify({ iou: best, place }, null, 1));
writeFileSync('review/fit-shape-log.json', JSON.stringify(log, null, 1));
await evalParams(P);
console.log(JSON.stringify({ iou: best, P, place }));
await browser.close();
