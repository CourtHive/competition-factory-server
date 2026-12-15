-- 075-projection-outbox-sentinel.sql
-- AFFECTS: admin
-- The outbox's crash marker, for READ_MODEL_TABLES=unlogged (src/storage/postgres/outboxPersistence.ts). New table
-- only; nothing on the user-facing path reads or writes it.
--
-- An UNLOGGED table is emptied by a crash. When Projection-Producer makes `projection_queue` unlogged it makes this
-- table unlogged with it, so a crash empties both together. One row, with an `epoch`:
--   * the row is missing at producer start → the outbox was emptied by a crash. The producer requests a snapshot and
--     the participant documents of every tournament (its own request tables, which stay logged), then writes a new row
--     with a NEW epoch;
--   * the query consumer records the epoch it has drained under. A different epoch means the outbox (and its
--     sequence) restarted, so it resets its cursor to 0 and applies the rebuild from the start; a missing row means a
--     crash the producer has not recovered from yet, so it holds.
-- With READ_MODEL_TABLES=logged both tables stay logged, the row is never lost, and the epoch never changes.
CREATE TABLE IF NOT EXISTS projection_outbox_sentinel (
  id         SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  epoch      UUID NOT NULL DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO projection_outbox_sentinel DEFAULT VALUES ON CONFLICT (id) DO NOTHING;
