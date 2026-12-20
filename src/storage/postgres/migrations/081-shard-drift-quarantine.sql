-- 081-shard-drift-quarantine.sql
-- AFFECTS: mixed
--
-- The drift sentinel's state (Mentat planning/CFS_HIVE_SCALE_PROGRAM.md, item 1.4). The sentinel runs the drift view
-- (`tournament_shard_drift`, 071) over sharded tournaments in batches; a tournament it finds drifted gets an open
-- quarantine row here, and while that row is open no partial save is taken for it: a mutation loads and saves the whole
-- record instead (src/modules/factory/helpers/executionQueuePartial.ts). An operator closes the row with
-- clear_shard_drift_quarantine(), which refuses while the tournament still drifts.
--
-- One open row per tournament (the partial unique index); a cleared row stays as history. Nothing here combines a
-- record: the detail function compares each row with its part of the record, as the drift view does.
--
-- mixed: two new tables and three functions, no existing table altered. The partial mutation path reads the table, so it
-- is on a user-facing path once CFS_PARTIAL_SHARD_MUTATIONS is on.

-- Premise: the drift view, the layout table and the row tables this builds on (061, 068, 071). Without them the
-- functions below would be created against relations that do not exist; refuse instead, by name.
DO $$
DECLARE
  missing TEXT;
BEGIN
  SELECT string_agg(name, ', ') INTO missing
    FROM unnest(ARRAY['tournament_shard_drift', 'tournament_storage_layout', 'tournament_shells',
                      'tournament_rosters', 'draw_definitions']) AS name
   WHERE to_regclass(name) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '081: shard drift quarantine needs %, from migrations 061, 068 and 071', missing;
  END IF;
  IF to_regprocedure('tournament_shell_cut(jsonb)') IS NULL OR to_regprocedure('tournament_draw_rows(jsonb)') IS NULL THEN
    RAISE EXCEPTION '081: shard drift quarantine needs tournament_shell_cut and tournament_draw_rows (071)';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS shard_drift_quarantine (
  quarantine_id BIGSERIAL PRIMARY KEY,
  tournament_id TEXT NOT NULL,
  detected_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- the last tick that still found the tournament drifted, and how many ticks have
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  seen_count    INTEGER NOT NULL DEFAULT 1,
  -- which rows disagree (tournament_shard_drift_detail), as first found
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- the CFS process that found it (processIdentity.ts), or the operator who planted the row by hand
  detected_by   TEXT,
  -- when the alert went out; NULL until it has, so a tick that died before alerting is retried by the next
  alerted_at    TIMESTAMPTZ,
  cleared_at    TIMESTAMPTZ,
  cleared_by    TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS shard_drift_quarantine_open
  ON shard_drift_quarantine (tournament_id) WHERE cleared_at IS NULL;

-- The sentinel's place in its walk, shared by every CFS process. A tick runs under a transaction-scoped advisory lock and
-- reads this row first: a tick that finds the last one ran less than an interval ago does nothing, so several processes
-- with the same setting still scan once per interval between them, and the walk resumes where the last tick, on
-- whichever process, left it.
CREATE TABLE IF NOT EXISTS shard_drift_sentinel_state (
  singleton    BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  cursor       TEXT NOT NULL DEFAULT '',
  last_tick_at TIMESTAMPTZ,
  -- tournaments checked and drifted found since the walk last wrapped to the start
  pass_checked INTEGER NOT NULL DEFAULT 0,
  pass_drifted INTEGER NOT NULL DEFAULT 0,
  last_pass_completed_at TIMESTAMPTZ
);
INSERT INTO shard_drift_sentinel_state (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;

-- Which rows of one tournament disagree, for the operator. Row by row, as the drift view compares them:
--   * a tournament with a document (dual-write): each kind of row against its part of `data`;
--   * a tournament whose shards are its record: the rows against each other.
CREATE OR REPLACE FUNCTION tournament_shard_drift_detail(p_tournament_id TEXT)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN t.tournament_id IS NULL THEN jsonb_build_object('tournament', 'missing')
    WHEN t.data IS NOT NULL THEN jsonb_build_object(
      'record', 'document',
      'layout', l.layout,
      'shell', EXISTS (SELECT 1 FROM tournament_shells s
                        WHERE s.tournament_id = p_tournament_id AND s.shell = tournament_shell_cut(t.data)),
      'participants', CASE WHEN jsonb_typeof(t.data->'participants') = 'array'
                           THEN EXISTS (SELECT 1 FROM tournament_rosters r
                                         WHERE r.tournament_id = p_tournament_id
                                           AND r.participants = t.data->'participants')
                           ELSE NOT EXISTS (SELECT 1 FROM tournament_rosters r
                                             WHERE r.tournament_id = p_tournament_id) END,
      'draws', (SELECT COALESCE(jsonb_agg(DISTINCT COALESCE(d.draw_id, x.draw_id)), '[]'::jsonb)
                  FROM tournament_draw_rows(t.data) x
                  FULL JOIN (SELECT * FROM draw_definitions WHERE tournament_id = p_tournament_id) d
                    ON d.event_ord = x.event_ord AND d.ord = x.ord
                 WHERE (d.event_id, d.draw_id, d.draw) IS DISTINCT FROM (x.event_id, x.draw_id, x.draw)))
    ELSE jsonb_build_object(
      'record', 'shards',
      'layout', l.layout,
      'shell', EXISTS (SELECT 1 FROM tournament_shells s WHERE s.tournament_id = p_tournament_id),
      'participants', COALESCE((SELECT (jsonb_typeof(s.shell->'participants') IS NOT DISTINCT FROM 'array')
                                       = EXISTS (SELECT 1 FROM tournament_rosters r
                                                  WHERE r.tournament_id = p_tournament_id)
                                  FROM tournament_shells s WHERE s.tournament_id = p_tournament_id), false),
      'draws', (SELECT COALESCE(jsonb_agg(d.draw_id ORDER BY d.event_ord, d.ord), '[]'::jsonb)
                  FROM draw_definitions d
                  LEFT JOIN tournament_shells s ON s.tournament_id = d.tournament_id
                 WHERE d.tournament_id = p_tournament_id
                   AND (s.tournament_id IS NULL
                        OR d.draw->>'drawId' IS DISTINCT FROM d.draw_id
                        OR s.shell->'events'->d.event_ord->>'eventId' IS DISTINCT FROM d.event_id
                        OR jsonb_typeof(s.shell->'events'->d.event_ord->'drawDefinitions')
                           IS DISTINCT FROM 'array')))
  END
    FROM (SELECT p_tournament_id AS id) p
    LEFT JOIN tournaments t ON t.tournament_id = p.id
    LEFT JOIN tournament_storage_layout l ON l.tournament_id = p.id
$$;

-- Whether partial saves are stopped for a tournament: an open quarantine row.
CREATE OR REPLACE FUNCTION shard_drift_quarantined(p_tournament_id TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM shard_drift_quarantine
                  WHERE tournament_id = p_tournament_id AND cleared_at IS NULL)
$$;

-- An operator's clear. Refused while the drift view still finds the tournament: the next tick would only quarantine
-- it again. Returns 'cleared', 'still-drifting' or 'not-quarantined'.
CREATE OR REPLACE FUNCTION clear_shard_drift_quarantine(p_tournament_id TEXT, p_cleared_by TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  open_id BIGINT;
BEGIN
  IF p_cleared_by IS NULL OR btrim(p_cleared_by) = '' THEN
    RAISE EXCEPTION 'clear_shard_drift_quarantine: name who clears it';
  END IF;
  SELECT quarantine_id INTO open_id FROM shard_drift_quarantine
   WHERE tournament_id = p_tournament_id AND cleared_at IS NULL
   FOR UPDATE;
  IF open_id IS NULL THEN
    RETURN 'not-quarantined';
  END IF;
  IF EXISTS (SELECT 1 FROM tournament_shard_drift WHERE tournament_id = p_tournament_id) THEN
    RETURN 'still-drifting';
  END IF;
  UPDATE shard_drift_quarantine SET cleared_at = NOW(), cleared_by = p_cleared_by WHERE quarantine_id = open_id;
  RETURN 'cleared';
END $$;
