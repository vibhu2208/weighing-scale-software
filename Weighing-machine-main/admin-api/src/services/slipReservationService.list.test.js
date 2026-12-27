'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  listReservations,
  getSummary,
  countOlderReservations,
  parseDateRange,
} = require('./slipReservationService');

/** Postgres errors if a bound parameter is never referenced (or vice versa). */
function assertParamsMatchPlaceholders(sql, params) {
  const used = new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const expected = new Set(params.map((_, i) => i + 1));
  assert.deepEqual([...used].sort((a, b) => a - b), [...expected], sql);
}

function fakeQuery(handlers = {}) {
  const calls = [];
  const queryFn = async (sql, params = []) => {
    assertParamsMatchPlaceholders(sql, params);
    calls.push({ sql, params });
    if (/to_regclass\('public\.slip_reservations'\)/.test(sql)) {
      return { rows: [{ has_table: true, has_fire_idx: true }] };
    }
    if (/GROUP BY r\.status/.test(sql)) return { rows: handlers.summary || [] };
    if (/SELECT COUNT\(\*\)::int AS count/.test(sql)) return { rows: [{ count: handlers.older ?? 0 }] };
    if (/SELECT r\.\*/.test(sql)) return { rows: handlers.rows || [] };
    return { rows: [] };
  };
  return { calls, queryFn };
}

function listCall(calls) {
  return calls.find((c) => /SELECT r\.\*/.test(c.sql));
}

test('listReservations without dates keeps the old unbounded query', async () => {
  const { calls, queryFn } = fakeQuery();
  await listReservations({ status: 'active', limit: '150' }, queryFn);
  const call = listCall(calls);
  assert.ok(call);
  assert.match(call.sql, /r\.status IN \('scheduled', 'held', 'missed'\)/);
  assert.doesNotMatch(call.sql, /COALESCE\(r\.blocked_at, r\.planned_at\) >=/);
  assert.equal(call.params.length, 2);
  assert.equal(call.params[1], 150);
  assert.match(call.sql, /LIMIT \$2/);
});

test('listReservations applies from/to on blocked_at falling back to planned_at', async () => {
  const { calls, queryFn } = fakeQuery();
  await listReservations(
    {
      status: 'held',
      from: '2026-12-25T18:30:00.000Z',
      to: '2026-12-27T18:29:59.999Z',
      limit: '300',
    },
    queryFn,
  );
  const call = listCall(calls);
  assert.match(call.sql, /r\.status = \$2/);
  assert.match(call.sql, /COALESCE\(r\.blocked_at, r\.planned_at\) >= \$3/);
  assert.match(call.sql, /COALESCE\(r\.blocked_at, r\.planned_at\) <= \$4/);
  assert.match(call.sql, /LIMIT \$5/);
  assert.deepEqual(call.params.slice(1), [
    'held',
    '2026-12-25T18:30:00.000Z',
    '2026-12-27T18:29:59.999Z',
    300,
  ]);
});

test('listReservations clamps limit and rejects bad input', async () => {
  const { calls, queryFn } = fakeQuery();
  await listReservations({ status: 'all', limit: '99999' }, queryFn);
  assert.equal(listCall(calls).params.at(-1), 300);

  await assert.rejects(() => listReservations({ status: "held'; DROP" }, queryFn), /Invalid status/);
  await assert.rejects(() => listReservations({ from: 'yesterday' }, queryFn), /Invalid from date/);
  await assert.rejects(
    () =>
      listReservations(
        { from: '2026-12-27T00:00:00.000Z', to: '2026-12-26T00:00:00.000Z' },
        queryFn,
      ),
    /Invalid date range/,
  );
});

test('listReservations shows newest first for filled/released rows', async () => {
  const { calls, queryFn } = fakeQuery();
  await listReservations({ status: 'used' }, queryFn);
  const { sql } = listCall(calls);
  assert.match(sql, /CASE WHEN r\.status IN \('used', 'released'\) THEN r\.planned_at END DESC/);
});

test('order=scheduled_first puts scheduled on top, then everything oldest first', async () => {
  const { calls, queryFn } = fakeQuery();
  await listReservations({ status: 'active', order: 'scheduled_first' }, queryFn);
  const { sql } = listCall(calls);
  const orderBy = sql.slice(sql.indexOf('ORDER BY'));
  assert.match(
    orderBy,
    /ORDER BY \(r\.status = 'scheduled'\) DESC,\s+COALESCE\(r\.blocked_at, r\.planned_at\) ASC,\s+r\.created_at ASC/,
  );
  assert.doesNotMatch(orderBy, / DESC,\s+r\.created_at| DESC\s*$/);
  assert.doesNotMatch(orderBy, /WHEN 'missed' THEN 0/);
});

test('default order is unchanged for other callers and bad order is rejected', async () => {
  const { calls, queryFn } = fakeQuery();
  await listReservations({ status: 'held', limit: '100' }, queryFn);
  assert.match(listCall(calls).sql, /WHEN 'missed' THEN 0/);
  await assert.rejects(() => listReservations({ order: 'newest' }, queryFn), /Invalid order/);
});

test('getSummary counts within the date window in one query', async () => {
  const { calls, queryFn } = fakeQuery({
    summary: [
      { status: 'held', count: 4, conflict: 1 },
      { status: 'missed', count: 2, conflict: 0 },
      { status: 'bogus', count: 9, conflict: 0 },
    ],
  });
  const summary = await getSummary({ from: '2026-12-25T18:30:00.000Z' }, queryFn);
  assert.deepEqual(summary, {
    scheduled: 0,
    held: 4,
    used: 0,
    released: 0,
    missed: 2,
    conflict: 1,
  });
  const summaryCalls = calls.filter((c) => /GROUP BY r\.status/.test(c.sql));
  assert.equal(summaryCalls.length, 1);
  assert.match(summaryCalls[0].sql, /COALESCE\(r\.blocked_at, r\.planned_at\) >= \$2/);
});

test('countOlderReservations counts rows before `from` for the same status', async () => {
  const { calls, queryFn } = fakeQuery({ older: 37 });
  const n = await countOlderReservations(
    { status: 'active', from: '2026-12-25T18:30:00.000Z' },
    queryFn,
  );
  assert.equal(n, 37);
  const call = calls.find((c) => /SELECT COUNT\(\*\)::int AS count/.test(c.sql));
  assert.match(call.sql, /r\.status IN \('scheduled', 'held', 'missed'\)/);
  assert.match(call.sql, /COALESCE\(r\.blocked_at, r\.planned_at\) < \$1/);
  assert.deepEqual(call.params, ['2026-12-25T18:30:00.000Z']);
});

test('countOlderReservations binds params correctly for every status filter', async () => {
  const from = '2026-12-25T18:30:00.000Z';
  for (const status of ['', 'all', 'active', 'conflict', 'held', 'used', 'missed']) {
    const { calls, queryFn } = fakeQuery({ older: 1 });
    await countOlderReservations({ status, from }, queryFn);
    const call = calls.find((c) => /SELECT COUNT\(\*\)::int AS count/.test(c.sql));
    assert.equal(call.params.at(-1), from, status);
  }
});

test('countOlderReservations skips the query without a from bound', async () => {
  const { calls, queryFn } = fakeQuery({ older: 5 });
  assert.equal(await countOlderReservations({ status: 'held' }, queryFn), 0);
  assert.equal(calls.filter((c) => /COUNT\(\*\)::int AS count/.test(c.sql)).length, 0);
});

test('parseDateRange normalises to ISO and tolerates blanks', () => {
  assert.deepEqual(parseDateRange({}), { from: null, to: null });
  assert.deepEqual(parseDateRange({ from: '', to: '' }), { from: null, to: null });
  assert.deepEqual(parseDateRange({ from: '2026-12-26T00:00:00+05:30' }), {
    from: '2026-12-25T18:30:00.000Z',
    to: null,
  });
  assert.throws(() => parseDateRange({ to: ['a', 'b'] }), /Invalid to date/);
});
