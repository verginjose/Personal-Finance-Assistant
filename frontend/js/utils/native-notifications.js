// Allowlisted categories and sanitized summary text may cross the native
// notification bridge. Arbitrary raw fields (userId, tokens, URLs) never do.
const events = new Map([
  ['group-expense-added', 'expense-added'], ['expense-added', 'expense-added'],
  ['group-expense-updated', 'expense-updated'], ['expense-updated', 'expense-updated'],
  ['group-expense-deleted', 'expense-deleted'], ['expense-deleted', 'expense-deleted'],
  ['debt-settled', 'settlement'], ['settlement-recorded', 'settlement'],
  ['group-settlement', 'settlement'],
  ['friend-invite', 'invitation'], ['friend-invite-accepted', 'invitation'],
  ['group-invite', 'invitation'], ['group-invitation', 'invitation'],
  ['group-invite-cancelled', 'invitation'],
  ['group-removed', 'activity'], ['group-admin-changed', 'activity'],
  ['sync-conflict', 'sync'], ['sync-failed', 'sync'],
]);
const receiptEvents = ['ocr-completed', 'batch-ocr-completed', 'ocr-failed'];
const titles = new Map([
  ['expense-added', 'Expense added'],
  ['expense-updated', 'Expense updated'],
  ['expense-deleted', 'Expense deleted'],
  ['expense', 'Group expense updated'],
  ['settlement', 'Settlement recorded'],
  ['invitation', 'Invitation update'],
  ['receipt-ready', 'Receipt ready'],
  ['receipt-error', 'Receipt processing failed'],
  ['receipt', 'Receipt update'],
  ['sync', 'Sync needs attention'],
  ['activity', 'Varavu activity'],
]);
const MAX_BODY_CHARS = 240;

function sanitizeBody(value) {
  if (typeof value !== 'string') return '';
  let clean = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    clean += (code < 0x20 || code === 0x7f) ? ' ' : ch;
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = [...clean];
  return chars.length > MAX_BODY_CHARS ? chars.slice(0, MAX_BODY_CHARS - 1).join('').trimEnd() + '…' : clean;
}

function positiveIdString(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  const s = String(value);
  return /^[1-9][0-9]{0,18}$/.test(s) ? s : '';
}

function resolveCategory(data) {
  const event = typeof data.event === 'string' ? data.event : '';
  const type = typeof data.type === 'string' ? data.type : '';
  // Single-receipt callbacks have a receiptId field but no event or type.
  const ocr = receiptEvents.includes(event) || receiptEvents.includes(type)
    || (!event && !type && Object.hasOwn(data, 'receiptId'));
  return ocr ? (data.status === 'ERROR' || event === 'ocr-failed' || type === 'ocr-failed'
    ? 'receipt-error' : data.status === 'SUCCESS' ? 'receipt-ready' : 'receipt')
    : events.get(event) || 'activity';
}

function resolveTargetRoute(data, category) {
  const event = typeof data.event === 'string' ? data.event : '';
  if (event === 'friend-invite' || event === 'friend-invite-accepted') return 'friends';
  if (category === 'receipt-ready' || category === 'receipt-error' || category === 'receipt') return 'receipt';
  if (positiveIdString(data.groupId)) return 'groups';
  if (event === 'recurring-processed') return 'transactions';
  return 'activity';
}

export function nativeNotificationPayload(data) {
  if (!data || !['SUCCESS', 'ERROR', 'INFO'].includes(data.status)) return null;
  const id = positiveIdString(data.notificationId);
  // Missing or unsafe IDs cannot reliably deduplicate; the in-app inbox/toast
  // remains available. Do not use the event name as the notification identity.
  if (!id) return null;
  const category = resolveCategory(data);
  const body = sanitizeBody(data.message);
  const groupId = positiveIdString(data.groupId);
  const expenseId = positiveIdString(data.expenseId);
  const targetRoute = resolveTargetRoute(data, category);
  return {
    id,
    category,
    targetRoute,
    ...(body ? { body } : {}),
    ...(groupId ? { groupId } : {}),
    ...(expenseId ? { expenseId } : {}),
  };
}

export function webNotificationPayload(data) {
  const category = data && typeof data === 'object' ? resolveCategory(data) : 'activity';
  const label = titles.get(category) || 'Varavu activity';
  const title = label === 'Varavu activity' ? 'Varavu' : `Varavu — ${label}`;
  const body = sanitizeBody(data?.message) || 'Open Varavu to review your inbox.';
  const id = positiveIdString(data?.notificationId);
  const tag = 'varavu-' + (id || data?.event || data?.type || 'notification');
  return { title, body, tag };
}
