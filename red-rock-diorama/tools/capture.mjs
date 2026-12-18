// Headless captures of the diorama: no browser window opens (Paul, 2026-12-18).
// Uses the installed Google Chrome in headless mode, which keeps WebGPU; playwright-core comes from the npx cache.
//
//   node tools/capture.mjs <out-prefix> [url] [view ...]
//   node tools/capture.mjs /tmp/shot                                   # every view below, current build
//   node tools/capture.mjs /tmp/old http://localhost:8793/legacy/heightfield-r8/index.html default back
//
// Serve the folder first: python3 -m http.server 8793 (from red-rock-diorama/).
// If the import fails, find playwright-core again: find ~/.npm/_npx -maxdepth 4 -name playwright-core
import { chromium } from 'playwright-core';

// the cameras every round is checked from (docs/verification.md)
const VIEWS = {
  default: 'window.__reset()',
  falls: 'window.__look(-1.2, 0.4, -0.6, 3.0)',
  top: 'window.__look(0, 0, 0, 1, 45, 85)',
  cliff: 'window.__look(-4.6, 3.2, 4.6, 2.3)',          // Paul's cliff angle
  zoom6: 'window.__look(2.6, 3.0, -1.0, 6)',
  back: 'window.__orbit(225, 30, 1)',
  side: 'window.__orbit(135, 30, 1)',
  cutface: 'window.__look(10, 2.5, -2, 3, 90, 15)',
  pool: 'window.__look(0.5, 0.0, 0.8, 2.2)',
};

const [out, ...rest] = process.argv.slice(2);
const url = rest[0]?.startsWith('http') ? rest.shift() : 'http://localhost:8793/index.html';
const names = rest;
if (!out) { console.error('usage: node tools/capture.mjs <out-prefix> [url] [view ...]'); process.exit(1); }
const views = names.length ? names : Object.keys(VIEWS);

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const page = await browser.newPage({ viewport: { width: 1200, height: 818 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) errors.push(m.text()); });
await page.goto(url);
await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
for (const v of views) {
  await page.evaluate(VIEWS[v]);
  await page.waitForTimeout(1800);                        // damping settles, the shadow map refits
  await page.screenshot({ path: `${out}-${v}.png` });
}
const info = await page.evaluate(() => ({
  webgpu: window.__renderer.backend.isWebGPUBackend,
  rock: window.__rockStats || null,
}));
console.log(JSON.stringify({ ...info, errors }));
await browser.close();
