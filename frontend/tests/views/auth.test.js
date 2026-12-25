import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderAuth } from '../../js/views/auth.js';
import { Auth } from '../../js/utils/api.js';

function mockFetchJson(data, status = 200) {
  global.fetch.mockResolvedValueOnce({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(data),
  });
}

describe('renderAuth', () => {
  let container;

  beforeEach(() => {
    Auth.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    global.fetch.mockReset();
  });

  it('renders sign-in form by default', () => {
    renderAuth(container);
    expect(container.querySelector('#auth-form')).toBeTruthy();
    expect(container.querySelector('#tab-login').classList.contains('active')).toBe(true);
    expect(container.querySelector('#auth-submit').textContent).toContain('Sign in');
  });

  it('switches to register tab', () => {
    renderAuth(container);
    container.querySelector('#tab-register').click();
    expect(container.querySelector('#tab-register').classList.contains('active')).toBe(true);
    expect(container.querySelector('#auth-submit').textContent).toContain('Create account');
  });

  it('submits login and saves session', async () => {
    const authChange = vi.fn();
    window.addEventListener('auth-change', authChange);

    mockFetchJson({ token: 't', refreshToken: 'r', userId: 'u1' });
    renderAuth(container);

    container.querySelector('#auth-email').value = 'user@example.com';
    container.querySelector('#auth-pass').value = 'password1';
    container.querySelector('#auth-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(Auth.isLoggedIn()).toBe(true));
    expect(Auth.getEmail()).toBe('user@example.com');
    expect(authChange).toHaveBeenCalled();
  });

  it('shows inline sentence-case validation errors without submitting', () => {
    renderAuth(container);
    const form = container.querySelector('#auth-form');
    const errorEl = container.querySelector('#auth-error');

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(errorEl.hidden).toBe(false);
    expect(errorEl.textContent).toBe('Email is required');
    expect(global.fetch).not.toHaveBeenCalled();

    container.querySelector('#auth-email').value = 'not-an-email';
    container.querySelector('#auth-email').dispatchEvent(new Event('input', { bubbles: true }));
    expect(errorEl.hidden).toBe(true);

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(errorEl.textContent).toBe('Enter a valid email address');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('displays server errors inline with a leading capital', async () => {
    mockFetchJson({ error: 'email already registered' }, 400);
    renderAuth(container);
    container.querySelector('#tab-register').click();
    container.querySelector('#auth-email').value = 'user@example.com';
    container.querySelector('#auth-username').value = 'user_one';
    container.querySelector('#auth-pass').value = 'password123';
    container.querySelector('#auth-register-otp').value = '123456';
    container.querySelector('#auth-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(container.querySelector('#auth-error').hidden).toBe(false));
    expect(container.querySelector('#auth-error').textContent).toBe('Email already registered');
  });
  it('requires and submits an email OTP to register before signing in', async () => {
    renderAuth(container);
    container.querySelector('#tab-register').click();
    container.querySelector('#auth-email').value = 'new@example.com';
    container.querySelector('#auth-username').value = 'new_user';
    container.querySelector('#auth-pass').value = 'password123';
    const submit = () => container.querySelector('#auth-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    submit();
    expect(container.querySelector('#auth-error').textContent).toContain('six-digit');
    expect(global.fetch).not.toHaveBeenCalled();
    mockFetchJson({ message: 'If this email is available, a verification code will be sent' });
    container.querySelector('#auth-register-send').click();
    await vi.waitFor(() => expect(container.querySelector('#auth-register-status').textContent).toContain('five minutes'));
    expect(global.fetch.mock.calls[0][0]).toContain('/auth/register/otp');
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({email:'new@example.com'});
    container.querySelector('#auth-register-otp').value = '123456';
    mockFetchJson({ userId: 'new-id' }, 201);
    mockFetchJson({ token: 'token', userId: 'new-id' });
    submit();
    await vi.waitFor(() => expect(Auth.isLoggedIn()).toBe(true));
    const registration = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(registration.otp).toBe('123456');
    expect(registration.email).toBe('new@example.com');
    expect(global.fetch.mock.calls[2][0]).toContain('/auth/login');
    expect(JSON.parse(global.fetch.mock.calls[2][1].body)).not.toHaveProperty('otp');
  });
  it('requests and verifies OTP, then resets without saving credentials or unlocking a vault', async () => {
    renderAuth(container);
    container.querySelector('#auth-email').value = 'user@example.com';
    container.querySelector('#auth-forgot').click();
    expect(container.querySelector('#recovery-email').value).toBe('user@example.com');
    const submit = () => container.querySelector('#recovery-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    mockFetchJson({ message: 'If eligible, a code will be sent' });
    submit();
    await vi.waitFor(() => expect(container.querySelector('#recovery-otp')).toBeTruthy());
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ email: 'user@example.com' });
    mockFetchJson({ message: 'Invalid or expired code' }, 400);
    container.querySelector('#recovery-otp').value = '111111';
    submit();
    await vi.waitFor(() => expect(container.querySelector('#recovery-error').textContent).toBe('Invalid or expired code'));
    mockFetchJson({ resetToken: 'test-reset-token' });
    container.querySelector('#recovery-otp').value = '123456';
    submit();
    await vi.waitFor(() => expect(container.querySelector('#recovery-password')).toBeTruthy());
    container.querySelector('#recovery-password').value = 'new-password';
    container.querySelector('#recovery-confirm').value = 'different-password';
    submit();
    expect(container.querySelector('#recovery-error').textContent).toBe('The new passwords do not match');
    expect(global.fetch).toHaveBeenCalledTimes(3);
    mockFetchJson({ message: 'Password reset' });
    container.querySelector('#recovery-confirm').value = 'new-password';
    submit();
    await vi.waitFor(() => expect(container.querySelector('#auth-form')).toBeTruthy());
    expect(global.fetch.mock.calls.at(-1)[0]).toContain('/auth/password/reset');
    expect(JSON.parse(global.fetch.mock.calls.at(-1)[1].body)).toEqual({email:'user@example.com',resetToken:'test-reset-token',newPassword:'new-password'});
    expect(Auth.isLoggedIn()).toBe(false);
    expect(Object.values(localStorage).join(' ')).not.toContain('test-reset-token');
    expect(Object.values(sessionStorage).join(' ')).not.toContain('test-reset-token');
  });

});
