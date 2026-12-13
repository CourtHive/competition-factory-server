-- 069-write-tournament-footprint.sql
-- AFFECTS: end-users
--
-- The save for a mutation that loaded only part of a sharded tournament: it rewrites the shell, the draws it loaded
-- and the roster, and leaves every other draw row alone. Used only when a server runs with partial shard mutations
-- enabled (CFS_PARTIAL_SHARD_MUTATIONS) for a tournament whose shards are its record (068: `tournaments.data` is
-- NULL). Every other save still writes the whole record.
--
-- Functions only: no table is locked and no row is changed here.
--
-- One call is one statement, so it is atomic on its own and joins the command transaction when there is one. It
-- writes nothing and reports why when:
--   fenced   the row's owner_epoch is newer than the writer's (the same fence as the whole-record save);
--   stale    the row is not at the revision the read saw (xmin/updated_at, as the reader computes it);
--   missing  there is no row whose shards are its record.
-- A payload that does not fit the stored shards (events changed, a draw not where the read found it) raises: the
-- caller checked the same things before calling, so reaching it means a bug, and nothing of it may be written.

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
  IF (jsonb_typeof(p_shell->'participants') = 'array' AND jsonb_array_length(p_shell->'participants') > 0)
     OR EXISTS (SELECT 1
                  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_shell->'events') = 'array'
                                                 THEN p_shell->'events' ELSE '[]' END) AS e(ev)
                 WHERE jsonb_typeof(e.ev->'drawDefinitions') = 'array' AND jsonb_array_length(e.ev->'drawDefinitions') > 0) THEN
    RAISE EXCEPTION 'write_tournament_footprint(%): the shell holds participants or draws', p_tournament_id;
  END IF;
  -- A draw row is keyed by its event's position, so the events must be the stored ones, in the stored order.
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

  -- The matchUps of the written draws, as shard_tournament indexes them; other draws' entries are untouched.
  SELECT coalesce(array_agg(x.draw_id), '{}') INTO v_draw_ids
    FROM jsonb_to_recordset(p_draws) AS x(draw_id TEXT);
  WITH src AS (
    SELECT DISTINCT ON (m->>'matchUpId') m->>'matchUpId' AS match_up_id, x.event_id, x.draw_id
      FROM jsonb_to_recordset(p_draws) AS x(event_ord INT, ord INT, event_id TEXT, draw_id TEXT, draw JSONB),
           LATERAL (
             SELECT jsonb_path_query(x.draw, 'lax $.structures[*].matchUps[*]') AS m
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].matchUps[*].tieMatchUps[*]')
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].structures[*].matchUps[*]')
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].structures[*].matchUps[*].tieMatchUps[*]')
           ) mu
     WHERE m->>'matchUpId' IS NOT NULL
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
   WHERE t.tournament_id = p_tournament_id AND t.draw_id = ANY(v_draw_ids)
     AND NOT EXISTS (SELECT 1 FROM src WHERE src.match_up_id = t.match_up_id);

  -- The whole roster, as shard_tournament writes it (unchanged rows are compared, not rewritten); no roster, no rows.
  IF jsonb_typeof(p_participants) = 'array' THEN
    INSERT INTO tournament_participants AS t (tournament_id, ord, participant_id, participant)
      SELECT p_tournament_id, (x.o - 1)::int, x.p->>'participantId', x.p
        FROM jsonb_array_elements(p_participants) WITH ORDINALITY AS x(p, o)
    ON CONFLICT (tournament_id, ord) DO UPDATE
       SET participant_id = EXCLUDED.participant_id, participant = EXCLUDED.participant, updated_at = NOW()
     WHERE (t.participant_id, t.participant) IS DISTINCT FROM (EXCLUDED.participant_id, EXCLUDED.participant);
    DELETE FROM tournament_participants
     WHERE tournament_id = p_tournament_id AND ord >= jsonb_array_length(p_participants);
  ELSE
    DELETE FROM tournament_participants WHERE tournament_id = p_tournament_id;
  END IF;

  UPDATE tournament_shells AS t SET shell = p_shell, updated_at = NOW()
   WHERE t.tournament_id = p_tournament_id AND t.shell IS DISTINCT FROM p_shell;

  -- The row's own columns, as the whole-record save sets them; `data` stays NULL, so no shard trigger fires.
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
