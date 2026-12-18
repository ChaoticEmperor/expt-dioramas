// Headless captures of the sky island (installed Chrome, headless, WebGL; no window on screen).
//   node tools/capture.mjs <out-dir> [url] [view ...]
// Serve expt-worlds/ first: python3 -m http.server 8790 (from expt-worlds/).
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const W = 1400, Hh = 785;                       // the reference's aspect (2626 x 1472)
const VIEWS = {
  default: '__reset()',
  houses: '__look(-36, 30, 34, [1.5, 1, -1])',
  cabin: '__look(-20, 24, 18, [-2.6, 2, -8.9])',
  cottage: '__look(-50, 22, 18, [5.5, 2, 5.5])',
  garden: '__look(-40, 30, 18, [-5, 0, 3])',
  top: '__look(-36, 88, 80, [4.4, 0, -3.7])',
  side: '__look(54, 18, 80, [4.4, -4, -3.7])',
  back: '__look(144, 30, 80, [4.4, -3, -3.7])',
  below: '__look(-16, -25, 80, [4.4, -6, -3.7])',
};
const [out, ...rest] = process.argv.slice(2);
const url = rest[0]?.startsWith('http') ? rest.shift() : 'http://localhost:8790/sky-island-img2/?capture';
// for an ID pass: node tools/capture.mjs <out> 'http://localhost:8790/sky-island-img2/?capture&ids' default
const views = rest.length ? rest : Object.keys(VIEWS);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const page = await browser.newPage({ viewport: { width: W, height: Hh }, deviceScaleFactor: 1 });
const errors = [], logs = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { const t = m.text(); if (m.type() === 'error' && !t.includes('404')) errors.push(t); else if (t.startsWith('[')) logs.push(t); });
await page.goto(url);
try { await page.waitForFunction(() => window.__ready, null, { timeout: 180000 }); }
catch (e) { console.log(JSON.stringify({ errors, logs }, null, 1)); await browser.close(); process.exit(1); }
for (const v of views) {
  await page.evaluate(VIEWS[v]);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${out}/${v}.png` });
}
const info = await page.evaluate(() => ({ buildMs: window.__buildMs, meshes: (() => { let n = 0; window.__scene.traverse(o => { if (o.isMesh) n++; }); return n; })(), tris: window.__renderer.info.render.triangles }));
console.log(JSON.stringify({ ...info, logs, errors }, null, 1));
await browser.close();
