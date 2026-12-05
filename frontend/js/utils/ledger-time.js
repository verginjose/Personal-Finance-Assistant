// Legacy PostgreSQL timestamps are UTC without a suffix. Never interpret them
// as device-local time; new client values carry an explicit RFC3339 offset.
export function instant(value) {
  const text = String(value ?? '').trim();
  const normalized = /^\d{4}-\d{2}-\d{2}[T ][\d:.]+$/.test(text)
    ? `${text.replace(' ', 'T')}Z` : text;
  const ms = Date.parse(normalized);
  if (!text || !Number.isFinite(ms)) throw new Error('Invalid transaction date.');
  return new Date(ms);
}

export function localDate(value = new Date()) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (instant(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw new Error('Invalid transaction date.');
    return value; // A receipt/import business date is already a calendar date.
  }
  const date = value instanceof Date ? value : instant(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function transactionTime(day, original, now = new Date(), dateOnly = false) {
  const originalDay = typeof original === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(original);
  if (original && !originalDay && day === localDate(original)) return original;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Choose a transaction date.');
  if (!dateOnly && !originalDay && day === localDate(now)) return now.toISOString();
  const date = new Date(`${day}T00:00:00`);
  if (!Number.isFinite(date.getTime()) || localDate(date) !== day) throw new Error('Invalid transaction date.');
  return date.toISOString();
}

// Resolve each boundary independently in the device zone (including DST).
// Keep the offset-only API compatible for callers specifying another zone.
export function reportBounds(params) {
  if (!params || Number(params.tzOffsetMinutes) !== -new Date().getTimezoneOffset()) return params;
  const result = { ...params, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  if (/^\d{4}-\d{2}-\d{2}(?:T[\d:.]+)?$/.test(params.startDate || '')) {
    result.startUtc = new Date(params.startDate.length === 10 ? `${params.startDate}T00:00:00` : params.startDate).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(params.endDate || '') || /T23:59:59(?:\.999(?:999)?)?$/.test(params.endDate || '')) {
    const end = new Date(`${params.endDate.slice(0, 10)}T00:00:00`);
    end.setDate(end.getDate() + 1);
    result.endUtc = end.toISOString();
  }
  return result;
}
