import type { Pool, PoolClient } from 'pg';

/**
 * Whole tournament records from storage, for the callers that need a whole record.
 *
 * A `document` tournament is its `tournaments.data`. A tournament whose shards are its record (migration 068, `data`
 * NULL) is three kinds of row (071): its shell, one participants row and one row per draw. They are read as separate
 * rows, in the same statement as the `tournaments` row (one snapshot), and placed into the shell here: the
 * participants row into `participants`, each draw into its event's `drawDefinitions` by position. Postgres never
 * builds a combined record.
 */

export interface TournamentRow {
  tournament_id: string;
  /** The record, or null for a row with neither `data` nor shards. */
  data: any;
  updated_at: Date | string;
  record_revision?: string;
}

interface PartRow {
  tournament_id: string;
  kind: 't' | 's' | 'r' | 'd';
  event_ord: number | null;
  ord: number | null;
  body: any;
  updated_at: Date | string | null;
  record_revision: string | null;
}

const partsOf = (tournaments: string) => `
  UNION ALL SELECT s.tournament_id, 's', NULL, NULL, s.shell, NULL, NULL
    FROM tournament_shells s JOIN ${tournaments} t ON t.tournament_id = s.tournament_id AND t.data IS NULL
  UNION ALL SELECT r.tournament_id, 'r', NULL, NULL, r.participants, NULL, NULL
    FROM tournament_rosters r JOIN ${tournaments} t ON t.tournament_id = r.tournament_id AND t.data IS NULL
  UNION ALL SELECT d.tournament_id, 'd', d.event_ord, d.ord, d.draw, NULL, NULL
    FROM draw_definitions d JOIN ${tournaments} t ON t.tournament_id = d.tournament_id AND t.data IS NULL`;

/** The `tournaments` rows and, for those whose shards are the record, their shard rows: one statement. */
export const TOURNAMENT_ROWS_SQL = `WITH selected AS (
    SELECT tournament_id, data, updated_at, xmin::text || '/' || extract(epoch FROM updated_at)::text AS record_revision
      FROM tournaments WHERE tournament_id = ANY($1::text[])
  )
  SELECT tournament_id, 't' AS kind, NULL::int AS event_ord, NULL::int AS ord, data AS body,
         updated_at, record_revision
    FROM selected${partsOf('selected')}`;

/** The shard rows of the given tournaments whose shards are the record. */
export const SHARD_ROWS_SQL = `WITH selected AS (
    SELECT tournament_id, data FROM tournaments WHERE tournament_id = ANY($1::text[]) AND data IS NULL
  )
  SELECT NULL::text AS tournament_id, 't' AS kind, NULL::int AS event_ord, NULL::int AS ord, NULL::jsonb AS body,
         NULL::timestamptz AS updated_at, NULL::text AS record_revision
   WHERE false${partsOf('selected')}`;

/**
 * Place one tournament's shard rows: the participants row into the shell's `participants`, each draw into its
 * event's `drawDefinitions`, in (event, position) order. Throws when the rows do not fit the shell, which the drift
 * view reports too: an inconsistent tournament is never returned as a record.
 */
export function placeShardRows(tournamentId: string, parts: PartRow[]): any {
  const shell = parts.find((part) => part.kind === 's')?.body;
  if (!shell) return null;
  const roster = parts.find((part) => part.kind === 'r');
  if (Boolean(roster) !== Array.isArray(shell.participants))
    throw new Error(`tournament ${tournamentId}: participants row and shell disagree`);
  if (roster) shell.participants = roster.body;
  const draws = parts
    .filter((part) => part.kind === 'd')
    .sort((a, b) => (a.event_ord ?? 0) - (b.event_ord ?? 0) || (a.ord ?? 0) - (b.ord ?? 0));
  for (const { event_ord, body } of draws) {
    const event = shell.events?.[event_ord ?? -1];
    if (!Array.isArray(event?.drawDefinitions))
      throw new Error(`tournament ${tournamentId}: draw ${body?.drawId} has no event at position ${event_ord}`);
    event.drawDefinitions.push(body);
  }
  return shell;
}

function grouped(rows: PartRow[]): Map<string, PartRow[]> {
  const byTournament = new Map<string, PartRow[]>();
  for (const row of rows) {
    const list = byTournament.get(row.tournament_id);
    if (list) list.push(row);
    else byTournament.set(row.tournament_id, [row]);
  }
  return byTournament;
}

/** Whole records for the given tournaments, with `updated_at` and the row revision, in one statement. */
export async function readTournamentRows(db: Pool | PoolClient, tournamentIds: string[]): Promise<TournamentRow[]> {
  const { rows } = await db.query<PartRow>(TOURNAMENT_ROWS_SQL, [tournamentIds]);
  const result: TournamentRow[] = [];
  for (const [tournamentId, parts] of grouped(rows)) {
    const row = parts.find((part) => part.kind === 't');
    if (!row) continue;
    result.push({
      tournament_id: tournamentId,
      data: row.body ?? placeShardRows(tournamentId, parts),
      updated_at: row.updated_at as Date | string,
      record_revision: row.record_revision ?? undefined,
    });
  }
  return result;
}

/** Fill in `data` for rows read without it (their shards are the record). Rows are changed in place. */
export async function placeShardedRecords<T extends { tournament_id: string; data: any }>(
  db: Pool | PoolClient,
  rows: T[],
): Promise<T[]> {
  const sharded = rows.filter((row) => row.data === null || row.data === undefined).map((row) => row.tournament_id);
  if (!sharded.length) return rows;
  const { rows: parts } = await db.query<PartRow>(SHARD_ROWS_SQL, [sharded]);
  const byTournament = grouped(parts);
  for (const row of rows) {
    if (row.data === null || row.data === undefined)
      row.data = placeShardRows(row.tournament_id, byTournament.get(row.tournament_id) ?? []);
  }
  return rows;
}
