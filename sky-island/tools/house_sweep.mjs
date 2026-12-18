// Yaw sweep for one house: renders the reference-sized frame (2626x1472) through the trace camera and saves the
// house's crop window for each yaw, plus a contact sheet next to the reference crop.
//   node tools/house_sweep.mjs <L|R> <out-dir>
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const [which, out] = process.argv.slice(2);
const CROP = which === 'L' ? { x: 790, y: 290, width: 290, height: 340 } : { x: 1530, y: 470, width: 410, height: 370 };
mkdirSync(out, { recursive: true });
const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const p = await b.newPage({ viewport: { width: 2626, height: 1472 }, deviceScaleFactor: 1 });
const yaws = [];
for (let k = 0; k < 12; k++) yaws.push(+(k * Math.PI / 6 - Math.PI).toFixed(3));
for (const y of yaws) {
  await p.goto(`http://localhost:8790/sky-island/?capture&rot${which}=${y}`);
  await p.waitForFunction(() => window.__ready, null, { timeout: 180000 });
  await p.waitForTimeout(1500);
  await p.screenshot({ path: `${out}/yaw_${y}.png`, clip: CROP });
}
console.log(JSON.stringify({ yaws, crop: CROP }));
await b.close();
