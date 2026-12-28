/* ═══════════════════════════════════════════════════════════════════════════
   offline/merge.js — Automatic 3-way field-level conflict resolution
   ═══════════════════════════════════════════════════════════════════════════ */

const PERSONAL_FIELDS = [
  'name', 'amount', 'currency', 'type', 'category', 'note', 'description', 'subcategory', 'createdAt',
  'transactionKind', 'recurring', 'recurringPeriod', 'originalTransactionId',
  'receiptUrl', 'userId',
];

const GROUP_FIELDS = [
  'description', 'amount', 'currency', 'paidBy', 'splitType',
  'expenseCategory', 'expenseDate', 'splitDetails', 'receiptUrl',
];

export const isConflictError = (error) => error?.status === 409
  && !/expired|operation key/i.test(error.message);
export const isAlreadyDeletedError = (error) => error?.status === 404 || error?.status === 410;

function normalizeScalar(field, value) {
  if (value === undefined || value === null || value === '') return null;
  if (field === 'amount') {
    const n = Number(value);
    return Number.isFinite(n) ? n : String(value);
  }
  if (field === 'recurring') return Boolean(value);
  return value;
}

function sameValue(field, left, right) {
  if (field === 'splitDetails' && Array.isArray(left) && Array.isArray(right)) {
    return JSON.stringify(canonicalSplits(left)) === JSON.stringify(canonicalSplits(right));
  }
  const a = normalizeScalar(field, left);
  const b = normalizeScalar(field, right);
  if (a === b) return true;
  if (typeof a === 'object' || typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

// Display names and response order are not part of an allocation.
function canonicalSplits(rows) {
  return rows.filter(row => row.value == null || Number(row.value) !== 0)
    .map(({ userId, value }) => [String(userId), value == null ? null : Number(value)])
    .sort(([a], [b]) => a.localeCompare(b));
}

function draftSplits(draft, base) {
  if (draft?.splitType !== 'EQUAL') return draft?.splitDetails;
  if (Array.isArray(draft.participants)) return draft.participants.map(userId => ({ userId }));
  // A full equal-split edit with no selection includes all members.
  if (draft.amount != null && Array.isArray(base?.splits)) {
    return base.splits.map(({ userId }) => ({ userId }));
  }
  return undefined;
}

function serverSplitDetails(server) {
  if (Array.isArray(server?.splitDetails)) return server.splitDetails;
  if (!Array.isArray(server?.splits)) return undefined;
  const splitType = String(server.splitType || 'EQUAL').toUpperCase();
  if (splitType === 'EQUAL') {
    return server.splits
      .filter((s) => Number(s.amount) > 0)
      .map((s) => ({ userId: s.userId }));
  }
  return server.splits.map((s) => ({ userId: s.userId, value: s.amount }));
}

/**
 * 3-way merge for a personal ledger entry:
 * - Fields untouched by the user (draft === base) keep the latest server value.
 * - Fields changed by the user (draft !== base) win over server edits.
 */
export function mergePersonalEntry(base, draft, server) {
  const merged = {};
  for (const field of PERSONAL_FIELDS) {
    const hasDraft = draft && Object.hasOwn(draft, field) && draft[field] !== undefined;
    const hasServer = server && Object.hasOwn(server, field) && server[field] !== undefined;
    if (!hasDraft) {
      if (hasServer) merged[field] = server[field];
      continue;
    }
    const unchangedByUser = base && Object.hasOwn(base, field)
      && sameValue(field, draft[field], base[field]);
    merged[field] = unchangedByUser && hasServer ? server[field] : draft[field];
  }
  if (server?.userId && !merged.userId) merged.userId = server.userId;
  return merged;
}

export function personalEntryMatches(draft, server) {
  if (!draft || !server) return false;
  for (const field of PERSONAL_FIELDS) {
    if (!Object.hasOwn(draft, field) || draft[field] === undefined) continue;
    if (!sameValue(field, draft[field], server[field])) return false;
  }
  return true;
}

/**
 * 3-way merge for a shared group expense:
 * - Preserves non-overlapping edits made by other group members on the server.
 * - Applies fields modified offline by the current user and updates revision.
 */
export function mergeGroupExpense(base, draft, server) {
  const merged = {};
  const baseSplits = base ? serverSplitDetails(base) : undefined;
  const latestSplits = serverSplitDetails(server);
  const draftAmountChanged = base ? !sameValue('amount', draft?.amount, base.amount) : true;
  const draftSplitTypeChanged = base ? !sameValue('splitType', draft?.splitType, base.splitType) : true;

  for (const field of GROUP_FIELDS) {
    if (field === 'splitDetails') {
      const requested = draftSplits(draft, base);
      const unchanged = requested && baseSplits && !draftAmountChanged && !draftSplitTypeChanged
        && sameValue('splitDetails', requested, baseSplits);
      const selected = unchanged ? latestSplits : requested || latestSplits;
      if (merged.splitType === 'EQUAL') {
        if (selected?.length) merged.participants = selected.map(s => s.userId);
      } else if (selected) {
        merged.splitDetails = selected;
      }
      continue;
    }
    const hasDraft = draft && Object.hasOwn(draft, field) && draft[field] !== undefined;
    const hasServer = server && Object.hasOwn(server, field) && server[field] !== undefined;
    if (!hasDraft) {
      if (hasServer) merged[field] = server[field];
      continue;
    }
    const unchangedByUser = base && Object.hasOwn(base, field)
      && sameValue(field, draft[field], base[field]);
    merged[field] = unchangedByUser && hasServer ? server[field] : draft[field];
  }
  if (server?.revision != null) merged.revision = server.revision;
  return merged;
}

export function groupExpenseMatches(draft, server) {
  if (!draft || !server) return false;
  for (const field of GROUP_FIELDS) {
    if (field === 'splitDetails') {
      const requested = draftSplits(draft, server);
      if (!requested) continue;
      // Query returns monetary shares, not the original percentage weights.
      if (draft.splitType === 'PERCENTAGE' && !server.splitDetails) return false;
      if (!sameValue(field, requested, serverSplitDetails(server))) return false;
      continue;
    }
    if (!Object.hasOwn(draft, field) || draft[field] === undefined) continue;
    if (!sameValue(field, draft[field], server[field])) return false;
  }
  return true;
}

/**
 * Detect whether applying a queued group-expense edit onto `server` would
 * silently overwrite changes made concurrently by another member, or whether
 * the common ancestor `base` is missing.
 */
export function hasGroupExpenseConflict(base, draft, server) {
  if (!base || !draft || !server) return true;
  if (server.splitType === 'PERCENTAGE' && !server.splitDetails) return true;
  const requested = draftSplits(draft, base);
  const baseSplits = serverSplitDetails(base);
  const latestSplits = serverSplitDetails(server);
  const draftAmountChanged = Object.hasOwn(draft, 'amount') && draft.amount !== undefined
    && !sameValue('amount', draft.amount, base.amount);
  const draftSplitTypeChanged = Object.hasOwn(draft, 'splitType') && draft.splitType !== undefined
    && !sameValue('splitType', draft.splitType, base.splitType);
  const serverAmountChanged = !sameValue('amount', server.amount, base.amount);
  const serverSplitTypeChanged = !sameValue('splitType', server.splitType, base.splitType);

  for (const field of GROUP_FIELDS) {
    if (field === 'splitDetails') {
      const hasDraftSplits = Array.isArray(requested);
      const draftSplitsChanged = hasDraftSplits
        && (!baseSplits || draftAmountChanged || draftSplitTypeChanged
          || !sameValue('splitDetails', requested, baseSplits));
      const serverSplitsChanged = serverAmountChanged || serverSplitTypeChanged
        || (baseSplits && latestSplits && !sameValue('splitDetails', latestSplits, baseSplits));
      if (draftSplitsChanged && serverSplitsChanged
          && (!latestSplits || !sameValue('splitDetails', requested, latestSplits))) {
        return true;
      }
      continue;
    }
    if (!Object.hasOwn(draft, field) || draft[field] === undefined) continue;
    const draftChanged = !sameValue(field, draft[field], base[field]);
    const serverChanged = !sameValue(field, server[field], base[field]);
    if (draftChanged && serverChanged && !sameValue(field, draft[field], server[field])) {
      return true;
    }
  }
  return false;
}

export async function fetchGroupExpense(transport, owner, group, target) {
  let expense;
  try {
    expense = await transport(owner, 'GET', `/query/groups/${group}/expenses/${target}`, {
      params: { userId: owner, consistency: 'primary' },
    });
  } catch (error) {
    // An unavailable route or missing group does not confirm deletion.
    if (isAlreadyDeletedError(error) && !(error.rejected && error.message === 'Expense not found')) {
      throw new Error('Could not verify the latest shared expense.', { cause: error });
    }
    throw error;
  }
  if (expense?.id !== target || !Number.isSafeInteger(expense.revision) || expense.revision < 0) {
    throw new Error('Could not verify the latest shared expense.');
  }
  return expense;
}
