'use strict';

const { query } = require('../db');

/**
 * Apply Phase 3 performance schema (indexes + PDF fingerprint columns).
 * Idempotent. Trigram extension may fail on locked-down roles — other steps still run.
 */
async function ensurePerfSchema() {
  try {
    await query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  } catch (err) {
    console.warn('[perfSchema] pg_trgm unavailable:', err.message);
  }

  await query(`
    ALTER TABLE transactions_mirror
      ADD COLUMN IF NOT EXISTS report_date TIMESTAMPTZ
      GENERATED ALWAYS AS (
        CASE
          WHEN ticket_status = 'CLOSED' THEN COALESCE(timestamp_out, updated_at)
          ELSE timestamp_in
        END
      ) STORED
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_mirror_site_report_date
      ON transactions_mirror (site_id, report_date DESC NULLS LAST)
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_mirror_site_truck_upper
      ON transactions_mirror (site_id, (UPPER(truck_number)))
  `);

  try {
    await query(`
      CREATE INDEX IF NOT EXISTS idx_mirror_slip_trgm
        ON transactions_mirror USING gin (slip_number gin_trgm_ops)
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_mirror_truck_trgm
        ON transactions_mirror USING gin ((UPPER(truck_number)) gin_trgm_ops)
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_mirror_material_trgm
        ON transactions_mirror USING gin ((UPPER(COALESCE(material, ''))) gin_trgm_ops)
    `);
  } catch (err) {
    console.warn('[perfSchema] trigram indexes skipped:', err.message);
  }

  await query(`
    ALTER TABLE transactions_mirror
      ADD COLUMN IF NOT EXISTS report_content_fp TEXT
  `);
  await query(`
    ALTER TABLE remote_trips
      ADD COLUMN IF NOT EXISTS report_content_fp TEXT
  `);
  await query(`
    ALTER TABLE remote_trips
      ADD COLUMN IF NOT EXISTS report_gross_content_fp TEXT
  `);
  await query(`
    ALTER TABLE remote_trips
      ADD COLUMN IF NOT EXISTS report_gross_s3_key TEXT
  `);

  const additiveIndexes = [
    `CREATE INDEX IF NOT EXISTS idx_remote_trips_slip_upper
       ON remote_trips ((UPPER(slip_number)))`,
    `CREATE INDEX IF NOT EXISTS idx_mirror_site_slip_upper
       ON transactions_mirror (site_id, (UPPER(slip_number)))`,
    `CREATE INDEX IF NOT EXISTS idx_remote_trips_list_date
       ON remote_trips ((COALESCE(timestamp_in, created_at)))`,
    `CREATE INDEX IF NOT EXISTS idx_remote_trips_release_due
       ON remote_trips (release_at)
       WHERE release_at IS NOT NULL AND local_id IS NULL AND COALESCE(hold_for_push, false) = false`,
    `CREATE INDEX IF NOT EXISTS idx_mirror_site_in
       ON transactions_mirror (site_id, timestamp_in)`,
    `CREATE INDEX IF NOT EXISTS idx_admin_commands_site_created
       ON admin_commands (site_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_slip_reservations_event_at
       ON slip_reservations ((COALESCE(blocked_at, planned_at)))`,
    `CREATE INDEX IF NOT EXISTS idx_mirror_site_operator
       ON transactions_mirror (site_id, operator_name)`,
    `CREATE INDEX IF NOT EXISTS idx_mirror_site_material
       ON transactions_mirror (site_id, material)`,
  ];
  for (const sql of additiveIndexes) {
    try {
      await query(sql);
    } catch (err) {
      console.warn('[perfSchema] index skipped:', err.message);
    }
  }

  try {
    await query(`
      CREATE INDEX IF NOT EXISTS idx_remote_trips_slip_trgm
        ON remote_trips USING gin (slip_number gin_trgm_ops)
    `);
  } catch (err) {
    console.warn('[perfSchema] remote trip trigram skipped:', err.message);
  }

  return { ok: true };
}

module.exports = { ensurePerfSchema };
