-- 071-shard-participants-row.sql
-- AFFECTS: end-users
--
-- A sharded tournament is three kinds of row: its shell, ONE participants row, and one row per draw. Migration 062
-- stored one row per participant (`tournament_participants`), so a tournament with a few thousand participants was
-- a few thousand rows, and every read that needed the participants touched all of them. This replaces them with one
-- row per tournament, `tournament_rosters`, holding the record's `participants` array as it is.
--
-- No SQL here, or anywhere after it, builds a combined record. 062's tournament_reassemble() and 061's
-- tournament_document() are dropped, so a caller left behind fails loudly instead of quietly rebuilding a record:
--   * a reader loads the shell, the participants row and the draw rows it needs as separate rows;
--   * the drift view and the switch to `sharded` compare each row with its part of the record;
--   * returning a tournament whose shards are its record to the `document` layout takes the record from the caller
--     (set_tournament_storage_layout(id, 'document', record)), which checks every row against its part first.
--
-- A roster row exists exactly when the record's `participants` is an array; the shell then holds `participants: []`.
--
-- Tables: one new table, one dropped (`tournament_participants`, empty unless sharding was switched on for a
-- tournament; its rows are converted first). `tournaments` is not altered.

CREATE TABLE IF NOT EXISTS tournament_rosters (
  tournament_id  TEXT PRIMARY KEY,
  participants   JSONB NOT NULL,
  cache_revision UUID NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- 067's validator: a fresh UUID on every insert and update, whatever the writer supplies.
CREATE OR REPLACE TRIGGER shard_cache_revision BEFORE INSERT OR UPDATE ON tournament_rosters
  FOR EACH ROW EXECUTE FUNCTION stamp_shard_cache_revision();
ALTER TABLE tournament_rosters ENABLE ALWAYS TRIGGER shard_cache_revision;

-- One-time conversion of 062's per-participant rows. This builds each tournament's participants row (its
-- `participants` array, in order), not a record.
DO $$
BEGIN
  IF to_regclass('tournament_participants') IS NOT NULL THEN
    INSERT INTO tournament_rosters (tournament_id, participants)
      SELECT s.tournament_id,
             COALESCE((SELECT jsonb_agg(p.participant ORDER BY p.ord) FROM tournament_participants p
                        WHERE p.tournament_id = s.tournament_id), '[]'::jsonb)
        FROM tournament_shells s
       WHERE jsonb_typeof(s.shell->'participants') = 'array'
    ON CONFLICT (tournament_id) DO NOTHING;
  END IF;
END $$;

DROP VIEW IF EXISTS tournament_shard_drift;

-- The shell of a record: `participants` and each event's `drawDefinitions` emptied where they are arrays, so the
-- rows hold exactly what was present.
CREATE OR REPLACE FUNCTION tournament_shell_cut(p_data JSONB)
RETURNS JSONB LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(p_data->'events') = 'array'
              THEN jsonb_set(v.shell, '{events}',
                     (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(x.ev->'drawDefinitions') = 'array'
                                                     THEN jsonb_set(x.ev, '{drawDefinitions}', '[]'::jsonb)
                                                     ELSE x.ev END ORDER BY x.e), '[]'::jsonb)
                        FROM jsonb_array_elements(p_data->'events') WITH ORDINALITY AS x(ev, e)))
              ELSE v.shell END
    FROM (SELECT CASE WHEN jsonb_typeof(p_data->'participants') = 'array'
                      THEN jsonb_set(p_data, '{participants}', '[]'::jsonb) ELSE p_data END AS shell) v
$$;

-- Whether every row of a tournament equals its part of p_data: the shell, the participants row (present exactly
-- when p_data's `participants` is an array) and the draw rows (the same set, each at its position). Row by row;
-- nothing is combined.
CREATE OR REPLACE FUNCTION tournament_shards_match(p_tournament_id TEXT, p_data JSONB)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM tournament_shells s
                  WHERE s.tournament_id = p_tournament_id AND s.shell = tournament_shell_cut(p_data))
     AND CASE WHEN jsonb_typeof(p_data->'participants') = 'array'
              THEN EXISTS (SELECT 1 FROM tournament_rosters r
                            WHERE r.tournament_id = p_tournament_id AND r.participants = p_data->'participants')
              ELSE NOT EXISTS (SELECT 1 FROM tournament_rosters r WHERE r.tournament_id = p_tournament_id) END
     AND NOT EXISTS (
           SELECT 1 FROM tournament_draw_rows(p_data) x
             FULL JOIN (SELECT * FROM draw_definitions WHERE tournament_id = p_tournament_id) d
               ON d.event_ord = x.event_ord AND d.ord = x.ord
            WHERE (d.event_id, d.draw_id, d.draw) IS DISTINCT FROM (x.event_id, x.draw_id, x.draw))
$$;

-- Whether a tournament's rows are consistent with each other: a shell, a participants row exactly when the shell
-- has `participants: []`, and every draw row under an event of the shell that holds drawDefinitions, with its own
-- drawId. For a tournament whose shards are its record, where there is no document to compare them with.
CREATE OR REPLACE FUNCTION tournament_shards_consistent(p_tournament_id TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM tournament_shells s WHERE s.tournament_id = p_tournament_id)
     AND (SELECT (jsonb_typeof(s.shell->'participants') IS NOT DISTINCT FROM 'array')
                 = EXISTS (SELECT 1 FROM tournament_rosters r WHERE r.tournament_id = p_tournament_id)
            FROM tournament_shells s WHERE s.tournament_id = p_tournament_id)
     AND NOT EXISTS (
           SELECT 1 FROM draw_definitions d
             JOIN tournament_shells s ON s.tournament_id = d.tournament_id
            WHERE d.tournament_id = p_tournament_id
              AND (d.draw->>'drawId' IS DISTINCT FROM d.draw_id
                   OR s.shell->'events'->d.event_ord->>'eventId' IS DISTINCT FROM d.event_id
                   OR jsonb_typeof(s.shell->'events'->d.event_ord->'drawDefinitions') IS DISTINCT FROM 'array'))
$$;

CREATE OR REPLACE FUNCTION drop_tournament_shards(p_tournament_id TEXT)
RETURNS VOID LANGUAGE sql AS $$
  DELETE FROM tournament_shells WHERE tournament_id = p_tournament_id;
  DELETE FROM draw_definitions WHERE tournament_id = p_tournament_id;
  DELETE FROM tournament_rosters WHERE tournament_id = p_tournament_id;
  DELETE FROM match_up_index WHERE tournament_id = p_tournament_id;
$$;

-- Write (or remove) a tournament's participants row; an unchanged array is compared, not rewritten.
CREATE OR REPLACE FUNCTION write_tournament_roster(p_tournament_id TEXT, p_participants JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
  IF jsonb_typeof(p_participants) = 'array' THEN
    MERGE INTO tournament_rosters AS t
    USING (VALUES (p_tournament_id, p_participants)) AS s(tournament_id, participants)
    ON t.tournament_id = s.tournament_id
    WHEN MATCHED AND t.participants IS DISTINCT FROM s.participants
      THEN UPDATE SET participants = s.participants, updated_at = NOW()
    WHEN NOT MATCHED THEN INSERT (tournament_id, participants) VALUES (s.tournament_id, s.participants);
  ELSE
    DELETE FROM tournament_rosters WHERE tournament_id = p_tournament_id;
  END IF;
  RETURN FOUND;
END $$;

-- The matchUps of the given draw rows, as 062 indexes them; entries of other draws are untouched.
CREATE OR REPLACE FUNCTION index_tournament_draw_match_ups(p_tournament_id TEXT, p_draws JSONB, p_draw_ids TEXT[])
RETURNS VOID LANGUAGE sql AS $$
  WITH src AS (
    SELECT DISTINCT ON (m->>'matchUpId') m->>'matchUpId' AS match_up_id, x.event_id, x.draw_id
      FROM jsonb_to_recordset(p_draws) AS x(event_ord INT, ord INT, event_id TEXT, draw_id TEXT, draw JSONB),
           LATERAL (
             SELECT jsonb_path_query(x.draw, 'lax $.structures[*].matchUps[*]') AS m
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].matchUps[*].tieMatchUps[*]')
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].structures[*].matchUps[*]')
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].structures[*].matchUps[*].tieMatchUps[*]')
           ) mu
     WHERE m->>'matchUpId' IS NOT NULL AND x.draw_id = ANY(p_draw_ids)
     ORDER BY m->>'matchUpId', x.event_ord, x.ord
  ), upserted AS (
    INSERT INTO match_up_index AS t (tournament_id, match_up_id, event_id, draw_id)
      SELECT p_tournament_id, src.match_up_id, src.event_id, src.draw_id FROM src
    ON CONFLICT (tournament_id, match_up_id) DO UPDATE
       SET event_id = EXCLUDED.event_id, draw_id = EXCLUDED.draw_id
     WHERE (t.event_id, t.draw_id) IS DISTINCT FROM (EXCLUDED.event_id, EXCLUDED.draw_id)
    RETURNING 1
  )
  DELETE FROM match_up_index t
   WHERE t.tournament_id = p_tournament_id AND t.draw_id = ANY(p_draw_ids)
     AND NOT EXISTS (SELECT 1 FROM src WHERE src.match_up_id = t.match_up_id);
$$;

-- Split a whole record into its rows. Both callers already hold the parent row lock (the shard triggers and the
-- locked layout switch). MERGE writes only rows that differ, so an unchanged row keeps its cache revision.
CREATE OR REPLACE FUNCTION shard_tournament(p_tournament_id TEXT, p_data JSONB)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  v_shell JSONB := tournament_shell_cut(p_data);
BEGIN
  PERFORM write_tournament_roster(p_tournament_id, p_data->'participants');

  MERGE INTO draw_definitions AS t
  USING tournament_draw_rows(p_data) AS s
  ON t.tournament_id = p_tournament_id AND t.event_ord = s.event_ord AND t.ord = s.ord
  WHEN MATCHED AND (t.event_id, t.draw_id, t.draw) IS DISTINCT FROM (s.event_id, s.draw_id, s.draw)
    THEN UPDATE SET event_id = s.event_id, draw_id = s.draw_id, draw = s.draw, updated_at = NOW()
  WHEN NOT MATCHED THEN INSERT (tournament_id, event_ord, ord, event_id, draw_id, draw)
    VALUES (p_tournament_id, s.event_ord, s.ord, s.event_id, s.draw_id, s.draw);
  DELETE FROM draw_definitions t
   WHERE t.tournament_id = p_tournament_id
     AND NOT EXISTS (SELECT 1 FROM tournament_draw_rows(p_data) r WHERE r.event_ord = t.event_ord AND r.ord = t.ord);

  -- Every matchUp of every structure (round robin groups nest one level) and every TEAM tieMatchUp.
  WITH src AS (
    SELECT DISTINCT ON (m->>'matchUpId') m->>'matchUpId' AS match_up_id, r.event_id, r.draw_id
      FROM tournament_draw_rows(p_data) r,
           LATERAL (
             SELECT jsonb_path_query(r.draw, 'lax $.structures[*].matchUps[*]') AS m
             UNION ALL SELECT jsonb_path_query(r.draw, 'lax $.structures[*].matchUps[*].tieMatchUps[*]')
             UNION ALL SELECT jsonb_path_query(r.draw, 'lax $.structures[*].structures[*].matchUps[*]')
             UNION ALL SELECT jsonb_path_query(r.draw, 'lax $.structures[*].structures[*].matchUps[*].tieMatchUps[*]')
           ) mu
     WHERE m->>'matchUpId' IS NOT NULL
     ORDER BY m->>'matchUpId', r.event_ord, r.ord
  ), upserted AS (
    INSERT INTO match_up_index AS t (tournament_id, match_up_id, event_id, draw_id)
      SELECT p_tournament_id, src.match_up_id, src.event_id, src.draw_id FROM src
    ON CONFLICT (tournament_id, match_up_id) DO UPDATE
       SET event_id = EXCLUDED.event_id, draw_id = EXCLUDED.draw_id
     WHERE (t.event_id, t.draw_id) IS DISTINCT FROM (EXCLUDED.event_id, EXCLUDED.draw_id)
    RETURNING 1
  )
  DELETE FROM match_up_index t
   WHERE t.tournament_id = p_tournament_id
     AND NOT EXISTS (SELECT 1 FROM src WHERE src.match_up_id = t.match_up_id);

  MERGE INTO tournament_shells AS t
  USING (VALUES (p_tournament_id, v_shell)) AS s(tournament_id, shell)
  ON t.tournament_id = s.tournament_id
  WHEN MATCHED AND t.shell IS DISTINCT FROM s.shell THEN UPDATE SET shell = s.shell, updated_at = NOW()
  WHEN NOT MATCHED THEN INSERT (tournament_id, shell) VALUES (s.tournament_id, s.shell);
END $$;

-- 069, with the participants row: the shell, the loaded draws and the participants (an array, or anything else
-- for none) of a partly loaded sharded tournament. Outcomes and checks as 069.
CREATE OR REPLACE FUNCTION write_tournament_footprint(
  p_tournament_id   TEXT,
  p_parent_revision TEXT,
  p_owner_epoch     BIGINT,
  p_shell           JSONB,
  p_draws           JSONB,
  p_participants    JSONB
)
RETURNS TABLE (outcome TEXT, written_at TIMESTAMPTZ) LANGUAGE plpgsql AS $$
DECLARE
  v_row      RECORD;
  v_stored   JSONB;
  v_drawn    INT;
  v_draw_ids TEXT[];
BEGIN
  SELECT t.owner_epoch, t.data IS NULL AS authoritative,
         t.xmin::text || '/' || extract(epoch FROM t.updated_at)::text AS revision
    INTO v_row
    FROM tournaments t
    JOIN tournament_storage_layout l ON l.tournament_id = t.tournament_id AND l.layout = 'sharded'
   WHERE t.tournament_id = p_tournament_id
     FOR UPDATE OF t;
  IF NOT FOUND OR NOT v_row.authoritative THEN
    RETURN QUERY SELECT 'missing'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.owner_epoch > p_owner_epoch THEN
    RETURN QUERY SELECT 'fenced'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_row.revision IS DISTINCT FROM p_parent_revision THEN
    RETURN QUERY SELECT 'stale'::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF jsonb_typeof(p_shell) IS DISTINCT FROM 'object' OR p_shell->>'tournamentId' IS DISTINCT FROM p_tournament_id
     OR jsonb_typeof(p_draws) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'write_tournament_footprint(%): malformed payload', p_tournament_id;
  END IF;
  IF tournament_shell_cut(p_shell) IS DISTINCT FROM p_shell THEN
    RAISE EXCEPTION 'write_tournament_footprint(%): the shell holds participants or draws', p_tournament_id;
  END IF;
  SELECT s.shell INTO v_stored FROM tournament_shells s WHERE s.tournament_id = p_tournament_id;
  IF jsonb_path_query_array(v_stored, 'lax $.events[*].eventId')
     IS DISTINCT FROM jsonb_path_query_array(p_shell, 'lax $.events[*].eventId') THEN
    RAISE EXCEPTION 'write_tournament_footprint(%): the events differ from the stored shell', p_tournament_id;
  END IF;

  UPDATE draw_definitions d
     SET draw = x.draw, updated_at = NOW()
    FROM jsonb_to_recordset(p_draws) AS x(event_ord INT, ord INT, event_id TEXT, draw_id TEXT, draw JSONB)
   WHERE d.tournament_id = p_tournament_id AND d.event_ord = x.event_ord AND d.ord = x.ord
     AND d.event_id IS NOT DISTINCT FROM x.event_id AND d.draw_id = x.draw_id AND x.draw->>'drawId' = x.draw_id
     AND p_shell->'events'->x.event_ord->>'eventId' IS NOT DISTINCT FROM x.event_id;
  GET DIAGNOSTICS v_drawn = ROW_COUNT;
  IF v_drawn <> jsonb_array_length(p_draws) THEN
    RAISE EXCEPTION 'write_tournament_footprint(%): % of % draws found where the read placed them',
      p_tournament_id, v_drawn, jsonb_array_length(p_draws);
  END IF;
  SELECT coalesce(array_agg(x.draw_id), '{}') INTO v_draw_ids FROM jsonb_to_recordset(p_draws) AS x(draw_id TEXT);
  PERFORM index_tournament_draw_match_ups(p_tournament_id, p_draws, v_draw_ids);

  PERFORM write_tournament_roster(p_tournament_id, p_participants);

  UPDATE tournament_shells AS t SET shell = p_shell, updated_at = NOW()
   WHERE t.tournament_id = p_tournament_id AND t.shell IS DISTINCT FROM p_shell;

  RETURN QUERY
  UPDATE tournaments t
     SET provider_id = p_shell->'parentOrganisation'->>'organisationId',
         tournament_name = p_shell->>'tournamentName',
         start_date = (p_shell->>'startDate')::date,
         end_date = (p_shell->>'endDate')::date,
         owner_epoch = p_owner_epoch,
         updated_at = NOW()
   WHERE t.tournament_id = p_tournament_id
  RETURNING 'written'::text, t.updated_at;
END $$;

-- 070, with the participants row: the participants are written whole or not at all, so the roster's length and
-- positions are gone from the signature, and `changed.participants` is a boolean.
DROP FUNCTION IF EXISTS write_tournament_rows(TEXT, TEXT, BIGINT, JSONB, JSONB, JSONB, INT);
CREATE OR REPLACE FUNCTION write_tournament_rows(
  p_tournament_id   TEXT,
  p_parent_revision TEXT,
  p_owner_epoch     BIGINT,
  p_shell           JSONB,  -- NULL: the shell is not written
  p_draws           JSONB,  -- [{event_ord, ord, event_id, draw_id, draw}]: only the draws to write
  p_participants    JSONB   -- the whole participants array, or NULL: the participants row is not written
)
RETURNS TABLE (outcome TEXT, written_at TIMESTAMPTZ, changed JSONB) LANGUAGE plpgsql AS $$
DECLARE
  v_row           RECORD;
  v_stored        JSONB;
  v_shell         JSONB;
  v_found         INT;
  v_draws         TEXT[] := '{}';
  v_shell_changed BOOLEAN := FALSE;
  v_roster        BOOLEAN := FALSE;
BEGIN
  SELECT t.owner_epoch, t.data IS NULL AS authoritative,
         t.xmin::text || '/' || extract(epoch FROM t.updated_at)::text AS revision
    INTO v_row
    FROM tournaments t
    JOIN tournament_storage_layout l ON l.tournament_id = t.tournament_id AND l.layout = 'sharded'
   WHERE t.tournament_id = p_tournament_id
     FOR UPDATE OF t;
  IF NOT FOUND OR NOT v_row.authoritative THEN
    RETURN QUERY SELECT 'missing'::text, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;
  IF v_row.owner_epoch > p_owner_epoch THEN
    RETURN QUERY SELECT 'fenced'::text, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;
  IF v_row.revision IS DISTINCT FROM p_parent_revision THEN
    RETURN QUERY SELECT 'stale'::text, NULL::timestamptz, NULL::jsonb;
    RETURN;
  END IF;

  IF jsonb_typeof(p_draws) IS DISTINCT FROM 'array'
     OR (p_participants IS NOT NULL AND jsonb_typeof(p_participants) IS DISTINCT FROM 'array')
     OR (p_shell IS NOT NULL AND (jsonb_typeof(p_shell) IS DISTINCT FROM 'object'
                                  OR p_shell->>'tournamentId' IS DISTINCT FROM p_tournament_id)) THEN
    RAISE EXCEPTION 'write_tournament_rows(%): malformed payload', p_tournament_id;
  END IF;
  IF p_shell IS NOT NULL AND tournament_shell_cut(p_shell) IS DISTINCT FROM p_shell THEN
    RAISE EXCEPTION 'write_tournament_rows(%): the shell holds participants or draws', p_tournament_id;
  END IF;

  -- A draw row is keyed by its event's position, so the events must be the stored ones, in the stored order.
  SELECT s.shell INTO v_stored FROM tournament_shells s WHERE s.tournament_id = p_tournament_id;
  v_shell := coalesce(p_shell, v_stored);
  IF jsonb_path_query_array(v_stored, 'lax $.events[*].eventId')
     IS DISTINCT FROM jsonb_path_query_array(v_shell, 'lax $.events[*].eventId') THEN
    RAISE EXCEPTION 'write_tournament_rows(%): the events differ from the stored shell', p_tournament_id;
  END IF;
  -- The participants row exists exactly when the shell has `participants: []`.
  IF p_participants IS NOT NULL AND jsonb_typeof(v_shell->'participants') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'write_tournament_rows(%): participants sent for a shell without them', p_tournament_id;
  END IF;

  -- Every named draw must be where the read found it, whether or not it changed.
  SELECT count(*) INTO v_found
    FROM draw_definitions d
    JOIN jsonb_to_recordset(p_draws) AS x(event_ord INT, ord INT, event_id TEXT, draw_id TEXT, draw JSONB)
      ON d.event_ord = x.event_ord AND d.ord = x.ord
   WHERE d.tournament_id = p_tournament_id
     AND d.event_id IS NOT DISTINCT FROM x.event_id AND d.draw_id = x.draw_id AND x.draw->>'drawId' = x.draw_id
     AND v_shell->'events'->x.event_ord->>'eventId' IS NOT DISTINCT FROM x.event_id;
  IF v_found <> jsonb_array_length(p_draws) THEN
    RAISE EXCEPTION 'write_tournament_rows(%): % of % draws found where the read placed them',
      p_tournament_id, v_found, jsonb_array_length(p_draws);
  END IF;

  WITH written AS (
    UPDATE draw_definitions d
       SET draw = x.draw, updated_at = NOW()
      FROM jsonb_to_recordset(p_draws) AS x(event_ord INT, ord INT, event_id TEXT, draw_id TEXT, draw JSONB)
     WHERE d.tournament_id = p_tournament_id AND d.event_ord = x.event_ord AND d.ord = x.ord
       AND d.draw_id = x.draw_id AND d.draw IS DISTINCT FROM x.draw
    RETURNING d.draw_id
  )
  SELECT coalesce(array_agg(draw_id ORDER BY draw_id), '{}') INTO v_draws FROM written;
  PERFORM index_tournament_draw_match_ups(p_tournament_id, p_draws, v_draws);

  IF p_participants IS NOT NULL THEN
    v_roster := write_tournament_roster(p_tournament_id, p_participants);
  END IF;

  IF p_shell IS NOT NULL THEN
    UPDATE tournament_shells AS t SET shell = p_shell, updated_at = NOW()
     WHERE t.tournament_id = p_tournament_id AND t.shell IS DISTINCT FROM p_shell;
    v_shell_changed := FOUND;
  END IF;

  -- The row's own columns, as the whole-record save sets them; `data` stays NULL, so no shard trigger fires.
  RETURN QUERY
  UPDATE tournaments t
     SET provider_id = v_shell->'parentOrganisation'->>'organisationId',
         tournament_name = v_shell->>'tournamentName',
         start_date = (v_shell->>'startDate')::date,
         end_date = (v_shell->>'endDate')::date,
         owner_epoch = p_owner_epoch,
         updated_at = NOW()
   WHERE t.tournament_id = p_tournament_id
  RETURNING 'written'::text, t.updated_at,
            jsonb_build_object('shell', v_shell_changed, 'draws', to_jsonb(v_draws), 'participants', v_roster);
END $$;

CREATE OR REPLACE FUNCTION set_tournament_storage_layout(p_tournament_id TEXT, p_layout TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_data  JSONB;
  v_found BOOLEAN;
BEGIN
  IF p_layout = 'document' THEN
    SELECT data INTO v_data FROM tournaments WHERE tournament_id = p_tournament_id FOR UPDATE;
    v_found := FOUND;
    IF v_found AND v_data IS NULL
       AND EXISTS (SELECT 1 FROM tournament_storage_layout
                    WHERE tournament_id = p_tournament_id AND layout = 'sharded') THEN
      RAISE EXCEPTION 'the shards of % are its record: return it with set_tournament_storage_layout(id, ''document'', record), the record assembled by the server', p_tournament_id;
    END IF;
    DELETE FROM tournament_storage_layout WHERE tournament_id = p_tournament_id;
    PERFORM drop_tournament_shards(p_tournament_id);
    RETURN 'document';
  END IF;
  IF p_layout IS DISTINCT FROM 'sharded' THEN
    RAISE EXCEPTION 'unknown storage layout: %', p_layout;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgname = 'tournaments_shard_sync' AND tgrelid = 'tournaments'::regclass AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'tournaments_shard_authority' AND tgrelid = 'tournaments'::regclass
                       AND NOT tgisinternal)
     OR EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'tournaments'::regclass AND attname = 'data' AND attnotnull) THEN
    RAISE EXCEPTION 'record sharding is not enabled: run src/scripts/sharding/enable-record-sharding.sql first';
  END IF;
  SELECT data INTO v_data FROM tournaments WHERE tournament_id = p_tournament_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tournament not found: %', p_tournament_id;
  END IF;
  IF v_data IS NULL THEN
    RETURN 'sharded';
  END IF;
  INSERT INTO tournament_storage_layout (tournament_id, layout) VALUES (p_tournament_id, 'sharded')
  ON CONFLICT (tournament_id) DO UPDATE SET layout = 'sharded', updated_at = NOW();
  PERFORM shard_tournament(p_tournament_id, v_data);
  IF NOT tournament_shards_match(p_tournament_id, v_data) THEN
    RAISE EXCEPTION 'the shards of % do not equal their parts of its record', p_tournament_id;
  END IF;
  UPDATE tournaments SET data = NULL WHERE tournament_id = p_tournament_id;
  RETURN 'sharded';
END $$;

-- Return a tournament whose shards are its record to the `document` layout. The server assembles the record from
-- the rows and passes it in; every row is checked against its part of it before it is written, so a record that
-- differs from the shards in any part is refused and nothing changes.
CREATE OR REPLACE FUNCTION set_tournament_storage_layout(p_tournament_id TEXT, p_layout TEXT, p_document JSONB)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_data JSONB;
BEGIN
  IF p_layout IS DISTINCT FROM 'document' THEN
    RAISE EXCEPTION 'only the document layout takes a record: %', p_layout;
  END IF;
  SELECT data INTO v_data FROM tournaments WHERE tournament_id = p_tournament_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tournament not found: %', p_tournament_id;
  END IF;
  IF v_data IS NOT NULL THEN
    RETURN set_tournament_storage_layout(p_tournament_id, 'document');
  END IF;
  IF jsonb_typeof(p_document) IS DISTINCT FROM 'object' OR p_document->>'tournamentId' IS DISTINCT FROM p_tournament_id
     OR NOT tournament_shards_match(p_tournament_id, p_document) THEN
    RAISE EXCEPTION 'the record given for % does not equal its shards', p_tournament_id;
  END IF;
  PERFORM set_config('courthive.shard_restore', 'on', true);
  UPDATE tournaments SET data = p_document WHERE tournament_id = p_tournament_id;
  PERFORM set_config('courthive.shard_restore', 'off', true);
  DELETE FROM tournament_storage_layout WHERE tournament_id = p_tournament_id;
  PERFORM drop_tournament_shards(p_tournament_id);
  RETURN 'document';
END $$;

DROP FUNCTION IF EXISTS tournament_document(TEXT, JSONB);
DROP FUNCTION IF EXISTS tournament_reassemble(TEXT);
DROP TABLE IF EXISTS tournament_participants;

-- Sharded tournaments whose record is in doubt. Should always be empty. A dual-write row (`data` still written) is
-- listed when any of its rows differs from its part of `data`; a row whose shards are its record is listed when its
-- rows are inconsistent with each other; a NULL `data` outside the `sharded` layout has no record at all.
CREATE OR REPLACE VIEW tournament_shard_drift AS
  SELECT t.tournament_id
    FROM tournaments t
    LEFT JOIN tournament_storage_layout l USING (tournament_id)
   WHERE (l.layout = 'sharded' AND t.data IS NOT NULL AND NOT tournament_shards_match(t.tournament_id, t.data))
      OR (t.data IS NULL AND (l.layout IS DISTINCT FROM 'sharded' OR NOT tournament_shards_consistent(t.tournament_id)));
