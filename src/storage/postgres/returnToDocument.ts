import type { Pool, PoolClient } from 'pg';

import { placeShardRows, SHARD_ROWS_SQL } from './tournamentRows';

/**
 * Return a tournament whose shards are its record to the `document` layout, in one transaction: lock its row, read its
 * shell, participants row and draw rows as separate rows, place them into one record here, and hand that record to
 * set_tournament_storage_layout(id, 'document', record) (migration 071), which checks every row against its part of it
 * before writing `data` and dropping the shards. Postgres never builds the record.
 *
 * A document tournament, or one sharded in the dual-write state (`data` still written), needs no record and is
 * returned as before. Returns the layout, or throws (nothing changed) when the record does not equal the shards.
 */
export async function returnTournamentToDocument(pool: Pool, tournamentId: string): Promise<'document'> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    await returnTournamentToDocumentWithin(client, tournamentId);
    await client.query('COMMIT');
    return 'document';
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The same, inside a transaction the caller owns (the operator script's revert, which verifies the result before it
 * commits, and its dry run, which rolls back).
 */
export async function returnTournamentToDocumentWithin(client: PoolClient, tournamentId: string): Promise<'document'> {
  const {
    rows: [row],
  } = await client.query<{ authoritative: boolean }>(
    'SELECT data IS NULL AS authoritative FROM tournaments WHERE tournament_id = $1 FOR UPDATE',
    [tournamentId],
  );
  if (!row) throw new Error(`tournament not found: ${tournamentId}`);
  if (row.authoritative) {
    const { rows: parts } = await client.query(SHARD_ROWS_SQL, [[tournamentId]]);
    const record = placeShardRows(tournamentId, parts);
    if (!record) throw new Error(`tournament ${tournamentId} has no record: its data is NULL and it has no shell`);
    await client.query("SELECT set_tournament_storage_layout($1, 'document', $2::jsonb)", [
      tournamentId,
      JSON.stringify(record),
    ]);
  } else {
    await client.query("SELECT set_tournament_storage_layout($1, 'document')", [tournamentId]);
  }
  return 'document';
}

/** Every tournament in the `sharded` layout, one at a time. Returns how many were returned. */
export async function returnEveryShardedTournament(pool: Pool, log: (line: string) => void = () => {}) {
  const { rows } = await pool.query<{ tournament_id: string }>(
    "SELECT tournament_id FROM tournament_storage_layout WHERE layout = 'sharded' ORDER BY tournament_id",
  );
  for (const { tournament_id } of rows) {
    await returnTournamentToDocument(pool, tournament_id);
    log(`returned ${tournament_id} to the document layout`);
  }
  return rows.length;
}
