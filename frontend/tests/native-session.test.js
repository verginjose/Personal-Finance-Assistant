import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth, SseManager, api, ensureSession, signOut } from '../js/utils/api.js';

const jwt = owner => 'head.' + btoa(JSON.stringify({ userId: owner, exp: Math.floor(Date.now()/1000)+900 })).replace(/=+$/,'') + '.sig';
const response = (body, status=200, contentType='application/json') => ({status, contentType, body: JSON.stringify(body)});

describe('Android session lifecycle', () => {
  let exchange, clear;
  beforeEach(() => {
    Auth.clear();
    exchange = vi.fn();
    clear = vi.fn().mockResolvedValue(undefined);
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { VaravuSession: { exchange, clear } } };
    vi.spyOn(SseManager, 'connect').mockImplementation(() => {});
  });
  afterEach(() => { Auth.clear(); delete window.Capacitor; vi.restoreAllMocks(); });

  it('logs in natively and restores its rotated session after JS process restart', async () => {
    const first = jwt('owner-a');
    const second = jwt('owner-a') + '2';
    exchange.mockResolvedValueOnce(response({ token: first, userId: 'owner-a', email: 'a@example.test' }));
    const data = await api.post('/auth/login', {email: 'a@example.test', password: 'test-password'});
    Auth.save(data);
    expect(exchange).toHaveBeenCalledWith({action:'login',email:'a@example.test',password:'test-password'});
    expect(fetch).not.toHaveBeenCalled();
    Auth.clearInMemory();
    expect(Auth.getToken()).toBeNull();
    expect(Auth.hasSession()).toBe(true);
    exchange.mockResolvedValueOnce(response({token: second,userId:'owner-a'}));
    await Promise.all([ensureSession(), ensureSession()]);
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(exchange).toHaveBeenLastCalledWith({action:'refresh'});
    expect(Auth.getToken()).toBe(second);
    expect(Auth.getRefresh()).toBeNull();
    expect(localStorage.getItem('pfa_token')).toBeNull();
    expect(localStorage.getItem('pfa_refresh')).toBeNull();
  });

  it('recovers verified identity when shell metadata is missing', async () => {
    exchange.mockResolvedValueOnce(response({token:jwt('owner-a'),userId:'owner-a',email:'a@example.test'}));
    await ensureSession({force:true});
    expect(Auth.getUserId()).toBe('owner-a');
    expect(Auth.hasSession()).toBe(true);
  });

  it('retains the offline account on transient refresh failure', async () => {
    Auth.save({token:jwt('owner-a'),userId:'owner-a'});
    Auth.clearInMemory();
    exchange.mockRejectedValueOnce(new Error('offline'));
    await ensureSession();
    expect(Auth.hasSession()).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    exchange.mockResolvedValueOnce(response({token:jwt('owner-a'),userId:'owner-a'}));
    await ensureSession();
    expect(Auth.getToken()).toBeTruthy();
  });

  it('retries automatically after a temporary outage and cancels on sign-out', async () => {
    vi.useFakeTimers();
    try {
      Auth.save({userId:'owner-a'});
      exchange.mockResolvedValueOnce(response({}, 503))
        .mockResolvedValueOnce(response({token:jwt('owner-a'),userId:'owner-a'}));
      await ensureSession();
      await vi.advanceTimersByTimeAsync(5000);
      expect(Auth.getToken()).toBeTruthy();
      Auth.clearInMemory();
      exchange.mockRejectedValueOnce(new Error('offline'));
      await ensureSession();
      await signOut();
      exchange.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(exchange).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('clears revoked or mismatched sessions and never restores them silently', async () => {
    Auth.save({token:jwt('owner-a'),userId:'owner-a'});
    Auth.clearInMemory();
    exchange.mockResolvedValueOnce(response({token:jwt('owner-b'),userId:'owner-b'}));
    await ensureSession();
    expect(Auth.isLoggedIn()).toBe(false);
    expect(clear).toHaveBeenCalledOnce();
    await ensureSession({force:true});
    expect(exchange).toHaveBeenCalledOnce();
  });

  it('clears the native cookie on logout even if the network is unavailable', async () => {
    Auth.save({token:jwt('owner-a'),userId:'owner-a'});
    exchange.mockRejectedValueOnce(new Error('offline'));
    expect(await signOut()).toBe(false);
    expect(clear).toHaveBeenCalledOnce();
    expect(Auth.isLoggedIn()).toBe(false);
    await ensureSession({force:true});
    expect(exchange).toHaveBeenCalledOnce();
  });
});
