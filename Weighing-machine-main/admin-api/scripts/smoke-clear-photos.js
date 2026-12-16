'use strict';

/**
 * Smoke test for per-slot photo clear (Bulk Photos / Report Edit).
 * Creates disposable WB9988x slips, attaches fake keys, clears one slot,
 * asserts DB + HTTP, then deletes leftovers.
 *
 * Usage: node scripts/smoke-clear-photos.js
 */

require('dotenv').config();

const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { query, getSiteId, getPool } = require('../src/db');
const {
  createRemoteTrip,
  clearPhotos,
  clearReportPhotos,
  deleteRemoteTrip,
  getRemoteTrip,
  ensureHoldForPushColumn,
} = require('../src/services/remoteTripService');

const SITE = getSiteId();
const API = process.env.ADMIN_API_URL || `http://127.0.0.1:${process.env.PORT || 3001}`;
const SLIPS = ['WB99881', 'WB99882'];

function token() {
  const secret = process.env.JWT_SECRET || 'change-me-in-production';
  return jwt.sign(
    { sub: 'smoke-clear', email: 'smoke-clear@local', role: 'admin' },
    secret,
    { expiresIn: '30m' },
  );
}

async function http(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function cleanup() {
  for (const slip of SLIPS) {
    const rt = await query(`SELECT id FROM remote_trips WHERE slip_number = $1`, [slip]);
    for (const row of rt.rows) {
      await deleteRemoteTrip(query, row.id, { siteId: SITE }).catch(() => {});
    }
    await query(`DELETE FROM transactions_mirror WHERE site_id = $1 AND slip_number = $2`, [
      SITE,
      slip,
    ]);
    await query(`DELETE FROM admin_commands WHERE payload->>'slipNumber' = $1`, [slip]).catch(
      () => {},
    );
  }
}

async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(err);
    throw err;
  }
}

function closedBody(slip) {
  const now = Date.now();
  return {
    slip_number: slip,
    truck_number: 'HR99SM0002',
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
  };
}

async function main() {
  console.log('=== clear-photos smoke test ===');
  console.log(`site=${SITE} api=${API}`);
  await ensureHoldForPushColumn(query);
  await cleanup();

  let trip;
  await check('create held trip', async () => {
    trip = await createRemoteTrip(query, closedBody(SLIPS[0]));
    assert.equal(trip.hold_for_push, true);
    return trip.slip_number;
  });

  await check('attach two photo keys', async () => {
    const key1 = `remote-trips/${SLIPS[0]}/arrival_cam-1-smoke.jpg`;
    const key2 = `remote-trips/${SLIPS[0]}/arrival_cam-2-smoke.jpg`;
    // Bypass isAllowedTripPhotoKey by writing directly for smoke (keys need not exist in S3).
    await query(
      `UPDATE remote_trips
       SET arrival_photo_1 = $2, arrival_photo_2 = $3, updated_at = now()
       WHERE id = $1`,
      [trip.id, key1, key2],
    );
    await query(
      `UPDATE transactions_mirror
       SET arrival_photo_1 = $3, arrival_photo_2 = $4, updated_at = now()
       WHERE site_id = $1 AND slip_number = $2`,
      [SITE, SLIPS[0], key1, key2],
    );
    const live = await getRemoteTrip(query, trip.id);
    assert.ok(live.arrival_photo_1);
    assert.ok(live.arrival_photo_2);
    return 'ac1+ac2 set';
  });

  await check('clearPhotos removes only requested slot', async () => {
    const cleared = await clearPhotos(query, trip.id, [{ pass: 'arrival', slot: 1 }], {
      siteId: SITE,
    });
    assert.equal(cleared.arrival_photo_1, null);
    assert.ok(cleared.arrival_photo_2, 'other slot preserved');
    const mirror = await query(
      `SELECT arrival_photo_1, arrival_photo_2 FROM transactions_mirror
       WHERE site_id = $1 AND slip_number = $2`,
      [SITE, SLIPS[0]],
    );
    assert.equal(mirror.rows[0].arrival_photo_1, 'cleared');
    assert.ok(mirror.rows[0].arrival_photo_2);
    assert.notEqual(String(mirror.rows[0].arrival_photo_2).toLowerCase(), 'cleared');
    const liveDb = await query(
      `SELECT arrival_photo_1 FROM remote_trips WHERE id = $1`,
      [trip.id],
    );
    assert.equal(liveDb.rows[0].arrival_photo_1, 'cleared');
    return 'ac1 tombstoned, ac2 kept';
  });

  await check('HTTP clear-photos on held trip skips PC command', async () => {
    // Re-set ac1 for HTTP path
    await query(
      `UPDATE remote_trips SET arrival_photo_1 = $2 WHERE id = $1`,
      [trip.id, `remote-trips/${SLIPS[0]}/arrival_cam-1-smoke2.jpg`],
    );
    const beforeCmds = await query(
      `SELECT COUNT(*)::int AS n FROM admin_commands
       WHERE payload->>'slipNumber' = $1 AND type = 'edit_report'`,
      [SLIPS[0]],
    );
    const { status, json } = await http('POST', `/remote-trips/${trip.id}/clear-photos`, {
      slots: [{ pass: 'arrival', slot: 1 }],
    });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.localEditQueued, false);
    assert.equal(json.trip.arrival_photo_1, null);
    const afterCmds = await query(
      `SELECT COUNT(*)::int AS n FROM admin_commands
       WHERE payload->>'slipNumber' = $1 AND type = 'edit_report'`,
      [SLIPS[0]],
    );
    assert.equal(afterCmds.rows[0].n, beforeCmds.rows[0].n);
    return 'no PC command while held';
  });

  await check('clearReportPhotos via reports route', async () => {
    const trip2 = await createRemoteTrip(query, closedBody(SLIPS[1]));
    await query(
      `UPDATE remote_trips SET departure_photo_2 = $2 WHERE id = $1`,
      [trip2.id, `remote-trips/${SLIPS[1]}/departure_cam-2-smoke.jpg`],
    );
    const result = await clearReportPhotos(
      query,
      SLIPS[1],
      [{ pass: 'departure', slot: 2 }],
      { siteId: SITE },
    );
    assert.deepEqual(result.columns, ['departure_photo_2']);
    const live = await getRemoteTrip(query, trip2.id);
    assert.equal(live.departure_photo_2, null);

    const { status, json } = await http('POST', `/reports/${SLIPS[1]}/clear-photos`, {
      slots: [{ pass: 'arrival', slot: 3 }],
    });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.localEditQueued, false);
    return 'report clear ok';
  });

  await check('rejects bad slots', async () => {
    const { status, json } = await http('POST', `/remote-trips/${trip.id}/clear-photos`, {
      slots: [{ pass: 'sideways', slot: 9 }],
    });
    assert.equal(status, 400);
    assert.equal(json.ok, false);
    return '400 on invalid slots';
  });

  await cleanup();
  console.log('=== clear-photos smoke done ===');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup().catch(() => {});
    await getPool().end().catch(() => {});
  });
