import { destroyOverlayPickers, showOverlay } from './overlays.js';
/* ═══════════════════════════════════════════════════════════════════════════
   ui.js — Shared formatting, theme, and component builders
   ═══════════════════════════════════════════════════════════════════════════ */
import { icon, categoryIcon } from './icons.js';
import { api, apiOrigin, isNativeMobile } from './api.js';

const receiptBlobs = new WeakMap();
const activeReceiptImages = new Set();
async function protectedReceiptBlob(url) {
  if (!/^\/api\/storage\/receipts\/[A-Za-z0-9._/-]+$/.test(url || '')) throw new Error('Invalid receipt URL');
  const response = await api.raw('GET', url.slice(4));
  if (!response.ok) throw new Error('Receipt is unavailable');
  return URL.createObjectURL(await response.blob());
}

// Existing view templates use image tags. Replace protected URLs with
// authenticated blob URLs when the tags enter the document.
const receiptObserver = new MutationObserver(() => {
  document.querySelectorAll('img[src^="/api/storage/receipts/"]').forEach(async img => {
    if (img.dataset.receiptLoading) return;
    img.dataset.receiptLoading = '1';
    try {
      const blob = await protectedReceiptBlob(img.getAttribute('src'));
      if (img.isConnected) { img.src = blob; receiptBlobs.set(img, blob); activeReceiptImages.add(img); }
      else URL.revokeObjectURL(blob);
    } catch { img.removeAttribute('src'); }
  });
  for (const img of activeReceiptImages) {
    if (!img.isConnected) {
      URL.revokeObjectURL(receiptBlobs.get(img));
      activeReceiptImages.delete(img);
    }
  }
});
if (document.documentElement) receiptObserver.observe(document.documentElement, { childList: true, subtree: true });

// Templates use this in text and quoted attributes.
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const escAttr = esc;

/**
 * Accept only image URLs that cannot break out of an attribute or point at a
 * `javascript:`/`data:` payload. Profile pictures are user-controlled and are
 * rendered in other people's browsers, so the URL is validated rather than
 * merely escaped. Allowed: same-origin absolute paths (`/api/storage/...`) and
 * `https://` URLs. Quotes, control characters and backslashes are rejected.
 */
export function safeImageUrl(url) {
  const s = String(url ?? '').trim();
  if (!s) return '';
  if (/[\u0000-\u001f\u007f"'<>\\]/.test(s)) return '';
  if (s.startsWith('//')) return '';              // protocol-relative
  // Protected receipt URLs stay relative for the authenticated blob loader.
  if (s.startsWith('/api/') && !s.startsWith('/api/storage/receipts/')) return apiOrigin() + s;
  if (s.startsWith('/')) return s;                // same-origin path
  if (/^https:\/\/[^\s]+$/i.test(s)) return s;
  return '';
}

/* ── Names ──────────────────────────────────────────────────────────────── */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_ACRONYMS = new Set(['OTT', 'EMI', 'SIP', 'GST', 'PDF', 'UPI', 'ATM', 'US', 'UK', 'AI', 'SME']);

/**
 * Turn a login handle into a human name: `aarav.menon.db241` → `Aarav Menon`.
 * Numeric or generated suffixes (`.db241`) are dropped rather than shown.
 */
export function humanizeHandle(value) {
  let s = String(value || '').trim().replace(/^@/, '');
  if (!s) return '';
  s = s.split('@')[0];
  const raw = s.split(/[._\-+\s]+/).filter(Boolean);
  const useful = raw.filter(p => !/^\d+$/.test(p) && !/\d/.test(p));
  const parts = useful.length ? useful : raw.slice(0, 1);
  return parts
    .map(p => (NAME_ACRONYMS.has(p.toUpperCase())
      ? p.toUpperCase()
      : p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()))
    .join(' ');
}

function looksLikeHandle(value) {
  return /[@._-]/.test(value) || /\d/.test(value);
}

/**
 * Display name for a person. Never surfaces handles or raw IDs.
 * A real `name` / `displayName` is trusted verbatim; a username/handle is
 * humanised (`aarav.menon.db241` → `Aarav Menon`).
 */
export function displayName(person, fallback = 'Member') {
  if (!person) return fallback;
  let raw = '';
  let fromHandle = false;
  if (typeof person === 'string') {
    raw = person;
    fromHandle = true;
  } else {
    raw = person.name || person.displayName || '';
    if (!raw) {
      raw = person.username || person.userName || person.handle || '';
      fromHandle = true;
    }
  }
  let clean = String(raw || '').replace(/^@/, '').trim();
  if (!clean) return fallback;
  // A raw UUID is not a name.
  if (UUID_RE.test(clean)) return fallback;
  if (clean.includes('@')) { clean = clean.split('@')[0]; fromHandle = true; }
  if (fromHandle || looksLikeHandle(clean)) {
    const human = humanizeHandle(clean);
    return human || fallback;
  }
  return clean;
}

/** The current user is always "You" in activity sentences. */
export function isMe(person, userId) {
  if (!person || !userId) return false;
  if (typeof person === 'string') return person === userId;
  return person.userId === userId || person.id === userId;
}

/**
 * Replace handle-shaped words inside generated transaction titles
 * ("Paid aarav.menon.db241") with human names. A lowercase dotted token is a
 * login handle, not a brand; title-casing it reads better either way.
 */
export function humanizeNamesIn(value) {
  return String(value || '').replace(/(^|(?<=\s))(?:@[a-z0-9][a-z0-9._-]*|[a-z][a-z0-9_-]*\.[a-z0-9._-]+)(?=$|\s|[.,;:!?])/g, (token) => {
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(token)) return token; // an email, not a handle
    const human = humanizeHandle(token);
    return human || token;
  });
}

export function initials(name) {
  const parts = displayName(name, 'U').split(/\s+/).filter(Boolean);
  if (!parts.length) return 'U';
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const AVATAR_TONES = 6;
function toneFor(name) {
  const s = String(name || '');
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return (hash % AVATAR_TONES) + 1;
}

/** A category's colour is derived from its name, never from its position. */
const CAT_DOT_TONES = 8;
export function categoryTone(category) {
  const s = String(category || '');
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return (hash % CAT_DOT_TONES) + 1;
}

/** Small colour dot for a category. Decoration; the name is always beside it. */
export function categoryDot(category) {
  return `<span class="cat-dot" data-tone="${categoryTone(category)}" aria-hidden="true"></span>`;
}

export function avatar(name, size = 32, profilePicUrl = null) {
  const label = displayName(name, 'User');
  const src = safeImageUrl(profilePicUrl);
  if (src) {
    return `<img src="${escAttr(src)}" alt="${escAttr(label)}" class="avatar" style="width:${size}px;height:${size}px;border-radius:999px;vertical-align:middle;object-fit:cover;">`;
  }
  return `<span class="avatar avatar--tone-${toneFor(label)}" style="width:${size}px;height:${size}px;font-size:${Math.max(11, Math.round(size * 0.38))}px" aria-hidden="true">${esc(initials(label))}</span>`;
}

/* ── Currencies ─────────────────────────────────────────────────────────── */
export const CURRENCY_OPTIONS = [
  'INR', 'USD', 'EUR', 'GBP', 'AED', 'AUD', 'CAD', 'CHF', 'CNY',
  'SGD', 'HKD', 'NZD', 'SEK', 'ZAR', 'BRL', 'MXN', 'THB', 'MYR', 'PHP',
];

const CURRENCY_NAMES = {
  INR: 'Indian rupee', USD: 'US dollar', EUR: 'Euro', GBP: 'British pound',
  AED: 'UAE dirham', AUD: 'Australian dollar', CAD: 'Canadian dollar',
  CHF: 'Swiss franc', CNY: 'Chinese yuan', JPY: 'Japanese yen',
  SGD: 'Singapore dollar', HKD: 'Hong Kong dollar', NZD: 'New Zealand dollar',
  SEK: 'Swedish krona', ZAR: 'South African rand', BRL: 'Brazilian real',
  MXN: 'Mexican peso', THB: 'Thai baht', MYR: 'Malaysian ringgit',
  PHP: 'Philippine peso',
};

function currencyCode(value) {
  const code = String(value ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : 'INR';
}

export function currencySymbol(value) {
  const code = currencyCode(value);
  try {
    return (0).toLocaleString('en-IN', { style: 'currency', currency: code, maximumFractionDigits: 0 })
      .replace(/[\d\s.,]/g, '') || code;
  } catch { return code; }
}

export function currencyLabel(code) {
  const c = currencyCode(code);
  const symbol = currencySymbol(c);
  const name = CURRENCY_NAMES[c];
  return `${symbol === c ? c : `${symbol} ${c}`}${name ? ` · ${name}` : ''}`;
}

export function currencyOptionHtml(selected = 'INR', options) {
  const selectedCode = currencyCode(selected);
  const list = options || (CURRENCY_OPTIONS.includes(selectedCode) ? CURRENCY_OPTIONS : [selectedCode, ...CURRENCY_OPTIONS]);
  const current = list.includes(selectedCode) ? selectedCode : list[0];
  return list.map(c => `<option value="${escAttr(c)}" ${c === current ? 'selected' : ''}>${esc(currencyLabel(c))}</option>`).join('');
}

/* ── Money ──────────────────────────────────────────────────────────────── */
/**
 * One money formatter for the whole app: Indian grouping, two decimals,
 * a true minus sign before the symbol.
 *   formatMoney(-6327.59) -> −₹6,327.59
 */
export function formatMoney(amount, currency = 'INR', { compact = false, decimals = null } = {}) {
  const num = Number(amount);
  const value = Number.isFinite(num) ? num : 0;
  const cur = currencyCode(currency);
  const digits = compact ? 0 : Math.min(20, Math.max(0, Number(decimals ?? 2) || 0));
  const formatter = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: cur,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  const exact = typeof amount === 'string' && digits === 2 ? /^(-?)([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(amount) : null;
  if (exact) {
    const fraction = (exact[3] || '').padEnd(2, '0');
    const body = formatter.formatToParts(BigInt(exact[2]))
      .map(part => part.type === 'fraction' ? fraction : part.value).join('');
    return exact[1] && (BigInt(exact[2]) !== 0n || fraction !== '00') ? `−${body}` : body;
  }
  const body = formatter.format(Math.abs(value));
  return value < 0 ? `−${body}` : body;
}

/** Sum ledger rows in integer minor units and display each currency separately. */
export function formatNativeTotals(rows, preferred, signed = true) {
  const totals = new Map();
  for (const row of rows) {
    const amount = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(String(row.amountDecimal ?? row.amount ?? ''));
    if (!amount || !row.currency) continue;
    const minor = BigInt(amount[1]) * 100n + BigInt((amount[2] || '').padEnd(2, '0'));
    const direction = signed && row.type !== 'INCOME' ? -1n : 1n;
    totals.set(row.currency, (totals.get(row.currency) ?? 0n) + minor * direction);
  }
  return [...totals.keys()].sort((a, b) => Number(b === preferred) - Number(a === preferred) || a.localeCompare(b))
    .map(currency => {
      const amount = totals.get(currency);
      const magnitude = amount < 0n ? -amount : amount;
      const decimal = `${amount < 0n ? '-' : ''}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, '0')}`;
      const label = totals.size > 1 ? `${currency} ` : '';
      return `${label}${formatMoney(decimal, currency)}`;
    }).join(' · ');
}

/** Backwards-compatible alias used across the views. */
export function formatCurrency(n, currency = 'INR') {
  return formatMoney(n, currency);
}

/** Axis/annotation format: ₹0, ₹50K, ₹1.2L, ₹1.1Cr. */
export function formatCompact(amount, currency = 'INR') {
  const num = Number(amount);
  if (!Number.isFinite(num)) return formatMoney(0, currency, { compact: true });
  const abs = Math.abs(num);
  const sign = num < 0 ? '−' : '';
  const sym = currencySymbol(currency);
  const trim = (n) => String(Number(n.toFixed(n >= 100 ? 0 : 1)));
  if (abs >= 1e7) return `${sign}${sym}${trim(abs / 1e7)}Cr`;
  if (abs >= 1e5) return `${sign}${sym}${trim(abs / 1e5)}L`;
  if (abs >= 1e3) return `${sign}${sym}${trim(abs / 1e3)}K`;
  return `${sign}${sym}${Math.round(abs)}`;
}

/** Signed amount for a ledger row: +income / −expense. */
export function formatSigned(n, currency = 'INR', type = 'EXPENSE') {
  const value = Math.abs(Number(n) || 0);
  return formatMoney(type === 'INCOME' ? value : -value, currency);
}

/** Amount markup: right-aligned, tabular, with an optional secondary line. */
export function amountHtml(value, {
  currency = 'INR', type = 'EXPENSE', size = '', secondary = '', signed = true,
} = {}) {
  const n = Number(value) || 0;
  const isIncome = type === 'INCOME';
  const shown = signed
    ? formatMoney(isIncome ? Math.abs(n) : -Math.abs(n), currency)
    : formatMoney(n, currency);
  const cls = ['amount', isIncome ? 'amount--pos' : '', size ? `amount--${size}` : ''].filter(Boolean).join(' ');
  return `
    <span class="${cls}">
      <span class="amount-value">${esc(shown)}</span>
      ${secondary ? `<span class="amount-secondary">${esc(secondary)}</span>` : ''}
    </span>`;
}

/**
 * Show an amount in the user's default currency.
 * The entries API returns `amountDefault` (converted server-side from cached
 * ECB rates) when the row's currency differs from the user's default, so the
 * converted figure is primary and the original is a muted secondary line.
 * When the backend could not convert, the original amount is shown as-is.
 */
export function displayAmountFor(record, defaultCurrency = 'INR') {
  const target = String(defaultCurrency || 'INR').toUpperCase();
  const cur = String(record?.currency || target).toUpperCase();
  const original = Math.abs(Number(record?.amount) || 0);
  const converted = record?.amountDefault != null
    ? Number(record.amountDefault)
    : (record?.convertedAmount != null ? Number(record.convertedAmount) : null);
  if (cur === target) return { amount: original, currency: cur, secondary: '' };
  if (Number.isFinite(converted)) {
    return {
      amount: converted,
      currency: target,
      secondary: `${formatMoney(original, cur)} originally`,
    };
  }
  return { amount: original, currency: cur, secondary: 'not converted' };
}

/* ── Categories ─────────────────────────────────────────────────────────── */
const CATEGORY_ACRONYMS = new Set(['OTT', 'EMI', 'SIP', 'GST', 'PDF', 'UPI', 'ATM', 'US', 'UK', 'PG', 'EV']);
export function formatCategory(cat) {
  if (!cat) return '—';
  const words = String(cat).replace(/_/g, ' ').toLowerCase().split(/\s+/).filter(Boolean);
  const label = words.map(w => (CATEGORY_ACRONYMS.has(w.toUpperCase()) ? w.toUpperCase() : w)).join(' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/**
 * Generated text arrives in Title Case. Headings in the UI are sentence case:
 * "Emergency Fund Is Behind" → "Emergency fund is behind".
 * Acronyms and all-caps words are left alone.
 */
export function toSentenceCase(value) {
  const s = String(value || '').trim();
  if (!s) return s;
  const lowered = s.replace(/\b([A-Z][a-z]+)\b/g, w => {
    if (NAME_ACRONYMS.has(w.toUpperCase())) return w.toUpperCase();
    return w.toLowerCase();
  });
  return lowered.replace(/(^|[.!?]\s+)([a-z])/g, (_, prefix, ch) => prefix + ch.toUpperCase());
}

let _categoryTokenSet = null;
function knownCategoryToken(token) {
  const t = String(token || '').toUpperCase();
  if (!_categoryTokenSet) _categoryTokenSet = new Set([...EXPENSE_CATS, ...INCOME_CATS]);
  if (_categoryTokenSet.has(t)) return true;
  // Underscored ALL-CAPS tokens are category-shaped even if not in our list.
  return /^[A-Z][A-Z_]{2,}$/.test(t) && !NAME_ACRONYMS.has(t) && t.includes('_');
}

/**
 * Strip system-speak and shouting from generated copy, in the UI layer:
 *   "Auto-generated: monthly subscription"            → "Monthly subscription"
 *   "Auto-generated (Aggregated 2 missed periods): …"  → "… · 2 charges caught up"
 *   "RESTAURANTS changed by -77.7%"                    → "restaurants changed by -77.7%"
 */
export function humanizeSystemText(value) {
  let s = String(value || '');
  let caughtUp = null;
  let rewritten = false;
  s = s.replace(/Auto-generated\s*\(Aggregated\s+(\d+)\s+missed\s+periods?\)\s*:\s*/gi, (_, n) => {
    caughtUp = n;
    rewritten = true;
    return '';
  });
  s = s.replace(/Auto-generated\s*:\s*/gi, () => {
    rewritten = true;
    return '';
  });
  // ALL-CAPS category names inside generated sentences become normal words.
  s = s.replace(/\b[A-Z][A-Z_]{2,}\b/g, (token) => {
    if (!knownCategoryToken(token)) return token;
    rewritten = true;
    const label = formatCategory(token);
    return label.charAt(0).toLowerCase() + label.slice(1);
  });
  s = s.replace(/\s{2,}/g, ' ').trim();
  if (caughtUp) s += ` · ${caughtUp} charges caught up`;
  if (!rewritten) return s;
  return s.replace(/(^|[.!?]\s+)([a-z])/g, (_, prefix, ch) => prefix + ch.toUpperCase());
}

/** Remove currency amounts from generated text so they cannot contradict our selector. */
export function stripAmounts(value) {
  return String(value || '')
    .replace(/(?:₹|Rs\.?|\$|€|£)\s?-?[\d,]+(?:\.\d+)?(?:\s?(?:K|L|Cr|lakh|crore))?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/^[\s,;:–-]+|[\s,;:–-]+$/g, '')
    .trim();
}

/* ── Dates ──────────────────────────────────────────────────────────────── */
export function asDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const s = String(value);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Server instants without an offset are UTC. Browsers would read
 * "2026-11-05T10:02:00" as local time, making a note generated now look hours
 * old for anyone outside the server's zone. Older cached responses still carry
 * that shape, so normalise it here rather than trusting the payload.
 */
export function asServerInstant(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  return /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(s) ? `${s}Z` : s;
}

function isoDayDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 2 Nov 2026 */
export function formatDate(iso) {
  const d = asDate(iso);
  if (!d) return '—';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** 2 Nov 2026, 3:32 pm in the viewer's time zone. */
export function formatServerDateTime(value) {
  const timestamp = asServerInstant(value);
  const date = asDate(timestamp);
  if (!date || /^\d{4}-\d{2}-\d{2}$/.test(timestamp)) return formatDate(date);
  return date.toLocaleString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

/** Calendar date of a server timestamp in the viewer's time zone. */
export function formatServerDate(value) {
  return formatDate(asServerInstant(value));
}

/** Mon 2 Nov */
export function formatDay(iso) {
  const d = asDate(iso);
  if (!d) return '—';
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Today / Yesterday / Mon 2 Nov */
export function formatDayLabel(iso) {
  const d = asDate(iso);
  if (!d) return 'Unknown';
  const key = isoDayDate(d);
  const today = new Date();
  if (key === isoDayDate(today)) return 'Today';
  if (key === isoDayDate(new Date(today.getTime() - 86400000))) return 'Yesterday';
  return formatDay(d);
}

/**
 * Whole calendar days from the viewer's today to the given date.
 * Counted on local date parts so the answer matches the calendar strip
 * regardless of the hour of day or the server's timezone.
 */
export function daysUntilDate(value) {
  const d = asDate(value);
  if (!d) return null;
  const now = new Date();
  const from = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const to = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((from - to) / 86400000);
}

/** Fri 5 Dec · in 26 days */
export function formatUpcoming(iso, daysUntil) {
  const d = asDate(iso);
  if (!d) return '—';
  const days = daysUntil != null ? Number(daysUntil) : (daysUntilDate(iso) ?? 0);
  const day = d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  if (days < 0) return `${day} · overdue`;
  if (days === 0) return `${day} · today`;
  if (days === 1) return `${day} · tomorrow`;
  return `${day} · in ${days} days`;
}

/** Relative first, absolute second: "Tomorrow · Thu 5 Nov". */
export function formatDue(iso, daysUntil) {
  const d = asDate(iso);
  if (!d) return '—';
  const days = daysUntil != null ? Number(daysUntil) : (daysUntilDate(iso) ?? 0);
  const absolute = d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  if (days < 0) return `Overdue · ${absolute}`;
  if (days === 0) return `Today · ${absolute}`;
  if (days === 1) return `Tomorrow · ${absolute}`;
  return `In ${days} days · ${absolute}`;
}

/** Absolute date for a tooltip on any relative date label. */
export function dateTooltip(iso) {
  return formatDate(iso);
}

/** Month name only, adding the year when it is not the current one. */
export function formatMonth(label) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(label || ''));
  if (!m) return String(label || '');
  const date = new Date(Number(m[1]), Number(m[2]) - 1, 1);
  const month = date.toLocaleDateString('en-IN', { month: 'short' });
  return date.getFullYear() === new Date().getFullYear() ? month : `${month} ${date.getFullYear()}`;
}

export function relativeTime(iso) {
  const date = asDate(iso);
  if (!date) return '';
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} hr ago`;
  return formatDate(date);
}

/* ── Theme ──────────────────────────────────────────────────────────────── */
const THEME_KEY = 'pfa_theme';
const theme = window.VaravuTheme;

export function getThemePreference() {
  return theme?.preference() ?? 'system';
}

export function resolvedTheme(pref = getThemePreference()) {
  return theme?.resolve(pref) ?? (pref === 'dark' ? 'dark' : 'light');
}

export function applyTheme(pref = getThemePreference()) {
  const resolved = theme?.apply(pref) ?? resolvedTheme(pref);
  if (!theme) document.documentElement.dataset.theme = resolved;
  if (isNativeMobile()) applyAndroidChrome(resolved);
  return resolved;
}

function applyAndroidChrome(resolved) {
  const plugins = window.Capacitor?.Plugins;
  // SystemBars changes icon colors. On older WebViews the native window also
  // paints the insets, so paint those with the same theme after setting icons.
  Promise.resolve(plugins?.SystemBars?.setStyle?.({ style: resolved.toUpperCase() }))
    .catch(() => {})
    .then(() => {
      if (document.documentElement.dataset.theme !== resolved) return;
      return plugins?.VaravuAppearance?.setBackground?.({ theme: resolved });
    })
    .catch(() => {});
}

window.addEventListener('orientationchange', () => {
  if (isNativeMobile()) applyAndroidChrome(resolvedTheme());
});

function announceTheme(preference) {
  const resolved = applyTheme(preference);
  window.dispatchEvent(new CustomEvent('theme-change', { detail: { preference, resolved } }));
}

export function setThemePreference(pref) {
  const value = theme?.normalize(pref) ?? (['light', 'dark'].includes(pref) ? pref : 'system');
  try { localStorage.setItem(THEME_KEY, value); } catch { /* storage unavailable */ }
  announceTheme(value);
  return value;
}

theme?.media?.addEventListener?.('change', () => {
  if (getThemePreference() === 'system') announceTheme('system');
});

/* ── Layout helpers ─────────────────────────────────────────────────────── */
export function pageHeader(title, subtitle, actionsHtml = '') {
  return `
    <div class="page-header">
      <div class="page-header-text">
        <h1>${esc(title)}</h1>
        ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
      </div>
      ${actionsHtml ? `<div class="page-header-actions">${actionsHtml}</div>` : ''}
    </div>`;
}

export function emptyState(iconName, title, subtitle = '', actionHtml = '', { heading = 'h2' } = {}) {
  const tag = heading === 'h3' ? 'h3' : 'h2';
  return `
    <div class="empty-state">
      <div class="empty-icon">${icon(iconName, 'lg')}</div>
      <${tag}>${esc(title)}</${tag}>
      ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
      ${actionHtml ? `<div class="empty-action">${actionHtml}</div>` : ''}
    </div>`;
}

export function alertBanner(message, level = 'warning', iconName = null) {
  const map = {
    error: ['neg', 'alert-circle'],
    warning: ['warn', 'alert-triangle'],
    info: ['brand', 'info'],
    success: ['pos', 'check-circle'],
  };
  const [tone, defaultIcon] = map[level] || map.info;
  return `
    <div class="alert-banner alert-banner--${tone}" role="alert">
      <span class="alert-banner-icon">${icon(iconName || defaultIcon, 'sm')}</span>
      <span>${message}</span>
    </div>`;
}

/* ── Components ─────────────────────────────────────────────────────────── */
export function chip(text, variant = 'neutral') {
  return `<span class="chip chip--${variant}">${esc(text)}</span>`;
}

export function badge(text, variant = 'neutral') {
  const map = { income: 'pos', expense: 'neg', success: 'pos', warning: 'warn', info: 'neutral' };
  return chip(text, map[variant] || 'neutral');
}

export function typeBadge(type) {
  return `<span class="badge badge-${type === 'INCOME' ? 'income' : 'expense'}">${esc(type === 'INCOME' ? 'Income' : 'Expense')}</span>`;
}

export function budgetStatusBadge(status) {
  if (status === 'EXCEEDED') return chip('Over budget', 'neg');
  if (status === 'WARNING') return chip('Close to limit', 'warn');
  return chip('On track', 'pos');
}

/** Segmented control. Keyboard: arrow keys move the selection. */
export function segmentedControl(name, options, selected, ariaLabel = '') {
  const id = `seg-${name}`;
  return `
    <div class="segmented" id="${id}" role="tablist" aria-label="${esc(ariaLabel || name)}">
      ${options.map(o => `
        <button type="button" role="tab" class="segmented-item ${o.id === selected ? 'is-active' : ''}"
          data-value="${esc(o.id)}" aria-selected="${o.id === selected ? 'true' : 'false'}"
          tabindex="${o.id === selected ? '0' : '-1'}">${esc(o.label)}</button>`).join('')}
    </div>`;
}

export function wireSegmented(root, onChange) {
  const seg = root.querySelector('.segmented');
  if (!seg) return;
  const items = [...seg.querySelectorAll('.segmented-item')];
  const select = (btn, focus = false) => {
    items.forEach(b => {
      const active = b === btn;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
      b.tabIndex = active ? 0 : -1;
    });
    if (focus) btn.focus();
    onChange(btn.dataset.value);
  };
  items.forEach((btn, i) => {
    btn.onclick = () => select(btn);
    btn.onkeydown = (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault(); select(items[(i + 1) % items.length], true);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault(); select(items[(i - 1 + items.length) % items.length], true);
      }
    };
  });
}

export function progressBar(pct, color = 'var(--pos)', showLabel = false, { expected = null } = {}) {
  const width = Math.min(Math.max(Number(pct) || 0, 0), 100);
  return `
    <div class="progress-wrap">
      <div class="progress-track" role="progressbar" aria-valuenow="${width.toFixed(0)}" aria-valuemin="0" aria-valuemax="100">
        <div class="progress-fill" style="width:${width}%;background:${color}"></div>
        ${expected != null ? `<span class="progress-tick" style="left:${Math.min(Math.max(Number(expected) || 0, 0), 100)}%" title="Expected by today"></span>` : ''}
      </div>
      ${showLabel ? `<span class="progress-label">${width.toFixed(0)}%</span>` : ''}
    </div>`;
}

/**
 * The goals ruler: a measuring track with ten ticks and a marker showing where
 * the calendar says the goal should be today. This is the app's one showpiece.
 */
export function goalRuler(pct, { expected = null, label = '' } = {}) {
  const width = Math.min(Math.max(Number(pct) || 0, 0), 100);
  const pace = expected == null ? null : Math.min(Math.max(Number(expected) || 0, 0), 100);
  const ticks = Array.from({ length: 11 }, (_, i) => {
    const major = i % 5 === 0;
    return `<span class="ruler-tick${major ? ' ruler-tick--major' : ''}" style="left:${i * 10}%"></span>`;
  }).join('');
  const aria = label || `${width.toFixed(0)}% of the target saved`;
  return `
    <div class="ruler">
      <div class="ruler-track" role="img" aria-label="${esc(aria)}">
        <div class="ruler-fill${pace != null && width + 5 < pace ? ' is-behind' : ''}" style="width:${width.toFixed(1)}%"></div>
        ${ticks}
        ${pace != null ? `<span class="ruler-now" style="left:${pace.toFixed(1)}%" title="Where the calendar says you should be"></span>` : ''}
      </div>
      <div class="ruler-scale" aria-hidden="true"><span>0</span><span>Halfway</span><span>Target</span></div>
    </div>`;
}

export function budgetStatusColor(status) {
  if (status === 'EXCEEDED') return 'var(--neg)';
  if (status === 'WARNING') return 'var(--warn)';
  return 'var(--pos)';
}

export function dataField(label, value) {
  return `
    <div class="data-field">
      <span class="data-field-label">${esc(label)}</span>
      <span class="data-field-value">${esc(value ?? '—')}</span>
    </div>`;
}

/* ── Insights panel ─────────────────────────────────────────────────────── */
const AI_TYPE_CONFIG = {
  WARNING:     { label: 'Attention',   icon: 'warning',  tone: 'is-warning' },
  ACHIEVEMENT: { label: 'Win',         icon: 'award',    tone: 'is-good' },
  TIP:         { label: 'Suggestion',  icon: 'sparkles', tone: '' },
  INFO:        { label: 'Insight',     icon: 'info',     tone: '' },
};

function aiTypeConfig(type) {
  return AI_TYPE_CONFIG[(type || 'INFO').toUpperCase()] || AI_TYPE_CONFIG.INFO;
}

function normalizeInsight(ins) {
  if (!ins || (!ins.title && !ins.message)) return null;
  const type = (ins.type || 'INFO').toUpperCase();
  let priority = Number(ins.priority);
  if (!Number.isFinite(priority) || priority < 1) priority = 3;
  if (priority > 5) priority = 5;
  return {
    title: ins.title || 'Insight',
    message: ins.message || '',
    type: AI_TYPE_CONFIG[type] ? type : 'INFO',
    priority,
  };
}

/**
 * Merge insights that repeat the same subject. Comparing the first two
 * meaningful words catches "Emergency fund is behind" and "Emergency fund
 * needs a higher transfer" without merging unrelated advice.
 */
function dedupeInsights(insights) {
  const seen = new Map();
  for (const ins of insights) {
    const words = ins.title.toLowerCase().replace(/[^a-z0-9% ]/g, '').split(/\s+/)
      .filter(w => w.length > 3 || /^\d/.test(w));
    const key = words.slice(0, 2).join(' ') || ins.title.toLowerCase().slice(0, 40);
    const existing = seen.get(key);
    if (!existing) seen.set(key, ins);
    else if (ins.priority < existing.priority) seen.set(key, ins);
  }
  return [...seen.values()];
}

function aiInsightHtml(ins) {
  const cfg = aiTypeConfig(ins.type);
  const text = `${ins.title || ''} ${ins.message || ''}`;
  const isSpendingAlert = ins.title === 'Spending exceeds income' || ins.title === 'Savings rate';
  const isGoalOrBudget = /\b(savings target|budget|goal|contributions?|forecast)\b/i.test(text);
  const action = (isGoalOrBudget && !isSpendingAlert) || (ins.type === 'WARNING' && ins.title !== 'Spending exceeds income')
    ? { target: 'goals', label: ins.type === 'WARNING' ? 'Review money plans' : 'Open money plans' }
    : ins.type === 'ACHIEVEMENT'
      ? { target: 'goals', label: 'Open money plans' }
      : { target: 'analytics', label: 'See spending breakdown' };
  // Generated text is Title Case and shouts category names; fix that here and
  // keep figures out of it so they cannot contradict the totals selector.
  const title = toSentenceCase(ins.title);
  const rawMessage = toSentenceCase(humanizeSystemText(ins.message));
  // If a supporting line carries a currency figure, drop the line: the hero
  // and every list already show the figure from the shared selector. The
  // backend prompt avoids amounts now; this guards cached or older copy.
  const message = /(?:₹|Rs\.?|\$|€|£)\s?-?\d/i.test(ins.message || '') ? '' : stripAmounts(rawMessage);
  return `
    <article class="advisor-insight ${cfg.tone}" data-type="${ins.type}" data-priority="${ins.priority}">
      <span class="advisor-insight-icon">${icon(cfg.icon, 'sm')}</span>
      <div class="advisor-insight-body">
        <strong class="advisor-insight-title">${esc(title)}</strong>
        ${message ? `<p class="advisor-insight-message">${esc(message)}</p>` : ''}
        <button type="button" class="insight-action" data-nav-to="${escAttr(action.target)}">${esc(action.label)}</button>
      </div>
    </article>`;
}

function aiNoticeHtml(iconName, title, message, tone = '') {
  return `
    <div class="advisor-notice ${tone}">
      <span class="advisor-notice-icon">${icon(iconName)}</span>
      <div>
        <strong>${esc(title)}</strong>
        <p>${esc(message)}</p>
      </div>
    </div>`;
}

/**
 * Notes panel. It stays hidden until there is real content — never a perpetual
 * loading state, never a skeleton on a page that is already useful without it.
 */
export function aiPanelHtml(prefix) {
  return `
    <section class="advisor-card" id="${prefix}-notes" aria-labelledby="${prefix}-ai-title" hidden>
      <div class="advisor-header">
        <h3 class="attention-head" id="${prefix}-ai-title">Money notes</h3>
        <div class="advisor-header-meta">
          <span class="advisor-updated" id="${prefix}-ai-meta"></span>
          <button type="button" class="btn btn-icon btn-ghost btn-sm advisor-refresh" id="${prefix}-ai-refresh" title="Refresh money notes" aria-label="Refresh money notes">
            ${icon('refresh', 'sm')}
          </button>
        </div>
      </div>
      <p id="${prefix}-ai-summary" class="ai-summary" hidden></p>
      <div id="${prefix}-ai-insights-list" class="advisor-grid" aria-live="polite" aria-busy="false"></div>
      <div id="${prefix}-ai-goals" class="advisor-goals" hidden></div>
    </section>`;
}

export function renderAiData(prefix, ai, onRefresh, { scopeLabel = '' } = {}) {
  const elPanel = document.getElementById(`${prefix}-notes`);
  const elSummary = document.getElementById(`${prefix}-ai-summary`);
  const elMeta = document.getElementById(`${prefix}-ai-meta`);
  const elList = document.getElementById(`${prefix}-ai-insights-list`);
  const elRefresh = document.getElementById(`${prefix}-ai-refresh`);
  const elTitle = document.getElementById(`${prefix}-ai-title`);

  if (elRefresh && typeof onRefresh === 'function') elRefresh.onclick = () => onRefresh();
  if (!elList) return;
  elList.setAttribute('aria-busy', 'false');

  // Unavailable notes are not a task. Leave the page quiet rather than giving
  // the failure its own card; the rest of the dashboard still works.
  if (!ai || ai.error) {
    if (elPanel) elPanel.hidden = true;
    return;
  }
  if (elPanel) elPanel.hidden = false;

  const TYPE_ORDER = { WARNING: 0, INFO: 1, TIP: 1, ACHIEVEMENT: 2 };
  const sorted = dedupeInsights((ai.insights || [])
    .map(normalizeInsight)
    .filter(Boolean)
    .sort((a, b) => {
      const order = (TYPE_ORDER[a.type] ?? 1) - (TYPE_ORDER[b.type] ?? 1);
      return order !== 0 ? order : a.priority - b.priority;
    }));
  // Keep at most three, but never drop every piece of good news for a filler
  // neutral item: warnings first, then neutral, then a win if one exists.
  let picked = sorted.slice(0, 3);
  if (sorted.length > picked.length && !picked.some(i => i.type === 'ACHIEVEMENT')) {
    const win = sorted.find(i => i.type === 'ACHIEVEMENT');
    if (win) picked = [...picked.slice(0, 2), win];
  }
  const insights = picked;

  if (elSummary) {
    // State the scope, or say plainly that there is nothing to report. Never
    // repeat a generated paragraph that might disagree with the hero totals.
    if (insights.length) {
      elSummary.textContent = scopeLabel ? `Based on ${scopeLabel}` : '';
      elSummary.hidden = !scopeLabel;
    } else {
      elSummary.textContent = 'No money notes for the selected period.';
      elSummary.hidden = false;
    }
  }
  if (elMeta) {
    const when = ai.generatedAt ? relativeTime(asServerInstant(ai.generatedAt)) : '';
    elMeta.textContent = when ? `Updated ${when}` : '';
  }
  if (elTitle) {
    const warnings = insights.filter(i => i.type === 'WARNING').length;
    elTitle.innerHTML = warnings > 0
      ? `Money notes <span class="chip chip--warn chip--inline" title="${warnings} warning${warnings === 1 ? '' : 's'}">${warnings}</span>`
      : 'Money notes';
  }

  if (!insights.length) {
    elList.innerHTML = '';
    return;
  }

  elList.innerHTML = insights.map(aiInsightHtml).join('');
}

/* ── Modals ─────────────────────────────────────────────────────────────── */
let modalId = 0;

function setupCalendarMonthPicker(_dates, _dateText, picker) {
  const calendar = picker.calendarContainer;
  const monthLabel = calendar.querySelector('.cur-month');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'calendar-month-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  monthLabel.before(toggle);
  toggle.append(monthLabel);

  const months = document.createElement('div');
  months.className = 'calendar-month-grid';
  months.hidden = true;
  calendar.append(months);

  function showMonths(show) {
    months.hidden = !show;
    toggle.setAttribute('aria-expanded', String(show));
    calendar.classList.toggle('choosing-month', show);
    if (show) {
      [...months.children].forEach((button, month) => {
        button.setAttribute('aria-pressed', String(month === picker.currentMonth));
      });
      months.children[picker.currentMonth].focus();
    }
  }

  picker.l10n.months.shorthand.forEach((label, month) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-label', picker.l10n.months.longhand[month]);
    button.addEventListener('click', () => {
      picker.changeMonth(month, false);
      showMonths(false);
      toggle.focus();
    });
    months.append(button);
  });

  toggle.addEventListener('click', () => {
    showMonths(months.hidden);
    if (months.hidden) toggle.focus();
  });
  toggle.addEventListener('keydown', event => {
    if (event.key === 'Enter') event.stopPropagation();
  });
  months.addEventListener('keydown', event => {
    if (event.key === 'Enter') event.stopPropagation();
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    showMonths(false);
    toggle.focus();
  });
  picker.config.onClose.push(() => showMonths(false));
}

export function syncFlatpickrA11y(fp) {
  if (!fp?.altInput || !fp?.input) return;
  const el = fp.input;
  const alt = fp.altInput;
  if (el.id) {
    const displayId = `${el.id}-display`;
    alt.id = displayId;
    alt.name = `${el.name || el.id}-display`;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(el.id) : el.id;
    const label = document.querySelector(`label[for="${escaped}"]`);
    if (label) {
      if (!alt.getAttribute('aria-label')) alt.setAttribute('aria-label', label.textContent.trim());
      if (!label.dataset.origFor) label.dataset.origFor = el.id;
      label.htmlFor = displayId;
      if (Array.isArray(fp.config?.onDestroy) && !alt.dataset.labelSynced) {
        alt.dataset.labelSynced = '1';
        fp.config.onDestroy.push(() => {
          if (label.isConnected && label.dataset.origFor) label.htmlFor = label.dataset.origFor;
        });
      }
    }
  }
  if (!alt.getAttribute('aria-label') && el.getAttribute('aria-label')) {
    alt.setAttribute('aria-label', el.getAttribute('aria-label'));
  }
  if (!alt.hasAttribute('autocomplete')) alt.setAttribute('autocomplete', 'off');
}

export function createSearchableSelect(select, {
  searchable = true,
  searchLabel = '',
  searchPlaceholder = '',
  userOptions = {},
} = {}) {
  if (!select || !window.TomSelect) return null;
  select.tomselect?.destroy();
  if (select.id && !select.name) select.name = select.id;
  const escaped = select.id && typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(select.id)
    : select.id;
  const label = escaped ? document.querySelector(`label[for="${escaped}"]`) : null;
  if (label && !label.id && select.id) label.id = `${select.id}-label`;
  const userInit = userOptions.onInitialize;
  const userOpen = userOptions.onDropdownOpen;
  const baseOptions = {
    create: false,
    selectOnTab: false,
    maxOptions: null,
    ...(searchable ? { plugins: { dropdown_input: {}, ...(userOptions.plugins || {}) } } : { controlInput: null }),
    ...userOptions,
    onInitialize() {
      if (this.dropdown_content) this.dropdown_content.setAttribute('role', 'listbox');
      const dropdownInput = this.dropdown?.querySelector('input.dropdown-input');
      if (dropdownInput) {
        const prefix = select.id || select.name || 'select';
        if (!dropdownInput.id) dropdownInput.id = `${prefix}-search`;
        if (!dropdownInput.name) dropdownInput.name = `${prefix}-search`;
        const effectiveLabel = searchLabel || label?.textContent?.trim() || select.getAttribute('aria-label') || 'Search options';
        dropdownInput.setAttribute('aria-label', effectiveLabel);
        if (searchPlaceholder) dropdownInput.setAttribute('placeholder', searchPlaceholder);
        dropdownInput.setAttribute('autocomplete', 'off');
        dropdownInput.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter') return;
          const active = this.dropdown_content?.querySelector('.option.active');
          const first = this.dropdown_content?.querySelector('.option:not([data-value=""])') || this.dropdown_content?.querySelector('.option');
          const target = active || first;
          if (target?.dataset?.value !== undefined) {
            e.preventDefault();
            e.stopPropagation();
            this.setValue(target.dataset.value);
            this.close();
          }
        }, true);
      }
      if (this.control_input && this.control_input !== dropdownInput) {
        const prefix = select.id || select.name || 'select';
        if (!this.control_input.id) this.control_input.id = `${prefix}-input`;
        if (!this.control_input.name) this.control_input.name = `${prefix}-input`;
        this.control_input.setAttribute('autocomplete', 'off');
      }
      if (label?.id) {
        if (this.control) this.control.setAttribute('aria-labelledby', label.id);
        if (this.control_input && this.control_input !== dropdownInput) {
          label.htmlFor = this.control_input.id;
        }
      } else if (select.getAttribute('aria-label') && this.control) {
        this.control.setAttribute('aria-label', select.getAttribute('aria-label'));
      }
      userInit?.call(this);
    },
    onDropdownOpen(dropdown) {
      this.dropdown_content?.setAttribute('role', 'listbox');
      userOpen?.call(this, dropdown);
    },
  };
  return new TomSelect(select, baseOptions);
}

export function openModal(title, bodyHtml, { onSubmit, submitLabel = 'Save', size = '', variant = '', trigger } = {}) {
  const titleId = `modal-title-${++modalId}`;
  const isLightbox = variant === 'lightbox';
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  if (isLightbox) overlay.classList.add('modal-overlay--lightbox');
  if (variant === 'centered') overlay.classList.add('modal-overlay--centered');
  overlay.innerHTML = `
    <div class="modal ${size}${isLightbox ? ' modal--lightbox' : ''}" role="dialog" aria-modal="true"
         ${isLightbox ? 'tabindex="-1"' : ''}
         aria-labelledby="${titleId}">
      <div class="modal-header">
        <h2 id="${titleId}">${esc(title)}</h2>
        <button type="button" class="btn btn-icon btn-ghost modal-close" aria-label="Close">${icon('close', 'sm')}</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>`;
  document.body.appendChild(overlay);

  // Modal forms hold app data (descriptions, amounts, group names), not the
  // user's address book. Stop the browser offering old form entries as
  // dropdown suggestions. Explicit autocomplete hints (email, password) win.
  overlay.querySelectorAll('form').forEach((form) => {
    if (!form.hasAttribute('autocomplete')) form.setAttribute('autocomplete', 'off');
    form.querySelectorAll('input, textarea').forEach((field) => {
      if (['hidden', 'file', 'checkbox', 'radio', 'date'].includes(field.type)) return;
      if (!field.hasAttribute('autocomplete')) field.setAttribute('autocomplete', 'off');
    });
  });

  let submitting = false;
  let changed = false;
  let discardPrompt = false;
  const dismiss = () => managed.dismiss();
  overlay.querySelector('.modal-close').onclick = dismiss;
  overlay.onclick = event => {
    if (event.target === overlay) dismiss();
  };
  const cancelBtn = overlay.querySelector('[data-modal-cancel]');
  if (cancelBtn) cancelBtn.onclick = dismiss;

  const form = overlay.querySelector('form');
  if (form) {
    const markChanged = event => {
      form.querySelector('[data-modal-error]')?.remove();
      if (event.isTrusted) changed = true;
    };
    form.addEventListener('input', markChanged);
    form.addEventListener('change', markChanged);
  }
  if (form && onSubmit) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (submitting) return;
      submitting = true;
      form.querySelector('[data-modal-error]')?.remove();
      const submitBtn = form.querySelector('[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.dataset.originalText = submitBtn.textContent;
        submitBtn.textContent = 'Saving…';
      }
      try {
        await onSubmit(form, overlay);
        close();
      } catch (err) {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = submitBtn.dataset.originalText || submitLabel;
        }
        if (!overlay.isConnected) return;
        let error = form.querySelector('[data-modal-error]');
        if (!error) {
          error = document.createElement('p');
          error.className = 'form-error';
          error.dataset.modalError = '';
          error.setAttribute('role', 'alert');
          form.querySelector('.modal-actions')?.before(error);
          if (!error.isConnected) form.append(error);
        }
        error.textContent = err.message || 'Something went wrong';
      } finally {
        submitting = false;
      }
    };
  }

  if (window.flatpickr) {
    flatpickr(overlay.querySelectorAll('input[type="date"]'), {
      dateFormat: 'Y-m-d',
      allowInput: true,
      altInput: true,
      altFormat: 'j M Y',
      static: true,
      monthSelectorType: 'static',
      onReady: (dates, dateText, fp) => {
        setupCalendarMonthPicker(dates, dateText, fp);
        syncFlatpickrA11y(fp);
      },
    });
  }

  overlay.querySelectorAll('select.form-select').forEach(sel => {
    if (sel.tomselect) return;
    if (sel.hasAttribute('data-searchable-category')) setupCategorySearch(sel);
    else if (window.TomSelect && !sel.matches('[data-searchable-group], [data-native-select]')) {
      createSearchableSelect(sel, { searchable: false, userOptions: { maxOptions: 200 } });
    }
  });

  const managed = showOverlay({
    root: overlay,
    dialog: overlay.querySelector('.modal'),
    trigger,
    initialFocus: () => overlay.querySelector('input:not([type=hidden], [type=file], [disabled]), textarea:not([disabled])'),
    onClose: () => {
      overlay.dispatchEvent(new Event('overlay-close'));
      destroyOverlayPickers(overlay);
      overlay.remove();
    },
    canDismiss: () => {
      if (submitting || discardPrompt) return false;
      if (!changed) return true;
      discardPrompt = true;
      confirmModal('Discard changes?', 'Your unsaved edits will be lost.', 'Discard changes')
        .then(discard => { if (discard) managed.close(); })
        .finally(() => { discardPrompt = false; });
      return false;
    },
  });
  const close = managed.close;
  return { overlay, close };
}

/**
 * Picture viewer with almost no chrome, in the manner of WhatsApp's photo view:
 * the image (or the initial avatar when there is no picture) floats over the
 * page at its natural size, with a floating close button instead of a titled
 * panel. Use this for every "view a picture" popup so they all look the same.
 */
export function pictureLightbox(src, label, { actionsHtml = '' } = {}) {
  return openModal('Profile picture', `
    <div class="picture-lightbox">
      <div class="picture-lightbox-stage">
        ${src && safeImageUrl(src)
          ? `<img src="${escAttr(safeImageUrl(src))}" alt="${escAttr(label)}">`
          : avatar(label, 240)}
      </div>
      ${actionsHtml ? `<div class="picture-lightbox-actions">${actionsHtml}</div>` : ''}
    </div>`, { variant: 'lightbox' });
}

export function confirmModal(title, message, confirmText = 'Confirm', cancelText = 'Cancel') {
  return new Promise((resolve) => {
    const { overlay, close } = openModal(title, `
      <p class="modal-lead confirm-message">${esc(message)}</p>
      <div class="modal-actions">
        <button type="button" class="btn btn-secondary" id="confirm-cancel-btn" data-confirm-cancel>${esc(cancelText)}</button>
        <button type="button" class="btn btn-primary" id="confirm-ok-btn" data-confirm-ok>${esc(confirmText)}</button>
      </div>
    `);

    let confirmed = false;
    overlay.addEventListener('overlay-close', () => resolve(confirmed), { once: true });
    const done = value => { confirmed = value; close(); };
    overlay.querySelector('#confirm-cancel-btn').onclick = () => done(false);
    overlay.querySelector('#confirm-ok-btn').onclick = () => done(true);
    overlay.querySelector('.modal-close').onclick = () => done(false);
    overlay.onclick = (e) => { if (e.target === overlay) done(false); };
  });
}

export function modalActions(cancelLabel = 'Cancel', submitLabel = 'Save') {
  return `
    <div class="modal-actions">
      <button type="button" class="btn btn-secondary" data-modal-cancel>${esc(cancelLabel)}</button>
      <button type="submit" class="btn btn-primary">${esc(submitLabel)}</button>
    </div>`;
}

/* ── Category options ───────────────────────────────────────────────────── */
export const EXPENSE_CATS = [
  'RENT', 'PG_AND_COLIVING', 'RENTAL_BROKERAGE', 'MOVING_AND_PACKING', 'FURNITURE', 'HOUSEHOLD_SUPPLIES',
  'DOMESTIC_HELP', 'SOCIETY_MAINTENANCE', 'HOME_LOAN_EMI', 'HOME_MAINTENANCE', 'PEST_CONTROL',
  'LAUNDRY_AND_DRY_CLEANING', 'PROPERTY_TAX', 'ELECTRICITY', 'WATER', 'WATER_TANKER', 'GAS', 'INTERNET', 'MOBILE_PHONE', 'OTT_SUBSCRIPTIONS',
  'GROCERIES', 'RESTAURANTS', 'FOOD_DELIVERY', 'COFFEE_AND_SNACKS', 'TIFFIN_AND_MEAL_PLANS', 'OFFICE_CANTEEN',
  'BREAKFAST', 'LUNCH', 'DINNER', 'SNACKS', 'DESSERTS',
  'FUEL', 'PUBLIC_TRANSPORT', 'METRO', 'OFFICE_SHUTTLE', 'VEHICLE_RENTAL', 'EV_CHARGING', 'BIKE_TAXI', 'CAB_AND_AUTO', 'VEHICLE_EMI', 'VEHICLE_MAINTENANCE', 'PARKING_AND_TOLLS', 'FLIGHT_AND_TRAIN',
  'DOCTOR_AND_CLINIC', 'HOSPITAL_CARE', 'DIAGNOSTIC_TESTS', 'DENTAL_CARE', 'EYE_CARE', 'MEDICINES', 'HEALTH_INSURANCE', 'GYM_AND_FITNESS', 'MENTAL_WELLNESS',
  'TUITION_AND_FEES', 'SCHOOL_TRANSPORT', 'BOOKS_AND_COURSES', 'COACHING', 'STUDENT_LOAN_EMI',
  'CLOTHING', 'ELECTRONICS', 'HOME_APPLIANCES', 'PERSONAL_CARE', 'SALON_AND_GROOMING', 'GIFTS_GIVEN', 'FESTIVALS_AND_CELEBRATIONS',
  'MOVIES_AND_EVENTS', 'GAMING', 'SPORTS_AND_HOBBIES', 'SPORTS_COURT_BOOKINGS', 'BOOKS_AND_MAGAZINES', 'TRAVEL_VACATION', 'HOTEL_AND_STAYS',
  'BANK_CHARGES', 'CARD_FEES', 'LOAN_INTEREST', 'SOFTWARE_SUBSCRIPTIONS', 'CLOUD_STORAGE', 'PROFESSIONAL_MEMBERSHIPS', 'LIFE_INSURANCE', 'VEHICLE_INSURANCE', 'CREDIT_CARD_PAYMENT', 'LOAN_REPAYMENT', 'MUTUAL_FUNDS_SIP', 'STOCKS_AND_TRADING', 'CRYPTO', 'EMERGENCY_FUND', 'FIXED_DEPOSIT',
  'CHARITY_AND_DONATIONS', 'TAXES', 'GOVERNMENT_AND_DOCUMENT_FEES', 'FINES_AND_PENALTIES', 'PETS', 'CHILDCARE', 'ELDER_CARE', 'FAMILY_SUPPORT', 'GOAL', 'SETTLEMENT', 'OTHERS', 'OWN_ACCOUNT_TRANSFER', 'BORROWING', 'LENDING', 'LOAN_PRINCIPAL', 'INVESTMENT_WITHDRAWAL',
  'BICYCLE', 'BUS_AND_TRAIN', 'CAR', 'CLEANING', 'EDUCATION', 'HOME_SERVICES', 'INSURANCE', 'LIQUOR', 'MEDICAL_EXPENSES', 'MOVIES', 'MUSIC',
  'OTHER_ENTERTAINMENT', 'OTHER_FOOD_AND_DRINK', 'OTHER_HOME', 'OTHER_LIFE', 'OTHER_TRANSPORTATION', 'OTHER_UTILITIES', 'PLANE', 'SPORTS', 'TRASH', 'TV_PHONE_INTERNET'
];

export const INCOME_CATS = [
  'SALARY', 'COMMISSION', 'CAPITAL_GAINS', 'FREELANCE', 'BUSINESS', 'INVESTMENTS', 'RENTAL_INCOME', 'DIVIDENDS', 'INTEREST', 'BONUS', 'PENSION', 'GOVT_BENEFITS', 'CASHBACK_REWARDS', 'GIFTS_RECEIVED', 'TAX_REFUND', 'SIDE_HUSTLE', 'OTHER_INCOME'
];

export const TRANSFER_CATS = ['OWN_ACCOUNT_TRANSFER', 'CREDIT_CARD_PAYMENT', 'BORROWING', 'LENDING', 'LOAN_PRINCIPAL'];
export const INVESTMENT_CATS = ['MUTUAL_FUNDS_SIP', 'STOCKS_AND_TRADING', 'CRYPTO', 'EMERGENCY_FUND', 'FIXED_DEPOSIT', 'INVESTMENT_WITHDRAWAL', 'GOAL'];
export const MOVEMENT_CATS = [...TRANSFER_CATS, ...INVESTMENT_CATS, 'SETTLEMENT'];
export const SPENDING_CATS = EXPENSE_CATS.filter(c => !MOVEMENT_CATS.includes(c));

export const CATEGORY_ITEMS = {
  BREAKFAST: ['Idli', 'Dosa', 'Upma', 'Poha', 'Pongal', 'Poori', 'Toast'],
  LUNCH: ['South Indian meals', 'Thali', 'Rice bowl', 'Biryani', 'Sandwich', 'Salad'],
  DINNER: ['Chapati and curry', 'Biryani', 'Dosa', 'Rice and dal', 'Pizza', 'Noodles'],
  SNACKS: ['Chaat', 'Samosa', 'Pakoda', 'Bajji', 'Bhel puri', 'Pani puri', 'Vada', 'Chips'],
  DESSERTS: ['Ice cream', 'Mithai', 'Mysore pak', 'Jalebi', 'Gulab jamun', 'Cake', 'Payasam'],
  COFFEE_AND_SNACKS: ['Filter coffee', 'Tea', 'Cold coffee', 'Juice', 'Lassi', 'Bakery snack'],
  GROCERIES: ['Vegetables', 'Fruit', 'Milk and dairy', 'Eggs', 'Meat and fish', 'Rice and atta', 'Dal and pulses', 'Oil and spices', 'Bread'],
  TIFFIN_AND_MEAL_PLANS: ['Breakfast plan', 'Lunch plan', 'Dinner plan', 'Monthly mess'],
  OFFICE_CANTEEN: ['Breakfast', 'Lunch', 'Dinner', 'Tea and snacks'],
  FOOD_DELIVERY: ['Swiggy', 'Zomato', 'Direct delivery', 'Takeaway'],
  BIKE_TAXI: ['Rapido bike', 'Uber Moto', 'Other bike taxi'],
  CAB_AND_AUTO: ['Rapido auto', 'Uber', 'Ola', 'Street auto', 'Airport taxi'],
  PUBLIC_TRANSPORT: ['BMTC bus', 'Vayu Vajra', 'Bus pass', 'Suburban train'],
  METRO: ['Namma Metro ticket', 'Metro smart card recharge'],
  PARKING_AND_TOLLS: ['Parking', 'FASTag toll'],
  FUEL: ['Petrol', 'Diesel', 'CNG'],
  PG_AND_COLIVING: ['PG room', 'Co-living room', 'Hostel'],
  DOMESTIC_HELP: ['Maid', 'Cook', 'Housekeeper'],
  HOME_MAINTENANCE: ['Plumber', 'Electrician', 'Carpenter', 'Appliance repair'],
  LAUNDRY_AND_DRY_CLEANING: ['Laundry', 'Ironing', 'Dry cleaning'],
  DIAGNOSTIC_TESTS: ['Blood test', 'X-ray', 'MRI', 'Ultrasound'],
  SALON_AND_GROOMING: ['Haircut', 'Shave', 'Salon treatment'],
  SPORTS_COURT_BOOKINGS: ['Badminton', 'Football turf', 'Cricket nets', 'Pickleball', 'Swimming'],
};

export const CATEGORY_HELP = {
  FREELANCE: 'Project or contract work for clients.',
  SIDE_HUSTLE: 'Gig work and part-time jobs outside your main work.',
  BUSINESS: 'Income from operating your business.',
  CAPITAL_GAINS: 'Realized investment profit only. Record returned capital as an investment withdrawal.',
  INVESTMENTS: 'Investment earnings. Use dividends, interest, or capital gains when known; exclude returned capital.',
  DIVIDENDS: 'Distributions paid by shares or funds.',
  INTEREST: 'Interest earned on savings, deposits, or lending.',
  TRAVEL_VACATION: 'Tours, packages, and other holiday costs. Use hotel and transport categories for separately itemized costs.',
  HOTEL_AND_STAYS: 'Accommodation costs, including stays during a vacation.',
  FLIGHT_AND_TRAIN: 'Intercity tickets. Use public transport for local journeys.',
  LOAN_PRINCIPAL: 'Principal repayment, excluded from spending. Record interest separately as loan interest.',
  HOME_LOAN_EMI: 'Whole home-loan installment. For principal and interest reporting, enter separate loan principal and loan interest transactions.',
  VEHICLE_EMI: 'Whole vehicle-loan installment. Split principal and interest for more precise spending reports.',
  STUDENT_LOAN_EMI: 'Whole student-loan installment. Split principal and interest for more precise spending reports.',
  LOAN_REPAYMENT: 'Whole loan installment. Split into loan principal and loan interest when the breakdown is available.',
  CREDIT_CARD_PAYMENT: 'Repayment only; purchases should be recorded separately under their spending categories.',
  INVESTMENT_WITHDRAWAL: 'Returned investment capital, excluded from income. Record earnings separately.',
};

export function transactionCategories(type, kind = 'STANDARD', current) {
  let cats = kind === 'TRANSFER' ? TRANSFER_CATS
    : kind === 'INVESTMENT' ? INVESTMENT_CATS
    : ['REFUND', 'REIMBURSEMENT'].includes(kind) ? SPENDING_CATS
    : type === 'INCOME' ? INCOME_CATS : SPENDING_CATS;
  return current && !cats.includes(current) ? [...cats, current] : cats;
}

export function transactionKindLabel(t) {
  const kind = t.transactionKind || 'STANDARD';
  if (kind !== 'STANDARD') return ({ TRANSFER: 'Transfer', INVESTMENT: 'Savings / investment', REFUND: 'Refund', REIMBURSEMENT: 'Reimbursement' })[kind] || '';
  const cat = t.category || t.expenseCategory || t.incomeCategory;
  return MOVEMENT_CATS.includes(cat) ? 'Money movement' : '';
}

// Include Splitwise names and common local terms in category search.
const CATEGORY_SEARCH_ALIASES = {
  PG_AND_COLIVING: 'paying guest co-living hostel',
  RENTAL_BROKERAGE: 'rental broker agent commission',
  MOVING_AND_PACKING: 'packers movers relocation shifting',
  PEST_CONTROL: 'fumigation termite mosquito',
  LAUNDRY_AND_DRY_CLEANING: 'dhobi ironing wash and fold',
  WATER_TANKER: 'private water supply',
  TIFFIN_AND_MEAL_PLANS: 'mess dabba home meals',
  OFFICE_CANTEEN: 'workplace cafeteria subsidized lunch',
  METRO: 'Namma Metro BMRCL smart card recharge',
  OFFICE_SHUTTLE: 'company bus employee commute',
  VEHICLE_RENTAL: 'self-drive car bike scooter rental',
  EV_CHARGING: 'electric vehicle charging station',
  HOSPITAL_CARE: 'admission inpatient surgery emergency room',
  DIAGNOSTIC_TESTS: 'lab blood test scan MRI X-ray',
  DENTAL_CARE: 'dentist orthodontics braces',
  EYE_CARE: 'optician glasses spectacles contact lenses',
  SCHOOL_TRANSPORT: 'school bus school van',
  SALON_AND_GROOMING: 'barber haircut parlour',
  SPORTS_COURT_BOOKINGS: 'badminton turf football pickleball swimming pool',
  FESTIVALS_AND_CELEBRATIONS: 'puja pooja Diwali Deepavali Ugadi Ganesha wedding birthday',
  FAMILY_SUPPORT: 'family allowance money sent home remittance',
  GOVERNMENT_AND_DOCUMENT_FEES: 'passport driving licence registration certificate',
  PUBLIC_TRANSPORT: 'BMTC bus Vayu Vajra airport bus transit',
  DOMESTIC_HELP: 'maid cook housekeeper',
  SOCIETY_MAINTENANCE: 'apartment dues RWA',
  ELECTRICITY: 'Utilities BESCOM power bill',
  WATER: 'Utilities BWSSB water bill',
  PROPERTY_TAX: 'BBMP property tax khata',
  INTERNET: 'Wi-Fi broadband ACT JioFiber',
  MOBILE_PHONE: 'prepaid recharge postpaid SIM',
  BIKE_TAXI: 'Rapido bike ride Uber Moto two-wheeler ride',
  CAB_AND_AUTO: 'Transportation Taxi autorickshaw Uber Ola Rapido',
  PARKING_AND_TOLLS: 'Transportation FASTag',
  GROCERIES: 'Food and drink kirana supermarket vegetable market quick commerce Blinkit Zepto Instamart',
  FOOD_DELIVERY: 'Swiggy Zomato takeaway',
  COFFEE_AND_SNACKS: 'filter coffee chai tea café',
  BREAKFAST: 'morning meal tiffin idli dosa upma poha',
  LUNCH: 'midday meal thali meals',
  DINNER: 'evening meal supper',
  SNACKS: 'street food chaats chaat samosa bhel evening snacks',
  DESSERTS: 'sweets mithai ice cream cake bakery dessert',
  CLEANING: "Utilities",
  GAS: "Utilities Heat/gas LPG cylinder piped gas",
  OTHER_UTILITIES: "Utilities",
  TRASH: "Utilities",
  TV_PHONE_INTERNET: "Utilities TV/Phone/Internet",
  OTHERS: "Uncategorized General",
  GAMING: "Entertainment Games",
  MOVIES: "Entertainment",
  MUSIC: "Entertainment",
  OTHER_ENTERTAINMENT: "Entertainment",
  SPORTS: "Entertainment",
  RESTAURANTS: "Food and drink Dining out",
  LIQUOR: "Food and drink",
  OTHER_FOOD_AND_DRINK: "Food and drink",
  ELECTRONICS: "Home",
  FURNITURE: "Home",
  HOUSEHOLD_SUPPLIES: "Home",
  HOME_MAINTENANCE: "Home",
  HOME_LOAN_EMI: "Home Mortgage",
  OTHER_HOME: "Home",
  PETS: "Home",
  RENT: "Home",
  HOME_SERVICES: "Home",
  BICYCLE: "Transportation",
  BUS_AND_TRAIN: "Transportation Bus/train",
  CAR: "Transportation",
  FUEL: "Transportation Gas/fuel",
  HOTEL_AND_STAYS: "Transportation",
  OTHER_TRANSPORTATION: "Transportation",
  PLANE: "Transportation",
  CHILDCARE: "Life",
  CLOTHING: "Life",
  EDUCATION: "Life",
  GIFTS_GIVEN: "Life",
  INSURANCE: "Life",
  MEDICAL_EXPENSES: "Life",
  OTHER_LIFE: "Life",
  TAXES: "Life",
};

export function categoryOptions(cats, selected) {
  return cats.map(c => {
    const alias = CATEGORY_SEARCH_ALIASES[c] || '';
    return `<option value="${escAttr(c)}" data-alias="${escAttr(alias)}" title="${escAttr(CATEGORY_HELP[c] || '')}" ${selected === c ? 'selected' : ''}>${esc(formatCategory(c))}</option>`;
  }).join('');
}

// Rebuilding a select never requires interpreting text or a DOM value as HTML.
export function replaceCategoryOptions(select, cats, selected) {
  const options = cats.map(category => {
    const option = document.createElement('option');
    option.value = category;
    option.textContent = formatCategory(category);
    option.dataset.alias = CATEGORY_SEARCH_ALIASES[category] || '';
    option.title = CATEGORY_HELP[category] || '';
    option.selected = category === selected;
    return option;
  });
  select.replaceChildren(...options);
}

export function categoryIconHtml(cat, size = 'sm') {
  return `<span class="category-icon" aria-hidden="true">${icon(categoryIcon(cat), size)}</span>`;
}

export function setupCategorySearch(select, { allowEmptyOption = false, native = false } = {}) {
  if (select.disabled) {
    const search = select.previousElementSibling;
    if (search?.matches('.category-search-fallback')) search.hidden = true;
    return;
  }
  if (window.TomSelect && !native) {
    const categoryLabel = (option, className) => `<div class="${className}">${option.value ? categoryIconHtml(option.value) : ''}<span>${esc(option.text)}</span></div>`;
    createSearchableSelect(select, {
      searchable: true,
      searchLabel: 'Search categories',
      searchPlaceholder: 'Search categories…',
      userOptions: {
        allowEmptyOption,
        render: {
          option: option => categoryLabel(option, 'category-option'),
          item: option => categoryLabel(option, 'category-option'),
        },
        placeholder: 'Search categories…',
        maxOptions: null,
        searchField: ['text', 'alias'],
      },
    });
    return;
  }

  setupSelectSearchFallback(select, 'Search categories', option =>
    `${option.text} ${CATEGORY_SEARCH_ALIASES[option.value] || ''}`);
}

export function setupGroupSearch(select) {
  if (window.TomSelect) {
    createSearchableSelect(select, {
      searchable: true,
      searchLabel: 'Search groups',
      searchPlaceholder: 'Search groups…',
      userOptions: {
        allowEmptyOption: true,
        maxOptions: null,
      },
    });
  } else {
    setupSelectSearchFallback(select, 'Search groups', option => option.text);
  }
}

function setupSelectSearchFallback(select, label, optionText) {
  let search = select.previousElementSibling;
  if (!search?.matches('.category-search-fallback')) {
    search = document.createElement('input');
    search.type = 'search';
    search.className = 'form-input category-search-fallback';
    search.placeholder = `${label}…`;
    search.setAttribute('aria-label', label);
    select.before(search);
  }
  const entries = [...select.children].map(element => ({
    element,
    options: element.tagName === 'OPTGROUP' ? [...element.children] : [element],
  }));
  search.hidden = false;
  search.value = '';
  search.oninput = () => {
    const query = search.value.trim().toLowerCase();
    const selected = select.value;
    const visibleEntries = entries.flatMap(({ element, options }) => {
      const matching = options.filter(option =>
        !option.value || option.value === selected || optionText(option).toLowerCase().includes(query));
      if (!matching.length) return [];
      if (element.tagName === 'OPTGROUP') element.replaceChildren(...matching);
      return [element];
    });
    select.replaceChildren(...visibleEntries);
    select.value = selected;
  };
}

export async function openReceiptLightbox(url) {
  const safe = safeImageUrl(url);
  if (!safe || !safe.startsWith('/api/storage/receipts/')) return;
  const isPdf = String(safe).toLowerCase().endsWith('.pdf');
  const pdfWindow = isPdf ? window.open('', '_blank') : null;
  let displayUrl;
  try { displayUrl = await protectedReceiptBlob(safe); }
  catch { pdfWindow?.close(); return; }
  if (isPdf) {
    if (pdfWindow) {
      pdfWindow.opener = null;
      pdfWindow.location.href = displayUrl;
    }
    setTimeout(() => URL.revokeObjectURL(displayUrl), 60000);
  } else {
    const { overlay } = openModal('Receipt', `<div class="receipt-lightbox"><img src="${escAttr(displayUrl)}" alt="Receipt"></div>`, { size: 'lg' });
    overlay.addEventListener('overlay-close', () => URL.revokeObjectURL(displayUrl), { once: true });
  }
}
window.openReceiptLightbox = openReceiptLightbox;

/* Delegated handlers keep the generated markup free of inline `onclick`
   attributes, which a Content-Security-Policy would otherwise have to allow. */
document.addEventListener('click', (e) => {
  const nav = e.target instanceof Element ? e.target.closest('[data-nav-to]') : null;
  if (nav) {
    e.preventDefault();
    if (typeof window.navigateTo === 'function') window.navigateTo(nav.dataset.navTo);
    return;
  }
  const receipt = e.target instanceof Element ? e.target.closest('[data-open-receipt]') : null;
  if (receipt) {
    e.preventDefault();
    openReceiptLightbox(receipt.dataset.openReceipt);
  }
});

/* ── Skeletons ──────────────────────────────────────────────────────────── */
export function skeletonKpiRow(count = 4) {
  return `<div class="figures">${Array.from({ length: count }, () =>
    `<div class="figure"><div class="skeleton skeleton-label"></div><div class="skeleton skeleton-value"></div></div>`
  ).join('')}</div>`;
}

export function skeletonChart(height = 280) {
  return `<div class="skeleton skeleton-chart" style="height:${height}px"></div>`;
}

export function skeletonRows(count = 5) {
  return Array.from({ length: count }, () => `
    <div class="skeleton-row">
      <div class="skeleton skeleton-avatar"></div>
      <div class="skeleton-row-text">
        <div class="skeleton skeleton-line"></div>
        <div class="skeleton skeleton-line skeleton-line--short"></div>
      </div>
      <div class="skeleton skeleton-amount"></div>
    </div>`).join('');
}

/* ── Themed tooltips ─────────────────────────────────────────────────────
   Native `title` tooltips are drawn by the OS (black on most Linux desktops)
   and cannot be themed. Any element carrying a title gets the same text in a
   themed bubble; the title is moved to data-tooltip so the native one never
   appears. Delegated, so elements rendered later work automatically. */
let appTooltip = null;

function tooltipTarget(node) {
  const el = node instanceof Element ? node.closest('[title], [data-tooltip]') : null;
  if (!el) return null;
  return (el.getAttribute('title') || el.getAttribute('data-tooltip')) ? el : null;
}

function showAppTooltip(el) {
  if (el.closest('[inert], [role=dialog]')) return;
  const text = el.getAttribute('data-tooltip') || el.getAttribute('title');
  if (!text) return;
  if (el.hasAttribute('title')) {
    el.setAttribute('data-tooltip', el.getAttribute('title'));
    el.removeAttribute('title');
  }
  if (!appTooltip) {
    appTooltip = document.createElement('div');
    appTooltip.className = 'app-tooltip';
    appTooltip.setAttribute('role', 'tooltip');
    document.body.appendChild(appTooltip);
  }
  appTooltip.textContent = text;
  appTooltip.classList.add('is-visible');

  const r = el.getBoundingClientRect();
  const t = appTooltip.getBoundingClientRect();
  let left = r.left + r.width / 2 - t.width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - t.width - 8));
  let top = r.top - t.height - 8;
  if (top < 8) top = r.bottom + 8;
  appTooltip.style.left = `${left}px`;
  appTooltip.style.top = `${top}px`;
}

function hideAppTooltip() {
  if (appTooltip) appTooltip.classList.remove('is-visible');
}

window.addEventListener('overlay-change', hideAppTooltip);
window.addEventListener('view-unmount', hideAppTooltip);

document.addEventListener('mouseover', (e) => {
  const el = tooltipTarget(e.target);
  if (el) showAppTooltip(el);
  else hideAppTooltip();
});
document.addEventListener('mouseout', (e) => {
  const el = tooltipTarget(e.target);
  if (el && el.contains(e.relatedTarget)) return;
  if (el) hideAppTooltip();
});
document.addEventListener('focusin', (e) => {
  const el = tooltipTarget(e.target);
  if (el) showAppTooltip(el);
});
document.addEventListener('focusout', hideAppTooltip);
