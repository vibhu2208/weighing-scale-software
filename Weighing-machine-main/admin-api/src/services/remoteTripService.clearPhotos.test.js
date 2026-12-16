'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeClearPhotoColumns,
  clearPhotos,
  clearReportPhotos,
} = require('./remoteTripService');

test('normalizeClearPhotoColumns accepts pass/slot pairs only', () => {
  assert.deepEqual(
    normalizeClearPhotoColumns([
      { pass: 'arrival', slot: 1 },
      { pass: 'departure', slot: 3 },
      { pass: 'arrival', slot: 9 },
      { pass: 'nope', slot: 2 },
      null,
    ]),
    ['arrival_photo_1', 'departure_photo_3'],
  );
});

function schemaCols() {
  return {
    rows: [
      { column_name: 'updated_at', is_nullable: 'NO' },
      { column_name: 'hold_for_push', is_nullable: 'NO' },
      { column_name: 'release_at', is_nullable: 'YES' },
    ],
  };
}

test('clearPhotos nulls requested columns on remote_trips and mirror', async () => {
  const row = {
    id: 'rt-clear-1',
    slip_number: 'WB9101',
    arrival_photo_1: 'remote-trips/WB9101/arrival_cam-1-abc.jpg',
    arrival_photo_2: 'remote-trips/WB9101/arrival_cam-2-abc.jpg',
    departure_photo_1: 'sites/WB-03/mirror/WB9101/departure_cam-1.jpg',
  };
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/information_schema\.columns/i.test(sql)) return schemaCols();
    if (/SELECT \* FROM remote_trips WHERE id/.test(sql)) {
      return { rows: [row] };
    }
    if (/UPDATE remote_trips SET/.test(sql)) {
      const next = {
        ...row,
        arrival_photo_1: 'cleared',
        updated_at: new Date().toISOString(),
      };
      return { rows: [next] };
    }
    if (/UPDATE transactions_mirror/.test(sql)) {
      return { rows: [{ slip_number: 'WB9101' }] };
    }
    return { rows: [] };
  };

  const out = await clearPhotos(queryFn, 'rt-clear-1', [{ pass: 'arrival', slot: 1 }], {
    siteId: 'WB-03',
  });
  assert.equal(out.arrival_photo_1, null, 'API response hides cleared tombstone');
  const rtUpdate = calls.find((c) => /UPDATE remote_trips SET/.test(c.sql));
  assert.ok(rtUpdate);
  assert.ok(rtUpdate.params.includes('cleared'));
  const mirrorUpdate = calls.find(
    (c) => /UPDATE transactions_mirror/.test(c.sql) && /arrival_photo_1 =/.test(c.sql),
  );
  assert.ok(mirrorUpdate);
  assert.ok(mirrorUpdate.params.includes('WB9101'));
  assert.ok(mirrorUpdate.params.includes('cleared'));
});

test('clearPhotos rejects empty slots', async () => {
  const queryFn = async (sql) => {
    if (/information_schema\.columns/i.test(sql)) return schemaCols();
    if (/SELECT \* FROM remote_trips WHERE id/.test(sql)) {
      return { rows: [{ id: 'rt-1', slip_number: 'WB1' }] };
    }
    return { rows: [] };
  };
  await assert.rejects(() => clearPhotos(queryFn, 'rt-1', []), /slots required/i);
});

test('clearReportPhotos falls back to mirror-only when no remote trip', async () => {
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/information_schema\.columns/i.test(sql)) return schemaCols();
    if (/SELECT id FROM remote_trips/.test(sql)) return { rows: [] };
    if (/SELECT .+ FROM transactions_mirror/.test(sql)) {
      return { rows: [{ departure_photo_2: 'sites/WB-03/mirror/WB9102/departure_cam-2.jpg' }] };
    }
    if (/UPDATE transactions_mirror/.test(sql)) {
      return { rows: [{ slip_number: 'WB9102' }] };
    }
    return { rows: [] };
  };
  const out = await clearReportPhotos(
    queryFn,
    'WB9102',
    [{ pass: 'departure', slot: 2 }],
    { siteId: 'WB-03' },
  );
  assert.equal(out.slip_number, 'WB9102');
  assert.equal(out.remoteTripId, null);
  assert.deepEqual(out.columns, ['departure_photo_2']);
  assert.ok(calls.some((c) => /UPDATE transactions_mirror/.test(c.sql)));
});
