import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Auth, SseManager, api, ensureSession, isNativeMobile, toast } from '../js/utils/api.js';

function mockFetchJson(data, status = 200) {
  global.fetch.mockResolvedValueOnce({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(data),
  });
}

describe('Auth', () => {
  beforeEach(() => {
    Auth.clear();
  });

  it('saves and retrieves session data', () => {
    Auth.save({ token: 'tok', refreshToken: 'ref', userId: 'uid-1', email: 'a@b.com' });
    expect(Auth.getToken()).toBe('tok');
    expect(Auth.getUserId()).toBe('uid-1');
    expect(Auth.getEmail()).toBe('a@b.com');
    expect(Auth.isLoggedIn()).toBe(true);
  });

  it('never exposes the refresh token to script', () => {
    // The refresh credential lives in an HttpOnly cookie; the JS wrapper keeps
    // no copy of it even if a legacy response includes one.
    Auth.save({ token: 'tok', refreshToken: 'ref', userId: 'uid-1', email: 'a@b.com' });
    expect(Auth.getRefresh()).toBeNull();
    expect(localStorage.getItem('pfa_refresh')).toBeNull();
    expect(localStorage.getItem('pfa_token')).toBeNull();
  });

  it('knows a session exists after a reload even with no memory token', () => {
    // The access token is memory-only; the flag is what survives a reload.
    localStorage.setItem('pfa_session', '1');
    expect(Auth.getToken()).toBeNull();
    expect(Auth.hasSession()).toBe(true);
    expect(Auth.isLoggedIn()).toBe(true);
  });

  it('restores a saved web session on reconnect after a proxy outage', async () => {
    Auth.save({ userId: 'uid-1' });
    const connect = vi.spyOn(SseManager, 'connect').mockImplementation(() => {});
    try {
      fetch.mockResolvedValueOnce(new Response('unavailable', { status: 530 }))
        .mockResolvedValueOnce(Response.json({ token: 'restored', userId: 'uid-1' }));
      await ensureSession();
      expect(Auth.hasSession()).toBe(true);
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(Auth.getToken()).toBe('restored'));
    } finally {
      connect.mockRestore();
      Auth.clear();
    }
  });

  it('clears session on logout', () => {
    Auth.save({ token: 'tok', refreshToken: 'ref', userId: 'uid', email: 'x@y.com' });
    Auth.clear();
    expect(Auth.isLoggedIn()).toBe(false);
    expect(Auth.getToken()).toBeNull();
  });
});

describe('notification stream ownership', () => {
  it('starts the new account stream while ignoring the former account ticket', async () => {
    const eventSource = vi.fn(function (url) {
      this.url = url;
      this.addEventListener = vi.fn();
      this.close = vi.fn();
    });
    vi.stubGlobal('EventSource', eventSource);
    try {
      Auth.save({ token: 'first-token', userId: 'first-account' });
      let resolveFirstTicket;
      fetch.mockReturnValueOnce(new Promise(resolve => { resolveFirstTicket = resolve; }));
      SseManager.connect();

      Auth.save({ token: 'second-token', userId: 'second-account' });
      mockFetchJson({ ticket: 'second-ticket' });
      SseManager.connect();
      await vi.waitFor(() => expect(eventSource).toHaveBeenCalledTimes(1));
      expect(SseManager.eventSource.url).toContain('ticket=second-ticket');

      resolveFirstTicket({ ok: true, text: async () => '{"ticket":"first-ticket"}' });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(eventSource).toHaveBeenCalledTimes(1);
    } finally {
      Auth.clear();
      vi.unstubAllGlobals();
    }
  });
});

describe('api client', () => {
  beforeEach(() => {
    Auth.save({ token: 'jwt-token', refreshToken: 'refresh', userId: 'user-42', email: 'test@test.com' });
    global.fetch.mockReset();
  });

  it('recognizes the Android Capacitor WebView independent of its reported local origin', () => {
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
    expect(isNativeMobile()).toBe(true);
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'web' };
    expect(isNativeMobile()).toBe(false);
    delete window.Capacitor;
  });

  it('sends Authorization and X-User-Id headers on GET', async () => {
    mockFetchJson({ totalIncome: 1000 });
    const result = await api.get('/query/summary', { userId: 'user-42' });
    expect(result.totalIncome).toBe(1000);

    const [url, opts] = global.fetch.mock.calls[0];
    expect(url).toContain('/api/query/summary');
    expect(opts.headers.Authorization).toBe('Bearer jwt-token');
    expect(opts.headers['X-User-Id']).toBe('user-42');
  });

  it.each([
    ['/query/analytics/comprehensive', '/api/query/analytics/comprehensive'],
    ['/query/groups/42', '/api/query/groups/42'],
    ['/command/notifications', '/api/command/notifications'],
  ])('routes GET %s to %s', async (path, expected) => {
    mockFetchJson([]);
    await api.get(path);
    expect(new URL(global.fetch.mock.calls[0][0]).pathname).toBe(expected);
  });

  it('posts JSON body with Content-Type', async () => {
    mockFetchJson({ id: 1 }, 201);
    await api.post('/command/create', { name: 'Coffee', amount: 5 });

    const [, opts] = global.fetch.mock.calls[0];
    expect(global.fetch.mock.calls[0][0]).toContain('/api/command/create');
    expect(opts.method).toBe('POST');
    expect(opts.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(opts.body)).toMatchObject({ name: 'Coffee', amount: 5 });
  });

  it('throws with server error message', async () => {
    global.fetch.mockResolvedValueOnce({
      status: 400,
      ok: false,
      text: async () => JSON.stringify({ message: 'Invalid amount' }),
    });
    await expect(api.get('/query/entries')).rejects.toThrow('Invalid amount');
  });

  it('includes validation details in error message', async () => {
    global.fetch.mockResolvedValueOnce({
      status: 400,
      ok: false,
      text: async () => JSON.stringify({
        message: 'Validation failed',
        details: ['createdBy: must not be null'],
      }),
    });
    await expect(api.post('/command/groups', {})).rejects.toThrow('createdBy: must not be null');
  });

  it('retains DELETE 404 as an error without an authoritative replay outcome)', async () => {
    global.fetch.mockResolvedValueOnce({
      status: 404,
      ok: false,
      text: async () => JSON.stringify({ message: 'Transaction entry with ID 99 not found' }),
    });
    await expect(api.delete('/command/delete/99', { userId: 'user-42' })).rejects.toThrow('not found');
  });

  it('keeps the account signed in when a proxy denies session refresh during an outage', async () => {
    global.fetch.mockResolvedValueOnce({ status: 401, ok: false });
    global.fetch.mockResolvedValueOnce({
      status: 403, ok: false, headers: new Headers({ 'Content-Type': 'text/html' }),
    });
    await expect(api.get('/query/summary')).rejects.toMatchObject({ transient: true });
    expect(Auth.isLoggedIn()).toBe(true);
  });

  it('clears auth and dispatches event on 401', async () => {
    const handler = vi.fn();
    window.addEventListener('auth-expired', handler);

    global.fetch.mockResolvedValueOnce({ status: 401, ok: false, text: async () => '{}' });
    // The client retries via /auth/refresh when a refresh token is stored;
    // a failed refresh is what clears the session.
    global.fetch.mockResolvedValueOnce({
      status: 401, ok: false, headers: new Headers({ 'Content-Type': 'application/json' }), text: async () => '{}',
    });
    await expect(api.get('/query/summary')).rejects.toThrow('Session expired');
    expect(Auth.isLoggedIn()).toBe(false);
    expect(handler).toHaveBeenCalled();
  });
});

describe('toast', () => {
  it('appends toast element to container', () => {
    toast('Hello', 'success');
    const el = document.querySelector('.toast-success');
    expect(el).toBeTruthy();
    expect(el.textContent).toBe('Hello');
  });
});
