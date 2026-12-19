// Headless captures of the volcano lagoon.   node tools/capture.mjs <out-dir> [view ...]
// Serve the repo root first: python3 -m http.server 8790
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const VIEWS = {
  ref: "__view('ref')", top: "__view('top')", low: "__view('low')",
  back: '__orbit(180, 35, 60)', right: '__orbit(80, 25, 55)', left: '__orbit(-70, 30, 55)',
  lagoon: '__orbit(0, 30, 22, [0, 2, 4])', tower: '__orbit(-20, 20, 20, [8, 11, -5])',
};
const [out, ...rest] = process.argv.slice(2);
const views = rest.length ? rest : Object.keys(VIEWS);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/opt/pw-browsers/chromium', headless: true, args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1000, height: 1000 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(process.env.URL || 'http://localhost:8790/volcano-lagoon/?capture');
try { await page.waitForFunction(() => window.__ready, null, { timeout: 120000 }); }
catch (e) { console.log(JSON.stringify({ errors })); await browser.close(); process.exit(1); }
for (const v of views) {
  await page.evaluate(VIEWS[v]);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${out}/${v}.png` });
}
console.log(JSON.stringify({ errors }));
await browser.close();
