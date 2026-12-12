import type { Pool, PoolClient } from 'pg';

/**
 * Test support: put a tournament in the 062 dual-write state, where `tournaments.data` is still the record and the
 * shard rows are a trigger-maintained copy of it. Since 068, set_tournament_storage_layout(…, 'sharded') hands the
 * record to the shards and sets `data` NULL; a tournament sharded before 068 stays in dual-write until an operator
 * converts it, so the readers' handling of that state still needs coverage. This keeps the document tournament's
 * record, shards it (verifying every row against its part), then writes that same record back into `data` past the
 * authority trigger. Nothing is rebuilt from the shards.
 *
 * One plpgsql call, so it behaves the same inside or outside a caller's open transaction.
 */
export const DUAL_WRITE_LAYOUT_SQL = `CREATE OR REPLACE FUNCTION test_set_dual_write_layout(p_tournament_id TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_data JSONB;
BEGIN
  SELECT data INTO v_data FROM tournaments WHERE tournament_id = p_tournament_id;
  IF v_data IS NULL THEN
    RAISE EXCEPTION 'test_set_dual_write_layout(%): needs a document tournament', p_tournament_id;
  END IF;
  PERFORM set_tournament_storage_layout(p_tournament_id, 'sharded');
  PERFORM set_config('courthive.shard_restore', 'on', true);
  UPDATE tournaments SET data = v_data WHERE tournament_id = p_tournament_id AND data IS NULL;
  PERFORM set_config('courthive.shard_restore', 'off', true);
  RETURN 'sharded';
END $$`;

export const installDualWriteLayout = (db: Pool | PoolClient) => db.query(DUAL_WRITE_LAYOUT_SQL);

export const setDualWriteLayout = (db: Pool | PoolClient, tournamentId: string) =>
  db.query('SELECT test_set_dual_write_layout($1)', [tournamentId]);
