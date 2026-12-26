import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import axe from 'axe-core';

const source = fileURLToPath(new URL('../', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'varavu-browser-'));
for (const name of ['index.html', 'service-worker.js', 'manifest.webmanifest', 'js', 'css', 'assets']) {
  await cp(join(source, name), join(root, name), { recursive: true });
}
execFileSync('sh', [join(source, 'build-assets.sh'), root]);
const captureDirectory = process.env.VARAVU_SCREENSHOTS;
if (captureDirectory) await mkdir(captureDirectory, { recursive: true });

const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const fixtureToken = 'fixture.' + Buffer.from(JSON.stringify({ userId })).toString('base64url') + '.token';
const leaseKeys = generateKeyPairSync('ed25519');
const leasePublicKey = leaseKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
let leaseClockOffset = 0;
function fixtureLease(vaultId, digest) {
  const issuedAt = Date.now() + leaseClockOffset;
  const expiresAt = issuedAt + 7 * 24 * 60 * 60_000;
  const signature = payload => sign(null, Buffer.from(JSON.stringify(payload)), leaseKeys.privateKey).toString('base64');
  return { owner: userId, vaultId, issuedAt, expiresAt, publicKey: leasePublicKey,
    signature: signature(['varavu-offline-lease-v1', userId, vaultId, issuedAt, expiresAt]),
    ...(digest && { seal: { digest, signature: signature(['varavu-offline-seal-v1', userId, vaultId, digest]) } }),
  };
}
const today = new Date().toISOString().slice(0, 10);
const entry = {
  id: 41, userId, name: 'Groceries and household supplies', amount: 420.25, currency: 'INR',
  type: 'EXPENSE', category: 'GROCERIES', expenseCategory: 'GROCERIES', createdAt: today,
  receiptUrl: '/api/storage/receipts/fixture.jpg', groupId: 5, groupName: 'Weekend trip',
};
const group = { id: 5, name: 'Weekend trip', currency: 'INR', currentUserStatus: 'ACCEPTED' };
const chart = { labels: ['GROCERIES', 'MEDICINES'], datasets: [{ data: [420.25, -25.75] }] };
const summary = { totalIncome: '9999999999.99', totalExpense: '420.25', netBalance: '9999999579.74',
  totalCount: 3, byCurrency: [{ currency: 'USD', totalIncome: 1000, totalExpense: 2, netBalance: 998 }] };
let detailRequests = 0;

const personal = { ...entry, id: 42, groupName: null, groupId: null, receiptUrl: null,
  name: 'International reimbursement', currency: 'USD', type: 'INCOME', amount: 12999.25,
  category: 'OTHERS', updatedAt: '2026-12-04T12:30:00Z' };
const outageEntry = { ...personal, id: 44, name: 'Outage edit target', currency: 'INR', category: 'SALARY', createdAt: today,
  updatedAt: '2026-12-04T13:00:00Z' };
const entries = new Map([[entry.id, entry], [personal.id, personal], [outageEntry.id, outageEntry]]);
const inbox = { id: 5, message: 'Offline read fixture', createdAt: today, readAt: null };
const goals = [];
const budgets = [];
const mutations = [];
const results = new Map();
let snapshotVersion = 1;
let nextId = 43;
const sharedExpenses = new Map();
let apiUnavailable = false;
let holdGroupRefresh = null;
let heldGroupRequests = 0;

function fixture(path) {
  if (path === '/api/auth/login') return { token: fixtureToken, userId, email: 'fixture@example.test' };
  if (path === '/api/auth/refresh') return { token: fixtureToken };
  if (path === '/api/auth/me') return { userId, username: 'Fixture', email: 'fixture@example.test', defaultCurrency: 'INR' };
  if (path.endsWith('/stream-ticket')) return { ticket: 'fixture-ticket' };
  if (path.endsWith('/notifications')) return { items: [{ ...inbox }], unread: Number(!inbox.readAt) };
  if (path.endsWith('/summary')) return summary;
  if (path.endsWith('/entries/41')) { detailRequests++; return entry; }
  const detail = path.match(/\/entries\/(\d+)$/);
  if (detail) return entries.get(Number(detail[1])) ?? [];
  if (path.endsWith('/entries')) {
    return { content: [...entries.values()], totalElements: entries.size, totalPages: 1 };
  }
  if (path.endsWith('/groups')) return [group];
  if (path.endsWith('/goals')) return goals;
  if (path.endsWith('/budgets')) return budgets;
  if (path.endsWith('/groups/5')) return group;
  if (path.endsWith('/groups/6')) return { ...group, id: 6, name: 'Partial trip' };
  if (path.endsWith('/groups/6/expenses')) return { content: [{ id: 60, description: 'Saved taxi', amount: 75, currency: 'INR' }], totalElements: 1, totalPages: 1 };
  if (path.endsWith('/members')) return [{ id: 1, userId, status: 'ACCEPTED', role: 'ADMIN', name: 'Fixture' }];
  if (path.endsWith('/balances')) return { memberBalances: [], simplifiedDebts: [] };
  if (path.endsWith('/expenses')) return { content: [...sharedExpenses.values()], totalElements: sharedExpenses.size, totalPages: 1 };
  if (path.endsWith('/activity')) return { content: [], totalPages: 1 };
  if (path.endsWith('/category-pie-chart')) return chart;
  if (path.endsWith('/timeline-chart')) return chart;
  if (path.endsWith('/ai-insights')) return { insights: [] };
  if (path.endsWith('/subscriptions')) return [
    { id: 2, name: 'Internet plan', amount: 799, currency: 'INR', recurringPeriod: 'MONTHLY', nextChargeDate: today },
  ];
  return [];
}

const mime = { '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.html': 'text/html', '.webmanifest': 'application/manifest+json' };
const server = createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
  if (pathname.endsWith('/notifications/stream')) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('event: ping\ndata: ok\n\n');
    return;
  }
  if (pathname.includes('/receipts/')) {
    response.writeHead(200, { 'Content-Type': 'image/png' });
    response.end(await readFile(join(root, 'assets/varavu-mark.png')));
    return;
  }
  if (holdGroupRefresh && request.method === 'GET' && pathname.startsWith('/api/query/groups/5')) {
    heldGroupRequests++;
    await holdGroupRefresh;
  }
  if (pathname.startsWith('/api/') && apiUnavailable) {
    response.writeHead(503, { 'Content-Type': 'text/html' });
    response.end('Temporarily unavailable');
    return;
  }
  if (pathname.startsWith('/api/')) {
    response.setHeader('Content-Type', 'application/json');
    let value;
    if (pathname === '/api/auth/me' && searchParams.has('offlineVault')) {
      value = { ...fixture(pathname), offlineLease: fixtureLease(searchParams.get('offlineVault'), searchParams.get('offlineSeal')) };
    } else if (pathname.endsWith('/ledger/snapshot')) {
      value = { outboxProtocol: 1, snapshot: String(snapshotVersion) };
      if (!searchParams.has('probe')) Object.assign(value, { content: [...entries.values()].sort((a, b) => a.id - b.id), next: null });
    } else if (pathname.endsWith('/notifications/5/read')) {
      inbox.readAt ||= new Date().toISOString();
      mutations.push({ kind: 'read' });
      value = { message: 'Notification marked read' };
    } else if (pathname.endsWith('/planning/replay')) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { type, body, goal } = JSON.parse(Buffer.concat(chunks).toString());
      if (type === 'create_goal') {
        value = { ...body, id: 70, savedAmount: 0, progressPercentage: 0 };
        goals.push(value);
      } else if (type === 'contribute') {
        value = goals.find(row => row.id === goal);
        if (!value) {
          response.statusCode = 404;
          response.end(JSON.stringify({ error: `Goal not found: ${goal}` }));
          return;
        }
        value.savedAmount += Number(body.amount);
      } else {
        value = { ...body, budgetId: 80, spentAmount: 0 };
        budgets.push(value);
      }
      mutations.push({ kind: type });
    } else if (pathname.includes('/groups/5/expenses') && request.method !== 'GET') {
      const key = request.headers['x-idempotency-key'];
      assert.match(key, /^varavu-group:/);
      if (results.has(key)) value = results.get(key);
      else if (request.method === 'DELETE') {
        const id = Number(pathname.split('/').at(-1));
        assert.equal(request.headers['x-expense-revision'], '2');
        sharedExpenses.delete(id);
        mutations.push({ kind: 'shared-delete' });
        value = { message: 'Deleted' };
      } else {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const id = body.id || 12;
        if (request.method === 'PUT') assert.equal(request.headers['x-expense-revision'], String(sharedExpenses.get(id).revision));
        value = { ...sharedExpenses.get(id), ...body, id, revision: (sharedExpenses.get(id)?.revision || 0) + 1 };
        sharedExpenses.set(id, value);
        mutations.push({ kind: request.method === 'POST' ? 'shared-create' : 'shared-edit' });
      }
      results.set(key, value);
    } else if (pathname.endsWith('/budgets/80') && request.method === 'DELETE') {
      budgets.length = 0;
      mutations.push({ kind: 'budget-delete' });
      value = '';
    } else if (/\/command\/(?:create|update|delete\/\d+)$/.test(pathname) && request.method !== 'GET') {
      const key = request.headers['x-idempotency-key'];
      if (results.has(key)) {
        value = results.get(key);
      } else {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        snapshotVersion++;
        if (request.method === 'DELETE') {
          const id = Number(pathname.split('/').at(-1));
          entries.delete(id);
          mutations.push({ kind: 'delete', id });
          value = { message: 'Entry deleted successfully' };
        } else {
          const id = body.id ?? nextId++;
          const updatedAt = new Date().toISOString();
          const confirmed = { ...entries.get(id), ...body, id, updatedAt };
          entries.set(id, confirmed);
          // Match Command: only offline keys receive the replayable version.
          value = key?.startsWith('varavu-offline:')
            ? { ...confirmed, offlineAppliedVersion: updatedAt } : confirmed;
          mutations.push({ kind: request.method === 'POST' ? 'create' : 'edit', id });
        }
        results.set(key, value);
      }
    } else value = fixture(pathname);
    response.end(JSON.stringify(value));
    return;
  }
  const asset = /^\/(?:static|js|css|assets)\/[a-z0-9_./-]+$/i.test(pathname) && !pathname.includes('..');
  const pwa = ['/service-worker.js', '/manifest.webmanifest'].includes(pathname);
  const local = asset || pwa ? pathname.slice(1) : 'index.html';
  try {
    const bytes = await readFile(join(root, local));
    response.writeHead(200, { 'Content-Type': mime[extname(local)] || 'application/octet-stream' });
    response.end(bytes);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  // Android registration has five required fields including the OTP. On a
  // typical small phone the full form fits above the navigation inset.
  const authContext = await browser.newContext({ viewport: { width: 360, height: 640 }, reducedMotion: 'reduce' });
  const authPage = await authContext.newPage();
  await authPage.addInitScript(() => {
    window.Capacitor = {
      isNativePlatform: () => true, getPlatform: () => 'android',
      Plugins: { VaravuSession: {
        exchange: async () => ({status:401, contentType:'application/json', body:'{}'}),
        clear: async () => {},
      } },
    };
    document.documentElement?.classList.add('native-android');
  });
  await authPage.goto(url, { waitUntil: 'domcontentloaded' });
  await authPage.locator('#tab-register').click();
  await authPage.locator('#auth-register-otp').waitFor();
  assert.equal(await authPage.locator('#auth-submit').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), true, 'registration submit fits on 360x640');
  assert.equal(await authPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, 'registration has no horizontal overflow');
  assert.equal(await authPage.locator('.auth-card').evaluate(el => getComputedStyle(el).scrollbarWidth), 'none', 'native nested scrollbars hidden');
  if (captureDirectory) await authPage.screenshot({path: join(captureDirectory, 'android-register.png')});
  await authContext.close();

  // Independent authenticated browser: migrate a legacy vault, leave it
  // locked for more than seven days, download fresh data without passphrase,
  // then open it with absolutely no network. Keep fixtures isolated.
  const lockedContext = await browser.newContext({ viewport: { width: 1280, height: 844 } });
  const lockedPage = await lockedContext.newPage();
  lockedPage.setDefaultTimeout(15000);
  await lockedPage.addInitScript(id => {
    if (sessionStorage.getItem('fixture-session')) return;
    sessionStorage.setItem('fixture-session', '1');
    localStorage.setItem('pfa_userId', id);
    localStorage.setItem('pfa_email', 'fixture@example.test');
    localStorage.setItem('pfa_session', '1');
    localStorage.setItem('pfa_defaultCurrency', 'INR');
  }, userId);
  await lockedPage.goto(url + '/dashboard');
  await lockedPage.locator('#d-recent .ledger-detail').first().waitFor();
  const lockedPassphrase = 'locked fixture passphrase';
  // Create the exact legacy wrapped-secret format using the old-server
  // compatibility path, then migrate through the normal UI.
  await lockedPage.evaluate(async ({ owner, passphrase }) => {
    const module = document.querySelector('script[type=module]').src;
    const { createWebReadStore } = await import(module.replace(/app\.js.*$/, 'utils/offline/web-store.js'));
    const legacy = createWebReadStore({ currentOwner: () => owner });
    await legacy.enable(owner, passphrase, async () => ({ verifiedAt: Date.now() }));
    await legacy.save(owner, 'legacy-fixture?', { preserved: true });
    legacy.lock();
  }, { owner: userId, passphrase: lockedPassphrase });
  await lockedPage.reload();
  await lockedPage.locator('#sidebar-user').click();
  await lockedPage.locator('#user-menu-offline').click();
  await lockedPage.locator('#offline-passphrase').fill(lockedPassphrase);
  await lockedPage.getByRole('button', { name: 'Unlock', exact: true }).click();
  await lockedPage.locator('#offline-passphrase').waitFor({ state: 'detached' });
  await lockedPage.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  const vaultRecord = async () => lockedPage.evaluate(async owner => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('varavu-offline'); req.onsuccess = () => resolve(req.result); req.onerror = reject;
    });
    const record = await new Promise(resolve => {
      const req = db.transaction('vaults').objectStore('vaults').get(owner); req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return { verifiedAt: record.verifiedAt, lease: record.download?.lease, privateEnvelope: !!record.download?.privateEnvelope, rawPrivate: !!record.download?.privateKey };
  }, userId);
  const oldVault = await vaultRecord();
  assert(oldVault.privateEnvelope && !oldVault.rawPrivate, 'migration keeps private key wrapped');
  // Force the offline authorization past the legacy seven-day expiry.
  leaseClockOffset = 8 * 24 * 60 * 60_000;
  await lockedPage.clock.setFixedTime(new Date(Date.now() + leaseClockOffset));
  const unchanged = entries.get(44);
  entries.set(44, { ...unchanged, name: 'Locked background ledger fixture' });
  sharedExpenses.set(90, { id: 90, description:'Locked background group fixture', revision: 1, paidBy: userId, currency: 'INR', amount: 18, expenseDate: today, splits: [] });
  snapshotVersion++;
  await lockedPage.reload();
  let downloaded = false;
  for (let attempt = 0; attempt < 100 && !downloaded; attempt++) {
    downloaded = await lockedPage.evaluate(async ({ owner, expiresAt }) => {
    const m = document.querySelector('script[type=module]').src;
    const api = await import(m.replace(/app\.js.*$/, 'utils/api.js'));
    if (api.webOfflineUnlocked()) throw new Error('Vault unexpectedly unlocked');
    const db = await new Promise(resolve => {
      const req = indexedDB.open('varavu-offline'); req.onsuccess = () => resolve(req.result);
    });
    const records = await Promise.all(['ledger', 'views'].map(slot => new Promise(resolve => {
      const req = db.transaction('downloads').objectStore('downloads').get([owner, slot]); req.onsuccess = () => resolve(req.result);
    })));
    const vault = await new Promise(resolve => { const req = db.transaction('vaults').objectStore('vaults').get(owner); req.onsuccess = () => resolve(req.result); });
    db.close();
    return vault.download?.lease.issuedAt > expiresAt && records.filter(r => r?.capturedAt > expiresAt && r.seal?.signature && r.wrappedKey && r.data).length >= 2;
    }, { owner: userId, expiresAt: oldVault.lease.expiresAt });
    if (!downloaded) await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert(downloaded, 'locked sync renewed authorization and downloaded both data batches');
  const renewedVault = await vaultRecord();
  assert(renewedVault.lease.issuedAt > oldVault.lease.expiresAt);
  assert.equal(renewedVault.verifiedAt, oldVault.verifiedAt, 'renewal cannot rewrap the private vault');
  const encrypted = await lockedPage.evaluate(async () => {
    const db = await new Promise(resolve => { const r = indexedDB.open('varavu-offline'); r.onsuccess = () => resolve(r.result); });
    const rows = await new Promise(resolve => { const r = db.transaction('downloads').objectStore('downloads').getAll(); r.onsuccess = () => resolve(r.result); });
    db.close();
    return rows.map(r => Array.from(new Uint8Array(r.data)));
  });
  assert(!encrypted.some(row => Buffer.from(row).includes('Locked background ledger fixture') || Buffer.from(row).includes('Locked background group fixture')));
  // An attacker knows the RSA public key, so could encrypt an arbitrary
  // plausible financial response. Without the account-bound server seal it
  // must not be accepted even though RSA/AES decryption would succeed.
  await lockedPage.evaluate(async owner => {
    const db = await new Promise(resolve => { const r = indexedDB.open('varavu-offline'); r.onsuccess = () => resolve(r.result); });
    const get = (store, key) => new Promise(resolve => {
      const r = db.transaction(store).objectStore(store).get(key); r.onsuccess = () => resolve(r.result);
    });
    const vault = await get('vaults', owner);
    const legitimate = await get('downloads', [owner, 'views']);
    const id = vault.download.id;
    const capturedAt = Date.now();
    const encode = value => new TextEncoder().encode(JSON.stringify(value));
    const aad = encode([1, owner, 'download-v1', id, 'views-partial', capturedAt]);
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const publicKey = await crypto.subtle.importKey('spki', vault.download.publicKey, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const forged = [{
      path:'/query/groups/5/expenses', params:{ owner, page:0, size:8 },
      key:'/query/groups/5/expenses?page=0&size=8', capturedAt,
      value:{ content:[{ id:99, description:'FORGED local expense', amount:999 }], totalPages:1, totalElements:1 },
    }];
    // Match the actual request key format (userId excluded from snapshot key).
    forged[0].params = { userId: owner, page:0, size:8 };
    const data = await crypto.subtle.encrypt({ name:'AES-GCM', iv, additionalData:aad }, aes, encode(forged));
    const wrappedKey = await crypto.subtle.encrypt({ name:'RSA-OAEP', label:aad }, publicKey, raw);
    raw.fill(0);
    await new Promise(resolve => {
      const tx = db.transaction('downloads', 'readwrite');
      tx.objectStore('downloads').put({ iv, data, wrappedKey, id, capturedAt, seal: legitimate.seal }, [owner, 'views-partial']);
      tx.oncomplete = resolve;
    });
    db.close();
  }, userId);
  await lockedContext.setOffline(true);
  await lockedPage.reload();
  await lockedPage.locator('#auth-pass').fill('wrong locked passphrase');
  await lockedPage.getByRole('button', { name: 'Sign in offline', exact: true }).click();
  await lockedPage.getByText('Incorrect password for offline sign-in.').waitFor();
  await lockedPage.locator('#auth-pass').fill(lockedPassphrase);
  await lockedPage.getByRole('button', { name: 'Sign in offline', exact: true }).click();
  await lockedPage.locator('#auth-pass').waitFor({ state: 'detached' });
  const freshOffline = await lockedPage.evaluate(async () => {
    const m = document.querySelector('script[type=module]').src;
    const { api } = await import(m.replace(/app\.js.*$/, 'utils/api.js'));
    return [await api.get('/query/entries/44'), await api.get('/query/groups/5/expenses', { page: 0, size: 8 })];
  });
  assert.equal(freshOffline[0].name, 'Locked background ledger fixture');
  assert(freshOffline[1].content.some(e => e.description === 'Locked background group fixture'));
  assert(!freshOffline[1].content.some(e => e.description === 'FORGED local expense'));
  const preserved = await lockedPage.evaluate(async ({ owner, passphrase }) => {
    const m = document.querySelector('script[type=module]').src;
    const { createWebReadStore } = await import(m.replace(/app\.js.*$/, 'utils/offline/web-store.js'));
    const store = createWebReadStore({ currentOwner: () => owner });
    await store.unlock(owner, passphrase, async () => null);
    const value = await store.read(owner, 'legacy-fixture?');
    store.lock();
    return value;
  }, { owner: userId, passphrase: lockedPassphrase });
  assert.deepEqual(preserved, { preserved: true }, 'legacy encryption key and cache are preserved');
  await lockedContext.close();
  entries.set(44, unchanged);
  sharedExpenses.delete(90);
  snapshotVersion++;
  leaseClockOffset = 0;
  console.log('Locked browser downloads passed: legacy migration, encrypted batches, signed renewal after seven days, wrong passphrase, offline ledger and shared bills.');

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light', reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const exceptions = [];
  page.on('pageerror', err => exceptions.push(err.message));
  await page.addInitScript(id => {
    // A browser permission prompt can leave this pending until the user responds.
    Object.defineProperty(navigator.storage, 'persist', { value: () => new Promise(() => {}) });
    if (sessionStorage.getItem('fixture-session')) return;
    sessionStorage.setItem('fixture-session', '1');
    localStorage.setItem('pfa_userId', id);
    localStorage.setItem('pfa_email', 'fixture@example.test');
    localStorage.setItem('pfa_session', '1');
    localStorage.setItem('pfa_defaultCurrency', 'INR');
  }, userId);
  const open = async (path, ready = '#view-root h1') => {
    await page.goto(url + path, { waitUntil: 'domcontentloaded' });
    await page.locator(ready).first().waitFor();
  };
  const capture = async name => {
    if (captureDirectory) await page.screenshot({ path: join(captureDirectory, name + '.png'), fullPage: true });
  };

  await open('/dashboard', '#d-recent [data-txn] .ledger-detail');
  const pageFit = async () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  // The overflow menu used to anchor to the left side of the wrapped
  // second toolbar row on narrow screens.
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 700 });
    await page.locator('#mobile-notif').click();
    await page.locator('#notif-overflow-btn').click();
    await page.locator('#notif-overflow-menu').waitFor({state:'visible'});
    assert.equal(await page.locator('#notif-overflow-menu').evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth + 1;
    }), true, `notification overflow menu contained at ${width}px`);
    await page.locator('#notif-close').click();
  }
  await page.setViewportSize({ width: 390, height: 844 });

  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, scheme);
    const chrome = await page.evaluate(() => [
      document.querySelector('meta[name=theme-color]').content.toLowerCase(),
      getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().toLowerCase(),
    ]);
    assert.equal(chrome[0], chrome[1], `${scheme} chrome theme`);
    for (const width of [320, 360, 390, 430, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const logo = page.locator(width <= 880 ? '.mobile-header .logo' : '.sidebar .logo');
      assert.equal(await logo.locator('.brand-' + scheme + '.logo-mark').isVisible(), true, `selected logo at ${scheme}/${width}`);
      assert.equal(await logo.locator('.brand-' + (scheme === 'light' ? 'dark' : 'light') + '.logo-mark').isVisible(), false);
      assert.equal(await logo.locator('.logo-text .brand-' + scheme).isVisible(), true);
      await logo.locator('.logo-text .brand-' + scheme).evaluate(img => img.decode());
      assert.ok(await logo.locator('.logo-text .brand-' + scheme).evaluate(img => img.naturalWidth > 0));
      if (!(await pageFit())) {
        const offenders = await page.evaluate(() => [...document.querySelectorAll('#view-root *')]
          .map(el => [el.id || String(el.className), el.getBoundingClientRect().right, el.scrollWidth, el.clientWidth])
          .filter(([, right]) => right > window.innerWidth + 1).slice(0, 12));
        assert.fail(`Dashboard overflow at ${scheme} ${width}px: ${JSON.stringify(offenders)}`);
      }
      const gradients = await page.locator('#view-root *').evaluateAll(elements =>
        elements.filter(el => getComputedStyle(el).backgroundImage.includes('linear-gradient') && el.getClientRects().length));
      assert.equal(gradients.length, 1);
      if (width === 390 || width === 1440) await capture(`home-${scheme}-${width}`);
    }
    const ratios = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const luminance = token => {
        const hex = style.getPropertyValue('--' + token).trim().slice(1);
        const rgb = hex.match(/../g).map(channel => parseInt(channel, 16) / 255)
          .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
        return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
      };
      const contrast = (ink, paper) => {
        const values = [luminance(ink), luminance(paper)].sort((a, b) => b - a);
        return (values[0] + 0.05) / (values[1] + 0.05);
      };
      return {
        text: ['statement-start', 'statement-end'].flatMap(paper =>
          ['text', 'text-2', 'pos', 'neg'].map(ink => contrast(ink, paper))),
        button: [contrast('brand-ink', 'brand'), contrast('brand-ink', 'brand-hover')],
        input: [contrast('control-border', 'surface'), contrast('control-border', 'raised')],
      };
    });
    assert(ratios.text.every(value => value >= 4.5), `${scheme} statement text contrast`);
    assert(ratios.button.every(value => value >= 4.5), `${scheme} button contrast`);
    assert(ratios.input.every(value => value >= 3), `${scheme} input contrast`);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#d-recent .attach-btn').first().focus();
  await page.keyboard.press('Space');
  await page.getByRole('dialog', { name: 'Receipt' }).waitFor();
  assert.equal(detailRequests, 0);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.attach-btn:focus').count(), 1);
  await page.locator('#d-recent .ledger-detail').first().click();
  const transaction = page.getByRole('dialog', { name: 'Entry', exact: true });
  await transaction.waitFor();
  assert.equal(new URL(page.url()).pathname, '/dashboard');
  assert.equal(detailRequests, 1);
  await transaction.getByRole('button', { name: 'Delete' }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete entry' });
  await confirmation.waitFor();
  assert.notEqual(await transaction.getAttribute('aria-labelledby'), await confirmation.getAttribute('aria-labelledby'));
  await page.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'hidden' });
  await transaction.waitFor();
  await page.keyboard.press('Escape');

  await open('/transactions', '.txn-mobile .ledger-detail');
  const filters = page.getByRole('button', { name: 'Filters', exact: true });
  assert.equal(await page.locator('#t-filter-panel').isVisible(), false);
  await filters.focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('#t-filter-panel :focus').count(), 0);
  await filters.click();
  const drawer = page.getByRole('dialog', { name: 'Filters' });
  await drawer.waitFor();
  assert.equal(await page.locator('#t-filter-close:focus').count(), 1);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator('#t-filter-apply:focus').count(), 1);
  await page.keyboard.press('n');
  assert.equal(await page.getByRole('dialog').count(), 1);
  await capture('transaction-filters-mobile');
  await page.keyboard.press('Escape');
  assert.equal(await filters.evaluate(el => el === document.activeElement), true);
  assert(await pageFit());
  const groupLink = page.locator('.txn-mobile a.txn-group-link').first();
  await groupLink.focus();
  await page.keyboard.press('Enter');
  await page.locator('.split-title').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('group'), '5');
  assert.equal(detailRequests, 1);
  await page.goBack();
  await filters.waitFor();

  const more = page.getByRole('button', { name: 'More' });
  await more.click();
  const sheet = page.getByRole('dialog', { name: 'More destinations' });
  await sheet.waitFor();
  await sheet.getByRole('link', { name: 'Money plans' }).click();
  await page.getByText('No savings goals').waitFor();
  assert.equal(await page.locator('#view-root .btn-primary:visible').count(), 1);
  assert.equal(await page.locator('#more-menu-sheet [aria-current=page]').textContent().then(s => s.trim()), 'Money plans');
  await more.click();
  await page.setViewportSize({ width: 1024, height: 844 });
  await sheet.waitFor({ state: 'hidden' });

  await open('/analytics', '.category-values summary');
  assert.equal(await page.getByRole('button', { name: /Recovered/ }).count() > 0, true);
  await page.locator('.category-values summary').first().click();
  assert.equal(await page.getByRole('table', { name: /by category/ }).count(), 1);

  await open('/subscriptions', '.upcoming-charges time');
  await page.setViewportSize({ width: 320, height: 750 });
  assert(await pageFit());
  await capture('subscriptions-mobile');

  await open('/split?group=5', '.split-title');
  assert.equal((await page.locator('.split-title').textContent()).trim(), 'Weekend trip');
  const tabs = page.getByRole('tab');
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true');
  await capture('group-mobile');

  await open('/bill-scanner', '#bs-upload-stage');
  await page.waitForFunction(() => typeof document.querySelector('#bs-file')?.onchange === 'function');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('ocr-completed', { detail: {
    status: 'SUCCESS', data: { name: 'Groceries', amount: 420.25, currency: 'INR', type: 'EXPENSE', date: '2026-12-04' },
  } })));
  await page.locator('#bs-save').waitFor();
  // The OCR category picker must be searchable at mobile and desktop widths
  // and use app theme colors rather than the operating system's menu palette.
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, scheme);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const category = page.locator('#bs-category');
      if (await category.evaluate(el => !!el.tomselect)) {
        const field = page.locator('.ocr-field').filter({ has: category });
        await field.locator('.ts-control').click();
        const search = field.locator('.dropdown-input');
        await search.fill('medicines');
        const match = field.locator('.ts-dropdown .option[data-value="MEDICINES"]');
        await match.waitFor({ state: 'visible' });
        const colors = await field.locator('.ts-dropdown').evaluate(el => {
          const reference = document.createElement('div');
          reference.style.backgroundColor = 'var(--raised)';
          el.append(reference);
          const result = [getComputedStyle(el).backgroundColor, getComputedStyle(reference).backgroundColor];
          reference.remove();
          return result;
        });
        assert.equal(colors[0], colors[1], 'Scanner dropdown theme at ' + scheme + ' ' + width);
        await match.click();
      } else {
        // CDN-unavailable browsers still get a searchable native select.
        await page.locator('.ocr-field').filter({ has: category }).locator('.category-search-fallback').fill('medicines');
        assert(await category.locator('option[value="MEDICINES"]').count());
        await category.selectOption('MEDICINES');
      }
      assert.equal(await category.inputValue(), 'MEDICINES');
      const destination = page.locator('#bs-dest');
      const groupField = page.locator('.ocr-field').filter({ has: destination });
      if (await destination.evaluate(el => !!el.tomselect)) {
        await groupField.locator('.ts-control').click();
        await groupField.locator('.dropdown-input').fill('Weekend trip');
        await groupField.locator('.ts-dropdown .option[data-value="5"]').click();
      } else {
        await groupField.locator('.category-search-fallback').fill('Weekend trip');
        await destination.selectOption('5');
      }
      assert.equal(await destination.inputValue(), '5');
      // Restore the personal destination for the rest of the review checks.
      await destination.evaluate(el => {
        if (el.tomselect) el.tomselect.setValue('PERSONAL');
        else { el.value = 'PERSONAL'; el.dispatchEvent(new Event('change', { bubbles: true })); }
      });
      assert(await pageFit());
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#bs-name').fill('Edited groceries');
  await page.locator('#bottom-nav [data-view=dashboard]').click();
  await page.getByRole('dialog', { name: 'Discard receipt edits?' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#bs-name').inputValue(), 'Edited groceries');
  await capture('scanner-review-mobile');
  assert.equal(await page.locator('#bs-confirm-review').count(), 0);
  await open('/dashboard', '#d-add-transaction');
  await page.locator('#d-add-transaction').click();
  const chooser = page.locator('.modal-overlay--centered');
  await chooser.waitFor();
  await page.waitForFunction(() => [...document.querySelector('#transaction-destination').options].some(o => o.value === '5'));
  assert.equal(await chooser.evaluate(el => getComputedStyle(el).alignItems), 'center');
  const homeDestination = chooser.locator('#transaction-destination');
  if (await homeDestination.evaluate(el => !!el.tomselect)) {
    await chooser.locator('.ts-control').click();
    await chooser.locator('.dropdown-input').fill('Weekend trip');
    await chooser.locator('.ts-dropdown .option[data-value="5"]').click();
  } else {
    await chooser.locator('.category-search-fallback').fill('Weekend trip');
    await homeDestination.selectOption('5');
  }
  assert.equal(await homeDestination.inputValue(), '5');
  await chooser.getByRole('button', { name: 'Close', exact: true }).click();
  // Selecting a destination counts as an edit; dismiss any discard prompt.
  const discard = page.getByRole('dialog', { name: 'Discard changes?' });
  if (await discard.isVisible()) await discard.getByRole('button', { name: 'Discard changes', exact: true }).click();


  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      const routes = [
        ['transactions', '/transactions', width === 390 ? '.txn-mobile .ledger-detail' : '.txn-desktop .ledger-detail'],
        ['group', '/split?group=5', '.split-title'],
        ['analytics', '/analytics', '.category-values summary'],
        ['goals-empty', '/goals', '#empty-new-goal'],
        ['subscriptions', '/subscriptions', '.upcoming-charges time'],
        ['profile', '/profile', '#view-root h1'],
      ];
      for (const [name, route, ready] of routes) {
        await open(route, ready);
        assert(await pageFit(), `${name} overflow at ${scheme} ${width}px`);
        await capture(`${name}-${scheme}-${width}`);
      }
    }
  }

  await open('/dashboard', '#d-recent .ledger-detail');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  if (!(await pageFit())) {
    const offenders = await page.evaluate(() => [...document.querySelectorAll('body *')]
      .map(el => [el.id || String(el.className), el.getBoundingClientRect().right, el.scrollWidth, el.clientWidth])
      .filter(([, right]) => right > window.innerWidth + 1).slice(0, 16));
    assert.fail(`Dashboard overflow at 200% text size: ${JSON.stringify(offenders)}`);
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.evaluate(axe.source);
  const results = await page.evaluate(() => window.axe.run('#view-root', { runOnly: ['wcag2a', 'wcag2aa'] }));
  assert.deepEqual(results.violations.map(violation => ({ id: violation.id, targets: violation.nodes.map(n => n.target) })), []);
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.locator('#sidebar-user').click();
  await page.locator('#user-menu-offline').click();
  // Analytics comes from the complete ledger, not prefetching each exact
  // server chart. Group data still requires its own saved response.
  const offlineReads = ['/query/groups/5/expenses'];
  const downloads = offlineReads.map(read => {
    const expected = new URL('/api' + read, url);
    return page.waitForResponse(response => {
      const actual = new URL(response.url());
      return actual.pathname === expected.pathname && response.ok()
        && [...expected.searchParams].every(([key, value]) => actual.searchParams.get(key) === value);
    });
  });
  for (const id of [10, 11]) sharedExpenses.set(id, {
    id, description: 'Confirmed shared expense', revision: 2, paidBy: userId,
    currency: 'INR', amount: 100, expenseDate: today, splits: [],
  });
  const passphrase = 'browser fixture passphrase';
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Enable', exact: true }).click();
  await page.locator('#offline-passphrase').waitFor({ state: 'detached' });
  await page.locator('#d-recent .ledger-detail').first().waitFor();
  assert(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated'));
  const callOfflineApi = (test) => page.evaluate(async source => {
    const main = document.querySelector('script[type=module]').src;
    const { api } = await import(main.replace(/app\.js.*$/, 'utils/api.js'));
    return (new Function('api', 'return (' + source + ')(api)'))(api);
  }, test.toString());
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  await Promise.all(downloads);
  // Warm-cache online navigation must paint before ANY of the new group
  // requests finish. Release the server gate only after verifying the UI.
  await callOfflineApi(async api => Promise.all([
    api.get('/query/groups/5'), api.get('/query/groups/5/members'),
    api.get('/query/groups/5/balances'), api.get('/query/groups/5/expenses', { page: 0, size: 8 }),
  ]));
  const originalShared = sharedExpenses.get(10);
  sharedExpenses.set(10, { ...originalShared, description: 'Fresh shared expense' });
  let releaseGroupRefresh;
  holdGroupRefresh = new Promise(resolve => { releaseGroupRefresh = resolve; });
  try {
    await page.evaluate(() => window.navigateTo('split', { query: '?group=5' }));
    await page.getByText('Confirmed shared expense', { exact: true }).first().waitFor({ timeout: 3000 });
    await page.getByText('Saved balances · updating…', { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await page.getByText('Fresh shared expense', { exact: true }).count(), 0);
    assert(heldGroupRequests > 0, 'background group verification started');
  } finally {
    releaseGroupRefresh();
    holdGroupRefresh = null;
  }
  await page.getByText('Fresh shared expense', { exact: true }).waitFor();
  sharedExpenses.set(10, originalShared);
  await callOfflineApi(async api => api.get('/query/groups/5/expenses', { page: 0, size: 8 }));
  await page.evaluate(() => window.navigateTo('dashboard'));
  // Simulate a group whose download stopped before balances were saved.
  await callOfflineApi(async api => Promise.all([
    api.get('/query/groups/6'),
    api.get('/query/groups/6/members'),
    api.get('/query/groups/6/expenses', { page: 0, size: 8 }),
  ]));
  const atRest = await page.evaluate(async () => {
    const open = indexedDB.open('varavu-offline');
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const request = db.transaction('reads').objectStore('reads').getAll();
    const result = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
    db.close();
    return result.map(({ data, iv }) => ({ bytes: [...new Uint8Array(data)], nonce: [...iv] }));
  });
  assert(atRest.length > 0);
  assert(atRest.every(record => record.nonce.length === 12));
  assert(!atRest.some(record => Buffer.from(record.bytes).includes('Groceries and household supplies')));

  await page.context().setOffline(true);
  await open('/dashboard', '#auth-pass');
  await page.locator('#auth-pass').fill('a wrong passphrase');
  await page.getByRole('button', { name: 'Sign in offline', exact: true }).click();
  await page.getByText('Incorrect password for offline sign-in.').waitFor();
  await page.locator('#auth-pass').fill(passphrase);
  await page.getByRole('button', { name: 'Sign in offline', exact: true }).click();
  await page.locator('#d-recent .ledger-detail').first().waitFor();
  await page.locator('#sidebar-bell').click();
  await page.getByRole('button', { name: 'Mark as read', exact: true }).click();
  await page.getByText('Read status saved on this device.').waitFor();
  await page.getByRole('button', { name: 'Close updates', exact: true }).click();
  const savedViews = await callOfflineApi(async api => {
    // A date/granularity combination that was never downloaded as a server
    // chart must work while disconnected, including the automatically added
    // IANA timezone and exact UTC bounds.
    const day = new Date().toISOString().slice(0, 10);
    const filters = {
      currency: 'INR', timelineType: 'DAILY', tzOffsetMinutes: -new Date().getTimezoneOffset(),
      startDate: day + 'T00:00:00', endDate: day + 'T23:59:59.999',
    };
    return Promise.all([
      api.get('/query/groups'),
      api.get('/query/groups/5'),
      api.get('/query/groups/5/expenses', { page: 0, size: 8 }),
      api.get('/query/analytics/timeline-chart', filters),
      api.get('/query/analytics/category-pie-chart', { ...filters, transactionFilter: 'INCOME' }),
      api.get('/query/analytics/category-pie-chart', { ...filters, transactionFilter: 'EXPENSE' }),
    ]);
  });
  assert.equal(savedViews[0][0].name, group.name);
  assert.equal(savedViews[1].name, group.name);
  assert.equal(savedViews[2].content.length, 2);
  await page.evaluate(() => window.navigateTo('split', { query: '?group=6' }));
  await page.locator('[data-partial-group]').waitFor();
  assert(await page.getByText('Saved taxi', { exact: true }).isVisible());
  assert.equal(await page.locator('.settle-btn').count(), 0);
  assert.equal(await page.locator('#sp-retry').count(), 1);
  const shared = await callOfflineApi(async api => {
    const path = '/command/groups/5/expenses';
    await api.put(path + '/10', { description: 'Offline shared edit', revision: 2 });
    await api.delete(path + '/11', {}, { revision: 2 });
    const draft = await api.post(path, { description: 'Offline shared create', amount: 42, currency: 'INR' });
    const page = await api.get('/query/groups/5/expenses', { page: 0, size: 8 });
    return { draft, page };
  });
  assert(shared.draft.id < 0 && shared.draft.pendingSync);
  assert(!shared.page.content.some(row => row.id === 11));
  assert(shared.page.content.some(row => row.description === 'Offline shared edit' && row.pendingSync));
  assert(savedViews[3].localProjection);
  assert.deepEqual(savedViews[3].datasets.map(ds => ds.data), [[12999.25], [420.25]]);
  assert.deepEqual(savedViews[4].labels, ['SALARY']);
  assert.deepEqual(savedViews[4].datasets[0].data, [12999.25]);
  assert.deepEqual(savedViews[5].labels, ['GROCERIES']);
  assert.deepEqual(savedViews[5].datasets[0].data, [420.25]);

  // Open the actual analytics view after an offline reload. Chart.js must
  // be in the local shell, not dependent on the CDN/browser HTTP cache.
  await page.evaluate(() => window.navigateTo('analytics'));
  await page.locator('#a-income-wrap [data-category="SALARY"]').first().waitFor();
  await page.locator('#a-expense-wrap [data-category="GROCERIES"]').first().waitFor();
  await page.waitForFunction(() => !!window.Chart?.getChart(document.getElementById('a-timeline-chart')));
  assert.equal(await page.evaluate(() => window.Chart.getChart(document.getElementById('a-timeline-chart')).data.datasets.length), 2);
  await page.evaluate(() => {
    const el = document.getElementById('a-timeline');
    if (el.tomselect) el.tomselect.setValue('DAILY');
    else { el.value = 'DAILY'; el.dispatchEvent(new Event('change')); }
  });
  await page.waitForFunction(() => document.getElementById('a-timeline-caption')?.textContent.startsWith('Daily'));
  assert(await page.locator('#a-income-wrap .barlist-row').count());
  assert(await page.locator('#a-expense-wrap .barlist-row').count());
  const created = await callOfflineApi(async api => {
    const { content } = await api.get('/query/entries', { size: 20 });
    const existing = content.find(row => row.id === 42);
    const draft = await api.post('/command/create', {
      userId: existing.userId, name: 'Offline groceries', amount: 12.25, currency: 'USD',
      category: 'GROCERIES', type: 'EXPENSE',
    });
    await api.put('/command/update', { ...existing, name: 'Edited offline' });
    await api.delete('/command/delete/' + existing.id, { userId: existing.userId }, existing);
    return draft;
  });
  assert(created.pendingSync && created.id < 0);
  await callOfflineApi(async api => {
    const { userId } = (await api.get('/query/entries', { size: 20 })).content[0];
    await api.post('/command/goals', { userId, name: 'Offline savings', targetAmount: '100.00', currency: 'INR' });
    const [draftGoal] = await api.get('/query/goals', { userId });
    await api.patch('/command/goals/' + draftGoal.id + '/contribute?userId=' + userId, { amount: '2.30', currency: 'INR' });
    await api.post('/command/budgets', { userId, expenseCategory: 'GROCERIES', budgetAmount: '10.00', currency: 'INR' });
  });
  assert.equal(mutations.length, 0);
  await open('/transactions', '#auth-pass');
  await page.locator('#auth-pass').fill(passphrase);
  await page.getByRole('button', { name: 'Sign in offline', exact: true }).click();
  await page.getByText('Offline groceries', { exact: true }).first().waitFor();
  assert.equal(await page.getByText('International reimbursement', { exact: true }).count(), 0);
  const planning = await callOfflineApi(async api => ({
    goals: await api.get('/query/goals'), budgets: await api.get('/query/budgets'),
  }));
  assert.equal(planning.goals[0].savedAmount, 2.3);
  assert(planning.goals[0].pendingSync && planning.budgets[0].pendingSync);
  await page.locator('#sidebar-bell').click();
  await page.getByText('Offline read fixture').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Mark as read', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Close updates', exact: true }).click();

  await page.context().setOffline(false);
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  await Promise.all(downloads);
  assert.deepEqual(mutations.map(item => item.kind), ['read', 'create_goal', 'contribute', 'create_budget', 'shared-edit', 'shared-delete', 'shared-create', 'create', 'edit', 'delete']);
  assert(!entries.has(42));
  assert.equal(goals[0].savedAmount, 2.3);
  assert.equal(budgets.length, 1);
  assert.equal([...entries.values()].filter(row => row.name === 'Offline groceries').length, 1);
  assert(inbox.readAt);
  assert.equal(sharedExpenses.get(10).description, 'Offline shared edit');
  assert.equal(sharedExpenses.get(12).description, 'Offline shared create');
  assert(!sharedExpenses.has(11));

  // Reloading while connected keeps the offline vault locked until requested.
  // Simulate an API outage while the browser and the app shell stay online.
  await open('/split?group=5', '.expense-row');
  await page.getByText('Offline shared edit', { exact: true }).click();
  await page.locator('#m-edit-exp-btn').click();
  const editName = page.locator('#ae-desc');
  await editName.fill('Saved during API outage');
  apiUnavailable = true;
  assert(await page.evaluate(() => navigator.onLine));
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.getByRole('heading', { name: 'Unlock offline storage to save' }).waitFor();
  const failedWrite = page.waitForResponse(response => response.url().endsWith('/groups/5/expenses/10')
    && response.request().method() === 'PUT' && response.status() === 503);
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByText('Saved on this device. Syncs when the server is reachable.', { exact: true }).waitFor();
  await page.getByText('Saved during API outage', { exact: true }).waitFor();
  await failedWrite;
  assert.equal(sharedExpenses.get(10).description, 'Offline shared edit');
  apiUnavailable = false;
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  assert.equal(sharedExpenses.get(10).description, 'Saved during API outage');

  // A personal transaction edit recovers the same way: the online attempt is
  // lost to the outage, the vault unlocks, and the queued edit replays.
  await open('/transactions', '.txn-row');
  await page.getByText('Outage edit target', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('#m-name').waitFor();
  await page.locator('#m-name').fill('Edited during API outage');
  apiUnavailable = true;
  const failedPersonal = page.waitForResponse(response => response.url().endsWith('/command/update')
    && response.request().method() === 'PUT' && response.status() === 503);
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await page.getByRole('heading', { name: 'Unlock offline storage to save' }).waitFor();
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByText('Saved on this device', { exact: true }).waitFor();
  await failedPersonal;
  apiUnavailable = false;
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  for (let i = 0; i < 80 && entries.get(44).name !== 'Edited during API outage'; i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(entries.get(44).name, 'Edited during API outage');

  // Deletes use the same recovery path and replay without needing a stale version.
  await open('/transactions', '.txn-row');
  await page.getByText('Edited during API outage', { exact: true }).first().click();
  await page.locator('#m-del-btn').click();
  apiUnavailable = true;
  const failedDelete = page.waitForResponse(response => response.url().includes('/command/delete/44')
    && response.request().method() === 'DELETE' && response.status() === 503);
  await page.getByRole('dialog', { name: 'Delete entry' })
    .getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('heading', { name: 'Unlock offline storage to save' }).waitFor();
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByText('Deletion pending sync', { exact: true }).waitFor();
  await failedDelete;
  apiUnavailable = false;
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  for (let i = 0; i < 80 && entries.has(44); i++) await new Promise(resolve => setTimeout(resolve, 250));
  assert(!entries.has(44));

  // A recovered create must use the offline key namespace so the server returns
  // offlineAppliedVersion and the queue can acknowledge the replayed row.
  nextId = 90;
  await open('/transactions', '#t-add');
  await page.locator('#t-add').click();
  await page.locator('#m-name').waitFor();
  await page.locator('#m-name').fill('Created during API outage');
  await page.locator('#m-amount').fill('17.50');
  apiUnavailable = true;
  const failedCreate = page.waitForResponse(response => response.url().endsWith('/command/create')
    && response.request().method() === 'POST' && response.status() === 503);
  await page.getByRole('dialog', { name: 'Add entry' })
    .getByRole('button', { name: 'Add entry', exact: true }).click();
  await page.getByRole('heading', { name: 'Unlock offline storage to save' }).waitFor();
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByText('Saved on this device', { exact: true }).waitFor();
  await failedCreate;
  apiUnavailable = false;
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  for (let i = 0; i < 80 && ![...entries.values()].some(row => row.name === 'Created during API outage'); i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal([...entries.values()].filter(row => row.name === 'Created during API outage').length, 1);

  // Goal contributions prompt and queue through the same recovery path.
  const contributionTarget = goals.find(row => row.id === 70);
  const savedBefore = contributionTarget.savedAmount;
  await open('/goals', '#add-money-70');
  await page.locator('#add-money-70').click();
  await page.locator('#c-amount').fill('3.30');
  apiUnavailable = true;
  const failedContribution = page.waitForResponse(response => response.url().includes('/command/goals/70/contribute')
    && response.request().method() === 'PATCH' && response.status() === 503);
  await page.locator('#contrib-form button[type="submit"]').click();
  await page.getByRole('heading', { name: 'Unlock offline storage to save' }).waitFor();
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByText('Contribution saved on this device', { exact: true }).waitFor();
  await failedContribution;
  apiUnavailable = false;
  await page.waitForFunction(() => document.querySelector('#mobile-ledger-status')?.hidden);
  for (let i = 0; i < 80 && contributionTarget.savedAmount === savedBefore; i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(contributionTarget.savedAmount, savedBefore + 3.3);
  await page.keyboard.press('Escape');
  await page.locator('.modal-overlay').waitFor({ state: 'hidden' });

  await page.locator('a[data-view=goals]').first().click();
  await page.getByText('Offline savings', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await callOfflineApi(async api => {
    const [goal] = await api.get('/query/goals');
    await api.delete('/command/budgets/80');
    if ((await api.get('/query/budgets')).length) throw new Error('Queued deletion is still visible.');
    return api.patch('/command/goals/' + goal.id + '/contribute', { amount: '1.20', currency: 'INR' });
  });
  goals.length = 0;
  await page.context().setOffline(false);
  const syncReview = page.locator('#planning-sync-review');
  await syncReview.getByText(/contribution to Offline savings/).waitFor();
  assert.equal(budgets.length, 0);
  await page.getByText('No savings goals').waitFor();
  await syncReview.getByRole('button', { name: 'Remove from sync queue' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert(await syncReview.isVisible());
  await syncReview.getByRole('button', { name: 'Remove from sync queue' }).click();
  await page.getByRole('button', { name: 'Remove from queue', exact: true }).click();
  await syncReview.waitFor({ state: 'hidden' });

  await page.context().setOffline(true);
  await page.locator('a[data-view=dashboard]').first().click();
  const cachedPaths = await page.evaluate(async () => (await Promise.all(
    (await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(key => new URL(key.url).pathname)),
  )).flat());
  assert(!cachedPaths.some(path => path.startsWith('/api/')));
  await page.locator('#sidebar-user').click();
  await page.locator('#user-menu-offline').click();
  await page.locator('#mobile-ledger-status').waitFor({ state: 'hidden' });
  await page.locator('#sidebar-user').click();
  await page.locator('#user-menu-offline').click();
  await page.locator('#offline-passphrase').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.locator('#d-recent .ledger-detail').first().waitFor();

  const secondTab = await page.context().newPage();
  await secondTab.goto(url + '/dashboard', { waitUntil: 'domcontentloaded' });
  await secondTab.locator('#auth-pass').fill(passphrase);
  await secondTab.getByRole('button', { name: 'Sign in offline', exact: true }).click();
  await secondTab.locator('#d-recent .ledger-detail').first().waitFor();
  await page.locator('#sidebar-user').click();
  await page.locator('#user-menu-signout').click();
  await page.getByText('Signed out on this device. Server sign-out could not be confirmed.').waitFor();
  await secondTab.locator('#d-recent').waitFor({ state: 'detached' });
  assert.equal(await secondTab.locator('#offline-passphrase').count(), 0);
  await secondTab.close();
  await page.context().setOffline(false);
  assert.deepEqual(exceptions, []);
  console.log('Browser checks passed for both themes, eight widths, overlays, ledger, groups, scanner, subscriptions, Home axe, encrypted offline reload, planning sync recovery, and unlock-and-queue recovery for shared, personal and planning writes and deletes.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
