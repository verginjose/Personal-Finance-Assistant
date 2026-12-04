import { describe, expect, it } from 'vitest';
import { nativeNotificationPayload } from '../js/utils/native-notifications.js';

describe('native notification payload', () => {
  it('maps receipt success and failures without exposing sensitive fields', () => {
    expect(nativeNotificationPayload({ notificationId: 42, status: 'SUCCESS', type: 'batch-ocr-completed', message: 'Private receipt', userId: 'secret', amount: 123 }))
      .toEqual({ id: '42', category: 'receipt-ready' });
    expect(nativeNotificationPayload({ notificationId: '43', status: 'ERROR', event: 'ocr-completed' }))
      .toEqual({ id: '43', category: 'receipt-error' });
    expect(nativeNotificationPayload({ notificationId: 44, status: 'SUCCESS', receiptId: 'private-id' }))
      .toEqual({ id: '44', category: 'receipt-ready' });
    expect(nativeNotificationPayload({ notificationId: 45, status: 'ERROR', receiptId: null }))
      .toEqual({ id: '45', category: 'receipt-error' });
  });
  it('maps supported group, invitation and sync events', () => {
    for (const [event, category] of [['expense-added', 'expense'], ['debt-settled', 'settlement'], ['friend-invite', 'invitation'], ['sync-conflict', 'sync']]) {
      expect(nativeNotificationPayload({ notificationId: 1, status: 'INFO', event })).toEqual({ id: '1', category });
    }
  });
  it('uses a safe fallback for unknown event data', () => {
    expect(nativeNotificationPayload({ notificationId: 2, status: 'INFO', event: 'constructor', message: 'private', target: 'https://example.com' }))
      .toEqual({ id: '2', category: 'activity' });
  });
  it('requires a valid durable ID and status', () => {
    for (const notificationId of [undefined, null, '', 'activity', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '12345678901234567890']) {
      expect(nativeNotificationPayload({ notificationId, status: 'INFO' })).toBeNull();
    }
    expect(nativeNotificationPayload({ notificationId: 1, status: 'INVALID' })).toBeNull();
    expect(nativeNotificationPayload(null)).toBeNull();
  });
});
