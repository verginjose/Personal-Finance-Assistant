import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/chromium' });
try {
  const page = await browser.newPage();
  const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const email = 'test@example.test';
  const token = 'fixture.' + Buffer.from(JSON.stringify({ userId })).toString('base64url') + '.token';
  let password = 'eight123';
  await page.route('http://localhost/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    if (path.startsWith('/js/')) return route.fulfill({
      contentType: 'text/javascript', body: await readFile(new URL('..' + path, import.meta.url)),
    });
    if (path === '/api/auth/login' && route.request().postDataJSON().password !== password)
      return route.fulfill({ status: 401, json: { error: 'Incorrect password' } });
    if (path === '/api/auth/password/verify-otp') return route.fulfill({ json: { resetToken: 'test' } });
    if (path === '/api/auth/password/reset') password = route.request().postDataJSON().newPassword;
    return route.fulfill({ json: { userId, email, token } });
  });
  await page.addInitScript(() => Object.defineProperty(navigator, 'serviceWorker', {
    value: { register: async () => ({}), ready: Promise.resolve({}), controller: {} },
  }));
  await page.goto('http://localhost/');
  await page.evaluate(async () => {
    window.apiModule = await import('/js/utils/api.js');
    window.draw = (await import('/js/views/auth.js')).renderAuth;
    window.draw(document.querySelector('main'));
    window.addEventListener('auth-change', () => window.signedIn = true);
  });
  await page.fill('#auth-email', email);
  await page.fill('#auth-pass', password);
  await page.click('#auth-submit');
  await page.waitForFunction(() => window.signedIn, null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => window.apiModule.webOfflineUnlocked()), true);
  await page.evaluate(async ({ userId, password }) => {
    const api = window.apiModule;
    const { createWebReadStore } = await import('/js/utils/offline/web-store.js');
    const store = createWebReadStore({ currentOwner: () => userId });
    await store.unlock(userId, password, async () => null);
    await store.state(userId, 'fixture', () => ({ state: { pending: ['edit'] } }));
    store.lock();
    const other = createWebReadStore({ currentOwner: () => 'other' });
    await other.enable('other', password, async () => ({ verifiedAt: Date.now() }));
    other.lock();
    await api.changeVaultPassword(userId, password, 'changed123');
    await store.unlock(userId, 'changed123', async () => null);
    if ((await store.state(userId, 'fixture')).pending[0] !== 'edit') throw Error('Pending edit lost');
    store.lock();
    api.Auth.clearInMemory();
    window.signedIn = false;
    window.draw(document.querySelector('main'), { savedAccount: true });
  }, { userId, password });
  await page.fill('#auth-pass', password);
  await page.click('#offline-sign-in');
  await page.waitForSelector('#auth-error:not([hidden])', { timeout: 3000 });
  await page.fill('#auth-pass', 'changed123');
  await page.click('#offline-sign-in');
  await page.waitForFunction(() => window.signedIn, null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => window.apiModule.Auth.getToken()), null);
  await page.evaluate(() => {
    window.apiModule.Auth.clear();
    window.draw(document.querySelector('main'));
  });
  await page.click('#auth-forgot');
  await page.fill('#recovery-email', email);
  await page.click('#recovery-submit');
  await page.fill('#recovery-otp', '123456');
  await page.click('#recovery-submit');
  await page.fill('#recovery-password', 'recovered123');
  await page.fill('#recovery-confirm', 'recovered123');
  page.once('dialog', dialog => dialog.accept());
  await page.click('#recovery-submit');
  await page.waitForSelector('#auth-pass', { timeout: 4000 });
  await page.evaluate(async ({ userId, email }) => {
    const { createWebReadStore } = await import('/js/utils/offline/web-store.js');
    const store = createWebReadStore({ currentOwner: () => userId });
    if (await store.hasVault(userId) || !await store.hasVault('other')) throw Error('Account isolation failed');
    const api = window.apiModule;
    await api.signInWithVault(email, 'recovered123');
    if (!api.webOfflineUnlocked()) throw Error('Vault missing after recovery');
    await store.unlock(userId, 'recovered123', async () => null);
    if (await store.state(userId, 'fixture')) throw Error('Stale outbox');
    store.lock();
    let rejected = false;
    try { await api.signInWithVault(email, 'incorrect', { reset: true }); }
    catch (error) { rejected = error.status === 401; }
    if (!rejected || !await store.hasVault(userId)) throw Error('Failed login reset the vault');
    await api.signInWithVault(email, 'recovered123', { reset: true });
    if (!api.webOfflineUnlocked()) throw Error('Manual reset failed');
  }, { userId, email });
  console.log('Browser password lifecycle passed');
} finally { await browser.close(); }
