-- Manual push gate: remote trips stay off the weighbridge until Bulk Photos
-- "Push / Sync vehicles" clears hold_for_push.
-- Safe to run multiple times. admin-api also ensures this column on startup.

ALTER TABLE remote_trips
  ADD COLUMN IF NOT EXISTS hold_for_push BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_remote_trips_hold_for_push
  ON remote_trips (created_at)
  WHERE hold_for_push = true;

-- Keep held trips admin-only: do not notify the weighbridge until Push / Sync.
CREATE OR REPLACE FUNCTION remote_trips_notify()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF COALESCE(NEW.hold_for_push, false) THEN
    RETURN NEW;
  END IF;
  PERFORM pg_notify('new_remote_trip', NEW.id::text);
  RETURN NEW;
END;
$$;
