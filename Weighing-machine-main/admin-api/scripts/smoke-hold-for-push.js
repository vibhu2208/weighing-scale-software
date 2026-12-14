'use strict';

/**
 * In-depth smoke test for hold_for_push / Push-Sync vehicles.
 * Creates disposable WB9999x slips, asserts hold/push/collision/data integrity,
 * then deletes them. Safe to re-run.
 *
 * Usage: node scripts/smoke-hold-for-push.js
 */

require('dotenv').config();

const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { query, getSiteId } = require('../src/db');
const {
  createRemoteTrip,
  attachPhotos,
  pushRemoteTrips,
  resyncRemoteTrip,
  runOutTimeRelease,
  cancelRemoteTrip,
  deleteRemoteTrip,
  listRemoteTrips,
  getRemoteTrip,
  ensureHoldForPushColumn,
} = require('../src/services/remoteTripService');

const API = `http://127.0.0.1:${process.env.PORT || 3001}`;
const SITE = getSiteId();
const SLIPS = {
  past: 'WB99991',
  future: 'WB99992',
  open: 'WB99993',
  cancel: 'WB99994',
  http: 'WB99995',
};

const results = [];
let failed = 0;

function pass(name, detail = '') {
  results.push({ ok: true, name, detail });
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name, err) {
  failed += 1;
  const detail = err && err.message ? err.message : String(err);
  results.push({ ok: false, name, detail });
  console.error(`FAIL  ${name} — ${detail}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (err) {
    fail(name, err);
  }
}

function bodyFor(slip, overrides = {}) {
  const now = Date.now();
  return {
    slip_number: slip,
    truck_number: 'HR99SM0001',
    vehicle_type: 'TRUCK',
    material: 'RDF',
    customer_name: 'MCG',
    destination: 'GHAZIABAD',
    operator_name: 'SMOKE_TEST',
    tare_weight: 15000,
    gross_weight: 40000,
    timestamp_in: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
    timestamp_out: new Date(now - 60 * 60 * 1000).toISOString(),
    ticket_status: 'CLOSED',
    replace_existing: true,
    ...overrides,
  };
}

async function cleanupSlip(slip) {
  await query(`DELETE FROM remote_trips WHERE UPPER(slip_number) = UPPER($1)`, [slip]);
  await query(
    `DELETE FROM transactions_mirror WHERE site_id = $1 AND UPPER(slip_number) = UPPER($2)`,
    [SITE, slip],
  );
}

async function cleanupAll() {
  for (const slip of Object.values(SLIPS)) {
    await cleanupSlip(slip);
  }
}

async function snapshotTrip(id) {
  const row = await getRemoteTrip(query, id);
  if (!row) return null;
  return {
    id: row.id,
    slip_number: row.slip_number,
    truck_number: row.truck_number,
    material: row.material,
    customer_name: row.customer_name,
    destination: row.destination,
    operator_name: row.operator_name,
    tare_weight: Number(row.tare_weight),
    gross_weight: Number(row.gross_weight),
    net_weight: Number(row.net_weight),
    vehicle_type: row.vehicle_type,
    ticket_status: row.ticket_status,
    hold_for_push: Boolean(row.hold_for_push),
    synced_to_local: Boolean(row.synced_to_local),
    local_id: row.local_id,
    release_at: row.release_at,
    arrival_photo_1: row.arrival_photo_1,
    arrival_photo_2: row.arrival_photo_2,
    departure_photo_1: row.departure_photo_1,
    mcg_status: row.mcg_status,
  };
}

function assertCoreFields(before, after, label) {
  for (const key of [
    'slip_number',
    'truck_number',
    'material',
    'customer_name',
    'destination',
    'operator_name',
    'tare_weight',
    'gross_weight',
    'vehicle_type',
    'ticket_status',
  ]) {
    assert.equal(after[key], before[key], `${label}: ${key} changed`);
  }
}

async function pendingWouldImport(id) {
  // Mirrors RemoteTripSyncService.loadPendingRows with hold gate.
  const res = await query(
    `SELECT id FROM remote_trips
     WHERE id = $1
       AND (
         synced_to_local = false
         OR (
           mcg_error IS NOT NULL
           AND (mcg_error ILIKE '%already exists%' OR mcg_error ILIKE '%slip%conflict%')
         )
       )
       AND (timestamp_out IS NULL OR timestamp_out <= now())
       AND (release_at IS NULL OR release_at <= now())
       AND COALESCE(hold_for_push, false) = false`,
    [id],
  );
  return (res.rows || []).length > 0;
}

async function mirrorExists(slip) {
  const res = await query(
    `SELECT slip_number, truck_number, material, arrival_photo_1
     FROM transactions_mirror
     WHERE site_id = $1 AND UPPER(slip_number) = UPPER($2)
     LIMIT 1`,
    [SITE, slip],
  );
  return res.rows[0] || null;
}

function mintToken() {
  const secret = process.env.JWT_SECRET || 'change-me-in-production';
  return jwt.sign(
    { sub: 'smoke-test', email: 'smoke@test.local', role: 'admin' },
    secret,
    { expiresIn: '30m' },
  );
}

async function httpJson(method, path, body, token) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function run() {
  console.log('=== hold_for_push smoke test ===');
  console.log(`site=${SITE} api=${API}`);

  const beforeCounts = await query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE hold_for_push)::int AS held
     FROM remote_trips`,
  );
  const baselineTotal = beforeCounts.rows[0].total;
  const baselineHeld = beforeCounts.rows[0].held;
  console.log(`baseline remote_trips total=${baselineTotal} held=${baselineHeld}`);

  await ensureHoldForPushColumn(query);
  await cleanupAll();

  let pastTrip;
  let futureTrip;
  let openTrip;
  let cancelTrip;
  let httpTripId;

  await check('create past-out trip starts on hold', async () => {
    pastTrip = await createRemoteTrip(query, bodyFor(SLIPS.past), { skipReconcile: true });
    assert.equal(pastTrip.hold_for_push, true);
    assert.equal(pastTrip.synced_to_local, true);
    assert.equal(pastTrip.local_id, null);
    assert.equal(pastTrip.slip_number, SLIPS.past);
    assert.equal(Number(pastTrip.net_weight), 25000);
    assert.equal(await pendingWouldImport(pastTrip.id), false);
    return `id=${pastTrip.id}`;
  });

  await check('admin mirror upserted while on hold', async () => {
    const m = await mirrorExists(SLIPS.past);
    assert.ok(m, 'mirror row missing');
    assert.equal(m.truck_number, 'HR99SM0001');
    assert.equal(m.material, 'RDF');
    return 'mirror present';
  });

  await check('attach photos keeps hold and preserves fields', async () => {
    const before = await snapshotTrip(pastTrip.id);
    const photoKey = `remote-trips/${SLIPS.past}/arrival_cam-1-smoke.jpg`;
    const depKey = `remote-trips/${SLIPS.past}/departure_cam-1-smoke.jpg`;
    const afterAttach = await attachPhotos(query, pastTrip.id, [
      { pass: 'arrival', slot: 1, key: photoKey },
      { pass: 'departure', slot: 1, key: depKey },
    ]);
    assert.equal(afterAttach.hold_for_push, true);
    assert.equal(afterAttach.synced_to_local, true);
    assert.equal(afterAttach.arrival_photo_1, photoKey);
    assert.equal(afterAttach.departure_photo_1, depKey);
    const after = await snapshotTrip(pastTrip.id);
    assertCoreFields(before, after, 'after photos');
    assert.equal(await pendingWouldImport(pastTrip.id), false);
    const m = await mirrorExists(SLIPS.past);
    assert.equal(m.arrival_photo_1, photoKey);
    return 'still held + photos on trip and mirror';
  });

  await check('out-time worker does not release hold_for_push', async () => {
    await query(
      `UPDATE remote_trips
       SET release_at = now() - interval '1 minute', mcg_status = 'waiting'
       WHERE id = $1`,
      [pastTrip.id],
    );
    await runOutTimeRelease(query);
    const row = await getRemoteTrip(query, pastTrip.id);
    assert.equal(row.hold_for_push, true);
    assert.equal(row.synced_to_local, true);
    assert.equal(await pendingWouldImport(pastTrip.id), false);
    await query(`UPDATE remote_trips SET release_at = NULL WHERE id = $1`, [pastTrip.id]);
    return 'worker skipped held trip';
  });

  await check('resync rejects on-hold trip', async () => {
    await assert.rejects(() => resyncRemoteTrip(query, pastTrip.id), /on hold/i);
    return 'rejected';
  });

  await check('create future-out trip parks with release_at', async () => {
    const outAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    futureTrip = await createRemoteTrip(
      query,
      bodyFor(SLIPS.future, {
        timestamp_in: new Date().toISOString(),
        timestamp_out: outAt,
      }),
      { skipReconcile: true },
    );
    assert.equal(futureTrip.hold_for_push, true);
    assert.equal(futureTrip.synced_to_local, true);
    assert.ok(futureTrip.release_at);
    assert.equal(futureTrip.mcg_status, 'waiting');
    assert.equal(await pendingWouldImport(futureTrip.id), false);
    return 'held + waiting';
  });

  await check('push future-out clears hold but stays waiting', async () => {
    const before = await snapshotTrip(futureTrip.id);
    const out = await pushRemoteTrips(query, [futureTrip.id]);
    assert.equal(out.waiting, 1);
    assert.equal(out.queued, 0);
    const after = await snapshotTrip(futureTrip.id);
    assert.equal(after.hold_for_push, false);
    assert.equal(after.synced_to_local, true);
    assert.ok(after.release_at);
    assertCoreFields(before, { ...after, hold_for_push: before.hold_for_push }, 'future push');
    assert.equal(await pendingWouldImport(futureTrip.id), false);
    return 'not PC-visible until close time';
  });

  await check('push past-out queues for PC without data loss', async () => {
    const before = await snapshotTrip(pastTrip.id);
    const out = await pushRemoteTrips(query, [pastTrip.id]);
    assert.equal(out.queued, 1);
    const after = await snapshotTrip(pastTrip.id);
    assert.equal(after.hold_for_push, false);
    assert.equal(after.synced_to_local, false);
    assert.equal(after.arrival_photo_1, before.arrival_photo_1);
    assert.equal(after.departure_photo_1, before.departure_photo_1);
    assertCoreFields(before, { ...after, hold_for_push: before.hold_for_push }, 'past push');
    assert.equal(await pendingWouldImport(pastTrip.id), true);
    return 'queued + photos intact';
  });

  await check('second push is idempotent (already_pending)', async () => {
    const out = await pushRemoteTrips(query, [pastTrip.id]);
    assert.equal(out.already_pending, 1);
    const after = await snapshotTrip(pastTrip.id);
    assert.equal(after.arrival_photo_1, `remote-trips/${SLIPS.past}/arrival_cam-1-smoke.jpg`);
    return 'no overwrite';
  });

  await check('open ticket starts on hold and is not PC-importable', async () => {
    openTrip = await createRemoteTrip(
      query,
      {
        slip_number: SLIPS.open,
        truck_number: 'HR99SM0002',
        vehicle_type: 'TRUCK',
        material: 'RDF',
        customer_name: 'MCG',
        destination: 'GHAZIABAD',
        operator_name: 'SMOKE_TEST',
        tare_weight: 15200,
        timestamp_in: new Date().toISOString(),
        ticket_status: 'OPEN',
        replace_existing: true,
      },
      { skipReconcile: true },
    );
    assert.equal(openTrip.hold_for_push, true);
    assert.equal(openTrip.synced_to_local, true);
    assert.equal(String(openTrip.ticket_status).toUpperCase(), 'OPEN');
    assert.equal(await pendingWouldImport(openTrip.id), false);
    return `id=${openTrip.id}`;
  });

  await check('push open ticket queues it (out time null allowed)', async () => {
    const out = await pushRemoteTrips(query, [openTrip.id]);
    assert.equal(out.queued, 1);
    const after = await snapshotTrip(openTrip.id);
    assert.equal(after.hold_for_push, false);
    assert.equal(after.synced_to_local, false);
    assert.equal(after.ticket_status.toUpperCase(), 'OPEN');
    assert.equal(Number(after.tare_weight), 15200);
    assert.equal(await pendingWouldImport(openTrip.id), true);
    return 'open queued';
  });

  await check('cancelled held trip is skipped by push', async () => {
    cancelTrip = await createRemoteTrip(
      query,
      bodyFor(SLIPS.cancel, {
        ticket_status: 'CANCELLED',
        truck_number: 'CANCEL',
        material: 'CANCEL',
        customer_name: 'CANCEL',
        destination: 'CANCEL',
        operator_name: 'CANCEL',
        tare_weight: 0,
        gross_weight: 0,
      }),
      { skipReconcile: true },
    );
    assert.equal(cancelTrip.hold_for_push, true);
    // If create path didn't void via CANCEL labels cleanly, force cancel API.
    if (String(cancelTrip.ticket_status).toUpperCase() !== 'CANCELLED') {
      await cancelRemoteTrip(query, cancelTrip.id);
    }
    const out = await pushRemoteTrips(query, [cancelTrip.id]);
    assert.equal(out.skipped, 1);
    assert.equal(out.results[0].error, 'cancelled');
    const after = await snapshotTrip(cancelTrip.id);
    assert.equal(String(after.ticket_status).toUpperCase(), 'CANCELLED');
    return 'skipped cancelled';
  });

  await check('list filter hold_for_push returns only held rows', async () => {
    // Re-hold a fresh disposable by creating another? past/future already pushed.
    // Create a temp held row via direct update on cancel trip? Cancel is held still.
    const held = await listRemoteTrips(query, { hold_for_push: true, limit: 50 });
    const slips = new Set(held.map((r) => r.slip_number));
    assert.ok(slips.has(SLIPS.cancel), 'cancelled held slip missing from hold filter');
    assert.ok(!slips.has(SLIPS.past), 'pushed past slip should not be held');
    return `held_count=${held.length}`;
  });

  await check('delete held/queued smoke trips removes mirror too', async () => {
    for (const trip of [pastTrip, futureTrip, openTrip, cancelTrip]) {
      if (!trip?.id) continue;
      await deleteRemoteTrip(query, trip.id);
      const gone = await getRemoteTrip(query, trip.id);
      assert.equal(gone, null);
      const m = await mirrorExists(trip.slip_number);
      assert.equal(m, null, `mirror left for ${trip.slip_number}`);
    }
    return 'deleted + mirrors cleared';
  });

  // --- HTTP surface ---
  const token = mintToken();

  await check('HTTP-ready held trip exists (service create; avoid full reconcile)', async () => {
    // Full POST /remote-trips runs mirror reconcile across the fleet (~minutes).
    // Exercise hold semantics via service create, then HTTP photo/push/delete.
    const trip = await createRemoteTrip(query, bodyFor(SLIPS.http), { skipReconcile: true });
    assert.equal(trip.hold_for_push, true);
    assert.equal(trip.synced_to_local, true);
    httpTripId = trip.id;
    return `id=${httpTripId}`;
  });

  await check('HTTP PATCH photos does not release hold', async () => {
    const key = `remote-trips/${SLIPS.http}/arrival_cam-2-smoke.jpg`;
    const { status, json } = await httpJson(
      'PATCH',
      `/remote-trips/${httpTripId}/photos`,
      { photoS3Keys: [{ pass: 'arrival', slot: 2, key }] },
      token,
    );
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.trip.hold_for_push, true);
    assert.equal(json.trip.synced_to_local, true);
    assert.equal(json.trip.arrival_photo_2, key);
    assert.equal(json.trip.truck_number, 'HR99SM0001');
    return 'held after photo patch';
  });

  await check('HTTP POST /remote-trips/push queues selected trip', async () => {
    const before = await snapshotTrip(httpTripId);
    const { status, json } = await httpJson(
      'POST',
      '/remote-trips/push',
      { ids: [httpTripId] },
      token,
    );
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.ok, true);
    assert.equal(json.queued, 1);
    const after = await snapshotTrip(httpTripId);
    assert.equal(after.hold_for_push, false);
    assert.equal(after.synced_to_local, false);
    assert.equal(after.arrival_photo_2, before.arrival_photo_2);
    assertCoreFields(before, { ...after, hold_for_push: before.hold_for_push }, 'http push');
    return 'http push ok';
  });

  await check('HTTP POST resync still blocked while... already pushed; resync of pending rejected', async () => {
    const { status, json } = await httpJson(
      'POST',
      `/remote-trips/${httpTripId}/resync`,
      {},
      token,
    );
    assert.equal(status, 400);
    assert.match(String(json.error || ''), /not synced/i);
    return 'resync correctly refuses unsynced';
  });

  await check('HTTP DELETE cleans smoke http trip', async () => {
    const { status, json } = await httpJson('DELETE', `/remote-trips/${httpTripId}`, {}, token);
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(await getRemoteTrip(query, httpTripId), null);
    assert.equal(await mirrorExists(SLIPS.http), null);
    return 'cleaned';
  });

  await check('HTTP push requires auth', async () => {
    const res = await fetch(`${API}/remote-trips/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['x'] }),
    });
    assert.equal(res.status, 401);
    return '401 without token';
  });

  // --- Collision / non-regression on existing fleet ---
  await check('no leftover smoke slips in remote_trips or mirror', async () => {
    await cleanupAll();
    const left = await query(
      `SELECT slip_number FROM remote_trips WHERE slip_number = ANY($1)`,
      [Object.values(SLIPS)],
    );
    assert.equal(left.rows.length, 0);
    const mLeft = await query(
      `SELECT slip_number FROM transactions_mirror
       WHERE site_id = $1 AND slip_number = ANY($2)`,
      [SITE, Object.values(SLIPS)],
    );
    assert.equal(mLeft.rows.length, 0);
    return 'clean';
  });

  await check('production trip count restored (no net data loss)', async () => {
    const afterCounts = await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE hold_for_push)::int AS held
       FROM remote_trips`,
    );
    assert.equal(afterCounts.rows[0].total, baselineTotal);
    assert.equal(afterCounts.rows[0].held, baselineHeld);
    return `total=${afterCounts.rows[0].total} held=${afterCounts.rows[0].held}`;
  });

  await check('sample of recent real trips still have intact core fields', async () => {
    const res = await query(
      `SELECT slip_number, truck_number, material, customer_name, destination,
              tare_weight, gross_weight, net_weight, hold_for_push
       FROM remote_trips
       WHERE slip_number NOT LIKE 'WB9999%'
       ORDER BY created_at DESC
       LIMIT 5`,
    );
    assert.ok(res.rows.length >= 1);
    for (const row of res.rows) {
      assert.ok(row.slip_number);
      assert.ok(row.truck_number);
      assert.ok(row.material);
      assert.equal(Boolean(row.hold_for_push), false);
      if (row.tare_weight != null && row.gross_weight != null) {
        assert.equal(Number(row.net_weight), Number(row.gross_weight) - Number(row.tare_weight));
      }
    }
    return `checked ${res.rows.length} recent trips`;
  });

  console.log('\n=== summary ===');
  console.log(`passed=${results.filter((r) => r.ok).length} failed=${failed} total=${results.length}`);
  if (failed) {
    for (const r of results.filter((x) => !x.ok)) {
      console.log(` - ${r.name}: ${r.detail}`);
    }
    process.exitCode = 1;
  } else {
    console.log('All smoke checks passed.');
  }
}

run()
  .catch(async (err) => {
    console.error('Smoke test crashed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await cleanupAll();
    } catch (err) {
      console.error('cleanup failed', err.message);
    }
    try {
      const { getPool } = require('../src/db');
      await getPool().end();
    } catch {
      /* ignore */
    }
  });
