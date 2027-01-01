import { expect, it, vi } from 'vitest';
import { renderProfile } from '../../js/views/profile.js';
import { api } from '../../js/utils/api.js';

it('keeps the verified destination until the new inbox is confirmed', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const old = 'old@example.com';
  const email = 'new@example.com';
  vi.spyOn(api, 'get').mockImplementation(async path => path === '/auth/recovery/status'
    ? { enabled: true, verified: true, recoveryEmail: old } : {});
  const post = vi.spyOn(api, 'post').mockResolvedValue({});
  try {
    await renderProfile(container);
    const button = container.querySelector('#p-recovery-enroll');
    await vi.waitFor(() => expect(button.textContent).toBe('Change recovery email'));
    button.click();
    document.querySelector('#enroll-email').value = email;
    document.querySelector('#enroll-password').value = 'test-password';
    document.querySelector('#enroll-send').click();
    const verify = document.querySelector('#enroll-verify');
    await vi.waitFor(() => expect(verify.disabled).toBe(false));
    expect(post).toHaveBeenCalledWith('/auth/recovery/enroll', { email, currentPassword: 'test-password' });
    const status = container.querySelector('#p-recovery-status');
    expect(status.textContent).toContain(old);
    document.querySelector('#enroll-code').value = '123456';
    verify.click();
    await vi.waitFor(() => expect(status.textContent).toContain(email));
    expect(post).toHaveBeenCalledWith('/auth/recovery/verify', { email, otp: '123456' });
  } finally {
    vi.restoreAllMocks();
    container.remove();
  }
});

it('only offers sign-in email verification during an older auth rollout', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  vi.spyOn(api, 'get').mockImplementation(async path => path === '/auth/recovery/status'
    ? { enabled: true, verified: false } : {});
  try {
    await renderProfile(container);
    const button = container.querySelector('#p-recovery-enroll');
    await vi.waitFor(() => expect(button.hidden).toBe(false));
    button.click();
    expect(document.querySelector('#enroll-email').readOnly).toBe(true);
    document.querySelector('[data-modal-cancel]').click();
  } finally {
    vi.restoreAllMocks();
    container.remove();
  }
});
