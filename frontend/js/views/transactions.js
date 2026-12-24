import { instant, localDate, transactionTime } from '../utils/ledger-time.js';
import { destroyOverlayPickers, showOverlay } from '../utils/overlays.js';
import { api, Auth, toast } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import { renderScrollFooter } from '../utils/scroll.js';
import {
  esc, escAttr, safeImageUrl, pageHeader, emptyState, formatMoney, formatNativeTotals, formatCategory, formatDate, formatServerDate, formatServerDateTime,
  openModal, confirmModal, modalActions, EXPENSE_CATS, INCOME_CATS, categoryOptions, replaceCategoryOptions,
  setupCategorySearch, setupGroupSearch, createSearchableSelect, syncFlatpickrA11y, CURRENCY_OPTIONS, currencyLabel, currencyOptionHtml, formatDayLabel, skeletonRows,
  displayAmountFor, displayName, dateTooltip, humanizeNamesIn, humanizeSystemText,
  categoryIconHtml, SPENDING_CATS, MOVEMENT_CATS, CATEGORY_HELP, CATEGORY_ITEMS, transactionCategories, transactionKindLabel,
} from '../utils/ui.js';

let currentPage = 0, totalPages = 0;
let loadSequence = 0;
let mergedItems = [];
let lastDesktopDay = null;
let lastMobileDay = null;
let scrollingObserver = null;

/** Keep the sentinel below the list while the next page is in flight. */
function stopInfiniteScroll() {
  if (scrollingObserver) { scrollingObserver.disconnect(); scrollingObserver = null; }
}

function startInfiniteScroll(userId) {
  stopInfiniteScroll();
  const sentinel = document.getElementById('t-sentinel');
  if (!sentinel || typeof IntersectionObserver !== 'function') return;
  scrollingObserver = new IntersectionObserver((entries) => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    if (currentPage >= totalPages - 1) return;
    if (sentinel.dataset.loading === '1') return;
    sentinel.dataset.loading = '1';
    sentinel.textContent = 'Loading more…';
    currentPage++;
    loadTransactions(userId).finally(() => { sentinel.dataset.loading = '0'; });
  }, { rootMargin: '400px 0px' });
  scrollingObserver.observe(sentinel);
}

function updateScrollFooter(userId) {
  renderScrollFooter(document.getElementById('t-sentinel'), {
    page: currentPage,
    totalPages,
    loadNext: () => {
      const sentinel = document.getElementById('t-sentinel');
      if (!sentinel || sentinel.dataset.loading === '1' || currentPage >= totalPages - 1) return;
      currentPage++;
      loadTransactions(userId);
    },
  });
}

function isoDay(iso) {
  try { return localDate(iso); } catch { return 'unknown'; }
}

function txCategory(t) {
  return t.expenseCategory || t.incomeCategory || t.category || '';
}

function isSettlementRow(t) {
  return String(txCategory(t)).toUpperCase() === 'SETTLEMENT';
}

/** A settlement reads as a sentence about people, not as a system log. */
function settlementTitle(t, userId) {
  const raw = String(t.name || t.description || '').trim();
  // Settlement entries are written per person: "Paid <name>" on the payer's
  // ledger and "Received from <name>" on the receiver's.
  let m = /^paid\s+(.+)$/i.exec(raw);
  if (m) return `You paid ${displayName(m[1])}`;
  m = /^received from\s+(.+)$/i.exec(raw);
  if (m) return `${displayName(m[1])} paid you`;
  m = /payment from\s+(.+?)\s+to\s+(.+)$/i.exec(raw);
  if (m) {
    const from = displayName(m[1]);
    const to = displayName(m[2]);
    const myName = displayName(Auth.getName() || Auth.getEmail() || '');
    return from === myName ? `You paid ${to}` : `${from} paid ${to}`;
  }
  if (belongsToUser(t, userId)) return 'You recorded a settlement';
  return 'Settlement recorded';
}

function belongsToUser(t, userId) {
  return userId && String(t.userId || '') === String(userId);
}

/** Group name from a settlement note ("Settlement · Office lunch crew"). */
function settlementGroup(t) {
  const m = /^settlement\s*[·:-]\s*(.+)$/i.exec(String(t.description || ''));
  return m ? m[1].trim() : '';
}

/** The list loads more pages as it scrolls; the URL no longer carries a page. */
function titleCase(value) {
  return String(value || '').toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/** Read-only category label for the ledger rows. */
function categoryDisplayHtml(t, { dot = true } = {}) {
  const cat = txCategory(t) || 'OTHERS';
  return `<span class="cat-label">${dot ? categoryIconHtml(cat) : ''}<span>${esc(formatCategory(cat))}${t.subcategory ? ` · ${esc(t.subcategory)}` : ''}</span></span>`;
}

/** The category chip in the detail sheet is also the control: change it there. */
function categoryButtonHtml(t, { dot = true } = {}) {
  const cat = txCategory(t) || 'OTHERS';
  const label = esc(formatCategory(cat));
  if (['REFUND', 'REIMBURSEMENT'].includes(t.transactionKind)) return `<span>${label}</span>`;
  return `<button type="button" class="cat-edit-btn" data-cat-id="${esc(String(t.id))}" title="Change category" aria-label="Change category: ${label}">
      ${dot ? categoryIconHtml(cat) : ''}<span>${label}</span>${icon('chevron-down', 'xs')}
    </button>`;
}

/** Inline category correction for auto-generated rows. */
function startCategoryEdit(btn, t, userId, onDone, onChanged) {
  const isIncome = t.type === 'INCOME';
  const cats = transactionCategories(t.type, t.transactionKind, txCategory(t));
  const current = txCategory(t) || 'OTHERS';

  const select = document.createElement('select');
  select.className = 'form-select';
  select.innerHTML = categoryOptions(cats, current);
  btn.replaceWith(select);

  let settled = false;
  let picker = null;

  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    // Cancel the correction, not the whole transaction sheet behind it.
    e.stopPropagation();
    cancel();
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    document.removeEventListener('keydown', onKey, true);
    if (picker) { picker.destroy(); picker = null; }
    if (select.isConnected) select.replaceWith(btn);
  };

  const commit = async (value) => {
    if (settled) return;
    settled = true;
    document.removeEventListener('keydown', onKey, true);
    select.disabled = true;
    if (picker) picker.disable();
    try {
      const result = await api.put('/command/update', { ...t, category: value, userId });
      t.category = value;
      if (isIncome) t.incomeCategory = value;
      else t.expenseCategory = value;
      toast(result?.pendingSync ? 'Category saved on this device' : 'Category updated', 'success', result?.pendingSync ? {} : {
        undo: async () => {
          await api.put('/command/update', { ...t, category: current, userId });
          toast('Change undone', 'info');
          onChanged();
        },
      });
      if (picker) { picker.destroy(); picker = null; }
      onDone();
      onChanged();
    } catch (err) {
      if (!select.isConnected) return;
      toast(err.message || 'Could not update category', 'error');
      select.disabled = false;
      if (picker) picker.enable();
      settled = false;
      document.addEventListener('keydown', onKey, true);
    }
  };

  document.addEventListener('keydown', onKey, true);
  select.closest('.modal-overlay')?.addEventListener('overlay-close', cancel, { once: true });

  // A searchable picker beats a hundred-item native dropdown: type to filter.
  if (window.TomSelect) {
    picker = new TomSelect(select, {
      create: false,
      sortField: { field: 'text', direction: 'asc' },
      placeholder: 'Search category…',
      maxOptions: 100,
      onChange: commit,
    });
    picker.focus();
  } else {
    select.focus();
    select.onchange = () => commit(select.value);
    select.onblur = () => setTimeout(cancel, 150);
  }
}

export async function renderTransactions(container) {
  const userId = Auth.getUserId();
  const urlParams = new URLSearchParams(location.search);
  // The list loads by scrolling; always start from the newest page.
  currentPage = 0;
  mergedItems = [];
  lastDesktopDay = null;
  lastMobileDay = null;
  stopInfiniteScroll();
  let reportable = urlParams.get('reportable') === 'true';
  const urlCurrency = urlParams.get('currency');
  const currency = /^[A-Z]{3}$/.test(urlCurrency || '') ? urlCurrency : '';
  const currencies = [...new Set([...CURRENCY_OPTIONS, Auth.getDefaultCurrency(), currency].filter(Boolean))];
  container.innerHTML = `
    ${pageHeader('Money log', '', `<button class="btn btn-primary" id="t-add" title="Add entry (N)">${icon('plus', 'sm')} Add entry</button>`)}
    <div class="toolbar">
      <div class="search-box page-search">${icon('search', 'sm')}<input class="form-input" id="t-search" placeholder="Search by name or note…" aria-label="Search entries" autocomplete="off"></div>
      <button class="btn btn-ghost btn-sm" id="t-filter-btn" aria-haspopup="dialog" aria-controls="t-filter-panel" aria-expanded="false">${icon('filter', 'sm')} Filters</button>
      <button class="btn btn-ghost btn-sm" id="t-export">${icon('download', 'sm')} Export CSV</button>
      <button class="btn btn-ghost btn-sm" id="t-batch-import">${icon('upload', 'sm')} Import statement</button>
      <input type="file" id="t-batch-file" accept=".pdf,.csv" hidden>
    </div>
    <div class="filter-chips" id="t-filter-chips" hidden></div>
    <div class="table-wrap txn-desktop">
      <table>
        <thead><tr><th>Name</th><th>Category</th><th style="text-align:right">Amount</th></tr></thead>
        <tbody id="t-body"><tr><td colspan="3">${skeletonRows(6)}</td></tr></tbody>
      </table>
    </div>
    <div class="txn-mobile" id="t-mobile" aria-live="polite"></div>
    <div class="scroll-sentinel" id="t-sentinel" role="status" aria-live="polite"></div>

    <div class="side-panel-overlay" id="t-filter-overlay" aria-hidden="true" hidden></div>
    <div class="side-panel" id="t-filter-panel" role="dialog" aria-modal="true" aria-labelledby="t-filter-title" hidden inert>
      <div class="side-panel-header">
        <h2 id="t-filter-title">Filters</h2>
        <button class="btn btn-icon btn-ghost" id="t-filter-close" aria-label="Close filters">${icon('close', 'sm')}</button>
      </div>
      <div class="side-panel-body">
        <div class="form-group">
          <label for="t-type-filter">Type</label>
          <select class="form-select" id="t-type-filter" aria-label="Filter by type">
            <option value="">All types</option><option value="INCOME">Money in</option><option value="EXPENSE">Money out</option>
          </select>
        </div>
        <div class="form-group">
          <label for="t-category">Category</label>
          <select class="form-select" id="t-category" aria-label="Filter by category">
            <option value="">All categories</option>
            <optgroup label="Money out">${categoryOptions(EXPENSE_CATS)}</optgroup>
            <optgroup label="Money in">${categoryOptions(INCOME_CATS)}</optgroup>
          </select>
        </div>
        <div class="form-group">
          <label for="t-currency">Currency</label>
          <select class="form-select" id="t-currency">
            <option value="">All currencies</option>
            ${currencies.map(code => `<option value="${escAttr(code)}">${esc(currencyLabel(code))}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="t-group">Group</label>
          <select class="form-select" id="t-group" aria-describedby="t-group-status">
            <option value="">All entries</option>
          </select>
          <p class="meta" id="t-group-status" role="status" hidden></p>
        </div>
        <div class="form-group">
          <label for="t-start">From</label>
          <input class="form-input" id="t-start" type="date" aria-label="Start date">
        </div>
        <div class="form-group">
          <label for="t-end">To</label>
          <input class="form-input" id="t-end" type="date" aria-label="End date">
        </div>
      </div>
      <div class="side-panel-footer">
        <button class="btn btn-secondary" id="t-filter-reset">Reset</button>
        <button class="btn btn-primary" id="t-filter-apply">Apply filters</button>
      </div>
    </div>`;

  const load = () => loadTransactions(userId);
  // A mutation changes pagination boundaries. Never append the old page
  // after saving, even if the user has scrolled several pages down.
  const reloadAfterSave = () => {
    stopInfiniteScroll();
    currentPage = 0;
    return refreshTransactions(userId);
  };
  document.getElementById('t-add').onclick = () => showModal(userId, null, reloadAfterSave);
  document.getElementById('t-export').onclick = () => exportCsv(userId);

  const panel = document.getElementById('t-filter-panel');
  const overlay = document.getElementById('t-filter-overlay');
  const groupSelect = panel.querySelector('#t-group');
  const groupStatus = panel.querySelector('#t-group-status');
  const groupNames = new Map();
  const filterButton = document.getElementById('t-filter-btn');
  let activePanel;
  let groupsRequested = false;
  const openPanel = async () => {
    if (activePanel) return;
    panel.hidden = false;
    panel.removeAttribute('inert');
    overlay.hidden = false;
    panel.classList.add('open');
    overlay.classList.add('open');
    filterButton.setAttribute('aria-expanded', 'true');
    activePanel = showOverlay({
      root: panel, backdrop: overlay, trigger: filterButton,
      initialFocus: () => document.getElementById('t-filter-close'),
      onClose: () => {
        panel.querySelectorAll('input').forEach(input => input._flatpickr?.close());
        panel.querySelectorAll('select').forEach(select => select.tomselect?.close());
        panel.classList.remove('open');
        overlay.classList.remove('open');
        panel.hidden = overlay.hidden = true;
        panel.setAttribute('inert', '');
        filterButton.setAttribute('aria-expanded', 'false');
        activePanel = null;
      },
    });
    if (groupsRequested) return;
    groupsRequested = true;
    groupStatus.hidden = false;
    groupStatus.textContent = 'Loading groups…';
    try {
      const groups = await api.get('/query/groups', { userId });
      if (!panel.isConnected) return;
      for (const group of groups) {
        if (group.currentUserStatus !== 'ACCEPTED') continue;
        const id = String(group.id);
        groupNames.set(id, group.name);
        groupSelect.add(new Option(group.name, id));
      }
      if (groupNames.size) {
        setupGroupSearch(groupSelect);
        groupStatus.hidden = true;
      } else {
        groupStatus.textContent = 'No groups available.';
      }
    } catch {
      groupStatus.textContent = 'Could not load groups.';
      groupsRequested = false;
    }
  };
  const closePanel = () => activePanel?.dismiss();

  if (window.TomSelect) {
    createSearchableSelect(panel.querySelector('#t-type-filter'), {
      searchable: false,
      userOptions: { allowEmptyOption: true, maxOptions: 200 },
    });
    createSearchableSelect(panel.querySelector('#t-currency'), {
      searchable: true,
      searchLabel: 'Search currencies',
      searchPlaceholder: 'Search currencies…',
      userOptions: { allowEmptyOption: true },
    });
  }
  const categorySelect = panel.querySelector('#t-category');
  setupCategorySearch(categorySelect, { allowEmptyOption: true });
  if (window.flatpickr) {
    flatpickr('#t-start', { dateFormat: 'Y-m-d', altInput: true, altFormat: 'j M Y', static: true, onReady: (_, __, fp) => syncFlatpickrA11y(fp) });
    flatpickr('#t-end', { dateFormat: 'Y-m-d', altInput: true, altFormat: 'j M Y', static: true, onReady: (_, __, fp) => syncFlatpickrA11y(fp) });
  }

  const filterIds = {
    type: 't-type-filter', category: 't-category', currency: 't-currency',
    group: 't-group', startDate: 't-start', endDate: 't-end',
  };
  const setFilter = (id, value) => {
    const el = panel.querySelector(`#${id}`);
    if (el.tomselect) el.tomselect.setValue(value, true);
    else if (el._flatpickr) {
      if (value) el._flatpickr.setDate(value, false);
      else el._flatpickr.clear(false);
    } else el.value = value;
  };
  const initialFilters = { ...Object.fromEntries(urlParams), currency };
  for (const key of ['type', 'category', 'currency', 'startDate', 'endDate']) {
    const value = initialFilters[key];
    if (value && (!key.endsWith('Date') || /^\d{4}-\d{2}-\d{2}$/.test(value))) {
      setFilter(filterIds[key], value);
    }
  }
  panel.dataset.reportable = String(reportable && !!panel.querySelector('#t-type-filter').value);
  renderFilterChips();

  filterButton.onclick = openPanel;
  document.getElementById('t-filter-close').onclick = closePanel;
  overlay.onclick = closePanel;

  document.getElementById('t-filter-apply').onclick = () => {
    currentPage = 0;
    syncFilterUrl();
    renderFilterChips();
    load();
    closePanel();
  };
  const resetFilters = () => {
    Object.values(filterIds).forEach(id => setFilter(id, ''));
    reportable = false;
    currentPage = 0;
    syncFilterUrl();
    renderFilterChips();
    load();
    closePanel();
  };

  document.getElementById('t-filter-reset').onclick = resetFilters;
  let debounce;
  document.getElementById('t-search').oninput = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { currentPage = 0; load(); }, 350);
  };

  const pendingScanRaw = localStorage.getItem('pfa_pending_scan');
  if (pendingScanRaw) {
    try {
      const pendingScan = JSON.parse(pendingScanRaw);
      if (pendingScan.owner !== userId) {
        localStorage.removeItem('pfa_pending_scan');
      } else if (pendingScan.groupId === 'PERSONAL') {
        localStorage.removeItem('pfa_pending_scan');
        setTimeout(() => {
          let isoDate = null;
          if (pendingScan.date) {
            isoDate = /^\d{4}-\d{2}-\d{2}$/.test(pendingScan.date)
              ? transactionTime(pendingScan.date, null, new Date(), true)
              : instant(pendingScan.date).toISOString();
          }
          showModal(userId, {
            name: pendingScan.name,
            amount: pendingScan.amount,
            type: pendingScan.type || 'EXPENSE',
            currency: pendingScan.currency || Auth.getDefaultCurrency(),
            description: pendingScan.description,
            category: pendingScan.category,
            createdAt: isoDate,
            recurring: pendingScan.recurring,
            recurringPeriod: pendingScan.recurringPeriod || null,
            transactionKind: pendingScan.transactionKind || 'STANDARD',
            originalTransactionId: pendingScan.originalTransactionId || null,
            subcategory: pendingScan.subcategory || null,
            receiptId: pendingScan.receiptId,
            receiptUrl: pendingScan.receiptUrl
          }, reloadAfterSave);
        }, 100);
      }
    } catch { localStorage.removeItem('pfa_pending_scan'); }
  }

  document.getElementById('t-batch-import').onclick = () => document.getElementById('t-batch-file').click();

  document.getElementById('t-batch-file').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const formData = new FormData();
    formData.append('file', file);

    const btn = document.getElementById('t-batch-import');
    btn.innerHTML = `${icon('loader', 'sm')} Uploading…`;
    btn.disabled = true;

    try {
      const target = encodeURIComponent(Auth.getDefaultCurrency());
      const res = await api.post(`/bill/batch-process/${userId}?targetCurrency=${target}`, formData, { raw: true });
      if (!res.ok) throw new Error('Upload failed');
      toast('Statement uploaded. Extracting entries…', 'info');
      btn.innerHTML = `${icon('loader', 'sm')} Processing…`;
    } catch {
      toast('Could not upload that file. Check it is a PDF or CSV under 10 MB.', 'error');
      btn.innerHTML = `${icon('upload', 'sm')} Import statement`;
      btn.disabled = false;
    }
    e.target.value = '';
  };

  const handleBatchOcr = (e) => {
    const detail = e.detail;
    if (detail.type === 'batch-ocr-completed' && detail.userId === userId) {
      const btn = document.getElementById('t-batch-import');
      if (btn) {
        btn.innerHTML = `${icon('upload', 'sm')} Import statement`;
        btn.disabled = false;
      }
      if (detail.status === 'SUCCESS' && Array.isArray(detail.data) && detail.data.length > 0) {
        showBatchModal(userId, detail.data, reloadAfterSave, detail.receiptId);
      } else {
        toast('No entries were found in that statement.', 'warning');
      }
    }
  };

  window.addEventListener('app-notification', handleBatchOcr);
  window.addEventListener('view-unmount', () => {
    window.removeEventListener('app-notification', handleBatchOcr);
    clearTimeout(debounce);
    destroyOverlayPickers(panel);
  }, { once: true });

  function currentFilters() {
    return Object.fromEntries(Object.entries(filterIds).map(([key, id]) => [
      key, panel.querySelector(`#${id}`).value,
    ]));
  }

  function syncFilterUrl() {
    const url = new URL(location.href);
    const filters = currentFilters();
    if (!filters.type) reportable = false;
    panel.dataset.reportable = String(reportable);
    for (const [key, value] of Object.entries(filters)) {
      if (key === 'group') continue;
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (reportable) url.searchParams.set('reportable', 'true');
    else url.searchParams.delete('reportable');
    history.replaceState(history.state, '', url);
  }

  function renderFilterChips() {
    const chips = document.getElementById('t-filter-chips');
    if (!chips) return;
    const f = currentFilters();
    const labelFor = {
      type: v => ({ INCOME: 'Income', EXPENSE: reportable ? 'Spending' : 'Expense' }[v] || v),
      category: v => formatCategory(v),
      currency: v => v,
      group: v => groupNames.get(v),
      startDate: v => `From ${formatDate(`${v}T00:00:00`)}`,
      endDate: v => `To ${formatDate(`${v}T00:00:00`)}`,
    };
    const entries = Object.entries(f).filter(([, v]) => v);
    chips.hidden = entries.length === 0;
    chips.innerHTML = entries.map(([key, value]) => `
      <span class="filter-chip">${esc(labelFor[key](value))}
        <button type="button" data-clear="${key}" aria-label="Remove ${esc(labelFor[key](value))} filter">${icon('close', 'xs')}</button>
      </span>`).join('') + (entries.length > 1
      ? '<button type="button" class="btn btn-ghost btn-sm" data-clear-all>Clear all filters</button>' : '');
    const clearAll = chips.querySelector('[data-clear-all]');
    if (clearAll) clearAll.onclick = () => {
      resetFilters();
      filterButton.focus();
    };
    chips.querySelectorAll('[data-clear]').forEach(btn => {
      btn.onclick = () => {
        const key = btn.dataset.clear;
        setFilter(filterIds[key], '');
        currentPage = 0;
        syncFilterUrl();
        renderFilterChips();
        load();
      };
    });
  }

  renderFilterChips();
  load();
}

function showBatchModal(userId, transactions, onSuccess, receiptId) {
  const key = receiptId ? `ocr-batch:${receiptId}` : crypto.randomUUID();
  const displayAmount = (t) => {
    return t.amount || 0;
  };
  const tableRows = transactions.map((t, idx) => `
    <tr>
      <td><input type="text" class="form-input" id="b-name-${idx}" value="${escAttr(t.name || '')}"></td>
      <td>
        <select class="form-select" id="b-type-${idx}">
          <option value="EXPENSE" ${t.type === 'EXPENSE' ? 'selected' : ''}>Money out</option>
          <option value="INCOME" ${t.type === 'INCOME' ? 'selected' : ''}>Money in</option>
        </select>
      </td>
      <td><select class="form-select" id="b-kind-${idx}">${[['STANDARD','Income / expense'],['TRANSFER','Transfer'],['INVESTMENT','Savings / investment'],['REFUND','Refund'],['REIMBURSEMENT','Reimbursement']].map(([value,label]) => `<option value="${value}" ${t.transactionKind === value ? 'selected' : ''}>${label}</option>`).join('')}</select></td>
      <td><select class="form-select" id="b-cat-${idx}">${categoryOptions([...new Set([...EXPENSE_CATS, ...INCOME_CATS])], t.category || t.expenseCategory || t.incomeCategory || (t.type === 'INCOME' ? 'OTHER_INCOME' : 'OTHERS'))}</select><input class="form-input" id="b-subcat-${idx}" maxlength="80" aria-label="Subcategory" placeholder="Subcategory (optional)" value="${escAttr(t.subcategory || '')}"></td>
      <td><input type="number" class="form-input" id="b-original-${idx}" min="1" step="1" aria-label="Original expense ID" placeholder="For refund / reimbursement" value="${escAttr(String(t.originalTransactionId || ''))}"></td>
      <td><input type="number" class="form-input" id="b-amt-${idx}" value="${displayAmount(t)}" step="0.01"><span>${esc(t.currency || Auth.getDefaultCurrency())}</span></td>
      <td><input type="date" class="form-input" id="b-date-${idx}" value="${t.date || ''}"></td>
    </tr>
  `).join('');

  const bodyHtml = `
    <p class="modal-section-label">Check the ${transactions.length} extracted ${transactions.length === 1 ? 'entry' : 'entries'} before importing. Refunds and reimbursements need the ID of an existing expense in the same currency; their category follows that expense.</p>
    <div style="max-height:380px;overflow-y:auto;border:1px solid var(--line);border-radius:var(--r-control)">
      <table class="batch-table">
        <thead><tr><th>Name</th><th>Direction</th><th>Treatment</th><th>Category</th><th>Original expense ID</th><th>Amount / currency</th><th>Date</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </div>
  `;

  openModal(`Import ${transactions.length} entries`, bodyHtml, {
    submitLabel: 'Save all',
    size: 'lg',
    onSubmit: async () => {
      const payload = transactions.map((t, idx) => {
        let isoDate = null;
        const parsedDate = document.getElementById(`b-date-${idx}`).value;
        if (parsedDate) {
          // Imports historically treat date-only values as UTC business dates.
          // Keep that policy and reject malformed input instead of using now().
          isoDate = instant(parsedDate.length === 10 ? `${parsedDate}T00:00:00Z` : parsedDate).toISOString();
        }
        return {
          userId,
          name: document.getElementById(`b-name-${idx}`).value,
          amount: parseFloat(document.getElementById(`b-amt-${idx}`).value) || 0,
          type: document.getElementById(`b-type-${idx}`).value,
          currency: t.currency || Auth.getDefaultCurrency(),
          category: document.getElementById(`b-cat-${idx}`).value,
          transactionKind: document.getElementById(`b-kind-${idx}`).value,
          originalTransactionId: Number(document.getElementById(`b-original-${idx}`).value) || null,
          subcategory: document.getElementById(`b-subcat-${idx}`).value.trim() || null,
          recurring: !!t.recurring,
          recurringPeriod: t.recurring ? (t.recurringPeriod || 'MONTHLY') : null,
          description: 'Imported from bank statement',
          createdAt: isoDate
        };
      });
      await api.post('/command/create/bulk', payload, { headers: { 'X-Idempotency-Key': key } });
      toast(`Imported ${payload.length} entries`, 'success');
      await onSuccess();
    }
  });
}

window.addEventListener('mobile-ledger-change', ({ detail }) => {
  if (detail.entriesChanged) refreshTransactions(Auth.getUserId());
});

let liveRefreshTimer = null;
window.addEventListener('varavu-live-update', ({ detail }) => {
  const owner = Auth.getUserId();
  if (!owner || detail?.owner !== owner || !document.getElementById('t-body')) return;
  const entities = detail.entities;
  if (!detail.resync && entities && !['transaction', 'group-expense', 'group-settlement'].some(name => entities.has(name))) return;
  // Search text, filters and loaded pages are read from the DOM, so a refresh
  // keeps them; the scroll position is restored after rendering.
  clearTimeout(liveRefreshTimer);
  liveRefreshTimer = setTimeout(async () => {
    const scrollY = window.scrollY;
    await refreshTransactions(owner);
    if (Math.abs(window.scrollY - scrollY) > 1) window.scrollTo({ top: scrollY, behavior: 'instant' });
  }, 120);
});

function refreshTransactions(userId) {
  return loadTransactions(userId, true);
}

async function loadTransactions(userId, refresh = false) {
  const search = document.getElementById('t-search')?.value.trim();
  const type = document.getElementById('t-type-filter')?.value;
  const category = document.getElementById('t-category')?.value;
  const currencyFilter = document.getElementById('t-currency')?.value;
  const group = document.getElementById('t-group')?.value;
  const start = document.getElementById('t-start')?.value;
  const end = document.getElementById('t-end')?.value;
  const tbody = document.getElementById('t-body');
  if (!tbody) return;
  if (refresh) stopInfiniteScroll();
  const request = ++loadSequence;

  try {
    const params = {
      userId, page: currentPage, size: 8,
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
    };
    if (type) params.type = type;
    if (category) params.category = category;
    if (currencyFilter) params.currency = currencyFilter;
    if (document.getElementById('t-filter-panel')?.dataset.reportable === 'true') params.reportable = true;
    if (group) params.groupId = group;
    if (start) params.startDate = start;
    if (end) params.endDate = end;

    const fetchPage = page => search
      ? api.get('/query/search', { ...params, page, q: search })
      : api.get('/query/entries', { ...params, page });
    const pages = refresh && params.page > 0
      ? await Promise.all(Array.from({ length: params.page + 1 }, (_, page) => fetchPage(page)))
      : [await fetchPage(params.page)];

    if (request !== loadSequence || !tbody.isConnected) return;
    const pageItems = [...new Map(pages.flatMap(result => (result.content || [])
      .map(entry => [String(entry.id), entry]))).values()];
    totalPages = pages[0].totalPages || 1;
    if (refresh) currentPage = Math.min(params.page, totalPages - 1);
    const replace = refresh || params.page === 0;
    const known = new Set(mergedItems.map(item => String(item.id)));
    const newItems = replace ? pageItems : pageItems.filter(item => !known.has(String(item.id)));
    mergedItems = replace ? pageItems : mergedItems.concat(newItems);
    const items = mergedItems;

    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="3">${emptyState('receipt', 'No entries found', 'Add an entry or adjust your filters.')}</td></tr>`;
      const mobile = document.getElementById('t-mobile');
      if (mobile) mobile.innerHTML = emptyState('receipt', 'No entries found', 'Add an entry or adjust your filters.');
    } else if (replace) {
      const currency = Auth.getDefaultCurrency();
      const groups = groupByDay(items);
      tbody.innerHTML = [...groups.entries()]
        .map(([key, rows]) => desktopDayHtml(key, rows, currency, userId)).join('');
      wireDesktopTxnRows([...tbody.querySelectorAll('.txn-row')], userId);
      wireLedgerGroupLinks(tbody);
      const keys = [...groups.keys()];
      lastDesktopDay = keys.length ? keys[keys.length - 1] : null;
      renderMobileTransactions(items, currency, userId);
    } else if (newItems.length) {
      const currency = Auth.getDefaultCurrency();
      appendDesktopTransactions(newItems, items, currency, userId);
      appendMobileTransactions(newItems, items, currency, userId);
    }
    updateScrollFooter(userId);
    startInfiniteScroll(userId);
  } catch (err) {
    if (request !== loadSequence || !tbody.isConnected) return;
    tbody.innerHTML = `<tr><td colspan="3" style="text-align:center;padding:40px;color:var(--neg)">${esc(err.message)}</td></tr>`;
    const mobile = document.getElementById('t-mobile');
    if (mobile) mobile.textContent = err.message;
    updateScrollFooter(userId);
  }
}

function wireLedgerGroupLinks(container) {
  container.querySelectorAll('.txn-group-link').forEach(link => {
    link.onclick = event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
      event.preventDefault();
      window.navigateTo('split', { query: link.search });
    };
  });
}

function groupByDay(items) {
  const groups = new Map();
  for (const t of items) {
    const key = isoDay(t.createdAt);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  return groups;
}

function desktopTxnRowHtml(t, currency, userId) {
  const isIncome = t.type === 'INCOME';
  const shown = displayAmountFor(t, currency);
  const signedAmount = isIncome ? shown.amount : -shown.amount;
  const amount = formatMoney(signedAmount, shown.currency);
  const settlement = isSettlementRow(t);

  // A split row names the group and what the number means. The API
  // resolves groupName/groupId/totalAmount/myShare from the link table.
  const isSplit = !!(t.groupName || t.groupId);
  const total = t.totalAmount != null ? Number(t.totalAmount) : null;
  const subParts = [];
  if (transactionKindLabel(t)) subParts.push(esc(transactionKindLabel(t)));
  if (settlement) subParts.push(esc(settlementGroup(t) || 'Settlement'));
  else if (isSplit) subParts.push(`Your share${total != null ? ` of ${formatMoney(total, currency)}` : ''}`);
  else if (t.description) subParts.push(esc(humanizeSystemText(t.description)));
  if (isSplit && t.groupName) {
    const groupQuery = t.groupId ? `?group=${encodeURIComponent(t.groupId)}` : '';
    subParts.push(`<a href="/split${groupQuery}" class="txn-group-link">${esc(t.groupName)}</a>`);
  }
  if (shown.secondary) subParts.push(`<span class="amount-hint">${esc(shown.secondary)}</span>`);

  const receipt = t.receiptUrl
    ? `<button type="button" class="attach-btn" data-receipt="${escAttr(t.receiptUrl)}" aria-label="Open receipt" title="Open receipt">${icon('paperclip', 'sm')}</button>`
    : '';
  const recurring = t.recurring
    ? `<span class="txn-tag" title="Recurring">${icon('repeat', 'xs')} ${esc(titleCase(t.recurringPeriod || 'Recurring'))}</span>`
    : '';
  const title = settlement ? settlementTitle(t, userId) : humanizeNamesIn(t.name || 'Entry');
  const categoryCell = settlement
    ? `<span class="chip chip--neutral">Settlement</span>`
    : categoryDisplayHtml(t);

  return `<tr data-txn='${escAttr(JSON.stringify(t))}' class="txn-row ${settlement ? 'is-settlement' : ''}" style="cursor:pointer">
    <td>
      <div class="txn-row-main">
        <div class="txn-row-text">
          <div class="txn-name"><button type="button" class="ledger-detail">${esc(title)}</button>${receipt}${recurring}</div>
          ${subParts.length ? `<div class="txn-sub">${subParts.join(' · ')}</div>` : ''}
        </div>
      </div>
    </td>
    <td>${categoryCell}</td>
    <td class="amount-cell"><span class="amount ${signedAmount < 0 ? 'amount--neg' : isIncome ? 'amount--pos' : ''}" style="display:inline-flex">${amount}</span></td>
  </tr>`;
}

function desktopDayHtml(key, rows, currency, userId) {
  const dayTotal = formatNativeTotals(rows, currency);
  return `
    <tr class="ledger-day-row"><td colspan="3"><span title="${esc(dateTooltip(`${key}T00:00:00`))}">${esc(formatDayLabel(key))}</span><span class="day-total">${esc(dayTotal)}</span></td></tr>
    ${rows.map(t => desktopTxnRowHtml(t, currency, userId)).join('')}`;
}

function mobileTxnRowHtml(t, currency, userId) {
  const isIncome = t.type === 'INCOME';
  const cat = txCategory(t);
  const settlement = isSettlementRow(t);
  const shown = displayAmountFor(t, currency);
  const signedAmount = isIncome ? shown.amount : -shown.amount;
  const amount = formatMoney(signedAmount, shown.currency);
  const title = settlement ? settlementTitle(t, userId) : humanizeNamesIn(t.name || 'Entry');
  const groupLink = t.groupId && t.groupName
    ? ` · <a href="/split?group=${encodeURIComponent(t.groupId)}" class="txn-group-link">${esc(t.groupName)}</a>` : '';
  const sub = settlement
    ? esc(settlementGroup(t) || 'Settlement')
    : `${categoryDisplayHtml(t, { dot: false })}${transactionKindLabel(t) ? ` · ${esc(transactionKindLabel(t))}` : ''}${shown.secondary ? ` · ${esc(shown.secondary)}` : ''}`;
  return `
    <div class="ledger-row ${settlement ? 'is-settlement' : ''}" data-txn-id="${esc(String(t.id || ''))}">
      ${settlement
        ? `<span class="row-icon">${icon('arrow-right', 'sm')}</span>`
        : categoryIconHtml(cat)}
      <div class="ledger-name">
        <button type="button" class="ledger-detail txn-title">${esc(title)}</button>
        <div class="txn-sub">${sub}${groupLink}${t.pendingSync ? ' · Pending sync' : ''}</div>
      </div>
      ${t.receiptUrl ? `<button type="button" class="attach-btn" data-receipt="${escAttr(t.receiptUrl)}" aria-label="Open receipt">${icon('paperclip', 'sm')}</button>` : ''}
      <span class="ledger-amount ${signedAmount < 0 ? 'is-neg' : isIncome ? 'is-pos' : ''}">${amount}</span>
    </div>`;
}

function mobileDayHtml(key, rows, currency, userId) {
  const dayTotal = formatNativeTotals(rows, currency);
  return `<div class="ledger-day"><span title="${esc(dateTooltip(`${key}T00:00:00`))}">${esc(formatDayLabel(key))}</span><span class="day-total">${esc(dayTotal)}</span></div>${rows.map(t => mobileTxnRowHtml(t, currency, userId)).join('')}`;
}

function wireDesktopTxnRows(rows, userId) {
  const detailButtons = rows.map(row => row.querySelector('.ledger-detail')).filter(Boolean);
  detailButtons.forEach((button, index) => {
    const tr = button.closest('[data-txn]');
    const open = () => openTransactionDetailsModal(JSON.parse(tr.dataset.txn), userId, { trigger: button });
    button.onclick = open;
    tr.onclick = event => {
      if (!event.defaultPrevented && !event.target.closest('button, a, input, select')) open();
    };
    button.onkeydown = event => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      detailButtons[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    };
  });
  rows.forEach(row => {
    row.querySelectorAll('[data-receipt]').forEach(btn => {
      btn.onclick = (e) => { e.stopPropagation(); window.openReceiptLightbox(btn.dataset.receipt); };
    });
  });
}

/** Wire only rows whose entries are in `items`; already-wired rows are left alone. */
function wireMobileTxnRows(el, items, userId) {
  const byId = new Map(items.map(item => [String(item.id), item]));
  el.querySelectorAll('[data-txn-id]').forEach(row => {
    const entry = byId.get(row.dataset.txnId);
    if (!entry) return;
    const button = row.querySelector('.ledger-detail');
    button.onclick = () => openTransactionDetailsModal(entry, userId, { trigger: button });
    row.onclick = event => {
      if (!event.defaultPrevented && !event.target.closest('button, a')) button.click();
    };
    const receipt = row.querySelector('[data-receipt]');
    if (receipt) receipt.onclick = () => window.openReceiptLightbox(receipt.dataset.receipt);
  });
  wireLedgerGroupLinks(el);
}

/** The phone layout: same rows, no sideways scrolling. */
function renderMobileTransactions(items, currency, userId) {
  const el = document.getElementById('t-mobile');
  if (!el) return;
  const entries = [...groupByDay(items).entries()];
  el.innerHTML = entries.map(([key, rows]) => mobileDayHtml(key, rows, currency, userId)).join('');
  lastMobileDay = entries.length ? entries[entries.length - 1][0] : null;
  wireMobileTxnRows(el, items, userId);
}

function appendDesktopTransactions(newItems, allItems, currency, userId) {
  const tbody = document.getElementById('t-body');
  if (!tbody) return;
  const entries = [...groupByDay(newItems).entries()];
  if (!entries.length) return;
  const [firstKey, firstRows] = entries[0];
  let html = '';
  if (firstKey === lastDesktopDay) {
    // The page boundary fell inside a day: extend its block and refresh the
    // day total from every row loaded for that day.
    const headers = tbody.querySelectorAll('.ledger-day-row');
    const total = headers[headers.length - 1]?.querySelector('.day-total');
    if (total) total.textContent = formatNativeTotals(
      allItems.filter(t => isoDay(t.createdAt) === firstKey), currency);
    html += firstRows.map(t => desktopTxnRowHtml(t, currency, userId)).join('');
  } else {
    html += desktopDayHtml(firstKey, firstRows, currency, userId);
  }
  for (const [key, rows] of entries.slice(1)) html += desktopDayHtml(key, rows, currency, userId);
  const renderedRows = tbody.querySelectorAll('.txn-row').length;
  tbody.insertAdjacentHTML('beforeend', html);
  lastDesktopDay = entries[entries.length - 1][0];
  wireDesktopTxnRows([...tbody.querySelectorAll('.txn-row')].slice(renderedRows), userId);
  wireLedgerGroupLinks(tbody);
}

function appendMobileTransactions(newItems, allItems, currency, userId) {
  const el = document.getElementById('t-mobile');
  if (!el) return;
  const entries = [...groupByDay(newItems).entries()];
  if (!entries.length) return;
  const [firstKey, firstRows] = entries[0];
  let html = '';
  if (firstKey === lastMobileDay) {
    const days = el.querySelectorAll('.ledger-day');
    const total = days[days.length - 1]?.querySelector('.day-total');
    if (total) total.textContent = formatNativeTotals(
      allItems.filter(t => isoDay(t.createdAt) === firstKey), currency);
    html += firstRows.map(t => mobileTxnRowHtml(t, currency, userId)).join('');
  } else {
    html += mobileDayHtml(firstKey, firstRows, currency, userId);
  }
  for (const [key, rows] of entries.slice(1)) html += mobileDayHtml(key, rows, currency, userId);
  el.insertAdjacentHTML('beforeend', html);
  lastMobileDay = entries[entries.length - 1][0];
  wireMobileTxnRows(el, newItems, userId);
}

export function addPersonalTransaction(userId, onSaved, initial = null) {
  return showModal(userId, initial, onSaved);
}

async function showModal(userId, existing, onDone, originalExpense = null) {
  const originals = new Map();
  if (originalExpense) originals.set(String(originalExpense.id), originalExpense);
  let originalPage = 0;
  let originalQuery = '';
  let originalLoaded = false;
  let originalRequest = 0;
  const receiptId = existing?.receiptId || null;
  const createKey = receiptId ? `ocr-confirm:${receiptId}` : crypto.randomUUID();
  const isEdit = !!(existing && existing.id);
  const recoveryTitle = originalExpense && (existing.transactionKind === 'REFUND' ? 'Record purchase refund' : 'Record expense reimbursement');
  const submitLabel = isEdit ? 'Save changes' : recoveryTitle || 'Add entry';
  const initialDate = localDate(existing?.createdAt || new Date());
  let capturedDate;
  let capturedTime;
  const hasReceipt = !!(existing?.receiptUrl);

  openModal(isEdit ? 'Edit entry' : recoveryTitle || 'Add entry', `
    <form id="txn-form" class="expense-form">
      <div class="form-row">
        <div class="form-group" style="flex:2"><label for="m-name">Name</label><input class="form-input" id="m-name" name="name" maxlength="100" required value="${escAttr(existing?.name || '')}" placeholder="e.g. Grocery store"></div>
        <div class="form-group" style="flex:1"><label for="m-amount">Amount</label><input class="form-input" id="m-amount" name="amount" type="text" inputmode="decimal" required value="${escAttr(existing?.amount ?? '')}" placeholder="0.00"></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label for="m-type">Type</label>
          <select class="form-select" id="m-type" required>
            <option value="EXPENSE" ${existing?.type !== 'INCOME' ? 'selected' : ''}>Money out</option>
            <option value="INCOME" ${existing?.type === 'INCOME' ? 'selected' : ''}>Money in</option>
          </select>
        </div>
        <div class="form-group"><label for="m-date">Date</label><input class="form-input" id="m-date" type="date" value="${initialDate}"></div>
      </div>
      <div class="form-group">
        <label for="m-kind">Treatment</label>
        <select class="form-select" id="m-kind">
          ${[['STANDARD', 'Income / expense'], ['TRANSFER', 'Transfer / borrowing / repayment'], ['INVESTMENT', 'Savings / investment'], ['REFUND', 'Purchase refund'], ['REIMBURSEMENT', 'Expense reimbursement']].map(([value, label]) => `<option value="${value}" ${existing?.transactionKind === value ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
        <p class="meta" id="m-kind-help" aria-live="polite"></p>
      </div>
      <fieldset class="form-group recovery-expense" id="m-original-group" hidden>
        <legend>Original expense</legend>
        <label for="m-original-search">Find an expense by name or note</label>
        <div class="form-row"><input class="form-input" type="search" id="m-original-search" placeholder="Search expenses"><button type="button" class="btn btn-secondary" id="m-original-find">Search</button></div>
        <label for="m-original">Original expense</label>
        <select class="form-select" id="m-original" data-native-select aria-describedby="m-original-status"><option value="">Choose an expense…</option></select>
        <p class="meta" id="m-original-status" role="status"></p>
        <button type="button" class="btn btn-ghost btn-sm" id="m-original-more" hidden>Load more expenses</button>
      </fieldset>
      <div class="form-group" id="m-cat-group">
        <label for="m-cat">Category</label>
        <select class="form-select" id="m-cat" required></select>
        <p class="meta" id="m-cat-help" aria-live="polite"></p>
      </div>
      <details class="expense-options" ${hasReceipt || existing?.recurring || existing?.subcategory || existing?.description ? 'open' : ''}>
        <summary>Currency, notes and receipt</summary>
        <div class="form-group"><label for="m-currency">Currency</label><select class="form-select" id="m-currency" required>${currencyOptionHtml(existing?.currency || Auth.getDefaultCurrency())}</select></div>
        <div class="form-group">
          <label for="m-subcategory">Subcategory <span class="meta">(optional)</span></label>
          <input class="form-input" id="m-subcategory" list="m-category-items" maxlength="80" value="${escAttr(existing?.subcategory || '')}">
          <datalist id="m-category-items"></datalist>
        </div>
        <div class="form-group"><label for="m-desc">Note <span class="meta">(optional)</span></label><textarea class="form-textarea" id="m-desc" name="description" maxlength="500" placeholder="Add a note…" style="min-height:64px">${esc(existing?.description || '')}</textarea></div>
        <div class="form-row" style="align-items:center;gap:var(--s4)">
          <div class="form-check">
            <input type="checkbox" id="m-recurring" ${existing?.recurring ? 'checked' : ''}>
            <label for="m-recurring">Recurring</label>
          </div>
          <div class="form-group" id="m-rec-period-group" style="display:${existing?.recurring ? 'block' : 'none'};margin-bottom:0;flex:1">
            <select class="form-select" id="m-recurring-period">
              <option value="DAILY" ${existing?.recurringPeriod === 'DAILY' ? 'selected' : ''}>Daily</option>
              <option value="WEEKLY" ${existing?.recurringPeriod === 'WEEKLY' ? 'selected' : ''}>Weekly</option>
              <option value="MONTHLY" ${existing?.recurringPeriod === 'MONTHLY' || !existing?.recurringPeriod ? 'selected' : ''}>Monthly</option>
              <option value="YEARLY" ${existing?.recurringPeriod === 'YEARLY' ? 'selected' : ''}>Yearly</option>
            </select>
          </div>
        </div>

        <div class="form-group" style="margin-top:4px">
          <label>Receipt or bill</label>
          <div id="m-receipt-preview" class="receipt-preview-wrap" style="display:${hasReceipt ? 'block' : 'none'}">
            ${hasReceipt ? `<img src="${escAttr(safeImageUrl(existing.receiptUrl))}" alt="Receipt"><button type="button" class="receipt-remove" id="m-receipt-remove" aria-label="Remove receipt">×</button>` : ''}
          </div>
          <label id="m-receipt-upload" class="receipt-upload-zone" style="display:${hasReceipt ? 'none' : 'flex'}" for="m-receipt-file">
            ${icon('upload', 'sm')}
            <span class="upload-label">Choose a receipt</span>
            <span class="upload-hint">Image or PDF, up to 10 MB</span>
            <input type="file" id="m-receipt-file" accept="image/*,application/pdf">
          </label>
          <input type="hidden" id="m-receipt-url" value="${escAttr(existing?.receiptUrl || '')}">
        </div>
      </details>
      <div id="m-conflict-banner" class="conflict-banner" role="alert" hidden></div>
      ${modalActions('Cancel', submitLabel)}
    </form>`, {
    onSubmit: async () => {
      const nameVal = document.getElementById('m-name').value.trim();
      if (!nameVal) throw new Error('Name is required');
      if (nameVal.length > 100) throw new Error('Name cannot exceed 100 characters');
      const rawAmount = document.getElementById('m-amount').value.trim();
      if (!/^\d+(?:\.\d{1,2})?$/.test(rawAmount)) {
        throw new Error('Use a nonnegative amount with at most two decimal places');
      }
      const amount = parseFloat(rawAmount);
      if (amount <= 0) throw new Error('Amount must be greater than zero');
      if (amount > 9999999999.99) throw new Error('Amount exceeds 9,999,999,999.99');

      const type = document.getElementById('m-type').value;
      const recurring = document.getElementById('m-recurring').checked;
      const dateVal = document.getElementById('m-date').value;
      if (capturedDate !== dateVal) {
        capturedTime = transactionTime(dateVal, existing?.createdAt, new Date(), !!receiptId);
        capturedDate = dateVal;
      }

      const submitBtn = document.querySelector('#txn-form button[type="submit"]');
      const fileInput = document.getElementById('m-receipt-file');
      if (fileInput && fileInput.files.length > 0) {
        submitBtn.disabled = true;
        const originalText = submitBtn.textContent;
        submitBtn.innerHTML = '<span class="spinner"></span> Uploading…';
        try {
          const fd = new FormData();
          fd.append('file', fileInput.files[0]);
          const upRes = await api.upload(`/receipt/upload/${userId}`, fd);
          if (upRes && upRes.url) document.getElementById('m-receipt-url').value = upRes.url;
        } catch (e) {
          toast('Could not upload the receipt: ' + e.message, 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = originalText;
          return;
        }
        submitBtn.textContent = originalText;
      }

      const payload = {
        userId,
        name: nameVal,
        amount,
        type,
        currency: document.getElementById('m-currency').value.toUpperCase(),
        description: document.getElementById('m-desc').value,
        category: document.getElementById('m-cat').value,
        transactionKind: document.getElementById('m-kind').value,
        originalTransactionId: ['REFUND', 'REIMBURSEMENT'].includes(document.getElementById('m-kind').value)
          ? Number(document.getElementById('m-original').value) || null : null,
        subcategory: document.getElementById('m-subcategory').value.trim() || null,
        recurring,
        recurringPeriod: recurring ? document.getElementById('m-recurring-period').value : null,
        createdAt: capturedTime,
        receiptUrl: document.getElementById('m-receipt-url').value || null
      };

      if (isEdit) {
        payload.id = existing.id;
        if (!existing.pendingSync) payload.updatedAt = existing.updatedAt ?? null;
        const result = await api.put('/command/update', payload);
        toast(result?.pendingSync ? 'Saved on this device' : 'Saved', 'success');
      } else {
        const result = await api.post('/command/create', payload, {
          headers: { 'X-Idempotency-Key': createKey },
          receiptId,
        });
        toast(result?.pendingSync ? 'Saved on this device' : 'Entry added', 'success');
      }
      await onDone();
    }
  });

  if (isEdit) {
    const banner = document.getElementById('m-conflict-banner');
    const overlayEl = banner?.closest('.modal-overlay');
    const onLive = ({ detail }) => {
      if (!banner?.isConnected || detail?.owner !== userId) return;
      const hit = (detail.events || []).find(item => item?.entity === 'transaction' && String(item.entityId) === String(existing.id));
      if (!hit) return;
      banner.hidden = false;
      const submit = document.querySelector('#txn-form button[type="submit"]');
      if (hit.operation === 'delete') {
        if (submit) submit.disabled = true;
        banner.innerHTML = `<p class="conflict-banner-text">This entry was deleted on another device.</p>
          <div class="conflict-banner-actions"><button type="button" class="btn btn-secondary btn-sm" data-copy>Copy draft</button>
          <button type="button" class="btn btn-ghost btn-sm" data-close>Close</button></div>`;
        banner.querySelector('[data-copy]').onclick = async () => {
          const draft = [document.getElementById('m-name')?.value, document.getElementById('m-amount')?.value, document.getElementById('m-desc')?.value].filter(Boolean).join(' · ');
          try { await navigator.clipboard?.writeText?.(draft); } catch { /* optional */ }
          toast('Draft copied', 'info');
        };
        banner.querySelector('[data-close]').onclick = () => overlayEl?.querySelector('.modal-close')?.click();
      } else {
        banner.innerHTML = `<p class="conflict-banner-text">This entry was updated on another device.</p>
          <div class="conflict-banner-actions"><button type="button" class="btn btn-secondary btn-sm" data-review>Review changes</button>
          <button type="button" class="btn btn-ghost btn-sm" data-keep>Keep editing</button></div>`;
        banner.querySelector('[data-keep]').onclick = () => { banner.hidden = true; };
        banner.querySelector('[data-review]').onclick = async () => {
          const latest = await api.get(`/query/entries/${existing.id}`, { userId }).catch(() => null);
          if (!banner.isConnected) return;
          banner.querySelector('.conflict-banner-text').textContent = latest
            ? `Latest saved: ${latest.name} · ${formatMoney(latest.amount, latest.currency)}`
            : 'This entry is no longer available.';
        };
      }
    };
    window.addEventListener('varavu-live-update', onLive);
    overlayEl?.addEventListener('overlay-close', () => window.removeEventListener('varavu-live-update', onLive), { once: true });
  }

  document.getElementById('m-receipt-remove')?.addEventListener('click', () => clearReceiptPreview());

  const receiptFile = document.getElementById('m-receipt-file');
  if (receiptFile) {
    receiptFile.addEventListener('change', () => {
      const file = receiptFile.files[0];
      if (!file) return;
      const preview = document.getElementById('m-receipt-preview');
      const uploadZone = document.getElementById('m-receipt-upload');
      const isPdf = file.type === 'application/pdf';
      const isImage = file.type.startsWith('image/');

      let previewContent = '';
      let objectUrl = null;

      if (isImage) {
        objectUrl = URL.createObjectURL(file);
        previewContent = `<img src="${escAttr(objectUrl)}" alt="Receipt preview">`;
      } else if (isPdf) {
        previewContent = `<div class="receipt-pdf-preview">${icon('document', 'lg')}<span>${esc(file.name)}</span><small>PDF document</small></div>`;
      } else {
        previewContent = `<div class="receipt-file-preview">${icon('file', 'lg')}<span>${esc(file.name)}</span><small>${esc(file.type || 'File')}</small></div>`;
      }

      preview.innerHTML = `${previewContent}<button type="button" class="receipt-remove" id="m-receipt-remove" aria-label="Remove receipt">×</button>`;
      preview.style.display = 'block';
      uploadZone.style.display = 'none';
      document.getElementById('m-receipt-url').value = '';

      document.getElementById('m-receipt-remove').onclick = () => {
        receiptFile.value = '';
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        clearReceiptPreview();
      };
    });
  }

  function clearReceiptPreview() {
    document.getElementById('m-receipt-preview').style.display = 'none';
    document.getElementById('m-receipt-upload').style.display = 'flex';
    document.getElementById('m-receipt-url').value = '';
    const fileInput = document.getElementById('m-receipt-file');
    if (fileInput) fileInput.value = '';
  }

  const recCheckbox = document.getElementById('m-recurring');
  const recGroup = document.getElementById('m-rec-period-group');
  recCheckbox.onchange = () => { recGroup.style.display = recCheckbox.checked ? 'block' : 'none'; };

  const isRecovery = () => ['REFUND', 'REIMBURSEMENT'].includes(document.getElementById('m-kind').value);
  const setCategoryHelp = () => {
    const category = document.getElementById('m-cat').value;
    const items = CATEGORY_ITEMS[category] || [];
    document.getElementById('m-cat-help').textContent = CATEGORY_HELP[category] || '';
    document.getElementById('m-category-items').innerHTML = items.map(item => `<option value="${escAttr(item)}"></option>`).join('');
    document.getElementById('m-subcategory').placeholder = items.length ? `e.g. ${items.slice(0, 3).join(', ')}` : 'Enter a label';
  };
  const selectOriginal = () => {
    const original = originals.get(document.getElementById('m-original').value);
    const cat = document.getElementById('m-cat');
    const category = original && (txCategory(original) || 'OTHERS');
    cat.innerHTML = category ? categoryOptions([category], category) : '<option value="">Follows the original expense</option>';
    const currency = document.getElementById('m-currency');
    const currencyValue = original?.currency || existing?.currency || Auth.getDefaultCurrency();
    if (currency.tomselect) currency.tomselect.setValue(currencyValue, true);
    else currency.value = currencyValue;
    document.getElementById('m-subcategory').value = original?.subcategory || '';
    setCategoryHelp();
  };
  const renderOriginals = (selected) => {
    const select = document.getElementById('m-original');
    select.innerHTML = '<option value="">Choose an expense…</option>' + [...originals.values()].map(t =>
      `<option value="${escAttr(String(t.id))}">${esc(`${t.name} · ${formatMoney(t.amount, t.currency)} · ${formatServerDate(t.createdAt)}`)}</option>`).join('');
    if (selected && originals.has(String(selected))) select.value = String(selected);
    selectOriginal();
  };
  const loadOriginals = async (reset = false) => {
    if (!isRecovery()) return;
    const token = ++originalRequest;
    const select = document.getElementById('m-original');
    const selected = select.value || existing?.originalTransactionId;
    if (reset) { originalPage = 0; }
    const status = document.getElementById('m-original-status');
    status.textContent = 'Loading expenses…';
    document.getElementById('m-original-more').disabled = true;
    try {
      const params = { userId, page: originalPage, size: 50, type: 'EXPENSE' };
      const result = originalQuery
        ? await api.get('/query/search', { ...params, q: originalQuery })
        : await api.get('/query/entries', params);
      if (token !== originalRequest || !select.isConnected || !isRecovery()) return;
      const selectedExpense = originals.get(String(selected));
      if (reset) {
        originals.clear();
        if (selectedExpense) originals.set(String(selected), selectedExpense);
      }
      for (const t of result.content || []) {
        if (t.type === 'EXPENSE' && !t.groupId && !MOVEMENT_CATS.includes(txCategory(t))
            && !['TRANSFER', 'INVESTMENT', 'REFUND', 'REIMBURSEMENT'].includes(t.transactionKind)) originals.set(String(t.id), t);
      }
      if (selected && String(selected) === String(existing?.originalTransactionId) && !originals.has(String(selected))) {
        const original = await api.get(`/query/entries/${selected}`, { userId });
        if (token !== originalRequest || !select.isConnected || !isRecovery()) return;
        originals.set(String(original.id), original);
      }
      renderOriginals(selected);
      originalLoaded = true;
      originalPage++;
      document.getElementById('m-original-more').hidden = originalPage >= (result.totalPages || 1);
      status.textContent = originals.size ? 'The category and currency follow the original expense.' : 'No eligible expenses found. Try another search.';
    } catch (err) {
      if (token === originalRequest && status.isConnected) status.textContent = err.message || 'Could not load expenses. Try again.';
    } finally {
      if (token === originalRequest && select.isConnected) document.getElementById('m-original-more').disabled = false;
    }
  };
  const updateCats = () => {
    const kind = document.getElementById('m-kind').value;
    const recovery = isRecovery();
    const typeSelect = document.getElementById('m-type');
    if (recovery) {
      if (typeSelect.tomselect) typeSelect.tomselect.setValue('INCOME', true);
      else typeSelect.value = 'INCOME';
    }
    const currencySelect = document.getElementById('m-currency');
    for (const select of [typeSelect, currencySelect]) {
      if (select.tomselect) {
        if (recovery) select.tomselect.disable();
        else select.tomselect.enable();
      } else select.disabled = recovery;
    }
    const type = typeSelect.value;
    const catSelect = document.getElementById('m-cat');
    const previous = catSelect.value || (existing?.type === type ? txCategory(existing) : null);
    const cats = transactionCategories(type, kind);
    const sel = cats.includes(previous) ? previous : cats.includes(type === 'INCOME' ? 'OTHER_INCOME' : 'OTHERS') ? (type === 'INCOME' ? 'OTHER_INCOME' : 'OTHERS') : cats[0];
    if (catSelect.tomselect) catSelect.tomselect.destroy();
    catSelect.disabled = recovery;
    replaceCategoryOptions(catSelect, cats, sel);
    setupCategorySearch(catSelect);
    document.getElementById('m-original-group').hidden = !recovery;
    document.getElementById('m-original').required = recovery;
    document.getElementById('m-subcategory').disabled = recovery;
    recCheckbox.disabled = recovery;
    if (recovery) { recCheckbox.checked = false; recGroup.style.display = 'none'; }
    document.getElementById('m-kind-help').textContent = recovery
      ? 'An incoming payment that reduces spending in the original category; it does not count as earnings.'
      : ['TRANSFER', 'INVESTMENT'].includes(kind)
        ? 'Excluded from earned income and spending. Choose Money in for incoming money or Money out for outgoing money.'
        : 'Counts toward earned income or spending. Record credit card repayments and money moved to savings using the matching treatment.';
    setCategoryHelp();
    if (recovery) {
      renderOriginals(document.getElementById('m-original').value || existing?.originalTransactionId);
      if (!originalLoaded) loadOriginals();
    }
  };
  updateCats();
  document.getElementById('m-type').onchange = updateCats;
  document.getElementById('m-kind').onchange = updateCats;
  document.getElementById('m-cat').onchange = setCategoryHelp;
  document.getElementById('m-original').onchange = selectOriginal;
  document.getElementById('m-original-more').onclick = () => loadOriginals();
  document.getElementById('m-original-find').onclick = () => {
    originalQuery = document.getElementById('m-original-search').value.trim();
    loadOriginals(true);
  };
  document.getElementById('m-original-search').onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('m-original-find').click(); }
  };
}

async function editTransaction(userId, id, onChanged = () => refreshTransactions(userId)) {
  try {
    const t = await api.get(`/query/entries/${id}`, { userId });
    showModal(userId, t, onChanged);
  } catch (err) { toast(err.message, 'error'); }
}

async function deleteTransaction(userId, id, rowElement) {
  if (!(await confirmModal('Delete entry', 'This entry will be removed permanently. This cannot be undone.', 'Delete'))) return;
  if (rowElement) { rowElement.style.opacity = '0.3'; }
  try {
    const result = await api.delete(`/command/delete/${id}`, { userId }, { id });
    toast(result?.pendingSync ? 'Deletion pending sync' : 'Deleted', 'success');
    if (rowElement) rowElement.remove();
    refreshTransactions(userId);
  } catch (err) {
    if (rowElement) rowElement.style.opacity = '1';
    toast(err.message, 'error');
  }
}

async function exportCsv(userId) {
  try {
    const res = await api.raw('GET', '/query/entries/export', { params: { userId } });
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'transactions.csv';
    a.click();
    toast('CSV downloaded', 'success');
  } catch (err) { toast(err.message, 'error'); }
}

export async function openTransactionDetailsModal(t, userId, { trigger, onChanged = () => refreshTransactions(userId) } = {}) {
  if (!t || (trigger && trigger.getAttribute('aria-busy') === 'true')) return;
  trigger?.setAttribute('aria-busy', 'true');
  try {
    t = await api.get(`/query/entries/${t.id}`, { userId });
  } catch (err) {
    toast(err.message, 'error');
    return;
  } finally {
    trigger?.removeAttribute('aria-busy');
  }
  if (trigger && !trigger.isConnected) return;

  const isIncome = t.type === 'INCOME';
  const shown = displayAmountFor(t, Auth.getDefaultCurrency());
  const currency = shown.currency;
  const cat = t.expenseCategory || t.incomeCategory || t.category || '';
  const signedAmount = isIncome ? shown.amount : -shown.amount;

  const { overlay, close } = openModal('Entry', `
    <div class="modal-amount-hero">
      <div class="amount-value ${signedAmount < 0 ? 'amount--neg' : isIncome ? 'amount--pos' : ''}">${formatMoney(signedAmount, currency)}</div>
      ${shown.secondary ? `<div class="amount-secondary">${esc(shown.secondary)}</div>` : ''}
      <div class="amount-name">${esc(humanizeNamesIn(t.name))}</div>
      <div class="amount-date">${esc(formatServerDateTime(t.createdAt))}</div>
    </div>

    <div class="modal-detail-panel">
      <div class="modal-detail-row"><span class="detail-label">Type</span><span class="detail-value">${esc(transactionKindLabel(t) || (isIncome ? 'Income' : 'Expense'))}</span></div>
      <div class="modal-detail-row">
        <span class="detail-label">Category</span>
        <span class="detail-value" id="m-detail-cat">${isSettlementRow(t) ? esc(formatCategory(cat)) : categoryButtonHtml(t)}</span>
      </div>
      ${t.subcategory ? `<div class="modal-detail-row"><span class="detail-label">Subcategory</span><span class="detail-value">${esc(t.subcategory)}</span></div>` : ''}
      ${t.originalTransactionId ? `<div class="modal-detail-row"><span class="detail-label">Original expense</span><span class="detail-value">#${esc(String(t.originalTransactionId))}</span></div>` : ''}
      <div class="modal-detail-row"><span class="detail-label">Currency</span><span class="detail-value">${esc(currency)}</span></div>
      ${t.recurring ? `<div class="modal-detail-row"><span class="detail-label">Recurring</span><span class="detail-value">${esc(titleCase(t.recurringPeriod || 'Yes'))}</span></div>` : ''}
      ${t.description ? `<div class="modal-detail-row detail-block"><span class="detail-label">Note</span><span class="detail-value">${esc(humanizeSystemText(t.description))}</span></div>` : ''}
      ${t.receiptUrl ? `
        <div class="modal-detail-row detail-block">
          <span class="detail-label">Receipt</span>
          <div style="margin-top:6px">
            ${t.receiptUrl.toLowerCase().endsWith('.pdf')
              ? `<button type="button" class="btn btn-secondary" data-open-receipt="${escAttr(t.receiptUrl)}">${icon('document', 'sm')} Open PDF receipt</button>`
              : `<button type="button" style="padding:0;border:0;background:none" data-open-receipt="${escAttr(t.receiptUrl)}"><img src="${escAttr(safeImageUrl(t.receiptUrl))}" alt="Receipt" style="max-width:100%;max-height:180px;border-radius:8px;border:1px solid var(--line);display:block"></button>`
            }
          </div>
        </div>` : ''}
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:var(--s4)">
      <button class="btn btn-secondary" id="m-edit-btn" style="flex:1">${icon('edit', 'sm')} Edit</button>
      ${!isIncome && !MOVEMENT_CATS.includes(cat) && !['TRANSFER', 'INVESTMENT'].includes(t.transactionKind) && !t.groupId
        ? '<button class="btn btn-secondary" id="m-refund-btn">Record refund</button><button class="btn btn-secondary" id="m-reimburse-btn">Reimbursement</button>' : ''}
      <button class="btn btn-danger" id="m-del-btn" style="flex:1">${icon('trash', 'sm')} Delete</button>
    </div>
  `, { trigger });

  const recordRecovery = kind => {
    close();
    const draft = { name: `${kind === 'REFUND' ? 'Refund' : 'Reimbursement'}: ${t.name}`.slice(0, 100),
      type: 'INCOME', transactionKind: kind, originalTransactionId: t.id,
      category: cat, currency: t.currency, subcategory: t.subcategory };
    showModal(userId, draft, onChanged, t);
  };
  overlay.querySelector('#m-refund-btn')?.addEventListener('click', () => recordRecovery('REFUND'));
  overlay.querySelector('#m-reimburse-btn')?.addEventListener('click', () => recordRecovery('REIMBURSEMENT'));
  overlay.querySelector('#m-edit-btn').onclick = () => {
    close();
    setTimeout(() => editTransaction(userId, t.id, onChanged), 50);
  };
  // Change the category straight from the detail sheet — the edit form is only
  // for name, amount, date and note.
  const catBox = overlay.querySelector('#m-detail-cat');
  if (catBox) {
    catBox.onclick = (e) => {
      const btn = e.target.closest('.cat-edit-btn');
      if (!btn) return;
      e.stopPropagation();
      startCategoryEdit(btn, t, userId, () => { catBox.innerHTML = categoryButtonHtml(t); }, onChanged);
    };
  }
  overlay.querySelector('#m-del-btn').onclick = async () => {
    if (!(await confirmModal('Delete entry', 'Remove this entry from your ledger? You can undo right after deleting.', 'Delete'))) return;
    try {
      const result = await api.delete(`/command/delete/${t.id}`, { userId }, t);
      if (result?.pendingSync) {
        toast('Deletion pending sync', 'success');
        close();
        onChanged();
        return;
      }
      const restore = { ...t };
      delete restore.id;
      toast('Deleted', 'success', {
        undo: async () => {
          await api.post('/command/create', restore);
          toast('Entry restored', 'info');
          onChanged();
        },
      });
      close();
      onChanged();
    } catch (err) { toast(err.message, 'error'); }
  };
}
