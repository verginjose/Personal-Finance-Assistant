// Only public, allowlisted categories may cross the native notification bridge.
const events = new Map([
  ['group-expense-added', 'expense'], ['expense-added', 'expense'],
  ['group-expense-updated', 'expense'], ['expense-updated', 'expense'],
  ['group-expense-deleted', 'expense'], ['expense-deleted', 'expense'],
  ['debt-settled', 'settlement'], ['settlement-recorded', 'settlement'],
  ['group-settlement', 'settlement'],
  ['friend-invite', 'invitation'], ['friend-invite-accepted', 'invitation'],
  ['group-invite', 'invitation'], ['group-invitation', 'invitation'],
  ['group-invite-cancelled', 'invitation'],
  ['sync-conflict', 'sync'], ['sync-failed', 'sync'],
]);
const receiptEvents = ['ocr-completed', 'batch-ocr-completed', 'ocr-failed'];

export function nativeNotificationPayload(data) {
  if (!data || !['SUCCESS', 'ERROR', 'INFO'].includes(data.status)) return null;
  const id = data.notificationId;
  // Missing or unsafe IDs cannot reliably deduplicate; the in-app inbox/toast
  // remains available. Do not use the event name as the notification identity.
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return null;
  if (!/^[1-9][0-9]{0,18}$/.test(String(id))) return null;
  const event = typeof data.event === 'string' ? data.event : '';
  const type = typeof data.type === 'string' ? data.type : '';
  // Single-receipt callbacks have a receiptId field but no event or type.
  const ocr = receiptEvents.includes(event) || receiptEvents.includes(type)
    || (!event && !type && Object.hasOwn(data, 'receiptId'));
  const category = ocr ? (data.status === 'ERROR' || event === 'ocr-failed' || type === 'ocr-failed'
    ? 'receipt-error' : data.status === 'SUCCESS' ? 'receipt-ready' : 'receipt')
    : events.get(event) || 'activity';
  return { id: String(id), category };
}
