// Headless captures of the cottage object viewer.  node tools/capture.mjs <out-dir> [query] [view...]
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const VIEWS = { ref: '__look(-36, 28)', front: '__look(-80, 15, 1.2)', right: '__look(10, 20, 1.2)', back: '__look(144, 25, 1.2)', top: '__look(-36, 80, 1.2)', low: '__look(-36, 5, 1.2)' };
const [out, q = '', ...rest] = process.argv.slice(2);
const views = rest.length ? rest : Object.keys(VIEWS);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 820, height: 740 }, deviceScaleFactor: 1 });
const errors = []; page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error' && !m.text().includes('404')) errors.push(m.text()); });
await page.goto('http://localhost:8790/sky-island-img2/objects/cottage/?' + q);
await page.waitForFunction(() => window.__ready, null, { timeout: 120000 });
for (const v of views) { await page.evaluate(VIEWS[v]); await page.waitForTimeout(600); await page.screenshot({ path: `${out}/${v}.png` }); }
console.log(JSON.stringify({ errors }));
await browser.close();
