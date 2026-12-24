import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { Auth, invalidateReadCache } from '../js/utils/api.js';
import { NOTIF, initNotificationCenter, refreshNotifications, updateNotifBadges } from '../js/utils/notifications-center.js';

const json = data => ({ status: 200, ok: true, text: async () => JSON.stringify(data) });
const writes = () => global.fetch.mock.calls.filter(([url, opts]) =>
  /\/notifications/.test(String(url)) && opts?.method && opts.method !== 'GET');

beforeAll(() => initNotificationCenter({ navigate: vi.fn() }));

describe('notification center delivery', () => {
  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'user-a', email: 'a@example.test' });
    window.dispatchEvent(new Event('auth-change'));
    NOTIF.items = [];
    NOTIF.unread = 0;
    document.body.innerHTML = '<span data-notif-badge></span>';
    global.fetch.mockImplementation(async () => json({ items: [], unread: 0 }));
  });

  it('never marks a foreground event as read and shows it once', () => {
    const detail = { notificationId: 77, status: 'INFO', event: 'expense-updated', message: 'Alex updated Dinner', groupId: 42 };
    window.dispatchEvent(new CustomEvent('app-notification', { detail }));
    window.dispatchEvent(new CustomEvent('app-notification', { detail }));
    expect(NOTIF.items.filter(item => item.id === 77)).toHaveLength(1);
    expect(NOTIF.items[0].readAt).toBeNull();
    expect(NOTIF.unread).toBe(1);
    expect(writes()).toHaveLength(0);
    updateNotifBadges();
    expect(document.querySelector('[data-notif-badge]').textContent).toBe('1');
  });

  it('dismissing the toast leaves the item unread', () => {
    window.dispatchEvent(new CustomEvent('app-notification', {
      detail: { notificationId: 78, status: 'INFO', event: 'expense-added', message: 'Alex added Dinner' },
    }));
    document.querySelector('.toast-dismiss')?.click();
    expect(NOTIF.items.find(item => item.id === 78).readAt).toBeNull();
    expect(writes()).toHaveLength(0);
  });

  it('drops an older inbox response that resolves after a newer one', async () => {
    let releaseOld;
    let call = 0;
    global.fetch.mockImplementation(url => {
      if (!String(url).includes('/command/notifications')) return Promise.resolve(json({}));
      call++;
      if (call === 1) return new Promise(resolve => { releaseOld = () => resolve(json({ items: [], unread: 0 })); });
      return Promise.resolve(json({ items: [{ id: 90, message: 'New item', createdAt: new Date().toISOString() }], unread: 1 }));
    });
    const older = refreshNotifications({ page: 0 });
    // A mutation in between drops the shared in-flight read, so the next
    // refresh is a genuinely newer request racing the older one.
    invalidateReadCache(['/command/notifications']);
    await refreshNotifications({ page: 0 });
    releaseOld();
    await older;
    expect(NOTIF.items.map(item => item.id)).toContain(90);
    expect(NOTIF.unread).toBe(1);
  });
});
