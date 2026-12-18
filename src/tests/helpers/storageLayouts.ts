import { readTournamentRows } from 'src/storage/postgres/tournamentRows';
import type { Pool, PoolClient } from 'pg';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The two ways a tournament can be stored (migrations 061-071), for specs that build their own scratch schema.
 *
 * A spec that cherry-picks migrations into a scratch schema is not reached by CFS_TEST_SHARD_EVERY_TOURNAMENT, which
 * shards only the suite's own database: its tournaments are documents however the suite runs. Run such a spec once per
 * layout with `describe.each(STORAGE_LAYOUTS)`, switch the scratch schema with `useStorageLayout`, read what was stored
 * with `storedRecord` (never `data->...`, which is NULL for a sharded tournament), and assert `storedLayout` so a
 * sharded run that quietly stored documents fails.
 */
export const STORAGE_LAYOUTS = ['document', 'sharded'] as const;
export type StorageLayout = (typeof STORAGE_LAYOUTS)[number];

const SCRIPTS = join(__dirname, '..', '..', 'scripts', 'sharding');

/**
 * Put a scratch schema (the pool's search_path) in `layout`: for `sharded`, record sharding enabled and every new
 * tournament created sharded, with the operator scripts production uses (enable-record-sharding.sql, then
 * shard-new-tournaments.sql). Run after the migrations, before any
 * tournament is written.
 */
export async function useStorageLayout(pool: Pool | PoolClient, layout: StorageLayout): Promise<void> {
  if (layout === 'document') return;
  await pool.query(await readFile(join(SCRIPTS, 'enable-record-sharding.sql'), 'utf8'));
  await pool.query(await readFile(join(SCRIPTS, 'shard-new-tournaments.sql'), 'utf8'));
}

/** The stored tournament record, assembled by CFS's own reader whatever its layout. */
export async function storedRecord(db: Pool | PoolClient, tournamentId: string): Promise<any> {
  const [row] = await readTournamentRows(db as Pool, [tournamentId]);
  return row?.data;
}

/** How a tournament is stored: `sharded` when its shards are its record (`data` NULL), else `document`. */
export async function storedLayout(db: Pool | PoolClient, tournamentId: string): Promise<StorageLayout | undefined> {
  const { rows } = await db.query('SELECT data IS NULL AS sharded FROM tournaments WHERE tournament_id = $1', [
    tournamentId,
  ]);
  if (!rows.length) return undefined;
  return rows[0].sharded ? 'sharded' : 'document';
}
