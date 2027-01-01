import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  adjustBulkPhotosRange,
  bulkPhotosRange,
  bulkPhotosRangeDates,
  chunk,
  fetchAllRemoteTrips,
  isLongBulkPhotosRange,
  mergeReportZips,
} from './bulkPhotosRange.js';

test('this month covers the whole local calendar month', () => {
  const range = bulkPhotosRange({ day: 'this_month' }, new Date(2026, 11, 10, 9));
  assert.equal(Date.parse(range.from), new Date(2026, 11, 1).getTime());
  assert.equal(Date.parse(range.to), new Date(2026, 11, 31, 23, 59, 59, 999).getTime());
  assert.deepEqual(bulkPhotosRangeDates({ day: 'this_month' }, new Date(2026, 1, 5)), {
    rangeFrom: '2026-02-01',
    rangeTo: '2026-02-28',
  });
});

test('date range includes both end days', () => {
  const range = bulkPhotosRange({ day: 'range', rangeFrom: '2026-12-03', rangeTo: '2026-12-20' });
  assert.equal(Date.parse(range.from), new Date(2026, 11, 3).getTime());
  assert.equal(Date.parse(range.to), new Date(2026, 11, 20, 23, 59, 59, 999).getTime());
  assert.equal(isLongBulkPhotosRange(range), true);
  assert.equal(isLongBulkPhotosRange(bulkPhotosRange({ day: 'last_7_days' })), false);
});

test('moving one range end past the other drags it along', () => {
  const current = { rangeFrom: '2026-12-05', rangeTo: '2026-12-10' };
  assert.deepEqual(adjustBulkPhotosRange(current, 'from', '2026-12-01'), {
    rangeFrom: '2026-12-01',
    rangeTo: '2026-12-10',
  });
  assert.deepEqual(adjustBulkPhotosRange(current, 'from', '2026-12-12'), {
    rangeFrom: '2026-12-12',
    rangeTo: '2026-12-12',
  });
  assert.deepEqual(adjustBulkPhotosRange(current, 'to', '2026-12-02'), {
    rangeFrom: '2026-12-02',
    rangeTo: '2026-12-02',
  });
});

test('fetchAllRemoteTrips pages through every trip', async () => {
  const all = Array.from({ length: 7 }, (_, i) => ({ id: `t${i}` }));
  const get = async ({ limit, offset }) => ({
    rows: all.slice(Number(offset), Number(offset) + Number(limit)),
  });
  const full = await fetchAllRemoteTrips(get, {}, { pageSize: 3 });
  assert.equal(full.rows.length, 7);
  assert.equal(full.truncated, false);
  const capped = await fetchAllRemoteTrips(get, {}, { pageSize: 3, max: 6 });
  assert.equal(capped.rows.length, 6);
  assert.equal(capped.truncated, true);
  const ignoresOffset = await fetchAllRemoteTrips(async () => ({ rows: all.slice(0, 3) }), {}, {
    pageSize: 3,
  });
  assert.equal(ignoresOffset.rows.length, 3);
});

test('mergeReportZips combines batches without overwriting entries', async () => {
  assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
  const make = async (files) => {
    const zip = new JSZip();
    for (const [name, body] of Object.entries(files)) zip.file(name, body);
    return zip.generateAsync({ type: 'uint8array' });
  };
  const a = await make({ 'r/1111.pdf': 'a', 'r/_errors.txt': 'one' });
  const b = await make({ 'r/1111.pdf': 'b', 'r/2222.pdf': 'c', 'r/_errors.txt': 'two' });
  assert.equal(await mergeReportZips([a]), a);
  const merged = await JSZip.loadAsync(await (await mergeReportZips([a, b])).arrayBuffer());
  assert.equal(await merged.file('r/1111.pdf').async('string'), 'a');
  assert.equal(await merged.file('r/1111-2.pdf').async('string'), 'b');
  assert.equal(await merged.file('r/2222.pdf').async('string'), 'c');
  assert.equal(await merged.file('r/_errors.txt').async('string'), 'one\ntwo');
});
