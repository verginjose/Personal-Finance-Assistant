import { describe, expect, it } from 'vitest';
import { nativeNotificationPayload, webNotificationPayload } from '../js/utils/native-notifications.js';

describe('native notification payload', () => {
  it('maps receipt success and failures with sanitized message while omitting unrelated fields', () => {
    expect(nativeNotificationPayload({
      notificationId: 42,
      status: 'SUCCESS',
      type: 'batch-ocr-completed',
      message: '  Receipt\nscanned\tfor Dinner  ',
      userId: 'secret',
      amount: 123,
    })).toEqual({ id: '42', category: 'receipt-ready', targetRoute: 'receipt', body: 'Receipt scanned for Dinner' });
    expect(nativeNotificationPayload({ notificationId: '43', status: 'ERROR', event: 'ocr-completed' }))
      .toEqual({ id: '43', category: 'receipt-error', targetRoute: 'receipt' });
    expect(nativeNotificationPayload({ notificationId: 44, status: 'SUCCESS', receiptId: 'private-id' }))
      .toEqual({ id: '44', category: 'receipt-ready', targetRoute: 'receipt' });
    expect(nativeNotificationPayload({ notificationId: 45, status: 'ERROR', receiptId: null }))
      .toEqual({ id: '45', category: 'receipt-error', targetRoute: 'receipt' });
  });

  it('maps supported group, invitation and sync events to distinct categories', () => {
    for (const [event, category] of [
      ['expense-added', 'expense-added'],
      ['expense-updated', 'expense-updated'],
      ['expense-deleted', 'expense-deleted'],
      ['debt-settled', 'settlement'],
      ['friend-invite', 'invitation'],
      ['sync-conflict', 'sync'],
    ]) {
      expect(nativeNotificationPayload({
        notificationId: 1,
        status: 'INFO',
        event,
        message: 'Alice updated "Dinner": amount 500 INR → 650 INR',
      })).toEqual({
        id: '1',
        category,
        targetRoute: event === 'friend-invite' ? 'friends' : 'activity',
        body: 'Alice updated "Dinner": amount 500 INR → 650 INR',
      });
    }
  });

  it('caps long bodies and uses a safe fallback category for unknown events', () => {
    const longMessage = 'a'.repeat(300);
    const payload = nativeNotificationPayload({
      notificationId: 2,
      status: 'INFO',
      event: 'constructor',
      message: longMessage,
      target: 'https://example.com',
    });
    expect(payload.id).toBe('2');
    expect(payload.category).toBe('activity');
    expect([...payload.body].length).toBe(240);
    expect(payload.body.endsWith('…')).toBe(true);
    expect(Object.keys(payload)).toEqual(['id', 'category', 'targetRoute', 'body']);
    expect(payload.targetRoute).toBe('activity');
  });

  it('carries only allowlisted numeric deep-link IDs for a tap target', () => {
    expect(nativeNotificationPayload({
      notificationId: 7, status: 'INFO', event: 'expense-updated', message: 'Alex updated Dinner',
      groupId: 42, expenseId: '456', userId: 'secret', amount: 700,
    })).toEqual({ id: '7', category: 'expense-updated', targetRoute: 'groups', body: 'Alex updated Dinner', groupId: '42', expenseId: '456' });
    expect(nativeNotificationPayload({ notificationId: 8, status: 'INFO', groupId: 'javascript:alert(1)', expenseId: -1 }))
      .toEqual({ id: '8', category: 'activity', targetRoute: 'activity' });
  });

  it('requires a valid durable ID and status', () => {
    for (const notificationId of [undefined, null, '', 'activity', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '12345678901234567890']) {
      expect(nativeNotificationPayload({ notificationId, status: 'INFO' })).toBeNull();
    }
    expect(nativeNotificationPayload({ notificationId: 1, status: 'INVALID' })).toBeNull();
    expect(nativeNotificationPayload(null)).toBeNull();
  });

  it('formats web notification title, body, and unique per-notification tag', () => {
    expect(webNotificationPayload({
      notificationId: 99,
      status: 'INFO',
      event: 'expense-updated',
      message: 'Alice updated "Dinner": amount 500 INR → 650 INR',
    })).toEqual({
      title: 'Varavu — Expense updated',
      body: 'Alice updated "Dinner": amount 500 INR → 650 INR',
      tag: 'varavu-99',
    });
  });
});
