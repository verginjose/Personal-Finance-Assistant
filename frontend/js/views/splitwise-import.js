import { api, toast } from '../utils/api.js';
import { esc, escAttr, formatMoney, modalActions, openModal } from '../utils/ui.js';

const MAX_CSV_BYTES = 512 * 1024;

function comparableName(name = '') {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function openSplitwiseImport(groupId, members, onImported) {
  let operationKey = crypto.randomUUID();
  const path = `/command/groups/${groupId}/splitwise`;
  let csv = '';
  let request = 0;
  const { overlay } = openModal('Import Splitwise CSV', `
    <form id="sw-import-form">
      <p class="modal-lead">In Splitwise, open the group and choose Export as spreadsheet. Choose that CSV here.</p>
      <div class="form-group">
        <label for="sw-file">Splitwise group export</label>
        <input id="sw-file" class="form-input" type="file" accept=".csv,text/csv" required>
      </div>
      <p id="sw-status" class="meta" role="status"></p>
      <div id="sw-preview"></div>
      ${modalActions('Cancel', 'Import expenses and payments')}
    </form>`, {
    onSubmit: async (form) => {
      const memberIds = [...form.querySelectorAll('[data-sw-member]')].map(select => select.value);
      if (!csv || !memberIds.length || memberIds.includes('') || new Set(memberIds).size !== memberIds.length) {
        throw new Error('Match every CSV participant to a different accepted group member.');
      }

      file.disabled = true;
      preview.querySelectorAll('select').forEach(select => { select.disabled = true; });
      status.textContent = 'Importing expenses and payments…';
      try {
        const result = await api.post(`${path}/import`, { csv, memberIds }, {
          headers: { 'X-Idempotency-Key': operationKey },
        });
        const skipped = result.skipped || 0;
        if (result.alreadyImported) {
          toast(`No new Splitwise rows to import${skipped ? ` (${skipped} already present)` : ''}.`, 'info');
        } else {
          toast(`Imported ${result.imported} ${result.imported === 1 ? 'entry' : 'entries'}${skipped ? `, skipped ${skipped} already present` : ''}.`, 'success');
        }
        onImported();
      } catch (err) {
        status.textContent = err.message;
        throw err;
      } finally {
        file.disabled = false;
        preview.querySelectorAll('select').forEach(select => { select.disabled = false; });
      }
    },
  });

  const file = overlay.querySelector('#sw-file');
  const status = overlay.querySelector('#sw-status');
  const preview = overlay.querySelector('#sw-preview');
  const submit = overlay.querySelector('[type="submit"]');
  submit.disabled = true;

  function showPreview(data) {
    const { participants, expenses, payments, totals, uncategorizedLabels } = data;
    // Older Command versions do not report incremental counts.
    const newRows = data.newRows ?? expenses + payments;
    const alreadyImportedRows = data.alreadyImportedRows ?? 0;
    const used = new Set();
    preview.innerHTML = `
      <p class="sw-import-summary"><strong>${expenses} expense${expenses === 1 ? '' : 's'}</strong> · <strong>${payments} payment${payments === 1 ? '' : 's'}</strong> · <strong>${newRows} new</strong>${alreadyImportedRows ? ` · ${alreadyImportedRows} already imported` : ''}</p>
      <ul class="sw-import-totals">
        ${totals.map(total => `<li>${esc(total.currency)} · ${formatMoney(total.expenses, total.currency)} spent · ${formatMoney(total.payments, total.currency)} settled</li>`).join('')}
      </ul>
      ${uncategorizedLabels.length ? `<p class="meta">Imported as Uncategorized: ${uncategorizedLabels.map(esc).join(', ')}.</p>` : ''}
      <p class="modal-lead">Match each Splitwise participant to a group member who has accepted their invitation.</p>
      ${participants.map((name, index) => {
        const normalized = comparableName(name);
        const matches = members.filter(member =>
          [member.name, member.username, member.displayName].some(value => value && comparableName(value) === normalized));
        const suggested = matches.length === 1 && !used.has(matches[0].userId) ? matches[0].userId : '';
        if (suggested) used.add(suggested);
        return `<div class="form-group">
          <label for="sw-member-${index}">${esc(name)} <span class="meta">(CSV column ${index + 6})</span></label>
          <select id="sw-member-${index}" class="form-select" data-sw-member required>
            <option value="">Choose a group member</option>
            ${members.map(member => `<option value="${escAttr(member.userId)}" ${member.userId === suggested ? 'selected' : ''}>${esc(member.displayName || member.name)}</option>`).join('')}
          </select>
        </div>`;
      }).join('')}
      <p id="sw-mapping-status" class="meta" role="status"></p>
      <p class="meta">The CSV gives each member’s balance change. Varavu reconstructs exact shares assuming one payer per expense. Re-importing a newer export is safe: rows already present are skipped. Expenses edited or deleted in Splitwise after an import are not changed here.</p>`;
    updateMapping();
  }

  function updateMapping() {
    const selected = [...preview.querySelectorAll('[data-sw-member]')].map(select => select.value);
    const mapped = selected.filter(Boolean);
    const duplicates = new Set(mapped).size !== mapped.length;
    const feedback = preview.querySelector('#sw-mapping-status');
    if (!feedback) return;
    feedback.textContent = duplicates ? 'Choose a different group member for each column.'
      : selected.length > members.length ? 'Invite the remaining people and wait for them to accept before importing.'
      : '';
    submit.disabled = duplicates || mapped.length !== selected.length;
  }

  preview.addEventListener('change', updateMapping);
  file.onchange = async () => {
    const selected = file.files[0];
    operationKey = crypto.randomUUID();
    const requestId = ++request;
    const isCurrent = () => requestId === request && overlay.isConnected;
    submit.disabled = true;
    csv = '';
    preview.replaceChildren();
    status.textContent = '';
    if (!selected) return;
    if (selected.size > MAX_CSV_BYTES) {
      status.textContent = 'Choose a CSV under 512 KB.';
      return;
    }

    status.textContent = 'Reading export…';
    try {
      const contents = await selected.text();
      if (!isCurrent()) return;
      const data = await api.post(`${path}/preview`, { csv: contents });
      if (!isCurrent()) return;
      csv = contents;
      status.textContent = '';
      showPreview(data);
    } catch (err) {
      if (isCurrent()) status.textContent = err.message || 'Could not read the export.';
    }
  };
}
