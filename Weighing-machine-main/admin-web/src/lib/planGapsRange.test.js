import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLocalDate,
  planGapsRangeLabel,
  planGapsRangeParams,
  startOfYesterday,
  toDateInputValue,
} from './planGapsRange.js';

test('recent window starts at local midnight yesterday with no upper bound', () => {
  const now = new Date(2026, 11, 27, 9, 50, 0);
  const params = planGapsRangeParams('recent', {}, now);
  assert.deepEqual(Object.keys(params), ['from']);
  assert.equal(params.from, new Date(2026, 11, 26, 0, 0, 0, 0).toISOString());
});

test('recent window crosses month and year boundaries', () => {
  assert.equal(
    startOfYesterday(new Date(2027, 0, 1, 0, 5)).getTime(),
    new Date(2026, 11, 31).getTime(),
  );
  assert.equal(
    startOfYesterday(new Date(2026, 2, 1, 12)).getTime(),
    new Date(2026, 1, 28).getTime(),
  );
});

test('all dates sends no bounds; unknown mode falls back to recent', () => {
  assert.deepEqual(planGapsRangeParams('all'), {});
  const now = new Date(2026, 11, 27, 9);
  assert.deepEqual(planGapsRangeParams('bogus', {}, now), planGapsRangeParams('recent', {}, now));
});

test('custom range covers whole local days inclusive', () => {
  const params = planGapsRangeParams('custom', { from: '2026-12-20', to: '2026-12-22' });
  assert.equal(params.from, new Date(2026, 11, 20, 0, 0, 0, 0).toISOString());
  assert.equal(params.to, new Date(2026, 11, 22, 23, 59, 59, 999).toISOString());

  const single = planGapsRangeParams('custom', { from: '2026-12-20', to: '2026-12-20' });
  assert.ok(new Date(single.to) > new Date(single.from));
});

test('custom range allows open ends', () => {
  assert.deepEqual(Object.keys(planGapsRangeParams('custom', { from: '2026-12-20', to: '' })), [
    'from',
  ]);
  assert.deepEqual(Object.keys(planGapsRangeParams('custom', { from: '', to: '2026-12-20' })), [
    'to',
  ]);
  assert.deepEqual(planGapsRangeParams('custom', {}), {});
});

test('custom range rejects reversed and malformed dates', () => {
  assert.throws(
    () => planGapsRangeParams('custom', { from: '2026-12-22', to: '2026-12-20' }),
    /on or before/,
  );
  assert.throws(() => planGapsRangeParams('custom', { from: '2026-02-30' }), /From date is invalid/);
  assert.throws(() => planGapsRangeParams('custom', { to: '20/12/2026' }), /To date is invalid/);
});

test('parseLocalDate and toDateInputValue round-trip', () => {
  const d = parseLocalDate('2026-01-05');
  assert.equal(toDateInputValue(d), '2026-01-05');
  assert.equal(parseLocalDate('2026-13-01'), null);
  assert.equal(parseLocalDate(''), null);
});

test('labels describe the active window', () => {
  assert.equal(planGapsRangeLabel('recent'), 'yesterday, today & upcoming');
  assert.equal(planGapsRangeLabel('all'), 'all dates');
  assert.equal(planGapsRangeLabel('custom', { from: '2026-12-20', to: '2026-12-20' }), '2026-12-20');
  assert.equal(
    planGapsRangeLabel('custom', { from: '2026-12-20', to: '2026-12-22' }),
    '2026-12-20 to 2026-12-22',
  );
  assert.equal(planGapsRangeLabel('custom', { from: '2026-12-20' }), 'from 2026-12-20');
  assert.equal(planGapsRangeLabel('custom', {}), 'all dates');
});
