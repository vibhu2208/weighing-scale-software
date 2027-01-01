'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listRemoteTrips } = require('./remoteTripService');

function schemaCols() {
  return {
    rows: [
      { column_name: 'updated_at', is_nullable: 'NO' },
      { column_name: 'hold_for_push', is_nullable: 'NO' },
      { column_name: 'release_at', is_nullable: 'YES' },
    ],
  };
}

test('listRemoteTrips day filter uses weigh time, not created_at', async () => {
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/information_schema\.columns/i.test(sql)) return schemaCols();
    if (/CREATE OR REPLACE FUNCTION remote_trips_notify/i.test(sql)) return { rows: [] };
    if (/FROM remote_trips/i.test(sql)) return { rows: [] };
    return { rows: [] };
  };

  await listRemoteTrips(queryFn, {
    from: '2026-12-19T18:30:00.000Z',
    to: '2026-12-20T18:29:59.999Z',
    limit: 50,
  });

  const listCall = calls.find((c) => /FROM remote_trips/i.test(c.sql) && /SELECT id/i.test(c.sql));
  assert.ok(listCall, 'expected remote_trips list query');
  assert.match(listCall.sql, /COALESCE\(timestamp_in, created_at\) >= \$1/);
  assert.match(listCall.sql, /COALESCE\(timestamp_in, created_at\) <= \$2/);
  assert.doesNotMatch(listCall.sql, /OR created_at >=/);
  assert.doesNotMatch(listCall.sql, /OR created_at <=/);
  assert.deepEqual(listCall.params.slice(0, 2), [
    '2026-12-19T18:30:00.000Z',
    '2026-12-20T18:29:59.999Z',
  ]);
});

test('listRemoteTrips supports offset paging', async () => {
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/information_schema\.columns/i.test(sql)) return schemaCols();
    return { rows: [] };
  };
  await listRemoteTrips(queryFn, { from: '2026-12-01T00:00:00.000Z', limit: '250', offset: '500' });
  const listCall = calls.find((c) => /FROM remote_trips/i.test(c.sql) && /SELECT id/i.test(c.sql));
  assert.match(listCall.sql, /LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(listCall.params.slice(1), [250, 500]);
});
