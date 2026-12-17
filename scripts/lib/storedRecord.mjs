// Reading a stored tournament record from an operator script, whatever its storage layout.
//
// A tournament is stored as `tournaments.data` (document) or, sharded (migrations 061-071), as a shell, one
// participants row and one row per draw with `data` NULL. Scripts never read `data` directly: they use CFS's own
// reader, `readTournamentRows`, from the build, which reassembles a sharded record in Node (never in Postgres).
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const BUILT = join(fileURLToPath(new URL('../../', import.meta.url)), 'build/src/storage/postgres/tournamentRows.js');

/** CFS's record reader from this checkout's build. Run `pnpm build` first. */
export function loadRecordReader(builtModule = BUILT) {
  if (!existsSync(builtModule)) throw new Error(`${builtModule} not found: run \`pnpm build\` before this script`);
  const { readTournamentRows } = createRequire(import.meta.url)(builtModule);
  if (typeof readTournamentRows !== 'function') throw new Error(`${builtModule} does not export readTournamentRows`);
  return readTournamentRows;
}

/**
 * One stored record: `{ exists: false }` when there is no tournaments row, `{ exists: true, record }` otherwise, with
 * `record` null when the row's record cannot be read (data NULL and no shell; the drift view reports these).
 */
export async function readStoredRecord(pool, readTournamentRows, tournamentId) {
  const [row] = await readTournamentRows(pool, [tournamentId]);
  if (!row) return { exists: false };
  const record = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  return { exists: true, record: record ?? null };
}

/**
 * Many stored records, read in batches: yields `{ tournamentId, record }` for each id that has a tournaments row, in
 * the order given, with `record` null when the row's record cannot be read. Ids with no row are skipped.
 */
export async function* readStoredRecords(pool, readTournamentRows, tournamentIds, { batchSize = 50 } = {}) {
  for (let start = 0; start < tournamentIds.length; start += batchSize) {
    const batch = tournamentIds.slice(start, start + batchSize);
    const rows = await readTournamentRows(pool, batch);
    const byId = new Map(rows.map((row) => [row.tournament_id, row]));
    for (const tournamentId of batch) {
      const row = byId.get(tournamentId);
      if (!row) continue;
      const record = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
      yield { tournamentId, record: record ?? null };
    }
  }
}
