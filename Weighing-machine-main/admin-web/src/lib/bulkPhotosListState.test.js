import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BULK_PHOTOS_FILTER_DEFAULTS,
  bulkPhotosListPath,
  bulkPhotosSearchString,
  isRealYmd,
  parseBulkPhotosSearch,
  serializeBulkPhotosSearch,
} from './bulkPhotosListState.js';
import { reportEditBackPath, reportEditPath } from './reportsListState.js';

test('round-trips applied Bulk Photos filters through the URL', () => {
  const applied = {
    day: 'yesterday',
    customDate: '',
    rangeFrom: '',
    rangeTo: '',
    vehicle: 'KA01AB8815',
    operator: 'Ravi',
    destination: 'Plant A',
    ticketStatus: 'CLOSED',
    syncFilter: 'hold',
    photoFilter: 'missing',
    search: '8815',
  };
  const search = bulkPhotosSearchString(applied);
  assert.equal(
    search,
    '?day=yesterday&vehicle=KA01AB8815&operator=Ravi&destination=Plant+A&status=CLOSED&sync=hold&photos=missing&q=8815',
  );
  assert.deepEqual(parseBulkPhotosSearch(search), applied);
  assert.equal(bulkPhotosListPath(applied), `/bulk-photos${search}`);
});

test('defaults serialize to an empty query so sidebar /bulk-photos resets the list', () => {
  assert.equal(bulkPhotosSearchString(BULK_PHOTOS_FILTER_DEFAULTS), '');
  assert.equal(bulkPhotosListPath(BULK_PHOTOS_FILTER_DEFAULTS), '/bulk-photos');
  assert.deepEqual(parseBulkPhotosSearch(''), BULK_PHOTOS_FILTER_DEFAULTS);
});

test('preserves custom date and ignores unknown filter values', () => {
  const parsed = parseBulkPhotosSearch('day=custom&date=2026-10-21&status=NOPE&sync=hold');
  assert.equal(parsed.day, 'custom');
  assert.equal(parsed.customDate, '2026-10-21');
  assert.equal(parsed.ticketStatus, 'all');
  assert.equal(parsed.syncFilter, 'hold');
  assert.equal(bulkPhotosListPath(parsed), '/bulk-photos?day=custom&date=2026-10-21&sync=hold');
});

test('edit back returns to Bulk Photos with the applied filters', () => {
  const from = bulkPhotosListPath({
    ...BULK_PHOTOS_FILTER_DEFAULTS,
    day: 'yesterday',
    destination: 'Plant A',
  });
  const editPath = reportEditPath('WB1234', { from });
  assert.equal(
    editPath,
    '/reports/WB1234/edit?from=%2Fbulk-photos%3Fday%3Dyesterday%26destination%3DPlant%2BA',
  );
  const editSearch = editPath.slice(editPath.indexOf('?'));
  assert.equal(reportEditBackPath(editSearch), '/bulk-photos?day=yesterday&destination=Plant+A');
});

test('serialize omits default today so a later sidebar visit starts fresh', () => {
  const params = serializeBulkPhotosSearch({
    ...BULK_PHOTOS_FILTER_DEFAULTS,
    day: 'today',
    search: '',
  });
  assert.equal(params.toString(), '');
});

test('drops unknown, oversized, and impossible custom-date filters', () => {
  assert.equal(isRealYmd('2026-02-31'), false);
  assert.equal(isRealYmd('2026-12-21'), true);
  const parsed = parseBulkPhotosSearch(
    `day=custom&date=2026-02-31&vehicle=${'A'.repeat(121)}&status=CLOSED&q=ok`,
  );
  assert.equal(parsed.day, 'today');
  assert.equal(parsed.customDate, '');
  assert.equal(parsed.vehicle, 'all');
  assert.equal(parsed.ticketStatus, 'CLOSED');
  assert.equal(parsed.search, 'ok');
  assert.equal(
    bulkPhotosListPath('day=yesterday&destination=GHAZIABAD&next=https://evil.example'),
    '/bulk-photos?day=yesterday&destination=GHAZIABAD',
  );
});

test('keeps this month and date range filters through Edit and back', () => {
  assert.equal(parseBulkPhotosSearch('day=this_month').day, 'this_month');
  const from = bulkPhotosListPath({
    ...BULK_PHOTOS_FILTER_DEFAULTS,
    day: 'range',
    rangeFrom: '2026-12-01',
    rangeTo: '2026-12-15',
  });
  assert.equal(from, '/bulk-photos?day=range&from=2026-12-01&to=2026-12-15');
  const editPath = reportEditPath('WB1234', { from });
  assert.equal(reportEditBackPath(editPath.slice(editPath.indexOf('?'))), from);
});

test('normalizes reversed ranges and drops invalid ones', () => {
  const reversed = parseBulkPhotosSearch('day=range&from=2026-12-15&to=2026-12-01');
  assert.equal(reversed.rangeFrom, '2026-12-01');
  assert.equal(reversed.rangeTo, '2026-12-15');
  const invalid = parseBulkPhotosSearch('day=range&from=2026-12-01&to=2026-02-31');
  assert.equal(invalid.day, 'today');
  assert.equal(invalid.rangeFrom, '');
  assert.equal(bulkPhotosSearchString({ day: 'today', rangeFrom: '2026-12-01' }), '');
});
