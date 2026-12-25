import { afterEach, describe, it, expect, vi } from 'vitest';
import { renderBillScanner } from '../../js/views/bill-scanner.js';
import { api, Auth } from '../../js/utils/api.js';

// Crop geometry and encoding are tested separately. These tests isolate the
// scanner's asynchronous upload lifecycle from browser image decoding.
vi.mock('../../js/utils/receipt-crop.js', () => ({
  cropReceipt: vi.fn(async file => file),
}));

async function scannerResult(data) {
  Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
  global.fetch.mockResolvedValue({ status: 200, ok: true, text: async () => '[]' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  window.navigateTo = vi.fn();
  await renderBillScanner(container);
  window.dispatchEvent(new CustomEvent('ocr-completed', { detail: { status: 'SUCCESS', data } }));
  return container;
}

describe('scanner accounting handoff', () => {
  it('marks uncertain fields, leaves unknown dates empty, and saves the reviewed currency', async () => {
    const container = await scannerResult({ name: 'Acme', amount: 7.61, currency: 'INR',
      type: 'EXPENSE', category: 'RESTAURANTS', date: null, needsReview: true,
      reviewFields: ['currency', 'date'] });
    expect(container.querySelector('[role="status"]').textContent).toContain('Check');
    expect(container.querySelector('#bs-date').value).toBe('');
    expect(container.querySelector('#bs-date').required).toBe(true);
    expect(container.querySelector('#bs-currency').value).toBe('INR');
    expect(container.querySelector('#bs-currency').parentElement.textContent).toContain('Check this value');
    container.querySelector('#bs-currency').value = 'USD';
    container.querySelector('#bs-currency').dispatchEvent(new Event('input'));
    expect(container.querySelector('.ocr-amount-currency').textContent).toBe('USD');
    expect(container.querySelector('#bs-currency-affix').textContent).toBe('USD');
    container.querySelector('#bs-date').value = '2017-09-27';
    const post = vi.spyOn(api, 'post').mockResolvedValue({});
    container.querySelector('#bs-preview-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/command/create', expect.objectContaining({ currency: 'USD', amount: 7.61, name: 'Acme' }), expect.any(Object)));
    expect(window.navigateTo).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(container.querySelector('#bs-upload-stage').hidden).toBe(false));
    post.mockRestore();
  });

  it('preserves uncertain amount and currency and saves without a confirmation checkbox', async () => {
    const container = await scannerResult({ name: 'Unknown merchant', amount: 158.07, currency: 'USD',
      type: 'EXPENSE', category: 'RESTAURANTS', date: '2019-02-22', needsReview: true,
      reviewFields: ['amount', 'currency'] });
    expect(container.querySelector('#bs-amount').value).toBe('158.07');
    expect(container.querySelector('#bs-currency').value).toBe('USD');
    expect(container.querySelector('#bs-confirm-review')).toBeNull();
    const post = vi.spyOn(api, 'post').mockResolvedValue({});
    container.querySelector('#bs-preview-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/command/create', expect.objectContaining({ amount: 158.07, currency: 'USD' }), expect.any(Object)));
    expect(window.navigateTo).not.toHaveBeenCalled();
    expect(localStorage.getItem('pfa_pending_scan')).toBeNull();
    post.mockRestore();
  });

  it('preserves user edits, optional fields and review confirmation on unrelated events', async () => {
    const container = await scannerResult({ name: 'Acme', amount: 20, currency: 'INR',
      type: 'EXPENSE', category: 'RESTAURANTS', date: '2026-11-01',
      needsReview: true, reviewFields: ['amount'] });
    const name = container.querySelector('#bs-name');
    name.value = 'Corrected';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const category = container.querySelector('#bs-category');
    category.value = 'GROCERIES';
    category.dispatchEvent(new Event('change', { bubbles: true }));
    const note = container.querySelector('#bs-desc');
    note.value = 'My optional note';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    window.dispatchEvent(new CustomEvent('ocr-completed', { detail: { status: 'SUCCESS', data: {
      name: 'Old receipt', amount: 10, currency: 'USD' } } }));
    expect(container.querySelector('#bs-name')).toBe(name);
    expect(name.value).toBe('Corrected');
    expect(category.value).toBe('GROCERIES');
    expect(note.value).toBe('My optional note');
    expect(container.querySelector('#bs-confirm-review')).toBeNull();
  });

  it('preserves the form and uses the same receipt idempotency key when saving is retried', async () => {
    const container = await scannerResult({ name: 'Acme', amount: 20, currency: 'INR',
      type: 'EXPENSE', category: 'RESTAURANTS', date: '2026-11-01' });
    const post = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce({});
    const form = container.querySelector('#bs-preview-form');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(container.querySelector('#bs-save-error').textContent).toContain('Network error'));
    expect(container.querySelector('#bs-name').value).toBe('Acme');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[0][2].headers).toEqual(post.mock.calls[1][2].headers);
    await vi.waitFor(() => expect(container.querySelector('#bs-upload-stage').hidden).toBe(false));
    post.mockRestore();
  });

  it('keeps refund treatment, expense link, subcategory, and original currency', async () => {
    const container = await scannerResult({ name: 'Pharmacy refund', amount: 25, amountDefault: 2000,
      defaultCurrency: 'INR', currency: 'USD', type: 'INCOME', category: 'MEDICINES',
      transactionKind: 'REFUND', originalTransactionId: 42, subcategory: 'Prescriptions', date: '2026-11-01' });
    expect(container.querySelector('#bs-kind').value).toBe('REFUND');
    expect(container.querySelector('#bs-category').value).toBe('MEDICINES');
    expect(container.querySelector('#bs-accounting-help').textContent).toContain('original expense');
    expect(container.querySelector('#bs-recurring').disabled).toBe(true);
    container.querySelector('#bs-preview-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(window.navigateTo).toHaveBeenCalledWith('transactions'));
    expect(JSON.parse(localStorage.getItem('pfa_pending_scan'))).toMatchObject({ transactionKind: 'REFUND',
      originalTransactionId: 42, subcategory: 'Prescriptions', amount: 25, currency: 'USD', category: 'MEDICINES' });
  });

  it('shows added OCR categories and investment treatment', async () => {
    const container = await scannerResult({ name: 'Cloud backup', amount: 150, currency: 'INR', type: 'EXPENSE',
      category: 'CLOUD_STORAGE', transactionKind: 'STANDARD' });
    expect(container.querySelector('#bs-category').value).toBe('CLOUD_STORAGE');
    const kind = container.querySelector('#bs-kind');
    kind.value = 'INVESTMENT';
    kind.dispatchEvent(new Event('change'));
    expect([...container.querySelector('#bs-category').options].map(o => o.value)).toContain('MUTUAL_FUNDS_SIP');
    expect(container.querySelector('#bs-accounting-help').textContent).toContain('excluded');
    expect(container.querySelector('#bs-dest').disabled).toBe(true);
  });
});

describe('scanner upload and completion ordering', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function pendingScan(filename = 'receipt.jpg') {
    const container = await scannerResult({ name: 'Previous result', amount: 1, currency: 'USD' });
    container.querySelector('#bs-scan-another').click();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:receipt') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    let resolveUpload;
    vi.spyOn(api, 'upload').mockImplementation(() => new Promise(resolve => { resolveUpload = resolve; }));
    const input = container.querySelector('#bs-file');
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['receipt'], filename, { type: 'image/jpeg' })] });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(resolveUpload).toBeTypeOf('function'));
    return { container, resolveUpload };
  }

  const completed = { receiptId: 'current-receipt', status: 'SUCCESS', data: {
    name: 'Chilis Hamburgers', amount: 28.31, currency: 'USD', date: '2017-11-24', type: 'EXPENSE', category: 'RESTAURANTS',
  } };

  function complete(detail) {
    window.dispatchEvent(new CustomEvent('ocr-completed', { detail }));
  }

  it('opens a local preview immediately while the upload is still pending', async () => {
    const { container, resolveUpload } = await pendingScan();
    expect(container.querySelector('#bs-upload-stage').hidden).toBe(true);
    expect(container.querySelector('#bs-result').hidden).toBe(false);
    expect(container.querySelector('#bs-scan-phase').textContent).toBe('Uploading receipt…');
    expect(container.querySelector('#bs-preview')).not.toBeNull();
    expect(container.querySelector('#bs-save')).toBeNull();
    resolveUpload({ receiptId: 'current-receipt' });
    await vi.waitFor(() => expect(container.querySelector('#bs-scan-phase').textContent).toBe('Reading receipt…'));
    complete(completed);
    expect(container.querySelector('#bs-save')).not.toBeNull();
  });

  it('keeps a fast OCR result that arrives before the upload response', async () => {
    const { container, resolveUpload } = await pendingScan();
    complete(completed);
    resolveUpload({ receiptId: 'current-receipt', url: '/api/storage/receipts/u1/receipt.jpg' });
    await vi.waitFor(() => expect(container.querySelector('#bs-name')?.value).toBe('Chilis Hamburgers'));
    expect(container.querySelector('#bs-amount').value).toBe('28.31');
    expect(container.querySelector('.advisor-skeleton')).toBeNull();
    expect(window._bsReceiptUrl).toBe('/api/storage/receipts/u1/receipt.jpg');
  });

  it('renders a local receipt and zoom using canvas without interpreting the filename as HTML', async () => {
    const bitmap = { width: 100, height: 200, close: vi.fn() };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, fillRect: vi.fn() });
    try {
      const { container, resolveUpload } = await pendingScan('<img src=x onerror=alert(1)>.jpg');
      complete(completed);
      resolveUpload({ receiptId: 'current-receipt' });
      await vi.waitFor(() => expect(container.querySelector('#bs-zoom')?.disabled).toBe(false));
      expect(container.querySelector('#bs-preview img, #bs-preview script, #bs-preview [src]')).toBeNull();
      expect(container.querySelector('#bs-preview canvas')).not.toBeNull();
      expect(bitmap.close).toHaveBeenCalledTimes(1);
      container.querySelector('#bs-zoom').click();
      expect(document.querySelector('.receipt-lightbox canvas')).not.toBeNull();
      expect(document.querySelector('.receipt-lightbox img')).toBeNull();
      expect(drawImage).toHaveBeenCalledTimes(2);
      document.querySelector('.modal-close')?.click();
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps an early OCR error instead of restoring the loading skeleton', async () => {
    const { container, resolveUpload } = await pendingScan();
    complete({ receiptId: 'current-receipt', status: 'ERROR', message: 'No readable text' });
    resolveUpload({ receiptId: 'current-receipt', url: '/api/storage/receipts/u1/receipt.jpg' });
    await vi.waitFor(() => expect(container.querySelector('#bs-result').textContent).toContain('No readable text'));
    expect(container.querySelector('.advisor-skeleton')).toBeNull();
    container.querySelector('#bs-manual').click();
    expect(container.querySelector('#bs-name').value).toBe('');
    expect(container.querySelector('#bs-amount').value).toBe('');
    expect(container.querySelector('#bs-save')).not.toBeNull();
  });

  it('matches buffered completions to this receipt and ignores later stale events', async () => {
    const { container, resolveUpload } = await pendingScan();
    complete({ ...completed, receiptId: 'old-receipt', data: { ...completed.data, name: 'Stale receipt' } });
    complete(completed);
    resolveUpload({ receiptId: 'current-receipt' });
    await vi.waitFor(() => expect(container.querySelector('#bs-name')?.value).toBe('Chilis Hamburgers'));
    container.querySelector('#bs-name').value = 'Reviewed merchant';
    complete({ ...completed, receiptId: 'old-receipt' });
    complete(completed);
    complete({ status: 'SUCCESS', data: { ...completed.data, name: 'Uncorrelated result' } });
    expect(container.querySelector('#bs-name').value).toBe('Reviewed merchant');
  });

  it('still fills the form when OCR finishes after upload acknowledgement', async () => {
    const { container, resolveUpload } = await pendingScan();
    resolveUpload({ receiptId: 'current-receipt' });
    await vi.waitFor(() => expect(container.querySelector('#bs-scan-phase')?.textContent).toBe('Reading receipt…'));
    complete(completed);
    expect(container.querySelector('#bs-name').value).toBe('Chilis Hamburgers');
  });

  it('does not let an older upload response replace a newer scan', async () => {
    const { container, resolveUpload } = await pendingScan();
    let resolveNewUpload;
    api.upload.mockImplementationOnce(() => new Promise(resolve => { resolveNewUpload = resolve; }));
    const input = container.querySelector('#bs-file');
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['new receipt'], 'new.jpg', { type: 'image/jpeg' })] });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(resolveNewUpload).toBeTypeOf('function'));
    resolveNewUpload({ receiptId: 'current-receipt', url: '/api/storage/receipts/u1/new.jpg' });
    await vi.waitFor(() => expect(window._bsReceiptId).toBe('current-receipt'));
    complete(completed);
    resolveUpload({ receiptId: 'old-receipt', url: '/api/storage/receipts/u1/old.jpg' });
    await Promise.resolve();
    expect(container.querySelector('#bs-name').value).toBe('Chilis Hamburgers');
    expect(window._bsReceiptUrl).toBe('/api/storage/receipts/u1/new.jpg');
  });

  it('recovers a durable result when the live event was missed', async () => {
    const { container, resolveUpload } = await pendingScan();
    vi.useFakeTimers();
    vi.spyOn(api, 'get').mockResolvedValue({ items: [{ payload: JSON.stringify(completed) }] });
    resolveUpload({ receiptId: 'current-receipt' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(container.querySelector('#bs-name').value).toBe('Chilis Hamburgers');
    expect(container.querySelector('.advisor-skeleton')).toBeNull();
    await vi.advanceTimersByTimeAsync(10000);
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it('does not poll after leaving the scanner', async () => {
    const { container, resolveUpload } = await pendingScan();
    vi.useFakeTimers();
    vi.spyOn(api, 'get').mockResolvedValue({ items: [] });
    resolveUpload({ receiptId: 'current-receipt' });
    await vi.advanceTimersByTimeAsync(0);
    container.remove();
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.get).not.toHaveBeenCalled();
  });
});
