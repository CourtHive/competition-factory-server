import type { Pool } from 'pg';
import {
  type PlacementOverrides,
  type TournamentActivity,
  type PlacementOverride,
  type TournamentFacts,
  placementGroup,
} from './resolvePool';

/**
 * What the router reads from Postgres to place tournaments (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4, R4), and the
 * operator's writes to the override rows (migration 074). Reads only, apart from the override rows: the router never
 * writes a tournament.
 *
 * Every read is one statement. The router caches what they return (`poolRouter.ts`) and reads again on its refresh
 * timer, on an invalidation, and for a tournament it has not seen; never once per request.
 */
export interface PlacementSource {
  /** Both override tables, whole. They are sparse by design. */
  readOverrides(): Promise<PlacementOverrides>;
  /**
   * Tournaments with a recorded mutation in the last `activeHours`, with the largest record size they recorded and the
   * process that owns each now.
   */
  readActivity(activeHours: number): Promise<Map<string, TournamentActivity>>;
  /** Facts for the named tournaments that exist; an id with no `tournaments` row is absent from the result. */
  readFacts(tournamentIds: readonly string[]): Promise<Map<string, TournamentFacts>>;
}

// The legacy extension spells it this way (competition-factory's LINKED_TOURNAMENTS); the first-class attribute wins.
const LINKED_EXTENSION = 'linkedTournamentsIds';

/**
 * A tournament's provider and dates come from its `tournaments` columns; `activeDates` and the links from its record's
 * top level, through tournament_shell(), which reads the shell row of a tournament whose shards are the record (068) and
 * `data` otherwise. `->` on `data` reads the whole document, so this is the router's one costly read: it is cached
 * for CFS_ROUTER_ROUTE_TTL_SECONDS and batched.
 */
export const TOURNAMENT_FACTS_SQL = `
  SELECT t.tournament_id, t.provider_id, t.start_date::text AS start_date, t.end_date::text AS end_date,
         top.active_dates, top.linked, top.linked_extension
    FROM tournaments t
    CROSS JOIN LATERAL (
      SELECT shell->'activeDates' AS active_dates,
             shell->'linkedTournamentIds' AS linked,
             (SELECT e->'value' FROM jsonb_array_elements(
                       CASE WHEN jsonb_typeof(shell->'extensions') = 'array' THEN shell->'extensions' ELSE '[]'::jsonb END
                     ) e
               WHERE e->>'name' = '${LINKED_EXTENSION}' LIMIT 1) AS linked_extension
        FROM (SELECT tournament_shell(t.tournament_id, t.data) AS shell) s
    ) top
   WHERE t.tournament_id = ANY($1::text[])`;

/**
 * The activity read uses `updated_at`, which the load profile sets on every flush of a bucket that received a mutation. The
 * bucket bound lets the `bucket_start` index serve the scan; the profile flushes every LOAD_PROFILE_FLUSH_MS (60s), so
 * the router sees a mutation up to a minute late. Activity picks a pool only for a tournament without usable dates (dates
 * outrank it, `resolvePool.ts`); the router also reads each active tournament's record size and current owner (the
 * process whose claim wrote `owner_process`, migration 078) for in-pool placement. The owner is a primary-key lookup per
 * active tournament.
 */
export const ACTIVITY_SQL = `
  SELECT a.tournament_id, a.last_mutation_at, a.record_bytes, t.owner_process
    FROM (
      SELECT tournament_id,
             (extract(epoch FROM max(updated_at)) * 1000)::float8 AS last_mutation_at,
             max(max_record_bytes)::float8 AS record_bytes
        FROM tournament_load_profile
       WHERE bucket_start >= date_trunc('hour', now() - $1::float8 * interval '1 hour')
         AND updated_at >= now() - $1::float8 * interval '1 hour'
       GROUP BY tournament_id
    ) a
    LEFT JOIN tournaments t ON t.tournament_id = a.tournament_id`;

const stringList = (value: unknown): string[] | null =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : null;

function linkedOf(row: any): string[] {
  const native = stringList(row.linked);
  if (native) return native;
  const legacy = row.linked_extension;
  return stringList(Array.isArray(legacy) ? legacy : legacy?.tournamentIds) ?? [];
}

const overrideOf = (row: any): PlacementOverride => ({
  pool: row.pool,
  reason: row.reason,
  setBy: row.set_by,
  setAt: new Date(row.set_at).getTime(),
});

export function postgresPlacementSource(pool: Pool): PlacementSource {
  return {
    async readOverrides() {
      const [tournaments, providers] = await Promise.all([
        pool.query('SELECT tournament_id, pool, reason, set_by, set_at FROM tournament_placement'),
        pool.query('SELECT provider_id, pool, reason, set_by, set_at FROM provider_placement'),
      ]);
      return {
        tournaments: new Map(tournaments.rows.map((row) => [row.tournament_id, overrideOf(row)])),
        providers: new Map(providers.rows.map((row) => [row.provider_id, overrideOf(row)])),
      };
    },

    async readActivity(activeHours) {
      const { rows } = await pool.query(ACTIVITY_SQL, [activeHours]);
      return new Map(
        rows.map((row) => [
          row.tournament_id,
          {
            lastMutationAt: Number(row.last_mutation_at),
            recordBytes: Number(row.record_bytes) || undefined,
            ownerProcess: row.owner_process ?? undefined,
          },
        ]),
      );
    },

    async readFacts(tournamentIds) {
      if (!tournamentIds.length) return new Map();
      const { rows } = await pool.query(TOURNAMENT_FACTS_SQL, [[...new Set(tournamentIds)]]);
      return new Map(
        rows.map((row) => [
          row.tournament_id,
          {
            tournamentId: row.tournament_id,
            providerId: row.provider_id,
            startDate: row.start_date,
            endDate: row.end_date,
            activeDates: stringList(row.active_dates),
            linkedTournamentIds: linkedOf(row),
          },
        ]),
      );
    },
  };
}

export interface OverrideWrite {
  pool: string;
  reason?: string;
  setBy: string;
}

/** The members of a tournament's linked group that exist, itself first in sort order; refuses an unknown tournament. */
export async function linkedGroupOf(pool: Pool, tournamentId: string): Promise<string[]> {
  const source = postgresPlacementSource(pool);
  const own = (await source.readFacts([tournamentId])).get(tournamentId);
  if (!own) throw new Error(`no tournament ${tournamentId}`);
  const peers = await source.readFacts(own.linkedTournamentIds ?? []);
  return placementGroup(own, (id) => peers.has(id));
}

/**
 * Pins a tournament's linked group to a pool: one row, under the group key, and no other member's row. Returns the
 * group, which is what the invalidation names.
 */
export async function setTournamentPlacement(pool: Pool, tournamentId: string, write: OverrideWrite) {
  const members = await linkedGroupOf(pool, tournamentId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM tournament_placement WHERE tournament_id = ANY($1::text[])', [members]);
    await client.query(
      'INSERT INTO tournament_placement (tournament_id, pool, reason, set_by, set_at) VALUES ($1, $2, $3, $4, NOW())',
      [members[0], write.pool, write.reason ?? null, write.setBy],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return { groupKey: members[0], members };
}

/** Removes every override row of a tournament's linked group (a tournament no longer stored: its own row). */
export async function clearTournamentPlacement(pool: Pool, tournamentId: string) {
  const members = await linkedGroupOf(pool, tournamentId).catch(() => [tournamentId]);
  const { rowCount } = await pool.query('DELETE FROM tournament_placement WHERE tournament_id = ANY($1::text[])', [
    members,
  ]);
  return { members, removed: rowCount ?? 0 };
}

export async function setProviderPlacement(pool: Pool, providerId: string, write: OverrideWrite) {
  await pool.query(
    `INSERT INTO provider_placement (provider_id, pool, reason, set_by, set_at) VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (provider_id) DO UPDATE
       SET pool = EXCLUDED.pool, reason = EXCLUDED.reason, set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at`,
    [providerId, write.pool, write.reason ?? null, write.setBy],
  );
}

export async function clearProviderPlacement(pool: Pool, providerId: string) {
  const { rowCount } = await pool.query('DELETE FROM provider_placement WHERE provider_id = $1', [providerId]);
  return { removed: rowCount ?? 0 };
}
