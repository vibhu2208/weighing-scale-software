'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCreatePayload,
  pushRemoteTrips,
  isParkedFromPc,
} = require('./remoteTripService');

const lists = {
  materials: ['RDF'],
  customers: ['ACME'],
  destinations: ['Plant'],
  operators: ['Op1'],
};

function closedBody(overrides = {}) {
  const inAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const outAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  return {
    truck_number: 'HR58E3515',
    vehicle_type: 'TRUCK',
    customer_name: 'ACME',
    destination: 'Plant',
    material: 'RDF',
    operator_name: 'Op1',
    tare_weight: 10000,
    gross_weight: 25000,
    timestamp_in: inAt,
    timestamp_out: outAt,
    ticket_status: 'CLOSED',
    ...overrides,
  };
}

test('create payload always holds for push', () => {
  const payload = buildCreatePayload(closedBody(), lists);
  assert.equal(payload.hold_for_push, true);
  assert.equal(payload.synced_to_local, true);
  assert.equal(payload.release_at, undefined);
});

test('create payload parks future close time after push gate', () => {
  const outAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const payload = buildCreatePayload(
    closedBody({
      timestamp_in: new Date().toISOString(),
      timestamp_out: outAt,
    }),
    lists,
  );
  assert.equal(payload.hold_for_push, true);
  assert.equal(payload.synced_to_local, true);
  assert.equal(payload.release_at, outAt);
  assert.equal(payload.mcg_status, 'waiting');
});

test('isParkedFromPc covers hold and future release', () => {
  assert.equal(isParkedFromPc({ hold_for_push: true }), true);
  assert.equal(
    isParkedFromPc({
      hold_for_push: false,
      release_at: new Date(Date.now() + 60_000).toISOString(),
    }),
    true,
  );
  assert.equal(isParkedFromPc({ hold_for_push: false, release_at: null }), false);
});

function mockPushQuery(rowsById) {
  const calls = [];
  const queryFn = async (sql, params) => {
    calls.push({ sql, params });
    if (/information_schema\.columns/i.test(sql)) {
      return {
        rows: [
          { column_name: 'release_at', is_nullable: 'YES' },
          { column_name: 'hold_for_push', is_nullable: 'NO' },
          { column_name: 'updated_at', is_nullable: 'NO' },
        ],
      };
    }
    if (/CREATE OR REPLACE FUNCTION remote_trips_notify/i.test(sql)) {
      return { rows: [] };
    }
    if (/WHERE id = ANY/i.test(sql)) {
      const ids = params[0] || [];
      return { rows: ids.map((id) => rowsById.get(id)).filter(Boolean) };
    }
    if (/UPDATE remote_trips[\s\S]*hold_for_push = false/i.test(sql)) {
      const id = params[0];
      const row = rowsById.get(id);
      if (!row?.hold_for_push) return { rows: [] };
      const next = {
        ...row,
        hold_for_push: false,
        synced_to_local: /synced_to_local = false/i.test(sql) ? false : true,
        release_at: /release_at = NULL/i.test(sql) ? null : row.release_at,
        synced_at: /synced_at = NULL/i.test(sql) ? null : row.synced_at,
      };
      rowsById.set(id, next);
      return { rows: [next] };
    }
    if (/pg_notify/.test(sql)) return { rows: [{ pg_notify: '' }] };
    throw new Error(`unexpected sql: ${sql}`);
  };
  return { queryFn, calls };
}

test('push queues held trip whose close time has passed', async () => {
  const row = {
    id: 'rt-1',
    slip_number: 'WB9001',
    hold_for_push: true,
    synced_to_local: true,
    local_id: null,
    release_at: null,
    ticket_status: 'CLOSED',
  };
  const { queryFn, calls } = mockPushQuery(new Map([['rt-1', row]]));
  const out = await pushRemoteTrips(queryFn, ['rt-1']);
  assert.equal(out.queued, 1);
  assert.equal(out.results[0].status, 'queued');
  assert.equal(out.results[0].trip.hold_for_push, false);
  assert.equal(out.results[0].trip.synced_to_local, false);
  assert.ok(calls.some((c) => /pg_notify/.test(c.sql)));
});

test('push keeps future close time parked after clearing hold', async () => {
  const releaseAt = new Date(Date.now() + 120_000).toISOString();
  const row = {
    id: 'rt-2',
    slip_number: 'WB9002',
    hold_for_push: true,
    synced_to_local: true,
    local_id: null,
    release_at: releaseAt,
    ticket_status: 'CLOSED',
    mcg_status: 'waiting',
  };
  const { queryFn, calls } = mockPushQuery(new Map([['rt-2', row]]));
  const out = await pushRemoteTrips(queryFn, ['rt-2']);
  assert.equal(out.waiting, 1);
  assert.equal(out.results[0].status, 'waiting');
  assert.equal(out.results[0].trip.hold_for_push, false);
  assert.equal(out.results[0].trip.synced_to_local, true);
  assert.equal(out.results[0].trip.release_at, releaseAt);
  assert.ok(!calls.some((c) => /pg_notify/.test(c.sql)));
});

test('push skips cancelled and already synced trips', async () => {
  const rows = new Map([
    [
      'rt-c',
      {
        id: 'rt-c',
        slip_number: 'WB1',
        hold_for_push: true,
        synced_to_local: true,
        ticket_status: 'CANCELLED',
      },
    ],
    [
      'rt-s',
      {
        id: 'rt-s',
        slip_number: 'WB2',
        hold_for_push: false,
        synced_to_local: true,
        local_id: '42',
        ticket_status: 'CLOSED',
      },
    ],
  ]);
  const { queryFn } = mockPushQuery(rows);
  const out = await pushRemoteTrips(queryFn, ['rt-c', 'rt-s']);
  assert.equal(out.skipped, 1);
  assert.equal(out.already_synced, 1);
});

test('push rejects empty ids', async () => {
  const { queryFn } = mockPushQuery(new Map());
  await assert.rejects(() => pushRemoteTrips(queryFn, []), /ids required/i);
});
