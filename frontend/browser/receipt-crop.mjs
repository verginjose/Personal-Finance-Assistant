// Real Chromium smoke/latency test, using the same versioned ES module graph
// and same-origin-only CSP as the shipped application.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const source = fileURLToPath(new URL('../', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'varavu-crop-browser-'));
for (const file of ['index.html', 'service-worker.js', 'manifest.webmanifest', 'js', 'css', 'assets']) {
  await cp(join(source, file), join(root, file), { recursive: true });
}
execFileSync('sh', [join(source, 'build-assets.sh'), root]);
const index = await readFile(join(root, 'index.html'), 'utf8');
const prefix = index.match(/\/static\/[a-f0-9]{20}/)[0];
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:");
  if (pathname === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><link rel="stylesheet" href="${prefix}/css/style.css"><meta name="viewport" content="width=device-width, initial-scale=1"><button>Receipt fixture</button>`);
    return;
  }
  try {
    res.setHeader('Content-Type', mime[extname(pathname)] || 'application/octet-stream');
    res.end(await readFile(join(root, pathname)));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const workerPaths = [];
  page.on('worker', worker => workerPaths.push(new URL(worker.url()).pathname));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const fixture = await page.evaluate(async () => {
    // Synthetic 48 MP camera photo with fine receipt-like text, some color
    // and margins. No private or production data.
    const canvas = new OffscreenCanvas(6000, 8000);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ddd';
    ctx.fillRect(0, 0, 6000, 8000);
    ctx.fillStyle = '#fff';
    ctx.fillRect(300, 400, 5400, 7200);
    ctx.fillStyle = '#121212';
    ctx.font = '70px monospace';
    for (let y = 480; y < 7600; y += 105) {
      ctx.fillText('SYNTHETIC RECEIPT   ITEM ' + y + '     123.45', 340, y);
      ctx.fillRect(340, y + 20, 5300, 3);
    }
    ctx.fillStyle = '#bc2639';
    ctx.fillRect(2100, 3900, 900, 600);
    const blob = await canvas.convertToBlob({type:'image/jpeg', quality:.93});
    window.fixture = new File([blob], 'synthetic-receipt.jpg', {type:'image/jpeg'});
    canvas.width = canvas.height = 1;
    return { size: blob.size };
  });
  assert.ok(fixture.size < 10 * 1024 * 1024);

  async function crop({ fallback = false, cancel = false, original = false, brokenWorker = false } = {}) {
    await page.evaluate(async ({ prefix, fallback, cancel, original, brokenWorker }) => {
      window.realWorker ??= window.Worker;
      window.Worker = fallback ? undefined : brokenWorker ? class {
        constructor() { throw new Error('worker unavailable'); }
      } : window.realWorker;
      const { cropReceipt } = await import(prefix + '/js/utils/receipt-crop.js');
      window.fixtureResult = null;
      window.cropTimings = { start: performance.now(), apply: 0, end: 0, maxGap: 0 };
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        window.cropTimings.maxGap = Math.max(window.cropTimings.maxGap, now - last);
        last = now;
      }, 10);
      window.cropPromise = cropReceipt(window.fixture).then(result => {
        window.cropTimings.end = performance.now();
        clearInterval(timer);
        window.fixtureResult = result;
        return true;
      });
    }, { prefix, fallback, cancel, original, brokenWorker });
    await page.locator('[data-apply]:enabled').waitFor();
    const preview = await page.locator('.receipt-crop-stage canvas').evaluate(c => ({ width: c.width, height: c.height }));
    assert.deepEqual(preview, { width: 900, height: 1200 });
    const result = await page.evaluate(async ({ cancel, original }) => {
      const timing = window.cropTimings;
      timing.preview = performance.now() - timing.start;
      // Real keyboard interaction moves the top-left corner by 5%.
      if (!original) {
        const corner = document.querySelector('[data-corner="top-left"]');
        corner.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', shiftKey:true, bubbles:true, cancelable:true}));
        corner.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', shiftKey:true, bubbles:true, cancelable:true}));
      }
      timing.apply = performance.now();
      document.querySelector('[data-apply]').click();
      if (cancel) document.querySelector('[data-crop-cancel]').click();
      await window.cropPromise;
      const file = window.fixtureResult;
      if (!file) return { canceled:true, timing };
      const bitmap = await createImageBitmap(file);
      const dim = {width:bitmap.width,height:bitmap.height};
      bitmap.close();
      const bytes = await file.arrayBuffer();
      const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
      return { dim, sha, size:file.size, name:file.name, unchanged:file===window.fixture, timing };
    }, { cancel, original });
    await page.locator('.receipt-crop-overlay').waitFor({ state: 'detached' });
    return result;
  }

  // Both paths keep source-coordinate precision, the previous 8MP/4096
  // limits, identical JPEG quality, and the exact uncropped original.
  const threaded = await crop();
  assert.ok(workerPaths.some(path => path === prefix + '/js/utils/receipt-crop-worker.js'), 'actual versioned module worker started');
  const fallback = await crop({ fallback: true });
  assert.deepEqual(threaded.dim, fallback.dim);
  assert.equal(threaded.sha, fallback.sha);
  assert.ok(threaded.dim.width * threaded.dim.height <= 8_000_000);
  assert.equal(threaded.name, 'synthetic-receipt-cropped.jpg');
  const unchanged = await crop({ original: true });
  assert.equal(unchanged.unchanged, true);
  assert.equal((await crop({ cancel: true })).canceled, true);
  const degraded = await crop({ brokenWorker: true });
  assert.equal(degraded.sha, threaded.sha);
  for (const [path, r] of [['worker', threaded], ['old-browser fallback', fallback]]) {
    console.log(`${path}: preview ${r.timing.preview.toFixed(0)} ms, crop ${(r.timing.end-r.timing.apply).toFixed(0)} ms, max UI timer gap ${r.timing.maxGap.toFixed(0)} ms, JPEG ${r.dim.width}x${r.dim.height} (${r.size} bytes)`);
  }
  console.log('Real worker/fallback JPEGs identical; full bounds and cancellation passed.');

  // Exercise the real scanner click path with an artificially slow upload.
  // The cropped preview must appear before the upload acknowledgement, not
  // after the 5-second hold. No production network calls.
  await page.evaluate(async prefix => {
    window.Worker = window.realWorker;
    const { api, Auth } = await import(prefix + '/js/utils/api.js');
    const { renderBillScanner } = await import(prefix + '/js/views/bill-scanner.js');
    Auth.save({token:'fixture',userId:'receipt-fixture',email:'fixture@example.test'});
    api.get = async () => [];
    api.upload = () => new Promise(resolve => {
      window.uploadPending = true;
      setTimeout(() => { window.uploadPending = false; resolve({ receiptId:'fixture-receipt' }); }, 5000);
    });
    const container = document.createElement('main');
    document.body.replaceChildren(container);
    await renderBillScanner(container);
    const dt = new DataTransfer();
    dt.items.add(window.fixture);
    const input = document.getElementById('bs-file');
    input.files = dt.files;
    input.dispatchEvent(new Event('change'));
  }, prefix);
  await page.locator('[data-apply]:enabled').waitFor();
  await page.evaluate(() => {
    const corner = document.querySelector('[data-corner="top-left"]');
    corner.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', shiftKey:true, bubbles:true,cancelable:true}));
    window.scanClick = performance.now();
    document.querySelector('[data-apply]').click();
  });
  await page.locator('#bs-scan-phase').filter({hasText:'Uploading receipt'}).waitFor();
  await page.locator('#bs-preview canvas:not([hidden])').waitFor();
  const elapsed = await page.evaluate(() => performance.now() - window.scanClick);
  assert.ok(elapsed < 5000, 'local preview must render before delayed upload acknowledgement');
  assert.equal(await page.locator('#bs-save').count(), 0, 'cannot save before recognition');
  assert.equal(await page.evaluate(() => window.uploadPending), true, 'upload still pending');
  await page.locator('#bs-scan-phase').filter({hasText:'Reading receipt'}).waitFor();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('ocr-completed', {detail:{
    receiptId:'fixture-receipt',status:'SUCCESS',data:{name:'Fixture',amount:123.45,currency:'INR',date:'2026-12-25',type:'EXPENSE',category:'GROCERIES'}
  }})));
  await page.locator('#bs-save').waitFor();
  console.log(`Crop & scan showed local receipt in ${elapsed.toFixed(0)} ms while upload was held pending; OCR still correlated.`);
} finally {
  await browser?.close();
  server.close();
  await rm(root, { recursive: true, force: true });
}
