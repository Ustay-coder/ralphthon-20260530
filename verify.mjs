import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

const root = process.cwd();
const outDir = join(root, 'screenshots');
mkdirSync(outDir, { recursive: true });
const uploadPng = join(outDir, 'upload-fixture.png');
writeFileSync(uploadPng, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l+GN9wAAAABJRU5ErkJggg==', 'base64'));

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = resolve(root, `.${rel}`);
  if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': mime[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const viewports = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true }
];
const results = { base, screenshots: [], console: [], pageerrors: [], static: {}, branches: {}, failures: [] };
function fail(message) { results.failures.push(message); }
function check(condition, message) { if (!condition) fail(message); }

const html = readFileSync(join(root, 'index.html'), 'utf8');
for (const term of ['localStorage', 'sessionStorage', 'indexedDB', 'navigator.geolocation', 'geolocation']) {
  results.static[term] = !html.includes(term);
  if (html.includes(term)) fail(`Forbidden term present in index.html: ${term}`);
}
results.static.cardImagesConfig = /const\s+CARD_IMAGES\s*=\s*\[/.test(html);
check(results.static.cardImagesConfig, 'CARD_IMAGES configuration block missing');
results.static.inlineCssJs = html.includes('<style>') && html.includes('<script>') && !html.includes('src="') && !html.includes("src='");
check(results.static.inlineCssJs, 'index.html must keep CSS/JS inline and avoid runtime script src dependencies');

async function shot(page, name) {
  const path = join(outDir, `${name}.png`);
  await page.screenshot({ path, fullPage: false });
  results.screenshots.push(path);
}
async function newObservedPage(browser, vp, label) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, isMobile: !!vp.isMobile, hasTouch: !!vp.hasTouch, deviceScaleFactor: vp.isMobile ? 2 : 1 });
  const page = await context.newPage();
  page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) results.console.push({ viewport: label, type: msg.type(), text: msg.text() }); });
  page.on('pageerror', err => results.pageerrors.push({ viewport: label, text: err.message }));
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  return { context, page };
}
async function openByDrag(page) {
  const pack = await page.locator('[data-testid="pack"]').boundingBox();
  if (!pack) throw new Error('No pack bbox');
  const cx = pack.x + pack.width / 2;
  const cy = pack.y + pack.height * 0.24;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx, cy - 46, { steps: 8 });
  await page.waitForTimeout(120);
  return { cx, cy };
}
async function finishDragOpen(page, cx, cy) {
  await page.mouse.move(cx, cy - 120, { steps: 10 });
  await page.mouse.up();
  await page.waitForSelector('[data-testid="draw-area"]:not(.hidden)');
}
async function assertPackComposition(page, label) {
  const roles = await page.evaluate(() => window.__HOLO_APP__.state.currentPack.map(c => c.rarity));
  check(roles.length === 5, `${label}: expected 5 cards, got ${roles.length}`);
  check(roles[0] === 'common' && roles[1] === 'common' && roles[2] === 'common' && roles[3] === 'uncommon', `${label}: ordinary rarity order wrong: ${roles.join(',')}`);
  check(['holo', 'ultra', 'secret'].includes(roles[4]), `${label}: hit rarity invalid: ${roles[4]}`);
}
async function revealAndAssert(page, expectedCounter, label) {
  await page.click('#revealBtn');
  await page.waitForTimeout(280);
  const state = await page.evaluate(() => ({ counter: document.querySelector('#counter')?.textContent, revealIndex: window.__HOLO_APP__.state.revealIndex, collectionVisible: !document.querySelector('[data-testid="collection"]')?.classList.contains('hidden') }));
  check(state.counter === expectedCounter, `${label}: expected counter ${expectedCounter}, got ${state.counter}`);
  check(state.revealIndex === Number(expectedCounter.split('/')[0]), `${label}: revealIndex mismatch ${state.revealIndex}`);
  check(!state.collectionVisible, `${label}: collection visible before save`);
}

async function runMainViewport(browser, vp) {
  const { context, page } = await newObservedPage(browser, vp, vp.name);
  await page.waitForSelector('[data-testid="map"]');
  const pinCount = await page.locator('[data-testid^="pin-"]').count();
  check(pinCount >= 5, `${vp.name}: expected >=5 pins, got ${pinCount}`);
  await shot(page, `${vp.name}-A0-map`);

  await page.click('[data-testid="pin-hongdae"]');
  await page.waitForSelector('[data-testid="pack"]:not(.hidden)');
  await assertPackComposition(page, vp.name);
  await shot(page, `${vp.name}-A1-sealed-pack`);

  const { cx, cy } = await openByDrag(page);
  await shot(page, `${vp.name}-B-opening-partial`);
  await finishDragOpen(page, cx, cy);

  await revealAndAssert(page, '1/5', `${vp.name} reveal 1`);
  await page.waitForSelector('[data-testid="card-1"].flipped');
  await shot(page, `${vp.name}-C-first-flip`);
  await revealAndAssert(page, '2/5', `${vp.name} reveal 2`);
  await revealAndAssert(page, '3/5', `${vp.name} reveal 3`);
  await revealAndAssert(page, '4/5', `${vp.name} reveal 4`);
  await revealAndAssert(page, '5/5', `${vp.name} reveal 5`);
  await page.waitForSelector('[data-testid="hit-card"].flipped');
  await page.waitForTimeout(800);
  await shot(page, `${vp.name}-D1-hit-no-pointer`);

  const hit = await page.locator('[data-testid="hit-card"]').boundingBox();
  if (!hit) throw new Error(`No hit bbox for ${vp.name}`);
  await page.mouse.move(hit.x + hit.width * 0.82, hit.y + hit.height * 0.24, { steps: 12 });
  await page.waitForTimeout(220);
  await shot(page, `${vp.name}-D2-hit-pointer`);

  await page.click('#revealBtn');
  await page.waitForSelector('[data-testid="collection"]:not(.hidden)');
  await page.waitForSelector('[data-testid="saved-card-5"]');
  await shot(page, `${vp.name}-E-collection`);

  const counts = await page.evaluate(() => ({
    savedCards: document.querySelectorAll('[data-testid^="saved-card-"]').length,
    rareText: document.querySelector('[data-testid="saved-card-5"]')?.textContent || '',
    collectionVisible: !document.querySelector('[data-testid="collection"]')?.classList.contains('hidden')
  }));
  check(counts.savedCards === 5, `${vp.name}: expected 5 saved cards, got ${counts.savedCards}`);
  check(/HOLO|ULTRA|SECRET/.test(counts.rareText), `${vp.name}: saved rare card not emphasized with hit role text`);

  await page.click('#newPackBtn');
  await page.waitForSelector('[data-testid="pack"]:not(.hidden)');
  const restart = await page.evaluate(() => ({ counter: document.querySelector('#counter')?.textContent, collectionHidden: document.querySelector('[data-testid="collection"]')?.classList.contains('hidden'), drawHidden: document.querySelector('[data-testid="draw-area"]')?.classList.contains('hidden') }));
  check(restart.counter === '0/5' && restart.collectionHidden && restart.drawHidden, `${vp.name}: new pack restart state invalid ${JSON.stringify(restart)}`);
  await context.close();
}

async function runBranchCoverage(browser) {
  const vp = { name: 'branches', width: 1280, height: 800 };
  const { context, page } = await newObservedPage(browser, vp, 'branches');

  // Pack/card upload branch before reveal; object URLs should apply to current UI/pack.
  await page.click('[data-testid="pin-jongno"]');
  await page.setInputFiles('#packUpload', uploadPng);
  await page.setInputFiles('#cardUpload', uploadPng);
  const uploadState = await page.evaluate(() => ({
    packImage: window.__HOLO_APP__.state.packImage,
    uploaded: window.__HOLO_APP__.state.uploadedCardImages.length,
    firstArt: window.__HOLO_APP__.state.currentPack[0].art,
    packStyle: document.querySelector('[data-testid="pack"]')?.style.getPropertyValue('--pack-image')
  }));
  check(uploadState.packImage?.startsWith('blob:'), 'pack upload did not create object URL');
  check(uploadState.uploaded >= 1 && uploadState.firstArt.includes('blob:'), 'card upload did not apply object URL to current pack before reveal');
  check(uploadState.packStyle.includes('blob:'), 'pack upload did not affect pack style');

  // Click fallback branch.
  await page.click('[data-testid="pack"]');
  await page.waitForSelector('[data-testid="draw-area"]:not(.hidden)');
  results.branches.clickFallback = true;

  // Freeze uploaded card mutation once reveal is in progress.
  await revealAndAssert(page, '1/5', 'branches reveal before upload freeze');
  const beforeIds = await page.evaluate(() => window.__HOLO_APP__.state.currentPack.map(c => c.id).join('|'));
  await page.setInputFiles('#cardUpload', uploadPng);
  const afterIds = await page.evaluate(() => window.__HOLO_APP__.state.currentPack.map(c => c.id).join('|'));
  check(beforeIds === afterIds, 'card upload mutated currentPack during active reveal');
  results.branches.uploadFreeze = true;

  // Return-before-save branch catches stale reveal handler regressions.
  for (let i = 0; i < 4; i++) await page.click('#revealBtn');
  await page.waitForSelector('[data-testid="hit-card"].flipped');
  await page.click('#returnMapBtn');
  await page.click('[data-testid="pin-busan"]');
  await page.click('[data-testid="pack"]');
  await page.waitForSelector('[data-testid="draw-area"]:not(.hidden)');
  await page.click('#revealBtn');
  await page.waitForTimeout(250);
  const stale = await page.evaluate(() => ({
    counter: document.querySelector('#counter')?.textContent,
    revealIndex: window.__HOLO_APP__.state.revealIndex,
    collectionVisible: !document.querySelector('[data-testid="collection"]')?.classList.contains('hidden'),
    savedCards: document.querySelectorAll('[data-testid^="saved-card-"]').length
  }));
  check(stale.counter === '1/5' && stale.revealIndex === 1 && !stale.collectionVisible, `stale reveal handler regression: ${JSON.stringify(stale)}`);
  results.branches.returnBeforeSave = true;
  await context.close();
}

const browser = await chromium.launch();
try {
  for (const vp of viewports) await runMainViewport(browser, vp);
  await runBranchCoverage(browser);
} finally {
  await browser.close();
  server.close();
}

if (results.console.length) fail(`Console warnings/errors: ${results.console.length}`);
if (results.pageerrors.length) fail(`Page errors: ${results.pageerrors.length}`);
writeFileSync(join(outDir, 'verify-results.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
if (results.failures.length) process.exit(1);
