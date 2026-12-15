-- 077-projection-queue-snapshot-marker-index.sql
-- AFFECTS: end-users
-- The snapshot markers' lookup index. courthive-query finds a span's `snapshot_begin` from its `snapshot_end`, and the
-- reverse, by `row_key->>'snapshotId'` (projection-consumer.service.ts: spanBeginIsBehindCursor, applySnapshotSpan).
-- No index covered that expression, so each lookup read every row the tournament has in the retained queue (7 days).
--
-- Only marker rows carry a snapshotId in their row_key (a body row's key is its table's primary key), so the index holds
-- two rows per span. A lookup `row_key->>'snapshotId' = $n` implies the predicate (`=` is strict), so it is used.
--
-- end-users: projection_queue is written inside every save, and the build, in this migration's transaction, blocks
-- those inserts until it completes: once, for a time proportional to the retained queue.
CREATE INDEX IF NOT EXISTS idx_projection_queue_snapshot_marker
  ON projection_queue ((row_key->>'snapshotId'))
  WHERE (row_key->>'snapshotId') IS NOT NULL;
