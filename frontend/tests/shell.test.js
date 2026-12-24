import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { Auth } from '../js/utils/api.js';
import '../js/app.js';

function jsonResponse(data) {
  return { status: 200, ok: true, text: async () => JSON.stringify(data) };
}

beforeAll(() => {
  // jsdom has no EventSource; the shell only needs the constructor to exist.
  global.EventSource = class {
    constructor() { this.addEventListener = vi.fn(); this.close = vi.fn(); }
  };
});

function mockApis() {
  global.fetch.mockImplementation((url) => {
    const u = String(url);
    if (u.includes('/command/notifications')) return Promise.resolve(jsonResponse({ items: [], unread: 3 }));
    if (u.includes('/query/analytics/ai-insights')) return Promise.resolve(jsonResponse({ insights: [] }));
    if (u.includes('/query/entries')) return Promise.resolve(jsonResponse({ content: [], totalPages: 1 }));
    return Promise.resolve(jsonResponse(u.includes('/auth/me') ? { defaultCurrency: 'INR' } : []));
  });
}

describe('app shell navigation', () => {
  beforeEach(() => {
    history.replaceState({}, '', '/dashboard');
    Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
    document.body.innerHTML = '<div id="app"></div>';
    mockApis();
    window.dispatchEvent(new Event('auth-change')); // resets to dashboard + renders
  });

  it('uses the inbox unread count without another request', async () => {
    await vi.waitFor(() => expect(document.querySelector('[data-notif-badge]').textContent).toBe('3'));
    expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/notifications/unread-count'))).toBe(false);
  });

  it('marks one notification as read without opening its group or closing the inbox', async () => {
    const fallback = global.fetch.getMockImplementation();
    global.fetch.mockImplementation((url, opts) => {
      const address = String(url);
      if (address.endsWith('/notifications/11/read')) return Promise.resolve(jsonResponse({}));
      if (address.includes('/command/notifications?')) return Promise.resolve(jsonResponse({
        items: [
          { id: 11, groupId: 9, message: 'New expense in a group' },
          { id: 12, message: 'Receipt is ready' },
        ],
        unread: 2,
      }));
      return fallback(url, opts);
    });
    window.dispatchEvent(new Event('auth-change'));
    await vi.waitFor(() => expect(document.querySelector('[data-notif-badge]').textContent).toBe('2'));
    document.getElementById('sidebar-bell').click();
    document.querySelector('[data-notif-read="11"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-notif-badge]').textContent).toBe('1'));
    expect(document.querySelectorAll('.notif-item.is-unread')).toHaveLength(1);
    expect(document.querySelector('.notif-item.is-unread').textContent).toContain('Receipt is ready');
    expect(location.pathname).toBe('/dashboard');
  });

  it('exposes every destination on desktop and mobile', () => {
    expect(document.querySelectorAll('#sidebar-nav a')).toHaveLength(8);

    // The bottom bar contains destinations only.
    const barViews = [...document.querySelectorAll('#bottom-nav [data-view]')].map(a => a.dataset.view);
    expect(barViews).toEqual(['dashboard', 'split', 'transactions']);

    // Everything else is grouped under More — including Bill Scanner.
    const moreViews = [...document.querySelectorAll('#more-menu-sheet [data-view]')].map(a => a.dataset.view);
    expect(moreViews).toEqual(['bill-scanner', 'analytics', 'subscriptions', 'goals', 'profile']);
  });

  it('highlights More while a grouped view is open', () => {
    window.navigateTo('goals');
    expect(document.getElementById('mobile-more-btn').classList.contains('active')).toBe(true);
    expect(document.getElementById('mobile-more-btn').hasAttribute('aria-current')).toBe(false);
    expect(document.querySelector('#more-menu-sheet [data-view="goals"]').getAttribute('aria-current')).toBe('page');

    window.navigateTo('dashboard');
    expect(document.getElementById('mobile-more-btn').classList.contains('active')).toBe(false);
    expect(document.getElementById('mobile-more-btn').hasAttribute('aria-current')).toBe(false);
  });

  it('opens the transaction form from the dashboard action', async () => {
    document.getElementById('d-add-transaction').click();

    await vi.waitFor(() => {
      expect(document.querySelector('.modal-overlay')).toBeTruthy();
    });
  });

  it('opens the transaction form from the N shortcut', async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));

    await vi.waitFor(() => {
      expect(document.querySelector('.modal-overlay')).toBeTruthy();
    });
  });

  it('opens Groups directly from the bottom bar and keeps add actions on their pages', () => {
    document.querySelector('#bottom-nav [data-view="split"]').click();
    expect(location.pathname).toBe('/split');
    expect(document.querySelector('#view-root h1').textContent).toBe('Shared bills');
    expect(document.querySelectorAll('#bottom-nav button')).toHaveLength(1);
    expect(document.getElementById('mobile-fab')).toBeNull();
  });

  it('closes the account menu on Escape and returns focus to the button', () => {
    const trigger = document.getElementById('sidebar-user');
    const menu = document.getElementById('user-menu');
    expect(trigger.hasAttribute('aria-label')).toBe(false);
    trigger.click();
    expect(menu.hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('resets the URL to / when signed out', async () => {
    history.replaceState({}, '', '/transactions?type=EXPENSE');
    Auth.clear();
    window.dispatchEvent(new Event('auth-change'));
    await vi.waitFor(() => {
      expect(location.pathname).toBe('/');
      expect(location.search).toBe('');
    });
  });
});
