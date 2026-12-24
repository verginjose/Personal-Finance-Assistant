// Browser acceptance harness for Varavu live sync (synthetic data only).
// A stateful mock backend plays member B and A's own second device, emitting
// the same SSE frames Command emits (`change`, `notification`, `ping`).
// Two Chromium contexts are user A on desktop (1280px) and mobile (360px).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";


const FRONTEND_DIR = fileURLToPath(new URL('../', import.meta.url));
const ARTIFACT_DIR = process.env.ARTIFACT_DIR || fs.mkdtempSync('/tmp/varavu-');
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
console.log(ARTIFACT_DIR);
const ITERATIONS = Number(process.env.ITERATIONS || 10);
if (!Number.isSafeInteger(ITERATIONS) || ITERATIONS < 1) throw new Error('Expected positive ITERATIONS');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

const A = '00000000-0000-0000-0000-000000000001';
const B = '00000000-0000-0000-0000-000000000002';
const GROUP = 42;

// ── Mock state ─────────────────────────────────────────────────────────────
const state = {
  expenses: [],
  activity: [],
  notifications: [
    { id: 90, status: 'SUCCESS', event: 'ocr-completed', message: 'Receipt parsed: Spice Garden (INR 1,240)', groupId: null, createdAt: new Date(Date.now() - 86_400_000).toISOString(), readAt: new Date().toISOString() },
  ],
  changes: [],
  nextExpense: 456,
  nextNotif: 100,
  nextChange: 1,
  readCalls: 0,
  streams: new Set(),

};
const cursorOf = n => `v1:${n}`;

function balances() {
  let owedToA = 0;
  for (const e of state.expenses) {
    const share = e.amount / 2;
    owedToA += e.paidBy === A ? share : -share;
  }
  const debts = owedToA > 0 ? [{ fromUserId: B, toUserId: A, amount: owedToA }]
    : owedToA < 0 ? [{ fromUserId: A, toUserId: B, amount: -owedToA }] : [];
  const total = state.expenses.reduce((s, e) => s + e.amount, 0);
  return {
    simplifiedDebts: debts,
    totalSpend: total,
    memberBalances: [
      { userId: A, totalSpent: state.expenses.filter(e => e.paidBy === A).reduce((s, e) => s + e.amount, 0) },
      { userId: B, totalSpent: state.expenses.filter(e => e.paidBy === B).reduce((s, e) => s + e.amount, 0) },
    ],
  };
}

function broadcast(frame, data) {
  const text = `event: ${frame}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of state.streams) res.write(text);
}

/** Commit a mutation: record a change for A (both devices) and, for B's actions, an inbox item. */
function commit({ actor, operation, expense, notify = actor !== A, sse = true }) {
  const id = state.nextChange++;
  const change = {
    schemaVersion: 1, eventId: `evt-${id}`, cursor: cursorOf(id), entity: 'group-expense', operation,
    entityId: String(expense.id), groupId: GROUP, revision: expense.revision,
  };
  state.changes.push(change);
  state.activity.unshift({ message: `${actor === A ? 'You' : 'Alex'} ${operation}d "${expense.description}"`, activityType: 'EXPENSE', createdAt: new Date().toISOString() });
  let notification = null;
  if (notify) {
    const verb = { create: 'added', update: 'updated', delete: 'deleted' }[operation];
    notification = {
      id: state.nextNotif++, status: 'INFO', event: `expense-${verb === 'added' ? 'added' : verb}`,
      message: `Alex ${verb} "${expense.description}" · ₹${expense.amount} in Goa Trip`,
      groupId: GROUP, createdAt: new Date().toISOString(), readAt: null,
    };
    state.notifications.unshift(notification);
  }
  const committedAt = Date.now();
  if (sse) {
    broadcast('change', change);
    if (notification) broadcast('notification', { notificationId: notification.id, status: notification.status, event: notification.event, message: notification.message, groupId: GROUP, expenseId: expense.id });
  }
  return committedAt;
}

function mutate(op, { actor = B, sse = true } = {}) {
  if (op === 'add') {
    const expense = { id: state.nextExpense++, description: 'Dinner', amount: 500, currency: 'INR', paidBy: actor, splitType: 'EQUAL', expenseCategory: 'FOOD', revision: 7, expenseDate: new Date().toISOString(), createdAt: new Date().toISOString(), myShare: 250 };
    state.expenses.unshift(expense);
    return { at: commit({ actor, operation: 'create', expense, sse }), expense };
  }
  const expense = state.expenses.find(e => e.description === 'Dinner');
  if (op === 'edit') {
    expense.amount = 700; expense.myShare = 350; expense.revision += 1;
    return { at: commit({ actor, operation: 'update', expense, sse }), expense };
  }
  state.expenses = state.expenses.filter(e => e !== expense);
  return { at: commit({ actor, operation: 'delete', expense: { ...expense, revision: expense.revision + 1 }, sse }), expense };
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s)); });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  if (p === '/__test/mutate') {
    const result = mutate(url.searchParams.get('op'), { actor: url.searchParams.get('actor') === 'A' ? A : B, sse: url.searchParams.get('sse') !== '0' });
    return json(res, { at: result.at, id: result.expense.id });
  }
  if (!p.startsWith('/api/')) {
    let filePath = path.join(FRONTEND_DIR, p === '/' ? 'index.html' : p);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(FRONTEND_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    return fs.createReadStream(filePath).pipe(res);
  }

  if (p === '/api/command/notifications/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: ping\ndata: ${cursorOf(state.nextChange - 1)}\n\n`);
    state.streams.add(res);
    const hb = setInterval(() => res.write('event: ping\ndata: hb\n\n'), 15_000);
    req.on('close', () => { clearInterval(hb); state.streams.delete(res); });
    return;
  }
  if (p === '/api/auth/refresh') {
    const payload = Buffer.from(JSON.stringify({ userId: A, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return json(res, { token: `h.${payload}.s`, userId: A, email: 'asha@varavu.test', username: 'Asha', defaultCurrency: 'INR' });
  }
  if (p === '/api/auth/me') return json(res, { userId: A, email: 'asha@varavu.test', name: 'Asha', defaultCurrency: 'INR' });
  if (p === '/api/auth/stream-ticket') return json(res, { ticket: 'synthetic-ticket' });
  if (p === '/api/command/notifications/changes') {
    const raw = url.searchParams.get('cursor');
    const after = raw ? Number(String(raw).replace('v1:', '')) : state.nextChange - 1;
    const events = state.changes.filter(c => Number(c.cursor.slice(3)) > after);
    return json(res, { events, nextCursor: cursorOf(state.nextChange - 1), hasMore: false });
  }
  if (/^\/api\/command\/notifications\/\d+\/read$/.test(p)) {
    state.readCalls++;
    const id = Number(p.split('/')[4]);
    const n = state.notifications.find(x => x.id === id);
    if (n) n.readAt = new Date().toISOString();
    return json(res, {});
  }
  if (p === '/api/command/notifications') {
    if (req.method !== 'GET') { state.readCalls++; await readBody(req); return json(res, {}); }
    const exclude = (url.searchParams.get('excludeEvents') || '').split(',').filter(Boolean);
    let items = state.notifications.filter(n => !exclude.includes(n.event));
    if (url.searchParams.get('filter') === 'unread') items = items.filter(n => !n.readAt);
    return json(res, { items, unread: state.notifications.filter(n => !n.readAt && !exclude.includes(n.event)).length, friendRequestUnread: 0, page: 0, totalPages: 1 });
  }
  if (p === '/api/query/groups') return json(res, [{ id: GROUP, name: 'Goa Trip', currency: 'INR', currentUserStatus: 'ACCEPTED', isArchived: false, currentUserNetBalance: (balances().simplifiedDebts[0]?.toUserId === A ? 1 : -1) * (balances().simplifiedDebts[0]?.amount || 0) }]);
  if (p === `/api/query/groups/${GROUP}`) return json(res, { id: GROUP, name: 'Goa Trip', currency: 'INR', currentUserStatus: 'ACCEPTED', currentUserRole: 'ADMIN', createdBy: A });
  if (p === `/api/query/groups/${GROUP}/members`) return json(res, [
    { userId: A, name: 'Asha', status: 'ACCEPTED', role: 'ADMIN' },
    { userId: B, name: 'Alex', status: 'ACCEPTED', role: 'MEMBER' },
  ]);
  if (p === `/api/query/groups/${GROUP}/expenses`) return json(res, { content: state.expenses, totalPages: 1 });
  const one = p.match(new RegExp(`^/api/(query|command)/groups/${GROUP}/expenses/(\\d+)$`));
  if (one) {
    const expense = state.expenses.find(e => e.id === Number(one[2]));
    if (one[1] === 'query') return expense ? json(res, expense) : json(res, { error: 'not_found', message: 'Expense not found' }, 404);
    const revision = req.headers['x-expense-revision'];
    await readBody(req);
    if (!expense) return json(res, { error: 'not_found', message: 'Expense not found' }, 404);
    if (revision != null && Number(revision) !== expense.revision) return json(res, { error: 'conflict', message: 'Expense revision conflict' }, 409);
    return json(res, expense);
  }
  if (p === `/api/query/groups/${GROUP}/balances`) return json(res, balances());
  if (p === `/api/query/groups/${GROUP}/activity`) return json(res, { content: state.activity, totalPages: 1 });
  if (p === '/api/query/summary') return json(res, { totalIncome: 45000, totalExpense: 18500, netBalance: 26500, totalCount: 6, currency: 'INR' });
  if (p === '/api/query/entries') return json(res, { content: [{ id: 1, name: 'Groceries', amount: 1350, currency: 'INR', type: 'EXPENSE', category: 'FOOD', createdAt: new Date(Date.now() - 900_000).toISOString() }], totalElements: 1, totalPages: 1 });
  if (p === '/api/query/dashboard') return json(res, {
    summary: { totalIncome: 45000, totalExpense: 18500, netBalance: 26500, totalCount: 6, currency: 'INR' },
    previousSummary: { totalIncome: 42000, totalExpense: 19800, netBalance: 22200, totalCount: 7, currency: 'INR' },
    recentEntries: { content: [{ id: 1, name: 'Groceries', amount: 1350, currency: 'INR', type: 'EXPENSE', category: 'FOOD', createdAt: new Date(Date.now() - 900_000).toISOString() }], totalElements: 1, totalPages: 1 },
    categoryBreakdown: { labels: ['FOOD'], datasets: [{ data: [18500] }] },
    subscriptions: [], partialErrors: [],
  });
  if (p === '/api/query/analytics/category-pie-chart') return json(res, { labels: ['FOOD'], datasets: [{ data: [18500] }] });
  if (p === '/api/query/analytics/ai-insights') return json(res, { insights: [] });
  if (p === '/api/query/subscriptions') return json(res, []);
  return json(res, {});
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/usr/bin/chromium-browser',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});

async function client(viewport, theme = 'light') {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => check(`Uncaught page error at ${viewport.width}px`, false, e.message));
  await page.addInitScript(t => {
    localStorage.setItem('pfa_session', '1');
    localStorage.setItem('pfa_userId', '00000000-0000-0000-0000-000000000001');
    localStorage.setItem('pfa_email', 'asha@varavu.test');
    localStorage.setItem('pfa_name', 'Asha');
    localStorage.setItem('pfa_theme', t);
  }, theme);
  return { context, page };
}

const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
const results = { checks: [], latencies: { desktop: [], mobile: [] } };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };

async function visibleAt(page, arg) {
  const handle = await page.waitForFunction(({ text, absent }) => {
    const list = document.getElementById('expenses-list');
    if (!list?.getClientRects().length) return false;
    const content = list.innerText;
    const ready = absent
      ? content.includes('No expenses yet') && !content.includes('Dinner')
      : content.includes('Dinner') && content.includes(text);
    return ready ? Date.now() : false;
  }, arg, { polling: 'raf', timeout: 8000 });
  return handle.jsonValue();
}
const sideHas = (text) => (document.querySelector('.split-side')?.textContent || '').includes(text);

try {
  const desktop = await client({ width: 1280, height: 800 });
  const mobile = await client({ width: 360, height: 780 });
  for (const { page } of [desktop, mobile]) {
    await page.goto(`${baseUrl}/split?group=${GROUP}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#expenses-list');
    await page.waitForFunction(() => document.querySelector('#shell-sync-status, #mobile-sync-status')?.dataset.syncStatus === 'live', null, { timeout: 8000 }).catch(() => {});
  }
  check('Both clients connected to the stream', state.streams.size === 2, `${state.streams.size} streams`);
  check('Shell reports Live only after catch-up', await desktop.page.evaluate(() => document.querySelector('#shell-sync-status')?.dataset.syncStatus) === 'live');

  // Unrelated draft on the desktop: a personal entry form with typed text and focus.
  await desktop.page.evaluate(async () => (await import('/js/views/dashboard.js')).openDashboardTransaction());
  await desktop.page.waitForSelector('#transaction-destination', { state: 'attached' });
  await desktop.page.click('.modal-overlay [type="submit"]'); // Personal entries
  await desktop.page.waitForSelector('#m-name');
  await desktop.page.fill('#m-name', 'Taxi to airport (draft)');
  await desktop.page.focus('#m-name');
  await desktop.page.evaluate(() => document.querySelector('#m-name').setSelectionRange(4, 4));

  const readsBefore = state.readCalls;
  for (let i = 0; i < ITERATIONS; i++) {
    for (const [op, arg] of [
      ['add', { text: '500' }],
      ['edit', { text: '700' }],
      ['delete', { absent: true }],
    ]) {
      const { at } = await (await fetch(`${baseUrl}/__test/mutate?op=${op}`)).json();
      const [d, m] = await Promise.all([visibleAt(desktop.page, arg), visibleAt(mobile.page, arg)]);
      results.latencies.desktop.push(d - at);
      results.latencies.mobile.push(m - at);
      if (i === 0 && op === 'edit') {
        check('Balances follow the edit on mobile (Alex owed ₹350)', await mobile.page.evaluate(sideHas, '350'));
        check('Activity shows the update', await mobile.page.evaluate(() => (document.getElementById('activity-list')?.textContent || '').includes('updated')));
      }
    }
  }
  check('Visible app consumed no unread notifications', state.readCalls === readsBefore, `${state.readCalls - readsBefore} read writes`);
  const badge = await mobile.page.evaluate(() => document.querySelector('[data-notif-badge]')?.textContent);
  check('Badge counts every unread item', badge === (ITERATIONS * 3 > 99 ? '99+' : String(ITERATIONS * 3)), `badge=${badge}`);
  const draft = await desktop.page.evaluate(() => ({ value: document.querySelector('#m-name')?.value, focused: document.activeElement?.id, caret: document.querySelector('#m-name')?.selectionStart }));
  check('Unrelated draft, focus and caret preserved', draft.value === 'Taxi to airport (draft)' && draft.focused === 'm-name' && draft.caret === 4, JSON.stringify(draft));
  await desktop.page.keyboard.press('Escape');
  await desktop.page.getByRole('button', {name: 'Discard changes'}).click();

  // Same account on two devices: A's own change produces no inbox item and no toast.
  await desktop.page.locator('.notif-toast').waitFor({ state: 'hidden', timeout: 8000 });
  const toastsBefore = await desktop.page.evaluate(() => document.querySelectorAll('.notif-toast').length);
  const notifBefore = state.notifications.length;
  const own = await (await fetch(`${baseUrl}/__test/mutate?op=add&actor=A`)).json();
  const ownSeen = await visibleAt(desktop.page, { text: '500' });
  check('Own change from the other device updates silently', state.notifications.length === notifBefore
    && await desktop.page.evaluate(() => document.querySelectorAll('.notif-toast').length) <= toastsBefore, `${ownSeen - own.at} ms`);
  await fetch(`${baseUrl}/__test/mutate?op=delete&actor=A`);
  await visibleAt(desktop.page, { absent: true });

  // Open inbox updates in place while a row keeps its identity.
  await desktop.page.click('#sidebar-bell');
  await desktop.page.waitForSelector('.notif-drawer .notif-item');
  const firstIdBefore = await desktop.page.evaluate(() => document.querySelector('.notif-item')?.dataset.notifId);
  await fetch(`${baseUrl}/__test/mutate?op=add`);
  await desktop.page.waitForFunction(id => document.querySelector('.notif-item')?.dataset.notifId !== id, firstIdBefore, { timeout: 5000 });
  check('Open drawer shows the new arrival without closing', !!(await desktop.page.$('.notif-drawer')));
  check('Arrivals never consume unread state while the drawer is open', state.readCalls === readsBefore);
  const read = desktop.page.waitForResponse(r => r.url().endsWith(`/notifications/${firstIdBefore}/read`));
  await desktop.page.click(`[data-notif-read="${firstIdBefore}"]`);
  await read;
  check('Older row keeps its ID after prepend', state.notifications[1].readAt && !state.notifications[0].readAt);
  await fetch(`${baseUrl}/__test/mutate?op=delete`);
  await visibleAt(desktop.page, { absent: true });
  await desktop.page.keyboard.press('Escape');
  check('Escape closes drawer and restores focus to the bell', await desktop.page.evaluate(() => !document.querySelector('.notif-drawer') && document.activeElement?.id === 'sidebar-bell'));

  // Editing conflict banner (B edits while A edits).
  const { id: conflictId } = await (await fetch(`${baseUrl}/__test/mutate?op=add`)).json();
  await visibleAt(desktop.page, { text: '500' });
  await desktop.page.evaluate(async ({ id, A, B }) => {
    const { addExpenseModal } = await import('/js/views/split.js');
    const res = await fetch(`/api/query/groups/42/expenses/${id}`);
    const expense = await res.json();
    addExpenseModal(42, [{ userId: A, name: 'Asha', status: 'ACCEPTED' }, { userId: B, name: 'Alex', status: 'ACCEPTED' }], A, expense, 'INR', 'Goa Trip');
  }, { id: conflictId, A, B });
  await desktop.page.waitForSelector('#ae-desc');
  await desktop.page.fill('#ae-desc', 'Dinner at Thalassa');
  await fetch(`${baseUrl}/__test/mutate?op=edit`);
  await desktop.page.waitForSelector('#ae-conflict-banner:not([hidden])', { timeout: 5000 });
  check('Editing conflict banner appears and keeps the draft', await desktop.page.evaluate(() => document.querySelector('#ae-desc').value === 'Dinner at Thalassa'
    && document.querySelector('#ae-conflict-banner').textContent.includes('updated this expense')));
  await desktop.page.locator('.notif-toast').waitFor({state: 'hidden', timeout: 8000});
  await desktop.page.screenshot({ path: path.join(ARTIFACT_DIR, 'after-conflict-banner.png') });
  const rejected = desktop.page.waitForResponse(r => r.request().method() === 'PUT' && r.status() === 409);
  await desktop.page.click('#ae-form [type="submit"]');
  check('Stale PUT sends revision 7', (await rejected).request().headers()['x-expense-revision'] === '7');
  check('Stale save is rejected (409) and the draft survives', await desktop.page.evaluate(() => !!document.querySelector('#ae-desc') && document.querySelector('#ae-desc').value === 'Dinner at Thalassa'));
  await desktop.page.keyboard.press('Escape');
  await desktop.page.getByRole('button', {name: 'Discard changes'}).click();
  await fetch(`${baseUrl}/__test/mutate?op=delete`);
  await visibleAt(desktop.page, { absent: true });

  // Offline recovery on mobile: B commits while A is offline (no SSE delivery reaches A).
  await mobile.context.setOffline(true);
  await mobile.page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await mobile.page.waitForFunction(() => document.querySelector('#mobile-sync-status')?.dataset.syncStatus === 'offline', null, { timeout: 5000 }).catch(() => {});
  for (const s of [...state.streams]) s.destroy();
  await fetch(`${baseUrl}/__test/mutate?op=add&sse=0`);
  await fetch(`${baseUrl}/__test/mutate?op=edit&sse=0`);
  check('Offline state shown in the shell', await mobile.page.evaluate(() => document.querySelector('#mobile-sync-status')?.dataset.syncStatus) === 'offline');
  await mobile.page.screenshot({ path: path.join(ARTIFACT_DIR, 'after-offline-state.png') });
  await mobile.context.setOffline(false);
  await mobile.page.evaluate(() => window.dispatchEvent(new Event('online')));
  const recovered = await visibleAt(mobile.page, { text: '700' }).then(() => true).catch(() => false);
  check('Missed changes recovered from the cursor feed after reconnect', recovered);
  await mobile.page.waitForTimeout(300);
  await mobile.page.screenshot({ path: path.join(ARTIFACT_DIR, 'after-offline-recovery.png') });
  await fetch(`${baseUrl}/__test/mutate?op=delete`);

  await desktop.context.close();
  await mobile.context.close();

  // After screenshots of the redesigned inbox.
  for (const [name, viewport, theme, bell] of [
    ['after-desktop-light-inbox.png', { width: 1280, height: 800 }, 'light', '#sidebar-bell'],
    ['after-desktop-dark-inbox.png', { width: 1280, height: 800 }, 'dark', '#sidebar-bell'],
    ['after-mobile-light-inbox.png', { width: 360, height: 780 }, 'light', '#mobile-notif'],
    ['after-mobile-dark-inbox.png', { width: 360, height: 780 }, 'dark', '#mobile-notif'],
  ]) {
    const { context, page } = await client(viewport, theme);
    await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(bell);
    await page.waitForTimeout(300);
    await page.click(bell);
    await page.waitForSelector('.notif-drawer .notif-item');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, name) });
    await context.close();
  }

  for (const k of ['desktop', 'mobile']) {
    const xs = results.latencies[k];
    console.log(`${k}: n=${xs.length} p50=${pct(xs, 0.5)}ms p95=${pct(xs, 0.95)}ms max=${Math.max(...xs)}ms`);
  }
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'acceptance-results.json'), JSON.stringify(results, null, 2));
  const failed = results.checks.filter(c => !c.ok).length;
  console.log(`${results.checks.length - failed}/${results.checks.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await browser.close();
  server.close();
}
