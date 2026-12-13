-- 070-write-tournament-rows.sql
-- AFFECTS: end-users
--
-- The save for a mutation that loaded only part of a sharded tournament, narrowed to the rows it changed. 069 writes
-- back everything the read loaded: the shell, every loaded draw and the whole roster. This takes only the rows the
-- caller names (the shell or not, some draws, some participants or the whole roster) and reports which of them
-- actually differed from what was stored, so a caller can check what its notices said against what changed.
-- Used only when a server runs with partial shard mutations enabled (CFS_PARTIAL_SHARD_MUTATIONS); 069 stays for a
-- server that predates this function.
--
-- Functions only: no table is locked and no row is changed here.
--
-- One call is one statement, so it is atomic on its own and joins the command transaction when there is one. It
-- writes nothing and reports why when:
--   fenced   the row's owner_epoch is newer than the writer's (the same fence as the whole-record save);
--   stale    the row is not at the revision the read saw (xmin/updated_at, as the reader computes it);
--   missing  there is no row whose shards are its record.
-- A payload that does not fit the stored shards (events changed, a draw not where the read found it, a participant
-- not at the position named) raises: the caller checked the same things before calling, so reaching it means a bug,
-- and nothing of it may be written.
--
-- The `tournaments` row is always updated (owner_epoch, updated_at), even when no shard row changed: its revision is
-- what the next read's compare-and-swap is taken against, and a write that leaves it alone could be overwritten by a
-- writer that read before it.

CREATE OR REPLACE FUNCTION write_tournament_rows(
  p_tournament_id   TEXT,
  p_parent_revision TEXT,
  p_owner_epoch     BIGINT,
  p_shell           JSONB,  -- NULL: the shell is not written
  p_draws           JSONB,  -- [{event_ord, ord, event_id, draw_id, draw}]: only the draws to write
  p_participants    JSONB,  -- [{ord, participant}]: only the participants to write
  p_roster_length   INT     -- NOT NULL: p_participants is the whole roster, and every row at or past it is deleted
)
RETURNS TABLE (outcome TEXT, written_at TIMESTAMPTZ, changed JSONB) LANGUAGE plpgsql AS $$
DECLARE
  v_row           RECORD;
  v_stored        JSONB;
  v_shell         JSONB;
  v_found         INT;
  v_draws         TEXT[] := '{}';
  v_participants  INT[] := '{}';
  v_deleted       INT[] := '{}';
  v_shell_changed BOOLEAN := FALSE;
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

  IF jsonb_typeof(p_draws) IS DISTINCT FROM 'array' OR jsonb_typeof(p_participants) IS DISTINCT FROM 'array'
     OR (p_shell IS NOT NULL AND (jsonb_typeof(p_shell) IS DISTINCT FROM 'object'
                                  OR p_shell->>'tournamentId' IS DISTINCT FROM p_tournament_id))
     OR (p_roster_length IS NOT NULL AND p_roster_length <> jsonb_array_length(p_participants)) THEN
    RAISE EXCEPTION 'write_tournament_rows(%): malformed payload', p_tournament_id;
  END IF;
  IF p_shell IS NOT NULL AND (
       (jsonb_typeof(p_shell->'participants') = 'array' AND jsonb_array_length(p_shell->'participants') > 0)
       OR EXISTS (SELECT 1
                    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_shell->'events') = 'array'
                                                   THEN p_shell->'events' ELSE '[]' END) AS e(ev)
                   WHERE jsonb_typeof(e.ev->'drawDefinitions') = 'array'
                     AND jsonb_array_length(e.ev->'drawDefinitions') > 0)) THEN
    RAISE EXCEPTION 'write_tournament_rows(%): the shell holds participants or draws', p_tournament_id;
  END IF;

  -- A draw row is keyed by its event's position, so the events must be the stored ones, in the stored order.
  SELECT s.shell INTO v_stored FROM tournament_shells s WHERE s.tournament_id = p_tournament_id;
  v_shell := coalesce(p_shell, v_stored);
  IF jsonb_path_query_array(v_stored, 'lax $.events[*].eventId')
     IS DISTINCT FROM jsonb_path_query_array(v_shell, 'lax $.events[*].eventId') THEN
    RAISE EXCEPTION 'write_tournament_rows(%): the events differ from the stored shell', p_tournament_id;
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

  -- The matchUps of the draws that changed, as shard_tournament indexes them; other draws' entries are untouched.
  WITH src AS (
    SELECT DISTINCT ON (m->>'matchUpId') m->>'matchUpId' AS match_up_id, x.event_id, x.draw_id
      FROM jsonb_to_recordset(p_draws) AS x(event_ord INT, ord INT, event_id TEXT, draw_id TEXT, draw JSONB),
           LATERAL (
             SELECT jsonb_path_query(x.draw, 'lax $.structures[*].matchUps[*]') AS m
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].matchUps[*].tieMatchUps[*]')
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].structures[*].matchUps[*]')
             UNION ALL SELECT jsonb_path_query(x.draw, 'lax $.structures[*].structures[*].matchUps[*].tieMatchUps[*]')
           ) mu
     WHERE m->>'matchUpId' IS NOT NULL AND x.draw_id = ANY(v_draws)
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
   WHERE t.tournament_id = p_tournament_id AND t.draw_id = ANY(v_draws)
     AND NOT EXISTS (SELECT 1 FROM src WHERE src.match_up_id = t.match_up_id);

  IF p_roster_length IS NOT NULL THEN
    -- The whole roster, as shard_tournament writes it: unchanged rows are compared, not rewritten.
    WITH written AS (
      INSERT INTO tournament_participants AS t (tournament_id, ord, participant_id, participant)
        SELECT p_tournament_id, x.ord, x.participant->>'participantId', x.participant
          FROM jsonb_to_recordset(p_participants) AS x(ord INT, participant JSONB)
      ON CONFLICT (tournament_id, ord) DO UPDATE
         SET participant_id = EXCLUDED.participant_id, participant = EXCLUDED.participant, updated_at = NOW()
       WHERE (t.participant_id, t.participant) IS DISTINCT FROM (EXCLUDED.participant_id, EXCLUDED.participant)
      RETURNING t.ord
    )
    SELECT coalesce(array_agg(ord ORDER BY ord), '{}') INTO v_participants FROM written;
    WITH gone AS (
      DELETE FROM tournament_participants
       WHERE tournament_id = p_tournament_id AND ord >= p_roster_length
      RETURNING ord
    )
    SELECT coalesce(array_agg(ord ORDER BY ord), '{}') INTO v_deleted FROM gone;
    v_participants := v_participants || v_deleted;
  ELSE
    -- Named participants only, each at the position it already holds: a roster that moved is not written this way.
    SELECT count(*) INTO v_found
      FROM tournament_participants t
      JOIN jsonb_to_recordset(p_participants) AS x(ord INT, participant JSONB)
        ON t.ord = x.ord AND t.participant_id = x.participant->>'participantId'
     WHERE t.tournament_id = p_tournament_id;
    IF v_found <> jsonb_array_length(p_participants) THEN
      RAISE EXCEPTION 'write_tournament_rows(%): % of % participants found at the positions named',
        p_tournament_id, v_found, jsonb_array_length(p_participants);
    END IF;
    WITH written AS (
      UPDATE tournament_participants t
         SET participant = x.participant, updated_at = NOW()
        FROM jsonb_to_recordset(p_participants) AS x(ord INT, participant JSONB)
       WHERE t.tournament_id = p_tournament_id AND t.ord = x.ord AND t.participant IS DISTINCT FROM x.participant
      RETURNING t.ord
    )
    SELECT coalesce(array_agg(ord ORDER BY ord), '{}') INTO v_participants FROM written;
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
            jsonb_build_object('shell', v_shell_changed, 'draws', to_jsonb(v_draws),
                               'participants', to_jsonb(v_participants));
END $$;
