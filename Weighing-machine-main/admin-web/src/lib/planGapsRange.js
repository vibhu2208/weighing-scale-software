/**
 * Date window for the Plan gaps reservations list.
 * `recent` = yesterday 00:00 local onwards (keeps upcoming scheduled gaps visible).
 */

export const PLAN_GAPS_RANGE_MODES = ['recent', 'all', 'custom'];

export const PLAN_GAPS_LIMITS = { recent: 150, all: 300, custom: 300 };

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad(n) {
  return String(n).padStart(2, '0');
}

/** Local calendar date as YYYY-MM-DD. */
export function toDateInputValue(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Parses YYYY-MM-DD as local midnight; null if malformed or not a real date. */
export function parseLocalDate(value) {
  const m = DATE_RE.exec(String(value || ''));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d, 0, 0, 0, 0);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) {
    return null;
  }
  return date;
}

export function startOfYesterday(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
}

/**
 * API query bounds for a range mode. Throws on an invalid custom range.
 * @returns {{ from?: string, to?: string }}
 */
export function planGapsRangeParams(mode, custom = {}, now = new Date()) {
  if (mode === 'all') return {};
  if (mode === 'custom') {
    const out = {};
    let fromDate = null;
    if (custom.from) {
      fromDate = parseLocalDate(custom.from);
      if (!fromDate) throw new Error('From date is invalid');
      out.from = fromDate.toISOString();
    }
    if (custom.to) {
      const toDate = parseLocalDate(custom.to);
      if (!toDate) throw new Error('To date is invalid');
      const endOfDay = new Date(
        toDate.getFullYear(),
        toDate.getMonth(),
        toDate.getDate(),
        23,
        59,
        59,
        999,
      );
      if (fromDate && endOfDay < fromDate) throw new Error('From date must be on or before To date');
      out.to = endOfDay.toISOString();
    }
    return out;
  }
  return { from: startOfYesterday(now).toISOString() };
}

export function planGapsRangeLabel(mode, custom = {}) {
  if (mode === 'all') return 'all dates';
  if (mode === 'custom') {
    if (custom.from && custom.to) {
      return custom.from === custom.to ? custom.from : `${custom.from} to ${custom.to}`;
    }
    if (custom.from) return `from ${custom.from}`;
    if (custom.to) return `up to ${custom.to}`;
    return 'all dates';
  }
  return 'yesterday, today & upcoming';
}
