// Import the shared modules without a version query: a distinct specifier
// would load a second module instance with its own in-memory access token.
import { api, Auth, toast, signInWithVault, resetRecoveredVault, webOfflineAvailable } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import { currencyOptionHtml } from '../utils/ui.js';

/** Best-effort default from the browser locale; the user can always change it. */
function localCurrencyGuess() {
  const locale = (navigator.language || 'en-IN').toUpperCase();
  if (locale.endsWith('-US')) return 'USD';
  if (locale.endsWith('-GB')) return 'GBP';
  if (locale.endsWith('-AE')) return 'AED';
  if (locale.endsWith('-AU')) return 'AUD';
  if (locale.endsWith('-CA')) return 'CAD';
  if (locale.endsWith('-SG')) return 'SGD';
  if (locale.endsWith('-JP')) return 'JPY';
  if (/-(DE|FR|ES|IT|NL|IE|PT|AT|BE|FI|GR|SK|SI|LT|LV|EE|LU|CY|MT)$/.test(locale)) return 'EUR';
  return 'INR';
}

export function renderAuth(container, { savedAccount = false } = {}) {
  let mode = 'login';

  function draw() {
    container.innerHTML = `
    <div class="auth-page auth-page--${mode}">
      <div class="auth-brand">
        <h1>
          <span class="auth-brand-lockup">
            <img class="auth-brand-mark brand-dark" src="/assets/varavu-mark.png" width="44" height="44" alt="" aria-hidden="true">
            <img class="auth-brand-mark brand-light" src="/assets/varavu-mark-light.png" width="44" height="44" alt="" aria-hidden="true">
            <span class="auth-brand-wordmark"><img class="auth-wordmark brand-dark" src="/assets/varavu-wordmark-dark.svg" alt="Varavu"><img class="auth-wordmark brand-light" src="/assets/varavu-wordmark-light.svg" alt="Varavu"><span class="auth-brand-tagline">Personal finance</span></span>
          </span>
        </h1>
        <p>Every account, receipt and shared bill in one calm ledger.</p>
        <div class="auth-features">
          <div class="auth-feature">
            <div class="auth-feature-icon">${icon('analytics')}</div>
            <div><strong>Clear numbers</strong><br>Spending, income and what is left, without the noise.</div>
          </div>
          <div class="auth-feature">
            <div class="auth-feature-icon">${icon('bill-scanner')}</div>
            <div><strong>Scan receipts</strong><br>Photograph a bill and check the extracted details.</div>
          </div>
          <div class="auth-feature">
            <div class="auth-feature-icon">${icon('goals')}</div>
            <div><strong>Money plans</strong><br>Save toward something specific, with an honest pace.</div>
          </div>
        </div>
      </div>
      <div class="auth-panel">
        <div class="auth-card card fade-up">
          <div class="auth-tabs" role="tablist">
            <button type="button" id="tab-login" role="tab" aria-selected="${mode === 'login'}" class="${mode === 'login' ? 'active' : ''}">Sign in</button>
            <button type="button" id="tab-register" role="tab" aria-selected="${mode === 'register'}" class="${mode === 'register' ? 'active' : ''}">Create account</button>
          </div>
          <form id="auth-form" novalidate>
            <div class="form-group">
              <label for="auth-email">Email</label>
              <input class="form-input" id="auth-email" type="email" placeholder="you@example.com" required autocomplete="email">
            </div>
            ${mode === 'register' ? `
            <div class="form-group">
              <label for="auth-register-otp">Email verification code</label>
              <div class="profile-inline-form">
                <input class="form-input" id="auth-register-otp" placeholder="6-digit code" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required>
                <button type="button" class="btn btn-secondary" id="auth-register-send">Send code</button>
              </div>
              <p class="form-help" id="auth-register-status" role="status"></p>
            </div>
            <div class="form-group">
              <label for="auth-username">Username</label>
              <input class="form-input" id="auth-username" type="text" placeholder="3–30 letters, numbers, _" required minlength="3" maxlength="30" pattern="[a-zA-Z0-9_]+" autocomplete="username">
              <p class="form-help">Letters, numbers and underscores only.</p>
            </div>
            <div class="form-group">
              <label for="auth-currency">Default currency</label>
              <select class="form-select" id="auth-currency" required>
                ${currencyOptionHtml(localCurrencyGuess())}
              </select>
              <p class="form-help">Receipts and reports are converted to this currency.</p>
            </div>` : ''}
            <div class="form-group">
              <label for="auth-pass">Password</label>
              <input class="form-input" id="auth-pass" type="password" placeholder="Min 8 characters" required minlength="8" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}">
            </div>
            <p class="form-error" id="auth-error" role="alert" hidden></p>
            <button type="submit" class="btn btn-primary btn-block" style="margin-top:8px" id="auth-submit">
              ${mode === 'login' ? 'Sign in' : 'Create account'}
            </button>
          </form>
          ${mode === 'login' ? '<button type="button" class="btn btn-ghost btn-block" id="auth-forgot">Forgot password?</button>' : ''}
          <p class="auth-footer">
            ${mode === 'login' ? 'No account yet? Choose Create account above.' : 'Already registered? Choose Sign in above.'}
          </p>
        </div>
      </div>
    </div>`;

    const form = container.querySelector('#auth-form');
    const errorEl = container.querySelector('#auth-error');
    if (savedAccount && Auth.hasSession() && mode === 'login') {
      container.querySelector('#auth-email').value = Auth.getEmail() || '';
      const button = document.createElement('button');
      button.type = 'submit';
      button.id = 'offline-sign-in';
      button.className = 'btn btn-ghost btn-block';
      button.textContent = 'Sign in offline';
      form.append(button);
    }
    const clearError = () => { errorEl.textContent = ''; errorEl.hidden = true; };
    container.querySelector('#tab-login').onclick = () => { mode = 'login'; draw(); };
    container.querySelector('#tab-register').onclick = () => { mode = 'register'; draw(); };
    form.addEventListener('input', clearError);
    form.addEventListener('change', clearError);
    form.onsubmit = handleSubmit;
    const send = container.querySelector('#auth-register-send');
    if (send) {
      const emailInput = form.querySelector('#auth-email');
      const otpInput = form.querySelector('#auth-register-otp');
      const status = form.querySelector('#auth-register-status');
      emailInput.addEventListener('input', () => {
        otpInput.value = '';
        status.textContent = '';
      });
      send.onclick = async () => {
        const email = emailInput.value.trim();
        clearError();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          showAuthError('Enter a valid email address');
          return;
        }
        send.disabled = true;
        try {
          await api.post('/auth/register/otp', { email });
          if (form.isConnected && emailInput.value.trim() === email) {
            status.textContent = 'Check your inbox if eligible. Code expires in five minutes.';
            otpInput.focus();
          }
        } catch (err) { if (form.isConnected) showAuthError(err.message); }
        finally { send.disabled = false; }
      };
    }
    const forgot = container.querySelector('#auth-forgot');
    if (forgot) forgot.onclick = () => startRecovery(container.querySelector('#auth-email').value.trim());
  }

  // The reset token is deliberately kept only in this short-lived closure.
  // Only a completed reset identifies the account whose vault can be removed.
  function startRecovery(initialEmail) {
    const card = container.querySelector('.auth-card');
    let email = initialEmail;
    let resetToken = '';
    let stage = 'email';
    const render = () => {
      card.innerHTML = `
        <h2>Reset password</h2>
        <p class="form-help">${stage === 'email' ? 'Enter your sign-in email. We’ll send a code to your verified recovery address.'
          : stage === 'otp' ? 'If your account has a verified recovery email, check your inbox for a six-digit code. It expires in five minutes.'
          : 'Choose a new password. All existing sessions will be signed out.'}</p>
        <form id="recovery-form" novalidate>
          ${stage === 'email' ? `<div class="form-group"><label for="recovery-email">Registered email</label>
            <input class="form-input" id="recovery-email" type="email" autocomplete="email" required></div>`
          : stage === 'otp' ? `<div class="form-group"><label for="recovery-otp">Email code</label>
            <input class="form-input" id="recovery-otp" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></div>`
          : `<div class="form-group"><label for="recovery-password">New password</label>
            <input class="form-input" id="recovery-password" type="password" autocomplete="new-password" required minlength="8"></div>
            <div class="form-group"><label for="recovery-confirm">Confirm new password</label>
            <input class="form-input" id="recovery-confirm" type="password" autocomplete="new-password" required minlength="8"></div>`}
          <p id="recovery-error" class="form-error" role="alert" hidden></p>
          <button id="recovery-submit" class="btn btn-primary btn-block" type="submit">${stage === 'email' ? 'Send code' : stage === 'otp' ? 'Verify code' : 'Reset password'}</button>
        </form>
        ${stage === 'otp' ? '<button class="btn btn-ghost btn-block" id="recovery-resend" type="button">Request another code</button>' : ''}
        <button class="btn btn-ghost btn-block" id="recovery-back" type="button">Back to sign in</button>`;
      const form = card.querySelector('#recovery-form');
      if (stage === 'email') card.querySelector('#recovery-email').value = email;
      const back = card.querySelector('#recovery-back');
      back.onclick = () => { resetToken = ''; mode = 'login'; draw(); };
      const resend = card.querySelector('#recovery-resend');
      if (resend) resend.onclick = () => { stage = 'email'; render(); };
      form.onsubmit = async event => {
        event.preventDefault();
        const btn = form.querySelector('#recovery-submit');
        if (btn.disabled) return;
        const error = form.querySelector('#recovery-error');
        error.hidden = true;
        btn.disabled = true;
        if (resend) resend.disabled = true;
        try {
          if (stage === 'email') {
            email = form.querySelector('#recovery-email').value.trim();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address');
            await api.post('/auth/password/forgot', { email });
            stage = 'otp';
          } else if (stage === 'otp') {
            const otp = form.querySelector('#recovery-otp').value.trim();
            if (!/^\d{6}$/.test(otp)) throw new Error('Enter the six-digit code');
            const result = await api.post('/auth/password/verify-otp', { email, otp });
            if (!result?.resetToken) throw new Error('Could not verify the code');
            resetToken = result.resetToken;
            stage = 'password';
          } else {
            const newPassword = form.querySelector('#recovery-password').value;
            if (Array.from(newPassword).length < 8 || new TextEncoder().encode(newPassword).length > 72)
              throw new Error('Use at least 8 characters and at most 72 bytes');
            if (newPassword !== form.querySelector('#recovery-confirm').value) throw new Error('The new passwords do not match');
            if (webOfflineAvailable() && !window.confirm('Reset password and offline vault? Unsynced edits for this account on this browser will be lost. Server data will be downloaded after sign-in.')) {
              btn.disabled = false;
              return;
            }
            const result = await api.post('/auth/password/reset', { email, resetToken, newPassword });
            try { await resetRecoveredVault(result?.userId); }
            catch { toast('Password reset succeeded. Could not clear local storage. Reset the vault after signing in.', 'error'); }
            resetToken = '';
            if (!form.isConnected) return;
            mode = 'login';
            draw();
            container.querySelector('#auth-email').value = email;
            toast('Password reset. Sign in with your new password.', 'success');
            return;
          }
          if (form.isConnected) render();
          else resetToken = '';
        } catch (err) {
          if (!form.isConnected) { resetToken = ''; return; }
          error.textContent = err.message || 'Something went wrong';
          error.hidden = false;
          btn.disabled = false;
          if (resend) resend.disabled = false;
        }
      };
      form.querySelector('input')?.focus();
    };
    render();
  }

  function showAuthError(message) {
    const errorEl = container.querySelector('#auth-error');
    const text = String(message || 'Something went wrong').trim();
    const formatted = text.charAt(0).toUpperCase() + text.slice(1);
    if (errorEl) {
      errorEl.textContent = formatted;
      errorEl.hidden = false;
    } else {
      toast(formatted, 'error');
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const btn = document.getElementById('auth-submit');
    const email = document.getElementById('auth-email').value.trim();
    if (btn.disabled) return;
    const password = document.getElementById('auth-pass').value;
    const errorEl = container.querySelector('#auth-error');
    if (errorEl) { errorEl.textContent = ''; errorEl.hidden = true; }

    if (!email) { showAuthError('Email is required'); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showAuthError('Enter a valid email address'); return; }
    if (mode === 'register') {
      const username = document.getElementById('auth-username').value.trim();
      if (!username) { showAuthError('Username is required'); return; }
      if (!/^[a-zA-Z0-9_]{3,30}$/.test(username)) {
        showAuthError('Username must be 3–30 letters, numbers, or underscores');
        return;
      }
    }
    if (password.length < 8) { showAuthError('Password must be at least 8 characters'); return; }
    const registrationOtp = mode === 'register' ? container.querySelector('#auth-register-otp').value.trim() : '';
    if (mode === 'register' && !/^\d{6}$/.test(registrationOtp)) {
      showAuthError('Enter the six-digit email verification code'); return;
    }

    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';

    try {
      if (mode === 'register') {
        const username = document.getElementById('auth-username').value.trim();
        const defaultCurrency = document.getElementById('auth-currency')?.value || 'INR';
        await api.post('/auth/register', { email, username, password, role: 'USER', defaultCurrency, otp: registrationOtp });
        toast('Account created! Signing in…', 'success');
      }
      const offline = savedAccount && Auth.hasSession() && mode === 'login' &&
        (e.submitter?.id === 'offline-sign-in' || navigator.onLine === false);
      await signInWithVault(email, password, { offline, deferOfflineSetup: !offline });
      toast('Welcome back!', 'success');
      window.dispatchEvent(new Event('auth-change'));
    } catch (err) {
      showAuthError(err.message);
      btn.disabled = false;
      btn.textContent = mode === 'login' ? 'Sign in' : 'Create account';
    }
  }

  draw();
}
