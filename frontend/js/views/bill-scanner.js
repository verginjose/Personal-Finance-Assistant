import { cropReceipt } from '../utils/receipt-crop.js';
import { transactionTime } from '../utils/ledger-time.js';
import { destroyOverlayPickers } from '../utils/overlays.js';
import { api, Auth, toast, isNativeMobile } from '../utils/api.js';
import { icon, categoryIcon } from '../utils/icons.js';
import {
  esc, pageHeader, replaceCategoryOptions,
  formatMoney, formatCategory, openModal, transactionCategories, confirmModal, setupCategorySearch, setupGroupSearch,
} from '../utils/ui.js';

/** Same breakpoint as the mobile shell in style.css. */
const isMobileViewport = () => typeof window !== 'undefined'
  && typeof window.matchMedia === 'function'
  && window.matchMedia('(max-width: 880px)').matches;

export async function renderBillScanner(container) {
  const lifetime = new AbortController();
  let previewGeneration = 0;
  let completionTimer = null;
  let edited = false;
  let reviewRendered = false;
  let saving = false;
  let cropSequence = 0;
  let cropController = null;
  let askingToDiscard = false;
  window.addEventListener('before-view-change', event => {
    if (saving) { event.preventDefault(); return; }
    if (!edited || !container.querySelector('#bs-save')) return;
    event.preventDefault();
    if (askingToDiscard) return;
    askingToDiscard = true;
    const { next, replace, query } = event.detail;
    confirmModal('Discard receipt edits?', 'Your edits to this receipt have not been saved.', 'Discard edits')
      .then(discard => {
        if (!discard || lifetime.signal.aborted) return;
        edited = false;
        window.navigateTo(next, { replace, query });
      })
      .finally(() => { askingToDiscard = false; });
  }, { signal: lifetime.signal });
  const viewport = window.visualViewport;
  let restingHeight = viewport?.height ?? window.innerHeight;
  const chrome = document.documentElement;
  const updateKeyboardLayout = () => {
    const active = document.activeElement;
    const height = viewport?.height ?? window.innerHeight;
    const editing = active?.matches('input:not([type=checkbox], [type=file]), textarea') && container.contains(active);
    if (!editing) restingHeight = height;
    const keyboard = editing && restingHeight - height > 100 && window.innerWidth <= 880;
    chrome.classList.toggle('scanner-keyboard', keyboard);
    if (!keyboard) {
      chrome.style.removeProperty('--scanner-keyboard-inset');
      return;
    }
    const inset = Math.max(0, window.innerHeight - height - (viewport?.offsetTop ?? 0));
    chrome.style.setProperty('--scanner-keyboard-inset', inset + 'px');
    requestAnimationFrame(() => {
      const save = container.querySelector('.ocr-save-bar');
      if (!save || document.activeElement !== active || !chrome.classList.contains('scanner-keyboard')) return;
      const overlap = active.getBoundingClientRect().bottom - save.getBoundingClientRect().top + 12;
      if (overlap > 0) window.scrollBy({ top: overlap, behavior: 'instant' });
    });
  };
  viewport?.addEventListener('resize', updateKeyboardLayout, { signal: lifetime.signal });
  window.addEventListener('resize', updateKeyboardLayout, { signal: lifetime.signal });
  container.addEventListener('focusin', updateKeyboardLayout, { signal: lifetime.signal });
  container.addEventListener('focusout', () => requestAnimationFrame(() => {
    if (!lifetime.signal.aborted) updateKeyboardLayout();
  }), { signal: lifetime.signal });
  window.addEventListener('view-unmount', () => {
    chrome.classList.remove('scanner-keyboard');
    chrome.style.removeProperty('--scanner-keyboard-inset');
    cropController?.abort();
    destroyOverlayPickers(container);
    previewGeneration++;
    clearTimeout(completionTimer);
    lifetime.abort();
  }, { once: true, signal: lifetime.signal });

  const userId = Auth.getUserId();
  let scannedAccounting = {};

  container.innerHTML = `
    ${pageHeader('Scan receipt', '')}
    <div id="bs-stage">
      <section class="scanner-single" id="bs-upload-stage" aria-labelledby="bs-scan-title">
        <h2 id="bs-scan-title">Add a bill from a photo</h2>
        <p class="pane-sub">We'll fill in the merchant, amount and date. You can edit everything before saving.</p>
        <div class="drop-zone" id="bs-drop" role="button" tabindex="0" aria-label="Add a bill from a photo">
          <span class="receipt-sample" aria-hidden="true">
            <span class="receipt-sample-line"></span>
            <span class="receipt-sample-line"></span>
            <span class="receipt-sample-line"></span>
            <span class="receipt-sample-line"></span>
          </span>
          <p>Drop a bill here, or choose a file</p>
          <p class="drop-help">A photo or a PDF, up to 10 MB. Amounts keep the bill’s currency.</p>
          <div class="file-name" id="bs-fname"></div>
        </div>
        <input type="file" id="bs-file" accept="image/*,application/pdf" hidden>
        <input type="file" id="bs-camera-file" accept="image/*" capture="environment" hidden>
        <button type="button" class="btn btn-secondary" id="bs-camera" ${isMobileViewport() ? '' : 'hidden'}>Take a photo</button>
        <p class="read-reason" id="bs-reason"></p>

        <ol class="scan-steps">
          <li><strong>Photograph the bill.</strong> A flat, well-lit photo reads best.</li>
          <li><strong>Check the details.</strong> Merchant, amount, date and category stay editable.</li>
          <li><strong>Save once.</strong> Nothing is added to your ledger until you confirm.</li>
        </ol>
      </section>

      <div class="scanner-grid" id="bs-result" hidden>
        <section class="scanner-pane">
          <div class="scanner-preview" id="bs-preview"></div>
        </section>
        <section class="scanner-pane">
          <div class="ocr-result-head">
            <h2>Check the details</h2>
            <p class="pane-sub">Anything the scan got wrong is editable before you save.</p>
          </div>
          <form id="bs-preview-form" class="ocr-form" autocomplete="off"></form>
        </section>
      </div>
    </div>`;

  let groupsCache = [];
  try {
    groupsCache = await api.get('/query/groups', { userId });
  } catch { /* groups are optional */ }

  if (lifetime.signal.aborted) return;
  const dropZone = document.getElementById('bs-drop');
  if (!dropZone) return;

  const fileInput = document.getElementById('bs-file');
  const cameraInput = document.getElementById('bs-camera-file');
  const cameraButton = document.getElementById('bs-camera');
  let selectedFile = null;
  let uploadSequence = 0;
  let uploadInFlight = false;
  let pendingCompletions = [];
  let completedReceiptId = null;
  let recognitionStarted = null;
  window._bsReceiptId = null;
  window._bsReceiptUrl = null;

  dropZone.onclick = () => fileInput.click();
  dropZone.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } };
  dropZone.ondragover = (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); };
  dropZone.ondragleave = () => dropZone.classList.remove('drag-over');
  dropZone.ondrop = (e) => { e.preventDefault(); dropZone.classList.remove('drag-over'); pickFile(e.dataTransfer.files[0]); };
  fileInput.onchange = () => pickFile(fileInput.files[0]);
  cameraButton.onclick = async () => {
    if (!isNativeMobile() || !window.Capacitor?.isPluginAvailable?.('Camera')) {
      cameraInput.click();
      return;
    }
    cameraButton.disabled = true;
    try {
      const photo = await window.Capacitor.Plugins.Camera.takePhoto({
        quality: 85, targetWidth: 2400, targetHeight: 2400, saveToGallery: false,
      });
      if (!photo.webPath || !fileInput.isConnected) return;
      const url = new URL(photo.webPath, location.origin);
      if (url.origin !== location.origin) throw new Error('Unexpected photo URL');
      const response = await fetch(url);
      if (!response.ok) throw new Error('Could not read photo');
      const blob = await response.blob();
      if (fileInput.isConnected) pickFile(new File([blob], 'receipt.jpg', { type: blob.type || 'image/jpeg' }));
    } catch (error) {
      if (!/cancel/i.test(String(error?.message || ''))) toast('Could not take photo. Choose a file or try again.', 'error');
    } finally {
      cameraButton.disabled = false;
    }
  };
  cameraInput.onchange = () => pickFile(cameraInput.files[0]);

  async function pickFile(f) {
    if (!f || saving) return;
    if (f.size > 10 * 1024 * 1024) {
      toast('That file is over 10 MB. Choose a smaller photo or a PDF.', 'error');
      return;
    }
    const request = ++cropSequence;
    cropController?.abort();
    cropController = new AbortController();
    const chosen = await cropReceipt(f, { signal: cropController.signal });
    if (request !== cropSequence || lifetime.signal.aborted || !fileInput.isConnected) return;
    if (!chosen) { fileInput.value = ''; cameraInput.value = ''; return; }
    selectedFile = chosen;
    document.getElementById('bs-fname').textContent = chosen.name;
    const reason = document.getElementById('bs-reason');
    if (reason) reason.textContent = 'Reading…';
    readReceipt();
  }

  // The selected receipt stays local. Decode the file into pixels and never
  // interpolate file-derived data or URLs into HTML.
  function renderPreview(file) {
    const preview = document.getElementById('bs-preview');
    if (!preview) return;
    const generation = ++previewGeneration;
    preview.replaceChildren();
    if (file.type === 'application/pdf') {
      const card = document.createElement('div');
      card.className = 'preview-pdf';
      const filename = document.createElement('span');
      filename.textContent = file.name;
      const label = document.createElement('small');
      label.textContent = 'PDF document';
      card.append(filename, label);
      preview.append(card);
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'bs-zoom';
    button.className = 'scanner-image-zoom';
    button.setAttribute('aria-label', 'Zoom receipt');
    button.disabled = true;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Receipt preview');
    canvas.hidden = true;
    const status = document.createElement('p');
    status.className = 'meta';
    status.textContent = 'Loading preview…';
    button.append(canvas);
    preview.append(button, status);
    button.onclick = () => {
      if (button.disabled || !canvas.isConnected) return;
      const { overlay } = openModal('Receipt preview', '<div class="receipt-lightbox"></div>', { size: 'lg' });
      const zoom = document.createElement('canvas');
      zoom.width = canvas.width;
      zoom.height = canvas.height;
      zoom.setAttribute('role', 'img');
      zoom.setAttribute('aria-label', 'Receipt preview');
      const context = zoom.getContext('2d');
      if (context) context.drawImage(canvas, 0, 0);
      overlay.querySelector('.receipt-lightbox').append(zoom);
    };
    const active = () => generation === previewGeneration && !lifetime.signal.aborted && button.isConnected;
    void (async () => {
      let bitmap;
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        if (!active()) return;
        const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas unavailable');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        canvas.hidden = false;
        button.disabled = false;
        status.remove();
      } catch {
        if (active()) {
          button.remove();
          status.textContent = 'Preview unavailable. The receipt can still be scanned.';
        }
      } finally {
        bitmap?.close();
      }
    })();
  }

  async function readReceipt() {
    if (!selectedFile) return;
    const sequence = ++uploadSequence;
    clearTimeout(completionTimer);
    const file = selectedFile;
    uploadInFlight = true;
    pendingCompletions = [];
    completedReceiptId = null;
    reviewRendered = false;
    edited = false;
    window._bsReceiptId = null;
    window._bsReceiptUrl = null;
    const drop = document.getElementById('bs-drop');
    if (drop) drop.classList.add('drag-over');
    const reason = document.getElementById('bs-reason');
    if (reason) reason.textContent = 'Reading the bill…';

    // A cropped file is already available locally. Open the review layout
    // before asking the network to accept it: on a slow mobile uplink the
    // old flow left the user staring at the file picker for seconds.
    const uploadStage = document.getElementById('bs-upload-stage');
    const resultStage = document.getElementById('bs-result');
    if (uploadStage && resultStage) {
      uploadStage.hidden = true;
      resultStage.hidden = false;
      resultStage.className = 'scanner-grid';
      if (!document.getElementById('bs-preview')) resultStage.innerHTML = reviewLayout();
    }
    const form = document.getElementById('bs-preview-form');
    if (form) {
      form.innerHTML = `
        <div class="ocr-summary"><div class="ocr-summary-main">
          <span class="ocr-summary-label" id="bs-scan-phase" role="status">Uploading receipt…</span>
          <div class="ocr-amount" style="color:var(--text-2)">…</div>
          <div class="ocr-summary-name">${esc(file.name)}</div>
        </div></div>
        <div class="advisor-skeleton">
          <div class="skeleton advisor-skeleton-line advisor-skeleton-line--short"></div>
          <div class="skeleton advisor-skeleton-line"></div>
          <div class="skeleton advisor-skeleton-line"></div>
        </div>
        <p class="ocr-save-hint" id="bs-scan-hint">${icon('sparkles', 'xs')} The image is ready. Sending it for recognition.</p>
        <button type="button" class="btn btn-secondary btn-block" id="bs-cancel-upload">Scan another</button>`;
      form.querySelector('#bs-cancel-upload').onclick = () => { resetScanner(); fileInput.click(); };
    }
    const uploadStarted = performance.now();
    try {
      const fd = new FormData();
      fd.append('file', file);
      const target = encodeURIComponent(Auth.getDefaultCurrency());
      const upload = api.upload(`/bill/process/${userId}?targetCurrency=${target}`, fd);
      // Let the upload and local receipt preview overlap, not run in series.
      renderPreview(file);
      const res = await upload;
      try { performance.measure('varavu.receipt.upload', { start: uploadStarted, end: performance.now() }); } catch { /* optional local measurement */ }
      if (sequence !== uploadSequence || lifetime.signal.aborted || !fileInput.isConnected) return;
      uploadInFlight = false;
      if (res && res.url) window._bsReceiptUrl = res.url;
      // The gateway returns the id of this upload; the OCR callback echoes it
      // back, so a stale notification cannot overwrite a newer scan.
      window._bsReceiptId = (res && res.receiptId) || null;
      recognitionStarted = performance.now();
      const phase = document.getElementById('bs-scan-phase');
      if (phase) phase.textContent = 'Reading receipt…';
      const hint = document.getElementById('bs-scan-hint');
      if (hint) hint.textContent = 'Reading the merchant, amount, date and category.';
      if (reason) reason.textContent = 'Finding the merchant, amount and date…';
      toast('Receipt uploaded. Reading it now…', 'info');
      // Cached OCR can finish before the upload response reaches this tab.
      // Match its result only after the receipt id and review layout exist.
      const earlyCompletion = pendingCompletions.find(detail => detail.receiptId === window._bsReceiptId);
      pendingCompletions = [];
      if (earlyCompletion) handleOcrCompletion(earlyCompletion);
      else if (window._bsReceiptId) recoverCompletion(sequence, window._bsReceiptId, Date.now());
    } catch (err) {
      if (sequence !== uploadSequence || lifetime.signal.aborted || !fileInput.isConnected) return;
      uploadInFlight = false;
      pendingCompletions = [];
      // The request failed before the server accepted this upload. Restore
      // the picker (not an editable result with a missing receipt ID).
      resetScanner();
      if (reason) reason.textContent = 'Could not upload the receipt. Check your connection and try again.';
      toast('Could not upload that receipt: ' + err.message, 'error');
    }
  }

  function confidenceFor(field, result) {
    const c = result?.confidence;
    if (c && typeof c === 'object' && c[field] != null) return Number(c[field]);
    if (result?.[`${field}Confidence`] != null) return Number(result[`${field}Confidence`]);
    return null;
  }

  function confidenceHtml(field, result) {
    if (result?.reviewFields?.includes(field)) {
      return `<span class="confidence is-low">${icon('alert-triangle', 'xs')} Check this value</span>`;
    }
    const value = confidenceFor(field, result);
    if (value == null || Number.isNaN(value)) return '';
    const high = value >= 0.8;
    return `<span class="confidence ${high ? 'is-high' : 'is-low'}" title="${high ? 'High confidence' : 'Check this value'}">${high ? icon('check', 'xs') + ' High confidence' : icon('alert-triangle', 'xs') + ' Check this'}</span>`;
  }

  function normalizeCategory(raw, type, kind) {
    let cat = (raw || 'OTHERS').toUpperCase().replace(/ /g, '_').replace(/-/g, '_');
    if (cat === 'OTHER') cat = 'OTHERS';
    const allowed = transactionCategories(type, kind);
    return allowed.includes(cat) ? cat : type === 'INCOME' && !['REFUND', 'REIMBURSEMENT'].includes(kind) ? 'OTHER_INCOME' : 'OTHERS';
  }

  function renderPreviewForm(result) {
    const type = (result.type || 'EXPENSE').toUpperCase();
    scannedAccounting = { transactionKind: result.transactionKind || 'STANDARD', originalTransactionId: result.originalTransactionId || null };
    const category = normalizeCategory(result.category || (type === 'INCOME' ? result.incomeCategory : result.expenseCategory), type, scannedAccounting.transactionKind);
    const amountText = String(result.amount ?? '').trim();
    const amountOriginal = /^\d+(?:\.\d{1,2})?$/.test(amountText) && Number(amountText) > 0 ? amountText : '';
    let originalCurrency = (result.currency || Auth.getDefaultCurrency()).trim().toUpperCase();
    if (originalCurrency.length !== 3) {
      const map = { '₹': 'INR', RS: 'INR', 'RS.': 'INR', $: 'USD', '€': 'EUR', '£': 'GBP' };
      originalCurrency = map[originalCurrency] || Auth.getDefaultCurrency();
    }
    const currency = originalCurrency;
    const amount = amountOriginal;
    scannedAccounting.currency = currency;
    scannedAccounting.recurringPeriod = result.recurringPeriod || null;

    const form = document.getElementById('bs-preview-form');
    if (!form) return;
    destroyOverlayPickers(form);
    const dateDisplay = result.date
      ? new Date(`${result.date}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
      : 'No date detected';

    form.innerHTML = `
      ${result.needsReview ? '<p role="status">Some details could not be confirmed. Check the marked fields before saving.</p>' : ''}
      <div class="ocr-summary">
        <div class="ocr-summary-main">
          <span class="ocr-summary-label">${result.reviewFields?.includes('amount') ? 'Amount to review' : 'Detected amount'}</span>
          <div class="ocr-amount"><span class="ocr-amount-currency">${esc(currency)}</span><span id="bs-amount-preview">${esc(formatMoney(Number(amount || 0), currency).replace(/^[^\d−-]*/, ''))}</span></div>
          <div class="ocr-summary-name" id="bs-name-preview">${esc(result.name || 'Receipt')}</div>
        </div>
        <div class="ocr-summary-meta">
          <span class="ocr-type-badge ${type === 'INCOME' ? 'amount--pos' : ''}">${type === 'INCOME' ? 'Money in' : 'Money out'}</span>
          <span class="ocr-date">${icon('calendar', 'xs')} ${esc(dateDisplay)}</span>
        </div>
      </div>

      <div class="ocr-field-grid">
        <div class="ocr-field ocr-field--full has-fill" style="animation-delay:0ms">
          <label for="bs-name">Merchant</label>
          <input class="form-input" id="bs-name" value="${esc(result.name || '')}" placeholder="Merchant name" maxlength="100" required>
          ${confidenceHtml('name', result)}
        </div>
        <div class="ocr-field has-fill" style="animation-delay:40ms">
          <label for="bs-amount">Amount</label>
          <div class="ocr-input-affix"><span id="bs-currency-affix">${esc(currency)}</span><input class="form-input" id="bs-amount" type="text" inputmode="decimal" pattern="^\\d+(\\.\\d{1,2})?$" title="Enter a valid amount" value="${esc(amount)}" required></div>
          ${confidenceHtml('amount', result)}
        </div>
        <div class="ocr-field has-fill" style="animation-delay:80ms">
          <label for="bs-date">Date</label>
          <input class="form-input" id="bs-date" type="date" value="${esc(result.date || '')}" required>
          ${confidenceHtml('date', result)}
        </div>
        <div class="ocr-field has-fill">
          <label for="bs-currency">Currency</label>
          <input class="form-input" id="bs-currency" value="${esc(currency)}" placeholder="e.g. USD" pattern="[A-Za-z]{3}" maxlength="3" required>
          ${confidenceHtml('currency', result)}
        </div>
        <div class="ocr-field has-fill" style="animation-delay:120ms">
          <label for="bs-category">Category</label>
          <select class="form-select" id="bs-category" required></select>
          ${confidenceHtml('category', result)}
        </div>
        <div class="ocr-field has-fill" style="animation-delay:160ms">
          <label for="bs-type">Type</label>
          <select class="form-select" id="bs-type">
            <option value="EXPENSE" ${type === 'EXPENSE' ? 'selected' : ''}>Money out</option>
            <option value="INCOME" ${type === 'INCOME' ? 'selected' : ''}>Money in</option>
          </select>
        </div>
        <div class="ocr-field ocr-field--full">
          <label for="bs-kind">Treatment</label>
          <select class="form-select" id="bs-kind">${[['STANDARD','Income / expense'],['TRANSFER','Transfer / repayment'],['INVESTMENT','Savings / investment'],['REFUND','Purchase refund'],['REIMBURSEMENT','Expense reimbursement']].map(([value,label]) => `<option value="${value}" ${scannedAccounting.transactionKind === value ? 'selected' : ''}>${label}</option>`).join('')}</select>
          <p class="meta" id="bs-accounting-help" aria-live="polite"></p>
        </div>
        <div class="ocr-field ocr-field--full">
          <label for="bs-subcategory">Subcategory (optional)</label><input class="form-input" id="bs-subcategory" maxlength="80" value="${esc(result.subcategory || '')}">
        </div>
        <div class="ocr-field ocr-field--full">
          <label for="bs-desc">Note (optional)</label>
          <textarea class="form-textarea" id="bs-desc" maxlength="500" placeholder="Add context for this entry">${esc(result.description || '')}</textarea>
        </div>
        <div class="ocr-field">
          <span class="ocr-field-label">Recurring</span>
          <label class="ocr-switch"><input type="checkbox" id="bs-recurring" ${result.recurring ? 'checked' : ''}><span>Repeats every month</span></label>
        </div>
        <div class="ocr-field">
          <label for="bs-dest">Save to</label>
          <select class="form-select" id="bs-dest">
            <option value="PERSONAL">Personal entries</option>
            ${(Array.isArray(groupsCache) ? groupsCache : []).map(g => `<option value="${esc(g.id)}">Group: ${esc(g.name)}</option>`).join('')}
          </select>
        </div>
      </div>

      <p id="bs-save-error" class="form-error" role="alert" hidden></p>
      <div class="ocr-save-bar">
        <div class="ocr-save-hint">${icon('shield', 'xs')} Nothing is saved until you confirm.</div>
        <div class="ocr-save-actions">
          <button type="button" class="btn btn-secondary" id="bs-scan-another">Scan another</button>
          <button type="submit" class="btn btn-primary" id="bs-save">Save transaction</button>
        </div>
      </div>`;

    const typeSelect = document.getElementById('bs-type');
    const catSelect = document.getElementById('bs-category');
    const amountInput = document.getElementById('bs-amount');
    const nameInput = document.getElementById('bs-name');
    const amountPreview = document.getElementById('bs-amount-preview');
    const namePreview = document.getElementById('bs-name-preview');

    let previousCategory = category;
    const fillCategories = () => {
      const kind = document.getElementById('bs-kind').value;
      const recovery = ['REFUND', 'REIMBURSEMENT'].includes(kind);
      if (recovery) typeSelect.value = 'INCOME';
      typeSelect.disabled = recovery;
      if (typeSelect.tomselect) {
        typeSelect.tomselect.setValue(typeSelect.value, true);
        if (recovery) typeSelect.tomselect.disable(); else typeSelect.tomselect.enable();
      }
      const cats = transactionCategories(typeSelect.value, kind);
      const selected = catSelect.value || previousCategory;
      const fallback = typeSelect.value === 'INCOME' && !recovery ? 'OTHER_INCOME' : 'OTHERS';
      const current = cats.includes(selected) ? selected : cats.includes(fallback) ? fallback : cats[0];
      document.getElementById('bs-accounting-help').textContent = recovery
        ? 'Choose the original expense in the transaction form on the next screen. The category will follow that expense.'
        : ['TRANSFER', 'INVESTMENT'].includes(kind) ? 'This money movement will be excluded from earned income and spending.' : '';
      document.getElementById('bs-recurring').disabled = recovery;
      if (recovery) document.getElementById('bs-recurring').checked = false;
      const destination = document.getElementById('bs-dest');
      if (kind !== 'STANDARD') destination.value = 'PERSONAL';
      destination.disabled = kind !== 'STANDARD';
      if (destination.tomselect) {
        destination.tomselect.setValue(destination.value, true);
        if (destination.disabled) destination.tomselect.disable(); else destination.tomselect.enable();
      }
      const groupSearch = destination.previousElementSibling;
      if (groupSearch?.matches('.category-search-fallback')) groupSearch.disabled = destination.disabled;
      catSelect.tomselect?.destroy();
      replaceCategoryOptions(catSelect, cats, current);
      previousCategory = current;
      setupCategorySearch(catSelect);
      document.getElementById('bs-save').textContent = kind === 'REFUND' || kind === 'REIMBURSEMENT' || destination.value !== 'PERSONAL'
        ? 'Continue to details' : 'Save transaction';
    };
    catSelect.onchange = () => { previousCategory = catSelect.value; };
    document.getElementById('bs-dest').onchange = () => {
      document.getElementById('bs-save').textContent = document.getElementById('bs-dest').value === 'PERSONAL' ? 'Save transaction' : 'Continue to group';
    };
    typeSelect.onchange = fillCategories;
    document.getElementById('bs-kind').onchange = fillCategories;
    fillCategories();

    // Use themed searchable category/group menus on web and Android.
    // Short type/treatment menus do not need a search keyboard.
    if (window.TomSelect) {
      for (const select of [typeSelect, document.getElementById('bs-kind')]) {
        if (!select.tomselect) new window.TomSelect(select, { create: false, controlInput: null, maxOptions: null });
      }
    }
    const destination = document.getElementById('bs-dest');
    setupGroupSearch(destination);
    if (destination.disabled) destination.tomselect?.disable();
    const groupSearch = destination.previousElementSibling;
    if (groupSearch?.matches('.category-search-fallback')) groupSearch.disabled = destination.disabled;
    // Keep the platform date picker on phones.
    if (window.flatpickr && !isMobileViewport() && !isNativeMobile()) {
      flatpickr('#bs-date', { dateFormat: 'Y-m-d', altInput: true, altFormat: 'j M Y' });
    }

    const syncSummary = () => {
      const value = Number(amountInput.value) || 0;
      const enteredCurrency = document.getElementById('bs-currency').value.trim().toUpperCase();
      const displayCurrency = /^[A-Z]{3}$/.test(enteredCurrency) ? enteredCurrency : currency;
      document.querySelector('.ocr-amount-currency').textContent = displayCurrency;
      document.getElementById('bs-currency-affix').textContent = displayCurrency;
      if (amountPreview) amountPreview.textContent = formatMoney(value, displayCurrency).replace(/^[^\d−-]*/, '');
      if (namePreview) namePreview.textContent = nameInput.value.trim() || 'Receipt';
    };
    [amountInput, nameInput, document.getElementById('bs-currency')].forEach(el => el.addEventListener('input', syncSummary));

    const dateInput = document.getElementById('bs-date');
    dateInput.addEventListener('change', () => {
      const display = dateInput.value
        ? new Date(dateInput.value + 'T00:00:00').toLocaleDateString('en-IN', {day:'numeric',month:'short',year:'numeric'})
        : 'No date detected';
      const dateLabel = form.querySelector('.ocr-date');
      if (dateLabel) dateLabel.textContent = display;
    });
    edited = false;
    form.oninput = event => {
      if (event.target.matches('.category-search-fallback, .ts-control input, .ts-dropdown input')) return;
      edited = true;
    };
    form.onchange = () => { edited = true; };
    document.getElementById('bs-scan-another').onclick = async () => {
      if (saving) return;
      if (edited && !(await confirmModal('Discard edits?', 'Scanning another receipt will discard the edits on this receipt.', 'Discard edits'))) return;
      resetScanner();
      fileInput.click();
    };

    form.onsubmit = (e) => {
      e.preventDefault();
      if (form.reportValidity()) saveTransaction(userId);
    };
  }

  function showError(message) {
    const result = document.getElementById('bs-result');
    const upload = document.getElementById('bs-upload-stage');
    if (!result) return;
    upload.hidden = true;
    result.hidden = false;
    destroyOverlayPickers(result);
    result.className = 'scanner-single';
    result.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">${icon('alert-triangle', 'lg')}</div>
        <h3>${esc(message)}</h3>
        <p>Check the photo is straight and well lit, or enter the details manually.</p>
        <div class="empty-action" style="display:flex;gap:8px;justify-content:center">
          <button type="button" class="btn btn-secondary" id="bs-try-again">Scan another</button>
          <button type="button" class="btn btn-primary" id="bs-manual">Enter manually</button>
        </div>
      </div>`;
    document.getElementById('bs-try-again').onclick = () => { resetScanner(); fileInput.click(); };
    document.getElementById('bs-manual').onclick = () => {
      completedReceiptId = window._bsReceiptId;
      clearTimeout(completionTimer);
      showReview({ name: '', amount: '', date: '', type: 'EXPENSE' });
    };
  }

  function showReview(result) {
    const resultEl = document.getElementById('bs-result');
    const upload = document.getElementById('bs-upload-stage');
    if (!resultEl) return;
    upload.hidden = true;
    resultEl.hidden = false;
    resultEl.className = 'scanner-grid';
    if (!document.getElementById('bs-preview')) {
      resultEl.innerHTML = reviewLayout();
    }
    if (!document.getElementById('bs-preview').children.length && selectedFile) renderPreview(selectedFile);
    reviewRendered = true;
    renderPreviewForm(result);
  }

  const reviewLayout = () => '<section class="scanner-pane"><div class="scanner-preview" id="bs-preview"></div></section><section class="scanner-pane"><div class="ocr-result-head"><h2>Check the details</h2><p class="pane-sub">Anything the scan got wrong is editable before you save.</p></div><form id="bs-preview-form" class="ocr-form" autocomplete="off"></form></section>';

  function resetScanner() {
    edited = false;
    reviewRendered = false;
    cropSequence++;
    cropController?.abort();
    clearTimeout(completionTimer);
    uploadSequence++;
    uploadInFlight = false;
    pendingCompletions = [];
    completedReceiptId = null;
    recognitionStarted = null;
    selectedFile = null;
    previewGeneration++;
    const upload = document.getElementById('bs-upload-stage');
    const result = document.getElementById('bs-result');
    if (upload) upload.hidden = false;
    if (result) {
      destroyOverlayPickers(result);
      result.hidden = true;
      result.className = 'scanner-grid';
      result.innerHTML = reviewLayout();
    }
    const fname = document.getElementById('bs-fname');
    if (fname) fname.textContent = '';
    const reason = document.getElementById('bs-reason');
    if (reason) reason.textContent = '';
    document.getElementById('bs-drop')?.classList.remove('drag-over');
    fileInput.value = '';
    cameraInput.value = '';
    window._bsReceiptUrl = null;
    window._bsReceiptId = null;
  }

  function handleOcrCompletion(detail) {
    if (lifetime.signal.aborted || !fileInput.isConnected || !detail || !['SUCCESS', 'ERROR'].includes(detail.status)) return;
    if (detail.userId && String(detail.userId) !== String(userId)) return;
    if (detail.type === 'batch-ocr-completed' || Array.isArray(detail.data)) return;
    if (reviewRendered || saving) return;
    // Uncorrelated legacy events cannot replace an actual upload or its edits.
    if (!detail.receiptId && (selectedFile || window._bsReceiptId)) return;
    if (uploadInFlight) {
      if (detail.receiptId) pendingCompletions = [...pendingCompletions.slice(-15), detail];
      return;
    }
    // Ignore a result for a different upload than the one in flight.
    if (detail.receiptId) {
      if (detail.receiptId !== window._bsReceiptId || detail.receiptId === completedReceiptId) return;
      completedReceiptId = detail.receiptId;
      if (recognitionStarted !== null) {
        try { performance.measure('varavu.receipt.recognitionWait', { start: recognitionStarted, end: performance.now() }); } catch { /* optional local measurement */ }
        recognitionStarted = null;
      }
      clearTimeout(completionTimer);
    }
    if (detail.status === 'SUCCESS' && detail.data) {
      showReview(detail.data);
      const reason = document.getElementById('bs-reason');
      if (reason) reason.textContent = '';
    } else if (detail.status === 'ERROR') {
      showError(detail.message || "We couldn't read this receipt.");
    }
  }
  if (window._bsOcrListener) window.removeEventListener('ocr-completed', window._bsOcrListener);
  window._bsOcrListener = e => handleOcrCompletion(e.detail);
  window.addEventListener('ocr-completed', window._bsOcrListener, { signal: lifetime.signal });

  function recoverCompletion(sequence, receiptId, started) {
    completionTimer = setTimeout(async () => {
      if (!fileInput.isConnected || sequence !== uploadSequence || completedReceiptId === receiptId) return;
      try {
        // Results are durable even if the SSE connection briefly drops.
        const inbox = await api.get('/command/notifications', { page: 0, size: 25 });
        if (!fileInput.isConnected || sequence !== uploadSequence) return;
        for (const item of inbox.items || []) {
          let detail;
          try { detail = typeof item.payload === 'string' ? JSON.parse(item.payload) : item.payload; } catch { continue; }
          if (detail?.receiptId === receiptId) {
            handleOcrCompletion(detail);
            if (completedReceiptId === receiptId) return;
          }
        }
      } catch { /* a temporary connection problem is checked again below */ }
      if (Date.now() - started >= 15 * 60 * 1000) {
        completedReceiptId = receiptId;
        showError('This scan is taking too long. Try again later or enter the details manually.');
        return;
      }
      if (sequence === uploadSequence && completedReceiptId !== receiptId) recoverCompletion(sequence, receiptId, started);
    }, 5000);
  }

  async function saveTransaction(uid) {
    const saveBtn = document.getElementById('bs-save');
    if (saveBtn.disabled || saving) return;
    saving = true;
    const errorMessage = document.getElementById('bs-save-error');
    errorMessage.hidden = true;
    saveBtn.disabled = true;
    saveBtn.innerHTML = '<span class="spinner"></span> Saving…';
    try {
      const type = document.getElementById('bs-type').value;
      const amountValue = document.getElementById('bs-amount').value.trim();
      const amount = Number(amountValue);
      if (!/^\d+(?:\.\d{1,2})?$/.test(amountValue) || !Number.isFinite(amount) || amount <= 0) throw new Error('Enter an amount greater than zero.');
      const currency = document.getElementById('bs-currency').value.trim().toUpperCase();
      const dateVal = document.getElementById('bs-date').value;
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Choose a three-letter currency code.');
      const createdAt = transactionTime(dateVal, null, new Date(), true);
      const isRecurring = document.getElementById('bs-recurring').checked;
      const dest = document.getElementById('bs-dest').value;
      const description = document.getElementById('bs-desc').value.trim();
      const name = document.getElementById('bs-name').value.trim();
      if (!name) throw new Error('Enter the merchant name.');
      const kind = document.getElementById('bs-kind').value;
      const category = document.getElementById('bs-category').value;
      const receiptId = window._bsReceiptId;
      if (!scannedAccounting.saveKey) scannedAccounting.saveKey = receiptId ? 'ocr-confirm:' + receiptId : crypto.randomUUID();
      if (!category || !transactionCategories(type, kind).includes(category)) throw new Error('Choose a category for this treatment.');
      if (dest === 'PERSONAL' && !['REFUND', 'REIMBURSEMENT'].includes(kind)) {
        // Same write-through/offline ledger and receipt idempotency as Money log.
        const result = await api.post('/command/create', {
          userId: uid, name, amount, type, currency, createdAt,
          description, category, transactionKind: kind, originalTransactionId: null,
          subcategory: document.getElementById('bs-subcategory').value.trim() || null,
          recurring: isRecurring,
          recurringPeriod: isRecurring ? (scannedAccounting.recurringPeriod || 'MONTHLY') : null,
          receiptUrl: window._bsReceiptUrl || null,
        }, { headers: { 'X-Idempotency-Key': scannedAccounting.saveKey }, receiptId });
        saving = false;
        edited = false;
        if (!lifetime.signal.aborted && fileInput.isConnected) {
          resetScanner();
          toast(result?.pendingSync ? 'Saved on this device' : 'Transaction saved', 'success');
        }
        return;
      }

      if (dest === 'PERSONAL') {
        localStorage.setItem('pfa_pending_scan', JSON.stringify({
          groupId: 'PERSONAL',
          owner: uid,
          receiptId: window._bsReceiptId,
          transactionKind: document.getElementById('bs-kind').value,
          originalTransactionId: scannedAccounting.originalTransactionId,
          subcategory: document.getElementById('bs-subcategory').value.trim() || null,
          amount,
          currency,
          name,
          type,
          category: document.getElementById('bs-category').value,
          description,
          date: dateVal,
          recurring: isRecurring,
          recurringPeriod: isRecurring ? (scannedAccounting.recurringPeriod || 'MONTHLY') : null,
          receiptUrl: window._bsReceiptUrl || null,
        }));
        saving = false;
        edited = false;
        window.navigateTo('transactions');
        toast('Receipt sent to Money log', 'info');
      } else {
        localStorage.setItem('pfa_pending_scan', JSON.stringify({
          groupId: dest,
          owner: uid,
          receiptId: window._bsReceiptId,
          amount,
          currency,
          description: name + (description ? ` - ${description}` : ''),
          expenseCategory: category,
          expenseDate: dateVal,
          date: dateVal,
          receiptUrl: window._bsReceiptUrl || null,
        }));
        saving = false;
        edited = false;
        window.navigateTo('split');
        toast('Receipt sent to the group', 'info');
      }
    } catch (err) {
      saving = false;
      errorMessage.textContent = err.message || 'Could not save this receipt. Your edits are still here.';
      errorMessage.hidden = false;
      saveBtn.disabled = false;
      saveBtn.innerHTML = `${icon('check', 'sm')} Save transaction`;
    }
  }
}

