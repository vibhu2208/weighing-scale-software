/**
 * Bulk Photos filters live in the URL so Edit → Back restores them,
 * while a sidebar click on /bulk-photos (no query) returns to defaults.
 */

export const BULK_PHOTOS_FILTER_DEFAULTS = {
  day: 'today',
  customDate: '',
  rangeFrom: '',
  rangeTo: '',
  vehicle: 'all',
  operator: 'all',
  destination: 'all',
  ticketStatus: 'all',
  syncFilter: 'all',
  photoFilter: 'all',
  search: '',
};

const DAY_VALUES = new Set([
  'today',
  'tomorrow',
  'yesterday',
  'last_7_days',
  'this_month',
  'custom',
  'range',
]);
const TICKET_VALUES = new Set(['all', 'CLOSED', 'OPEN']);
const SYNC_VALUES = new Set(['all', 'hold', 'synced', 'pending', 'waiting']);
const PHOTO_VALUES = new Set(['all', 'missing', 'complete']);
const MAX_FILTER_LEN = 120;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;

function readSearchParams(search) {
  if (search instanceof URLSearchParams) return search;
  const text = String(search || '');
  return new URLSearchParams(text.startsWith('?') ? text.slice(1) : text);
}

function cleanText(value) {
  return String(value || '').replace(CONTROL_CHARS, '');
}

function pickAllowed(value, allowed, fallback) {
  const text = cleanText(value).trim();
  return allowed.has(text) ? text : fallback;
}

function pickNamed(value, fallback) {
  const text = cleanText(value).trim();
  if (!text || text.length > MAX_FILTER_LEN) return fallback;
  return text;
}

export function isRealYmd(value) {
  const text = String(value || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export function parseBulkPhotosSearch(search) {
  const params = readSearchParams(search);
  let day = pickAllowed(params.get('day'), DAY_VALUES, BULK_PHOTOS_FILTER_DEFAULTS.day);
  const date = cleanText(params.get('date')).trim();
  const customDate = day === 'custom' && isRealYmd(date) ? date : '';
  if (day === 'custom' && !customDate) day = BULK_PHOTOS_FILTER_DEFAULTS.day;
  let rangeFrom = '';
  let rangeTo = '';
  if (day === 'range') {
    const from = cleanText(params.get('from')).trim();
    const to = cleanText(params.get('to')).trim();
    if (isRealYmd(from) && isRealYmd(to)) {
      [rangeFrom, rangeTo] = from <= to ? [from, to] : [to, from];
    } else {
      day = BULK_PHOTOS_FILTER_DEFAULTS.day;
    }
  }
  const searchText = cleanText(params.get('q'));
  return {
    day,
    customDate,
    rangeFrom,
    rangeTo,
    vehicle: pickNamed(params.get('vehicle'), BULK_PHOTOS_FILTER_DEFAULTS.vehicle),
    operator: pickNamed(params.get('operator'), BULK_PHOTOS_FILTER_DEFAULTS.operator),
    destination: pickNamed(params.get('destination'), BULK_PHOTOS_FILTER_DEFAULTS.destination),
    ticketStatus: pickAllowed(
      params.get('status'),
      TICKET_VALUES,
      BULK_PHOTOS_FILTER_DEFAULTS.ticketStatus,
    ),
    syncFilter: pickAllowed(params.get('sync'), SYNC_VALUES, BULK_PHOTOS_FILTER_DEFAULTS.syncFilter),
    photoFilter: pickAllowed(
      params.get('photos'),
      PHOTO_VALUES,
      BULK_PHOTOS_FILTER_DEFAULTS.photoFilter,
    ),
    search: searchText.length > MAX_FILTER_LEN ? searchText.slice(0, MAX_FILTER_LEN) : searchText,
  };
}

export function serializeBulkPhotosSearch(state) {
  const parsed = parseBulkPhotosSearch(
    (() => {
      const params = new URLSearchParams();
      if (state?.day) params.set('day', state.day);
      if (state?.customDate) params.set('date', state.customDate);
      if (state?.rangeFrom) params.set('from', state.rangeFrom);
      if (state?.rangeTo) params.set('to', state.rangeTo);
      if (state?.vehicle) params.set('vehicle', state.vehicle);
      if (state?.operator) params.set('operator', state.operator);
      if (state?.destination) params.set('destination', state.destination);
      if (state?.ticketStatus) params.set('status', state.ticketStatus);
      if (state?.syncFilter) params.set('sync', state.syncFilter);
      if (state?.photoFilter) params.set('photos', state.photoFilter);
      if (state?.search) params.set('q', state.search);
      return params;
    })(),
  );
  const params = new URLSearchParams();
  if (parsed.day !== BULK_PHOTOS_FILTER_DEFAULTS.day) params.set('day', parsed.day);
  if (parsed.day === 'custom' && parsed.customDate) params.set('date', parsed.customDate);
  if (parsed.day === 'range') {
    params.set('from', parsed.rangeFrom);
    params.set('to', parsed.rangeTo);
  }
  if (parsed.vehicle !== BULK_PHOTOS_FILTER_DEFAULTS.vehicle) params.set('vehicle', parsed.vehicle);
  if (parsed.operator !== BULK_PHOTOS_FILTER_DEFAULTS.operator) {
    params.set('operator', parsed.operator);
  }
  if (parsed.destination !== BULK_PHOTOS_FILTER_DEFAULTS.destination) {
    params.set('destination', parsed.destination);
  }
  if (parsed.ticketStatus !== BULK_PHOTOS_FILTER_DEFAULTS.ticketStatus) {
    params.set('status', parsed.ticketStatus);
  }
  if (parsed.syncFilter !== BULK_PHOTOS_FILTER_DEFAULTS.syncFilter) {
    params.set('sync', parsed.syncFilter);
  }
  if (parsed.photoFilter !== BULK_PHOTOS_FILTER_DEFAULTS.photoFilter) {
    params.set('photos', parsed.photoFilter);
  }
  if (parsed.search.trim()) params.set('q', parsed.search);
  return params;
}

export function bulkPhotosSearchString(state) {
  const params = serializeBulkPhotosSearch(state);
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function bulkPhotosListPath(searchOrState) {
  if (
    searchOrState &&
    typeof searchOrState === 'object' &&
    !(searchOrState instanceof URLSearchParams) &&
    !('get' in searchOrState)
  ) {
    return `/bulk-photos${bulkPhotosSearchString(searchOrState)}`;
  }
  return `/bulk-photos${bulkPhotosSearchString(parseBulkPhotosSearch(searchOrState))}`;
}
