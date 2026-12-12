import type { Pool, PoolClient } from 'pg';

/**
 * Test support: put a tournament in the 062 dual-write state, where `tournaments.data` is still the record and the
 * shard rows are a trigger-maintained copy of it. Since 068, set_tournament_storage_layout(…, 'sharded') hands the
 * record to the shards and sets `data` NULL; a tournament sharded before 068 stays in dual-write until an operator
 * converts it, so the readers' handling of that state still needs coverage. This shards the tournament (verifying the
 * reassembly), then writes the reassembled record back into `data` past the authority trigger.
 *
 * One plpgsql call, so it behaves the same inside or outside a caller's open transaction.
 */
export const DUAL_WRITE_LAYOUT_SQL = `CREATE OR REPLACE FUNCTION test_set_dual_write_layout(p_tournament_id TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_tournament_storage_layout(p_tournament_id, 'sharded');
  PERFORM set_config('courthive.shard_restore', 'on', true);
  UPDATE tournaments SET data = tournament_reassemble(p_tournament_id)
   WHERE tournament_id = p_tournament_id AND data IS NULL;
  PERFORM set_config('courthive.shard_restore', 'off', true);
  RETURN 'sharded';
END $$`;

export const installDualWriteLayout = (db: Pool | PoolClient) => db.query(DUAL_WRITE_LAYOUT_SQL);

export const setDualWriteLayout = (db: Pool | PoolClient, tournamentId: string) =>
  db.query('SELECT test_set_dual_write_layout($1)', [tournamentId]);
