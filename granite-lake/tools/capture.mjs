// Headless captures of the granite lake at the reference views (no browser window: installed Chrome, headless).
//   node tools/capture.mjs <out-dir> [url] [view ...]
// Views: the four reference panels at their panel size (1x), plus extra cameras for checks.
// Serve expt-worlds/ first: python3 -m http.server 8790 (from expt-worlds/).
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const VIEWS = {
  top: { w: 1344, h: 820, js: "__view('top')" },
  persp: { w: 1344, h: 820, js: "__view('persp')" },
  left: { w: 1344, h: 520, js: "__view('left')" },
  right: { w: 1344, h: 520, js: "__view('right')" },
  back: { w: 1344, h: 820, js: '__orbit(180, 35, 1)' },
  side: { w: 1344, h: 820, js: '__orbit(90, 25, 1)' },
  zoomtor: { w: 1344, h: 820, js: "__orbit(10, 30, 3.2, [-9, 5, -3])" },
  zoombeach: { w: 1344, h: 820, js: "__orbit(-10, 40, 3.2, [2, 0.5, 2])" },
};
const [out, ...rest] = process.argv.slice(2);
const url = rest[0]?.startsWith('http') ? rest.shift() : 'http://localhost:8790/granite-lake/?capture';
const views = rest.length ? rest : Object.keys(VIEWS);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] });
const page = await browser.newPage({ viewport: { width: 1344, height: 820 }, deviceScaleFactor: 1 });
const errors = [], logs = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { const t = m.text(); if (m.type() === 'error' && !t.includes('404')) errors.push(t); else if (t.startsWith('[')) logs.push(t); });
await page.goto(url);
try { await page.waitForFunction(() => window.__ready, null, { timeout: 180000 }); }
catch (e) { console.log(JSON.stringify({ errors, logs })); await browser.close(); process.exit(1); }
for (const v of views) {
  const V = VIEWS[v];
  await page.setViewportSize({ width: V.w, height: V.h });
  await page.waitForTimeout(400);
  await page.evaluate(V.js);
  await page.evaluate(() => { window.__sun.shadow.needsUpdate = true; });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/${v}.png` });
}
const info = await page.evaluate(() => ({ webgpu: window.__renderer.backend.isWebGPUBackend, rock: window.__rockStats || null }));
console.log(JSON.stringify({ ...info, logs, errors }));
await browser.close();
