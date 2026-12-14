-- Manual push gate: remote trips stay off the weighbridge until Bulk Photos
-- "Push / Sync vehicles" clears hold_for_push.
-- Safe to run multiple times. admin-api also ensures this column on startup.

ALTER TABLE remote_trips
  ADD COLUMN IF NOT EXISTS hold_for_push BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_remote_trips_hold_for_push
  ON remote_trips (created_at)
  WHERE hold_for_push = true;
