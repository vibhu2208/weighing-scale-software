import { periodToRange, rangeForLocalDate, ymd } from './format.js';

export const BULK_TRIPS_PAGE_SIZE = 250;
export const BULK_TRIPS_MAX = 5000;
export const BULK_ZIP_BATCH_SIZE = 200;
export const BULK_PUSH_BATCH_SIZE = 200;

/** Inclusive local-time bounds for the Bulk Photos day filter. */
export function bulkPhotosRange({ day, customDate, rangeFrom, rangeTo }, now = new Date()) {
  if (day === 'custom') return rangeForLocalDate(customDate);
  if (day === 'range') {
    return { from: rangeForLocalDate(rangeFrom).from, to: rangeForLocalDate(rangeTo).to };
  }
  if (day === 'this_month') {
    // Whole calendar month so trips dated later this month are included too.
    const from = new Date(now.getFullYear(), now.getMonth(), 1);
    const to = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    return { from: from.toISOString(), to: to.toISOString() };
  }
  return periodToRange(day);
}

/** The current filter's bounds as YYYY-MM-DD, used to seed the range pickers. */
export function bulkPhotosRangeDates(filters, now = new Date()) {
  const range = bulkPhotosRange(filters, now);
  return { rangeFrom: ymd(new Date(range.from)), rangeTo: ymd(new Date(range.to)) };
}

/** Move one end of the range; the other end follows if they would cross. */
export function adjustBulkPhotosRange({ rangeFrom, rangeTo }, edge, value) {
  if (edge === 'from') {
    return { rangeFrom: value, rangeTo: value > rangeTo ? value : rangeTo };
  }
  return { rangeFrom: value < rangeFrom ? value : rangeFrom, rangeTo: value };
}

export function isLongBulkPhotosRange(range) {
  const span = Date.parse(range.to) - Date.parse(range.from);
  return span > 7 * 86400000 + 3600000;
}

/** Page through GET /remote-trips until the whole window is loaded. */
export async function fetchAllRemoteTrips(
  getRemoteTrips,
  params,
  { pageSize = BULK_TRIPS_PAGE_SIZE, max = BULK_TRIPS_MAX, isCancelled = () => false } = {},
) {
  const byId = new Map();
  let offset = 0;
  while (byId.size < max) {
    const data = await getRemoteTrips({
      ...params,
      limit: String(pageSize),
      offset: String(offset),
    });
    const page = data?.rows || [];
    const before = byId.size;
    for (const row of page) {
      if (row?.id) byId.set(row.id, row);
    }
    if (page.length < pageSize || byId.size === before) {
      return { rows: [...byId.values()], truncated: false };
    }
    if (isCancelled()) return { rows: [], truncated: false, cancelled: true };
    offset += page.length;
  }
  return { rows: [...byId.values()].slice(0, max), truncated: true };
}

export function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function uniqueEntryName(name, used) {
  if (!used.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (used.has(`${stem}-${n}${ext}`)) n += 1;
  return `${stem}-${n}${ext}`;
}

/** Combine several server-built report zips into one archive. */
export async function mergeReportZips(blobs) {
  if (blobs.length === 1) return blobs[0];
  const { default: JSZip } = await import('jszip');
  const merged = new JSZip();
  const used = new Set();
  const errors = new Map();
  for (const blob of blobs) {
    const zip = await JSZip.loadAsync(blob instanceof Blob ? await blob.arrayBuffer() : blob);
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      if (entry.name.endsWith('/_errors.txt') || entry.name === '_errors.txt') {
        const text = await entry.async('string');
        errors.set(entry.name, [...(errors.get(entry.name) || []), text]);
        continue;
      }
      const name = uniqueEntryName(entry.name, used);
      used.add(name);
      merged.file(name, await entry.async('uint8array'));
    }
  }
  for (const [name, parts] of errors) merged.file(name, parts.join('\n'));
  return merged.generateAsync({ type: 'blob', compression: 'STORE', mimeType: 'application/zip' });
}
