import { changeVaultPassword, signOut, api, Auth, toast, localViewAvailable, beginViewRefresh } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import {
  esc, escAttr, safeImageUrl, pageHeader, openModal, currencyOptionHtml, formatMoney, createSearchableSelect,
  getThemePreference, setThemePreference, avatar, pictureLightbox,
} from '../utils/ui.js';

export async function renderProfile(container) {
  const email = Auth.getEmail() || '';
  const owner = Auth.getUserId();
  let mounted = true;
  let editRevision = 0;
  window.addEventListener('view-unmount', () => { mounted = false; }, { once: true });
  const current = () => mounted && container.isConnected && Auth.getUserId() === owner;

  let profilePicture = '';
  let currentUsername = Auth.getName() || '';
  let cachedProfile = false;
  let defaultCurrency = Auth.getDefaultCurrency();
  try {
    let me;
    if (navigator.onLine !== false && localViewAvailable()) {
      try { me = await api.get('/auth/me', {}, { cacheOnly: true }); cachedProfile = !!me; }
      catch { /* cold cache */ }
    }
    me ||= await api.get('/auth/me');
    if (!current()) return;
    profilePicture = me.profilePicture || '';
    currentUsername = cachedProfile ? Auth.getName() || me.username || me.name || '' : me.username || me.name || '';
    // A local preference save may be newer than the encrypted profile read.
    if (!cachedProfile) {
      defaultCurrency = me.defaultCurrency || defaultCurrency;
      Auth.setDefaultCurrency(defaultCurrency);
    }
  } catch { /* render what we have */ }

  if (!current()) return;
  let displayName = currentUsername || email.split('@')[0] || 'User';

  container.innerHTML = `
    ${pageHeader('Profile', '')}
    <div class="profile-layout">
      <section class="profile-section" aria-labelledby="p-account-heading">
        <div class="profile-section-head">
          <h2 id="p-account-heading">Account</h2>
          <p>How you appear in groups and shared expenses.</p>
        </div>
        <div class="profile-identity">
          <button type="button" class="profile-avatar-lg" id="p-avatar"
            ${safeImageUrl(profilePicture) ? `style="background-image:url('${escAttr(safeImageUrl(profilePicture))}')"` : ''}
            aria-label="View profile picture" title="View profile picture">
            ${safeImageUrl(profilePicture) ? '' : avatar(displayName, 64)}
          </button>
          <div>
            <div class="profile-name">${esc(displayName)}</div>
            <div class="profile-email">${icon('mail', 'xs')} ${esc(email || '—')}</div>
          </div>
          <input type="file" id="p-avatar-upload" accept="image/*" hidden>
        </div>
        <form id="p-name-form">
          <div class="profile-field">
            <label for="p-username">Display name</label>
            <div class="profile-inline-form">
              <input class="form-input" id="p-username" type="text" value="${esc(currentUsername)}" placeholder="e.g. Nandini Chandra" required minlength="3" maxlength="50">
              <button type="submit" class="btn btn-primary" id="p-name-save" disabled>Save changes</button>
            </div>
            <p class="profile-help">Use the name people will recognise in split expenses.</p>
          </div>
        </form>
      </section>

      <section class="profile-section" aria-labelledby="p-prefs-heading">
        <div class="profile-section-head">
          <h2 id="p-prefs-heading">Preferences</h2>
          <p>Default currency, theme and number format.</p>
        </div>
        <div class="profile-field">
          <label for="p-currency">Default currency</label>
          <select class="form-select" id="p-currency">${currencyOptionHtml(defaultCurrency)}</select>
          <p class="profile-help">Receipts and reports are converted to this currency.</p>
        </div>
        <div class="profile-field">
          <span class="profile-field-label">Theme</span>
          <div class="segmented" id="p-theme" role="group" aria-label="Theme">
            <button type="button" class="segmented-item" data-theme-pref="system">System</button>
            <button type="button" class="segmented-item" data-theme-pref="dark">Dark</button>
            <button type="button" class="segmented-item" data-theme-pref="light">Light</button>
          </div>
        </div>
        <div class="profile-field">
          <span class="profile-field-label">Number format</span>
          <div class="profile-format-preview">${formatMoney(123456, defaultCurrency)}</div>
          <p class="profile-help">Indian grouping, a true minus sign and tabular figures.</p>
        </div>
      </section>

      <section class="profile-section" aria-labelledby="p-security-heading">
        <div class="profile-section-head">
          <h2 id="p-security-heading">Security</h2>
          <p>Keep your account protected.</p>
        </div>
        <button class="btn btn-secondary" id="p-change-password">Change password</button>
        <div class="profile-field">
          <span class="profile-field-label">Email recovery</span>
          <p class="profile-help" id="p-recovery-status" role="status">Checking recovery availability…</p>
          <button type="button" class="btn btn-secondary" id="p-recovery-enroll" hidden>Verify recovery email</button>
        </div>
      </section>

      <section class="profile-section" aria-labelledby="p-session-heading">
        <div class="profile-section-head">
          <h2 id="p-session-heading">Session</h2>
          <p>Sign out from this device. Your data stays saved.</p>
        </div>
        <button class="btn btn-ghost" id="p-logout">${icon('log-out', 'sm')} Sign out</button>
      </section>
    </div>`;

  const nameInput = document.getElementById('p-username');
  const nameSave = document.getElementById('p-name-save');
  nameInput.oninput = () => {
    editRevision++;
    nameSave.disabled = nameInput.value.trim() === (currentUsername || '').trim();
  };

  document.getElementById('p-name-form').onsubmit = async (e) => {
    e.preventDefault();
    editRevision++;
    const value = nameInput.value.trim();
    try {
      await api.put('/auth/profile', { username: value });
      currentUsername = value;
      localStorage.setItem('pfa_name', value);
      nameSave.disabled = true;
      const sidebarName = document.querySelector('.sidebar-user-name');
      if (sidebarName) sidebarName.textContent = value;
      toast('Saved', 'success');
    } catch (err) { toast(err.message, 'error'); }
  };

  const currencySelect = document.getElementById('p-currency');
  if (window.TomSelect && !currencySelect.tomselect) {
    createSearchableSelect(currencySelect, {
      searchable: true,
      searchLabel: 'Search currencies',
      searchPlaceholder: 'Search currencies…',
      userOptions: { maxOptions: 200 },
    });
  }
  currencySelect.addEventListener('change', async () => {
    editRevision++;
    const currency = currencySelect.value;
    try {
      await api.put('/auth/profile', { defaultCurrency: currency });
      Auth.setDefaultCurrency(currency);
      const preview = document.querySelector('.profile-format-preview');
      if (preview) preview.textContent = formatMoney(123456, currency);
      toast('Saved', 'success');
    } catch (err) { toast(err.message, 'error'); }
  });

  const themeWrap = document.getElementById('p-theme');
  const syncTheme = () => {
    const pref = getThemePreference();
    themeWrap.querySelectorAll('[data-theme-pref]').forEach(btn => {
      const active = btn.dataset.themePref === pref;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  };
  themeWrap.querySelectorAll('[data-theme-pref]').forEach(btn => {
    btn.onclick = () => {
      setThemePreference(btn.dataset.themePref);
      syncTheme();
      toast('Theme updated', 'success');
    };
  });
  syncTheme();

  document.getElementById('p-change-password').onclick = () => {
    openModal('Change password', `
      <form id="pw-form">
        <div class="form-group"><label for="pw-current">Current password</label>
          <input class="form-input" id="pw-current" type="password" required autocomplete="current-password">
        </div>
        <div class="form-group"><label for="pw-new">New password</label>
          <input class="form-input" id="pw-new" type="password" required minlength="8" autocomplete="new-password">
          <p class="pw-strength" id="pw-strength">At least 8 characters.</p>
        </div>
        <div class="form-group"><label for="pw-confirm">Confirm new password</label>
          <input class="form-input" id="pw-confirm" type="password" required minlength="8" autocomplete="new-password">
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary">Save changes</button>
        </div>
      </form>`, {
      onSubmit: async () => {
        const current = document.getElementById('pw-current').value;
        const next = document.getElementById('pw-new').value;
        const confirm = document.getElementById('pw-confirm').value;
        if (next !== confirm) throw new Error('The new passwords do not match');
        await api.post('/auth/change-password', { currentPassword: current, newPassword: next });
        try { await changeVaultPassword(owner, current, next); }
        catch { toast('Could not update offline storage. Reset the vault after signing in again.', 'error'); }
        // The server revokes every session (refresh tokens and live access
        // tokens) on a password change. Sign out here so the UI reflects that
        // instead of failing on the next request.
        toast('Password changed. Please sign in again.', 'success');
        Auth.clear();
        window.dispatchEvent(new Event('auth-change'));
      }
    });

    const pwNew = document.getElementById('pw-new');
    const hint = document.getElementById('pw-strength');
    pwNew.oninput = () => {
      const v = pwNew.value;
      let level = 'weak';
      let text = 'Use at least 8 characters.';
      if (v.length >= 8 && /[A-Z]/.test(v) && /[0-9]/.test(v)) { level = 'strong'; text = 'Strong password.'; }
      else if (v.length >= 8) { level = 'ok'; text = 'Add a capital letter and a number to strengthen it.'; }
      hint.dataset.level = level;
      hint.textContent = text;
    };
  };

  const recoveryStatus = container.querySelector('#p-recovery-status');
  const recoveryButton = container.querySelector('#p-recovery-enroll');
  let verifiedAddress = '';
  let supportsAlternate = false;
  const showRecoveryStatus = status => {
    supportsAlternate = Object.hasOwn(status, 'recoveryEmail');
    verifiedAddress = status.verified ? status.recoveryEmail || email : '';
    recoveryStatus.textContent = !status.enabled ? 'Email recovery is currently unavailable.'
      : verifiedAddress ? `Password reset codes go to ${verifiedAddress}.`
      : 'Verify an email address to receive password reset codes.';
    recoveryButton.hidden = !status.enabled || (status.verified && !status.recoveryEmail);
    recoveryButton.textContent = !supportsAlternate ? 'Verify recovery email'
      : verifiedAddress ? 'Change recovery email' : 'Set recovery email';
  };
  api.get('/auth/recovery/status', null, { cacheFallback: false }).then(showRecoveryStatus)
    .catch(() => { recoveryStatus.textContent = 'Connect to Varavu to check email recovery.'; });

  recoveryButton.onclick = () => {
    let destination;
    const { overlay } = openModal(recoveryButton.textContent, `
      <form id="enroll-recovery-form">
        <p class="form-help">${supportsAlternate ? 'Your sign-in email stays the same. The new address takes effect after verification.' : 'Verify your sign-in email to receive reset codes.'}</p>
        <div class="form-group">
          <label for="enroll-email">Recovery email</label>
          <input class="form-input" id="enroll-email" ${supportsAlternate ? '' : 'readonly'} type="email" autocomplete="email" required maxlength="255" value="${escAttr(verifiedAddress || email)}">
        </div>
        <div class="form-group" id="enroll-password-group">
          <label for="enroll-password">Current password</label>
          <input class="form-input" id="enroll-password" type="password" autocomplete="current-password">
          <button class="btn btn-secondary" id="enroll-send" type="button">Send code</button>
        </div>
        <div class="form-group" id="enroll-code-group" hidden>
          <label for="enroll-code">Email code</label>
          <input class="form-input" id="enroll-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}">
          <p class="form-help">The code expires in five minutes. Close and reopen this form to request another.</p>
        </div>
        <p id="enroll-error" class="form-error" role="alert" hidden></p>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary" id="enroll-verify" disabled>Verify email</button>
        </div>
      </form>`, { onSubmit: async form => {
        const otp = form.querySelector('#enroll-code').value.trim();
        if (!/^\d{6}$/.test(otp)) throw new Error('Enter the six-digit code');
        await api.post('/auth/recovery/verify', { otp, email: destination });
        showRecoveryStatus({ enabled: true, verified: true, ...(supportsAlternate && { recoveryEmail: destination }) });
        toast('Recovery email verified', 'success');
      } });
    const send = overlay.querySelector('#enroll-send');
    send.onclick = async () => {
      const address = overlay.querySelector('#enroll-email');
      if (!address.reportValidity()) return;
      destination = address.value.trim();
      const password = overlay.querySelector('#enroll-password');
      const error = overlay.querySelector('#enroll-error');
      error.hidden = true;
      send.disabled = true;
      try {
        if (!password.value) throw new Error('Enter your current password');
        address.readOnly = true;
        const result = await api.post('/auth/recovery/enroll', { currentPassword: password.value, email: destination });
        password.value = '';
        if (!overlay.isConnected) return;
        if (result?.verified) {
          showRecoveryStatus({ enabled: true, verified: true, ...(supportsAlternate && { recoveryEmail: destination }) });
          overlay.querySelector('#enroll-password-group').hidden = true;
          toast('Recovery email already verified', 'success');
          return;
        }
        overlay.querySelector('#enroll-password-group').hidden = true;
        overlay.querySelector('#enroll-code-group').hidden = false;
        overlay.querySelector('#enroll-verify').disabled = false;
        overlay.querySelector('#enroll-code').focus();
      } catch (err) {
        error.textContent = err.message || 'Could not send code';
        error.hidden = false;
        address.readOnly = !supportsAlternate;
        send.disabled = false;
      }
    };
  };

  document.getElementById('p-logout').onclick = async () => {
    const confirmed = await signOut();
    toast(confirmed ? 'Signed out' : 'Signed out on this device. Server sign-out could not be confirmed.', 'info');
  };

  /* Profile picture */
  const avatarBtn = document.getElementById('p-avatar');
  const uploadInput = document.getElementById('p-avatar-upload');

  /* Clicking the avatar opens a large preview — changing the picture is an
     explicit choice inside that popup, not a surprise file picker. */
  avatarBtn.onclick = () => {
    const { overlay, close } = pictureLightbox(profilePicture, displayName, {
      actionsHtml: `<button type="button" class="btn btn-primary" id="p-avatar-change">
        ${profilePicture ? 'Change picture' : 'Add picture'}
      </button>`,
    });
    overlay.querySelector('#p-avatar-change').onclick = () => {
      close();
      uploadInput.click();
    };
  };

  uploadInput.onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    editRevision++;

    const reader = new FileReader();
    reader.onload = (event) => {
      const { overlay, close } = openModal('Crop profile picture', `
        <div style="max-height:60vh;display:flex;justify-content:center;align-items:center;background:var(--bg);border-radius:8px;overflow:hidden">
          <img id="crop-image" src="${event.target.result}" alt="Picture to crop" style="max-width:100%;max-height:60vh;display:block">
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost" type="button" data-modal-cancel>Cancel</button>
          <button class="btn btn-primary" id="crop-save-btn" type="button">Save picture</button>
        </div>
      `);

      const imgEl = overlay.querySelector('#crop-image');
      const saveBtn = overlay.querySelector('#crop-save-btn');
      let cropper = null;
      if (window.Cropper) {
        cropper = new Cropper(imgEl, { aspectRatio: 1, viewMode: 1, autoCropArea: 0.8, background: false });
      }

      saveBtn.onclick = async () => {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';
        // Store the crop losslessly at a generous size: the preview shows the
        // picture large, so downscaling/JPEG artefacts would be visible.
        const canvas = cropper
          ? cropper.getCroppedCanvas({ maxWidth: 2048, maxHeight: 2048, imageSmoothingQuality: 'high' })
          : null;
        const blob = canvas
          ? await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
          : file;
        if (!blob) {
          toast('Could not process that image', 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save picture';
          return;
        }

        try {
          const formData = new FormData();
          // The canvas is encoded as PNG (lossless); name it to match so the
          // stored Content-Type is image/png rather than a mismatched image/jpeg.
          formData.append('file', blob, 'profile.png');
          const { url: imageUrl } = await api.upload('/profile/upload', formData);

          await api.put('/auth/profile', { profilePicture: imageUrl });
          profilePicture = imageUrl;
          avatarBtn.style.backgroundImage = `url('${safeImageUrl(imageUrl)}')`;
          avatarBtn.innerHTML = '';
          const sidebarAvatar = document.getElementById('shell-avatar');
          if (sidebarAvatar) sidebarAvatar.innerHTML = avatar(displayName, 32, imageUrl);
          toast('Picture updated', 'success');
          close();
        } catch (err) {
          toast('Could not upload the picture: ' + err.message, 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save picture';
        }
      };
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };
  if (cachedProfile) {
    const capturedRevision = editRevision;
    const finish = beginViewRefresh();
    api.get('/auth/me', {}, { cacheFallback: false }).then(me => {
      if (!current() || capturedRevision !== editRevision) return;
      currentUsername = me.username || me.name || '';
      displayName = currentUsername || email.split('@')[0] || 'User';
      profilePicture = me.profilePicture || '';
      nameInput.value = currentUsername;
      nameSave.disabled = true;
      container.querySelector('.profile-name').textContent = displayName;
      const picture = safeImageUrl(profilePicture);
      avatarBtn.style.backgroundImage = picture ? `url('${picture}')` : '';
      avatarBtn.innerHTML = picture ? '' : avatar(displayName, 64);
      if (me.defaultCurrency) {
        Auth.setDefaultCurrency(me.defaultCurrency);
        if (currencySelect.tomselect) currencySelect.tomselect.setValue(me.defaultCurrency, true);
        else currencySelect.value = me.defaultCurrency;
        const preview = container.querySelector('.profile-format-preview');
        if (preview) preview.textContent = formatMoney(123456, me.defaultCurrency);
      }
    }).catch(() => {}).finally(finish);
  }

}
