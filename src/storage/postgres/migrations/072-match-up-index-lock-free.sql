-- 072-match-up-index-lock-free.sql
-- AFFECTS: end-users
--
-- Keeping match_up_index in step with a written draw no longer locks the rows that did not change. 070 and 071 upserted
-- every matchUp of the draw with INSERT … ON CONFLICT DO UPDATE … WHERE <moved>; Postgres locks the existing row
-- before it evaluates that WHERE, so a score locked every matchUp of its draw (one WAL record each, and a full page
-- image of every index page it touched after a checkpoint), and a whole-record save through shard_tournament locked
-- every matchUp of the tournament. Now a row is updated only when its event or draw moved, inserted only when absent
-- (ON CONFLICT DO NOTHING covers a concurrent insert), and deleted when its matchUp is gone, as before.
--
-- Functions only: no table is altered and no row is changed here. The index holds exactly the same rows as before.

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
  ), moved AS (
    UPDATE match_up_index t SET event_id = src.event_id, draw_id = src.draw_id
      FROM src
     WHERE t.tournament_id = p_tournament_id AND t.match_up_id = src.match_up_id
       AND (t.event_id, t.draw_id) IS DISTINCT FROM (src.event_id, src.draw_id)
    RETURNING 1
  ), added AS (
    INSERT INTO match_up_index (tournament_id, match_up_id, event_id, draw_id)
      SELECT p_tournament_id, src.match_up_id, src.event_id, src.draw_id FROM src
       WHERE NOT EXISTS (SELECT 1 FROM match_up_index t
                          WHERE t.tournament_id = p_tournament_id AND t.match_up_id = src.match_up_id)
    ON CONFLICT (tournament_id, match_up_id) DO NOTHING
    RETURNING 1
  )
  DELETE FROM match_up_index t
   WHERE t.tournament_id = p_tournament_id AND t.draw_id = ANY(p_draw_ids)
     AND NOT EXISTS (SELECT 1 FROM src WHERE src.match_up_id = t.match_up_id);
$$;

-- Split a whole record into its rows (071), with the same lock-free index maintenance.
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
  ), moved AS (
    UPDATE match_up_index t SET event_id = src.event_id, draw_id = src.draw_id
      FROM src
     WHERE t.tournament_id = p_tournament_id AND t.match_up_id = src.match_up_id
       AND (t.event_id, t.draw_id) IS DISTINCT FROM (src.event_id, src.draw_id)
    RETURNING 1
  ), added AS (
    INSERT INTO match_up_index (tournament_id, match_up_id, event_id, draw_id)
      SELECT p_tournament_id, src.match_up_id, src.event_id, src.draw_id FROM src
       WHERE NOT EXISTS (SELECT 1 FROM match_up_index t
                          WHERE t.tournament_id = p_tournament_id AND t.match_up_id = src.match_up_id)
    ON CONFLICT (tournament_id, match_up_id) DO NOTHING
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

