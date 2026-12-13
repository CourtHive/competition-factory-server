-- AFFECTS: admin
-- 073-projection-delta-requests.sql
-- Projection work off the tournament lock (Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md, 2.7).
--
-- With PROJECTION_DELTA_MODE=deferred a mutation no longer builds its read-model deltas inside the tournament lock.
-- Inside the save's transaction it records only WHAT changed (the projection intents its notices raised), one row per
-- tournament per mutation. Projection-Producer builds the deltas from the stored record, off the lock, and commits them
-- through the same updated_at fence a snapshot span uses, deleting the rows it covered in that transaction.
--
-- Rows are never coalesced on insert: a tournament's rows are read in seq order and built together, so many scores on
-- one draw become one build. The table is empty in the default (inline) mode.
CREATE TABLE IF NOT EXISTS projection_delta_requests (
  seq           BIGSERIAL PRIMARY KEY,
  tournament_id TEXT NOT NULL,
  intents       JSONB NOT NULL,
  requested_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT
);

CREATE INDEX IF NOT EXISTS idx_projection_delta_requests_tournament
  ON projection_delta_requests (tournament_id, seq);
