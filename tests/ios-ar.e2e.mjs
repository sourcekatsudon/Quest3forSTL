import assert from 'node:assert/strict';

/**
 * Browser verification for iPhone / iPad AR Quick Look UI, model-specific QR/deep-link, and mobile layout.
 * Run against IWSDK's managed window:
 *   npx @iwsdk/cli dev up --allow-browser-automation
 *   npx @iwsdk/cli browser run tests/ios-ar.e2e.mjs --timeout 90000
 */
export default async function run({ page, frame }) {
  const app = frame ?? page;
  const messages = [];
  const suffix = Date.now();
  const modelA = `実寸テスト100mm_${suffix}.stl`;
  const modelB = `切替テスト50mm_${suffix}.stl`;

  await app.locator('.brand').waitFor({ state: 'visible', timeout: 30000 });

  // 1. Desktop (unsupported browser): button is visible, distinct from Quest button, opens iPhone/iPad AR guide dialog
  const questAction = app.getByRole('button', { name: 'Questで開く', exact: true });
  const iosArAction = app.locator('.ios-ar-button');
  assert.ok(await iosArAction.isVisible(), 'iPhone / iPad AR button should be visible');
  assert.notEqual(
    await iosArAction.evaluate((e) => getComputedStyle(e).backgroundColor),
    await questAction.evaluate((e) => getComputedStyle(e).backgroundColor),
    'iPhone / iPad AR button should be visually distinct from Quest button',
  );

  await iosArAction.click();
  const arDialog = app.locator('.ios-ar-dialog');
  await arDialog.waitFor({ state: 'visible' });
  assert.match(await arDialog.textContent(), /Apple AR Quick Look/);
  // Can jump to existing Quest share guidance from PC AR dialog
  await arDialog.locator('.ios-ar-open-quest').click();
  await app.locator('.share-dialog').waitFor({ state: 'visible' });
  await app.locator('.close-dialog').click();
  messages.push('PASS: PC unsupported state opens AR dialog and links to Quest share dialog');

  // 2. Upload 100mm STL, verify model-specific QR code is generated, and check mobile viewport has no horizontal overflow
  const input = app.locator('.file-input');
  await input.setInputFiles({ name: modelA, mimeType: 'model/stl', buffer: Buffer.from(boxSTL(100, 100, 100)) });
  await app.locator('.model-title').filter({ hasText: modelA.replace('.stl', '') }).waitFor({ timeout: 30000 });
  await app.locator('.save-status').filter({ hasText: /保存しました/ }).waitFor({ timeout: 30000 });

  await iosArAction.click();
  await arDialog.waitFor({ state: 'visible' });
  const firstShareUrl = (await arDialog.locator('.ios-ar-url').textContent())?.trim() ?? '';
  assert.match(firstShareUrl, /\?ar=1&model=/, 'AR share URL should include ?ar=1&model=<id>');
  assert.equal(await arDialog.locator('.ios-ar-qr').isVisible(), true, 'QR canvas should be visible for saved model');
  assert.equal(await arDialog.locator('.ios-ar-copy').isDisabled(), false, 'URL copy should be enabled for saved model');
  await arDialog.locator('.ios-ar-close').click();
  messages.push('PASS: Saved model enables model-specific QR code and URL copy');

  const previousViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  assert.equal(
    await app.locator('.stl-app').evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
    'Mobile 390px layout must not overflow horizontally with the iPhone/iPad AR button',
  );
  if (previousViewport) await page.setViewportSize(previousViewport);
  messages.push('PASS: Mobile 390px layout stays within viewport width');

  // 3. Emulate iPhone Safari relList.supports('ar') = true on a fresh reload to verify real <a rel="ar"> + <img> + blob USDZ + model switching
  await page.addInitScript(() => {
    const origSupports = DOMTokenList.prototype.supports;
    DOMTokenList.prototype.supports = function (token) {
      if (token === 'ar') return true;
      return origSupports.call(this, token);
    };
  });
  await page.reload();
  const iosApp = await findAppFrame(page);
  await iosApp.locator('.ios-ar-link:not([hidden])').waitFor({ state: 'visible', timeout: 30000 });

  const firstLink = await iosApp.locator('.ios-ar-link').evaluate((el) => {
    const img = el.firstElementChild;
    return {
      rel: el.getAttribute('rel'),
      href: el.getAttribute('href'),
      download: el.getAttribute('download'),
      firstChildTag: img?.tagName,
      imgDisplayed: img ? getComputedStyle(img).display !== 'none' : false,
    };
  });
  assert.equal(firstLink.rel, 'ar');
  assert.ok(firstLink.href?.startsWith('blob:') && firstLink.href.endsWith('#allowsContentScaling=0'));
  assert.ok(firstLink.download?.endsWith('.usdz'));
  assert.equal(firstLink.firstChildTag, 'IMG');
  assert.equal(firstLink.imgDisplayed, true);

  // Verify the blob URL actually serves a valid USDZ ZIP header
  const magic = await iosApp.evaluate(async (href) => {
    const res = await fetch(href.split('#')[0]);
    const buf = new Uint8Array(await res.arrayBuffer());
    return { type: res.headers.get('content-type') || (await (await fetch(href.split('#')[0])).blob()).type, bytes: Array.from(buf.slice(0, 4)), size: buf.byteLength };
  }, firstLink.href);
  assert.deepEqual(magic.bytes, [0x50, 0x4b, 0x03, 0x04]);
  assert.ok(magic.size > 100);
  messages.push('PASS: Emulated iOS Safari renders real <a rel="ar"> with <img> child and valid USDZ blob URL');

  // Upload second model and verify href updates cleanly (never reuses old USDZ)
  await iosApp.locator('.file-input').setInputFiles({ name: modelB, mimeType: 'model/stl', buffer: Buffer.from(boxSTL(50, 50, 50)) });
  await iosApp.locator('.model-title').filter({ hasText: modelB.replace('.stl', '') }).waitFor({ timeout: 30000 });
  await iosApp.locator('.ios-ar-link:not([hidden])').waitFor({ state: 'visible', timeout: 30000 });
  const secondHref = await iosApp.locator('.ios-ar-link').getAttribute('href');
  assert.ok(secondHref?.startsWith('blob:') && secondHref.endsWith('#allowsContentScaling=0'));
  assert.notEqual(secondHref, firstLink.href, 'Model switch must replace the USDZ blob URL');
  messages.push('PASS: Switching models replaces USDZ blob URL without showing stale model');

  return { passed: messages, modelsCreated: [modelA, modelB] };
}

async function findAppFrame(page) {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const candidate of page.frames()) {
      if (await candidate.locator('.stl-app').count().catch(() => 0)) return candidate;
    }
    await page.waitForTimeout(200);
  }
  throw new Error('Reloaded application frame was not found');
}

function boxSTL(width, depth, height) {
  const vertices = [
    [0, 0, 0], [width, 0, 0], [width, depth, 0], [0, depth, 0],
    [0, 0, height], [width, 0, height], [width, depth, height], [0, depth, height],
  ];
  const triangles = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
  ];
  return `solid box\n${triangles.map((t) => `facet normal 0 0 0\nouter loop\n${t.map((i) => `vertex ${vertices[i].join(' ')}`).join('\n')}\nendloop\nendfacet`).join('\n')}\nendsolid box`;
}
