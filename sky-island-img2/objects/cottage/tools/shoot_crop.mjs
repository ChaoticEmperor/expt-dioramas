// Render the fitted placement through the scene camera and save the reference-aligned crop.
//   node tools/shoot_crop.mjs <out.png> [query]
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [out, q = ''] = process.argv.slice(2);
const place = JSON.parse(readFileSync('review/fit-place.json', 'utf8')).place;
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 2626, height: 1472 }, deviceScaleFactor: 1 });
await page.goto('http://localhost:8790/sky-island-img2/objects/cottage/?scene&' + q);
await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
const iou = await page.evaluate((p) => window.__place(p), place);
await page.waitForTimeout(400);
await page.screenshot({ path: out, clip: { x: 1530, y: 470, width: 410, height: 370 } });
console.log(JSON.stringify({ iou }));
await browser.close();
