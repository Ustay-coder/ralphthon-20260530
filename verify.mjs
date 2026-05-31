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
results.static.busanProvenance = html.includes('const DATA_PROVENANCE') && html.includes('busanRowsWithCoordinates') && html.includes('1540');
check(results.static.busanProvenance, 'Busan cultural provenance block missing or wrong count');
results.static.noFakePins = !/(hongdae|jeju|gangneung|jongno|서울 홍대|제주 오름|강릉 해변)/.test(html);
check(results.static.noFakePins, 'Old fake non-Busan pin data still present');
results.static.bgmToggle = html.includes('bgmToggle') && html.includes('AudioContext');
check(results.static.bgmToggle, 'BGM toggle/WebAudio implementation missing');
results.static.noRemoteMapTiles = !/tile\.openstreetmap\.org|https:\/\/a\.tile|https:\/\/b\.tile|https:\/\/c\.tile/.test(html);
check(results.static.noRemoteMapTiles, 'Map should not depend on remote OSM tile runtime requests');
results.static.cutAudioSeparated = html.includes('function ensureAudioContext') && /async function playCutSound\(\) \{[\s\S]*?ensureAudioContext\(\)/.test(html);
check(results.static.cutAudioSeparated, 'Cut sound should use a lightweight audio context without starting the ambient BGM engine');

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
  check(pinCount >= 12 && pinCount <= 24, `${vp.name}: expected 12-24 Busan pins, got ${pinCount}`);
  const dataState = await page.evaluate(() => ({ provenance: window.__HOLO_APP__.DATA_PROVENANCE, pins: window.__HOLO_APP__.PINS.map(p => ({ id: p.id, region: p.region, lat: p.lat, lng: p.lng, projectedX: p.projectedX, projectedY: p.projectedY, offsetX: p.offsetX, offsetY: p.offsetY, displayX: p.displayX, displayY: p.displayY, sourceCount: p.sourceCount, sourceIds: p.sourceIds?.length, works: p.works?.length, art: p.name, cardImage: p.cardImage })) }));
  check(dataState.provenance?.busanRowsWithCoordinates === 1540, `${vp.name}: provenance count mismatch`);
  check(dataState.provenance?.selectedPins === pinCount, `${vp.name}: selected pin count mismatch`);
  check(/^([a-f0-9]{64})$/.test(dataState.provenance?.sourceSha256 || ''), `${vp.name}: source checksum missing`);
  check(dataState.pins.every(p => p.id && p.region.startsWith('부산 ') && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Number.isFinite(p.projectedX) && Number.isFinite(p.projectedY) && Number.isFinite(p.offsetX) && Number.isFinite(p.offsetY) && Number.isFinite(p.displayX) && Number.isFinite(p.displayY) && p.sourceCount > 0 && p.sourceIds > 0 && p.works > 0 && p.cardImage?.startsWith('assets/cards/')), `${vp.name}: invalid Busan pin metadata`);
  check(new Set(dataState.pins.map(p => p.cardImage)).size === dataState.pins.length, `${vp.name}: card pack art should be unique per pin`);
  const perPinHitArt = await page.evaluate(() => {
    const api = window.__HOLO_APP__;
    return api.PINS.map(pin => {
      api.selectPin(pin.id);
      return {
        id: pin.id,
        cardImage: pin.cardImage,
        hitArt: api.state.currentPack.at(-1)?.art || '',
        cardArts: api.state.currentPack.map(c => c.art)
      };
    });
  });
  check(perPinHitArt.every(p => p.hitArt.includes(p.cardImage)), `${vp.name}: every pin must use its own HIT card art`);
  check(new Set(perPinHitArt.map(p => p.hitArt)).size === dataState.pins.length, `${vp.name}: HIT card art is being reused between packs`);
  const ordinaryArts = perPinHitArt.flatMap(p => p.cardArts.slice(0, 4));
  check(perPinHitArt.every(p => p.cardArts.slice(0, 4).every(a => a.includes('data:image/svg+xml'))), `${vp.name}: non-HIT cards should be per-pin generated SVG cards`);
  check(new Set(ordinaryArts).size === dataState.pins.length * 4, `${vp.name}: ordinary card images should be unique per pin/card role`);
  check(ordinaryArts.every(a => decodeURIComponent(a).includes('data-visual-card-')), `${vp.name}: ordinary cards should include generated regional illustration subjects`);
  await page.evaluate(() => window.__HOLO_APP__.resetToMap());
  const bbox = dataState.provenance.bbox;
  const projected = ({ lat, lng }) => ({ x: +(8 + (lng - bbox.minLng) / (bbox.maxLng - bbox.minLng) * 84).toFixed(1), y: +(8 + (bbox.maxLat - lat) / (bbox.maxLat - bbox.minLat) * 84).toFixed(1) });
  for (const pin of dataState.pins) {
    const expected = projected(pin);
    check(Math.abs(pin.projectedX - expected.x) <= 0.15 && Math.abs(pin.projectedY - expected.y) <= 0.15, `${vp.name}: projected coordinate mismatch for ${pin.id}`);
    check(Math.abs(pin.displayX - (pin.projectedX + pin.offsetX)) <= 0.15 && Math.abs(pin.displayY - (pin.projectedY + pin.offsetY)) <= 0.15, `${vp.name}: display offset mismatch for ${pin.id}`);
  }

  const renderedPinPositions = await page.evaluate(() => {
    const api = window.__HOLO_APP__;
    return api.PINS.map(pin => {
      const pos = api.busanMapPosition(pin);
      const el = document.querySelector(`[data-testid=\"pin-${pin.id}\"]`);
      return { id: pin.id, expectedX: pos.x, expectedY: pos.y, left: parseFloat(el?.style.getPropertyValue('--x') || 'NaN'), top: parseFloat(el?.style.getPropertyValue('--y') || 'NaN') };
    });
  });
  check(renderedPinPositions.every(p => Math.abs(p.left - p.expectedX) <= 0.05 && Math.abs(p.top - p.expectedY) <= 0.05), `${vp.name}: rendered pin DOM positions do not match Web Mercator coordinate function ${JSON.stringify(renderedPinPositions.find(p => Math.abs(p.left - p.expectedX) > 0.05 || Math.abs(p.top - p.expectedY) > 0.05))}`);

  await shot(page, `${vp.name}-A0-map`);

  await page.click('[data-testid="pin-busan-film-studio"]');
  await page.waitForSelector('[data-testid="pack"]:not(.hidden)');
  await assertPackComposition(page, vp.name);
  const selectedState = await page.evaluate(() => ({ context: document.querySelector('#contextCard')?.textContent || '', arts: window.__HOLO_APP__.state.currentPack.map(c => c.art), names: window.__HOLO_APP__.state.currentPack.map(c => c.name), hitArt: window.__HOLO_APP__.state.currentPack.at(-1)?.art, pinArt: window.__HOLO_APP__.state.selectedPin?.cardImage }));
  check(selectedState.context.includes('문화 테마') && selectedState.context.includes('부산'), `${vp.name}: context missing Busan film/book metadata`);
  check(selectedState.arts.every(a => a.includes('assets/cards/') || a.includes('data:image/svg+xml')), `${vp.name}: generated card art missing before uploads`);
  check(selectedState.hitArt?.includes(selectedState.pinArt), `${vp.name}: hit card does not use selected pin unique art`);
  check(selectedState.names.some(n => /영화의전당|김정한|해운대|스튜디오/.test(n)), `${vp.name}: cards not using representative Busan film/book details`);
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

  const previousPackArts = await page.evaluate(() => window.__HOLO_APP__.state.currentPack.map(c => c.art));
  await page.click('#newPackBtn');
  await page.waitForSelector('[data-testid="pack"]:not(.hidden)');
  const restart = await page.evaluate(() => ({ counter: document.querySelector('#counter')?.textContent, collectionHidden: document.querySelector('[data-testid="collection"]')?.classList.contains('hidden'), drawHidden: document.querySelector('[data-testid="draw-area"]')?.classList.contains('hidden'), currentArts: window.__HOLO_APP__.state.currentPack.map(c => c.art), currentNames: window.__HOLO_APP__.state.currentPack.map(c => c.name) }));
  check(restart.counter === '0/5' && restart.collectionHidden && restart.drawHidden, `${vp.name}: new pack restart state invalid ${JSON.stringify(restart)}`);
  check(restart.currentArts.slice(0, 4).some((art, i) => art !== previousPackArts[i]), `${vp.name}: new pack for same pin should vary ordinary card images`);
  check(new Set(restart.currentNames.slice(0, 4)).size === 4, `${vp.name}: new pack ordinary cards should have distinct regional content`);
  await context.close();
}

async function runBranchCoverage(browser) {
  const vp = { name: 'branches', width: 1280, height: 800 };
  const { context, page } = await newObservedPage(browser, vp, 'branches');

  // BGM toggle branch must start only from a user gesture and be reversible.
  await page.click('[data-testid="bgm-toggle"]');
  await page.waitForTimeout(120);
  const bgmOn = await page.getAttribute('[data-testid="bgm-toggle"]', 'aria-pressed');
  check(bgmOn === 'true', `BGM did not toggle on: ${bgmOn}`);
  await page.click('[data-testid="bgm-toggle"]');
  const bgmOff = await page.getAttribute('[data-testid="bgm-toggle"]', 'aria-pressed');
  check(bgmOff === 'false', `BGM did not toggle off: ${bgmOff}`);
  results.branches.bgmToggle = true;

  // Pack/card upload branch before reveal; object URLs should apply to current UI/pack.
  await page.click('[data-testid="pin-jagalchi-market"]');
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
  await page.waitForTimeout(140);
  const centeredOpening = await page.evaluate(() => {
    const pack = document.querySelector('[data-testid="pack"]')?.getBoundingClientRect();
    const bodyHasOverlay = document.body.classList.contains('pack-opening');
    return {
      bodyHasOverlay,
      centerX: pack ? pack.left + pack.width / 2 : null,
      centerY: pack ? pack.top + pack.height / 2 : null,
      width: pack?.width || 0,
      height: pack?.height || 0,
      viewportW: innerWidth,
      viewportH: innerHeight
    };
  });
  check(centeredOpening.bodyHasOverlay, `pack click did not enter centered cutting overlay: ${JSON.stringify(centeredOpening)}`);
  check(Math.abs(centeredOpening.centerX - centeredOpening.viewportW / 2) < centeredOpening.viewportW * 0.08 && Math.abs(centeredOpening.centerY - centeredOpening.viewportH / 2) < centeredOpening.viewportH * 0.12, `pack opening is not centered: ${JSON.stringify(centeredOpening)}`);
  check(centeredOpening.width > 300 && centeredOpening.height < centeredOpening.viewportH * 0.92, `pack opening size is clipped or too small: ${JSON.stringify(centeredOpening)}`);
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
  const resetCopy = await page.evaluate(() => ({ title: document.querySelector('#statusTitle')?.textContent || '', desc: document.querySelector('#statusDesc')?.textContent || '', side: document.querySelector('#sideTitle')?.textContent || '' }));
  check(resetCopy.title.includes('부산 영화·책') && resetCopy.desc.includes('문화 핀') && resetCopy.side.includes('부산 이야기'), `reset copy not Busan-specific: ${JSON.stringify(resetCopy)}`);
  await page.click('[data-testid="pin-gwangan-bridge"]');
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
