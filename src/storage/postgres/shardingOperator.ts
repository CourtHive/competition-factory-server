import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';

import { returnTournamentToDocumentWithin } from './returnToDocument';
import { readTournamentRows } from './tournamentRows';

/**
 * The operator path for ONE tournament (Mentat planning/CFS_HIVE_SCALE_PROGRAM.md 1.7): opt it in to the `sharded`
 * layout, check it, and revert it to `document`. Driven by src/scripts/sharding/shard-tournament.mjs; the runbook is
 * docs/sharding-operations.md.
 *
 * Every change runs in one transaction that the operator path owns, and is verified against the WHOLE record before it
 * commits: the record as it was read before the switch must equal, deep and exact, the record the server reads after
 * it. A dry run does the same work and rolls back. Postgres never builds a combined record: opting in is
 * set_tournament_storage_layout(id, 'sharded') (071), which splits the document into rows and checks each row against
 * its part; reverting is the server's own returnTournamentToDocument, which places the rows into one record here and
 * hands it to set_tournament_storage_layout(id, 'document', record).
 */

export type StorageLayoutState = 'document' | 'sharded' | 'dual-write' | 'missing';

export interface ShardRowCounts {
  shell: number;
  participantsRow: number;
  draws: number;
  matchUpIndex: number;
  layoutRow: number;
}

export interface TournamentShardCheck {
  tournamentId: string;
  layout: StorageLayoutState;
  /** True when `tournaments.data` is NULL: the shards are the record (068). */
  shardsAreTheRecord: boolean;
  /** The tournament is listed by the `tournament_shard_drift` view. */
  drift: boolean;
  rows: ShardRowCounts;
  /** What the server reads as the whole record: its size, events, draws and matchUps. */
  record?: { bytes: number; events: number; draws: number; matchUps: number };
  /** The `tournaments` row: the revision a partial save compares against, its time, and ownership. */
  revision?: string;
  updatedAt?: string;
  ownerEpoch?: string;
  ownerProcess?: string | null;
  database: { shardingEnabled: boolean; newTournamentsSharded: boolean };
  problems: string[];
}

export interface OperatorResult {
  tournamentId: string;
  action: 'opt-in' | 'revert';
  /** What happened: `changed`, `unchanged` (already in the layout asked for) or `rolled-back` (a dry run). */
  outcome: 'changed' | 'unchanged' | 'rolled-back';
  before: StorageLayoutState;
  check: TournamentShardCheck;
}

type Db = Pool | PoolClient;

const TRIGGERS_SQL = `SELECT tgname FROM pg_trigger
   WHERE tgrelid = 'tournaments'::regclass AND NOT tgisinternal
     AND tgname IN ('tournaments_shard_sync', 'tournaments_shard_authority', 'tournaments_shard_by_default')`;

const COUNTS_SQL = `SELECT
    (SELECT count(*) FROM tournament_shells WHERE tournament_id = $1)::int AS shell,
    (SELECT count(*) FROM tournament_rosters WHERE tournament_id = $1)::int AS participants_row,
    (SELECT count(*) FROM draw_definitions WHERE tournament_id = $1)::int AS draws,
    (SELECT count(*) FROM match_up_index WHERE tournament_id = $1)::int AS match_up_index,
    (SELECT count(*) FROM tournament_storage_layout WHERE tournament_id = $1)::int AS layout_row`;

// The `tournaments` row without its record. to_jsonb keeps the query valid on a database without owner_process (078).
const ROW_SQL = `SELECT to_jsonb(t) - 'data' AS meta, t.data IS NULL AS shards_are_the_record,
         t.xmin::text || '/' || extract(epoch FROM t.updated_at)::text AS revision,
         l.layout
    FROM tournaments t LEFT JOIN tournament_storage_layout l USING (tournament_id)
   WHERE t.tournament_id = $1`;

/** The matchUps of a draw, along the same paths match_up_index is built from (072's index_tournament_draw_match_ups). */
function drawMatchUpIds(draw: any): string[] {
  const ids: string[] = [];
  const add = (matchUps: any) => {
    if (!Array.isArray(matchUps)) return;
    for (const matchUp of matchUps) {
      if (matchUp?.matchUpId) ids.push(matchUp.matchUpId);
      for (const tieMatchUp of Array.isArray(matchUp?.tieMatchUps) ? matchUp.tieMatchUps : [])
        if (tieMatchUp?.matchUpId) ids.push(tieMatchUp.matchUpId);
    }
  };
  for (const structure of Array.isArray(draw?.structures) ? draw.structures : []) {
    add(structure?.matchUps);
    for (const child of Array.isArray(structure?.structures) ? structure.structures : []) add(child?.matchUps);
  }
  return ids;
}

function recordDraws(record: any): any[] {
  return (Array.isArray(record?.events) ? record.events : []).flatMap((event: any) =>
    Array.isArray(event?.drawDefinitions) ? event.drawDefinitions : [],
  );
}

function layoutOf(found: boolean, shardsAreTheRecord: boolean, layoutRow: string | null): StorageLayoutState {
  if (!found) return 'missing';
  if (layoutRow === 'sharded') return shardsAreTheRecord ? 'sharded' : 'dual-write';
  return 'document';
}

/**
 * Check one tournament. Read only. `problems` is empty exactly when the tournament is consistent in its layout: not in
 * the drift view, the record the server reads is whole and is this tournament, a sharded tournament has a shell and a
 * match_up_index that names exactly its draws' matchUps, a document tournament has no shard rows left behind, and a
 * sharded tournament sits in a database where record sharding is enabled.
 */
export async function checkTournament(db: Db, tournamentId: string): Promise<TournamentShardCheck> {
  const problems: string[] = [];
  const triggers = new Set((await db.query<{ tgname: string }>(TRIGGERS_SQL)).rows.map((row) => row.tgname));
  const database = {
    shardingEnabled: triggers.has('tournaments_shard_sync') && triggers.has('tournaments_shard_authority'),
    newTournamentsSharded: triggers.has('tournaments_shard_by_default'),
  };
  const {
    rows: [row],
  } = await db.query(ROW_SQL, [tournamentId]);
  const {
    rows: [counts],
  } = await db.query(COUNTS_SQL, [tournamentId]);
  const rows: ShardRowCounts = {
    shell: counts.shell,
    participantsRow: counts.participants_row,
    draws: counts.draws,
    matchUpIndex: counts.match_up_index,
    layoutRow: counts.layout_row,
  };
  const layout = layoutOf(!!row, !!row?.shards_are_the_record, row?.layout ?? null);
  const check: TournamentShardCheck = {
    tournamentId,
    layout,
    shardsAreTheRecord: !!row?.shards_are_the_record,
    drift: false,
    rows,
    database,
    problems,
  };
  if (!row) {
    problems.push('tournament not found');
    if (rows.shell || rows.participantsRow || rows.draws || rows.matchUpIndex || rows.layoutRow)
      problems.push('shard rows exist for a tournament that has no tournaments row');
    return check;
  }
  check.revision = row.revision;
  check.updatedAt = row.meta?.updated_at;
  check.ownerEpoch = row.meta?.owner_epoch === undefined ? undefined : String(row.meta.owner_epoch);
  check.ownerProcess = row.meta?.owner_process ?? null;

  const {
    rows: [drift],
  } = await db.query<{ drift: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM tournament_shard_drift WHERE tournament_id = $1) AS drift',
    [tournamentId],
  );
  check.drift = drift.drift;
  if (check.drift) problems.push('listed by tournament_shard_drift: its rows disagree with its record');

  const record = await readRecord(db, check);
  if (layout === 'document') documentProblems(check);
  else await shardedProblems(db, check, record);
  return check;
}

/** The whole record as the server reads it, with its size and shape on the check. Undefined when it cannot be read. */
async function readRecord(db: Db, check: TournamentShardCheck): Promise<any> {
  const { tournamentId, problems } = check;
  let record: any;
  try {
    [record] = (await readTournamentRows(db, [tournamentId])).map((read) => read.data);
  } catch (error: any) {
    problems.push(`the server cannot read the whole record: ${error?.message ?? error}`);
    return undefined;
  }
  if (!record) {
    problems.push('no record: tournaments.data is NULL and there is no shell');
    return undefined;
  }
  const draws = recordDraws(record);
  check.record = {
    bytes: Buffer.byteLength(JSON.stringify(record)),
    events: Array.isArray(record.events) ? record.events.length : 0,
    draws: draws.length,
    matchUps: draws.reduce((sum, draw) => sum + drawMatchUpIds(draw).length, 0),
  };
  if (record.tournamentId !== tournamentId)
    problems.push(`the record read is tournament ${record.tournamentId}, not ${tournamentId}`);
  return record;
}

function documentProblems({ rows, problems }: TournamentShardCheck) {
  if (rows.shell || rows.participantsRow || rows.draws || rows.matchUpIndex)
    problems.push('a document tournament with shard rows left behind');
  if (rows.layoutRow) problems.push('a tournament_storage_layout row that is not `sharded`');
}

async function shardedProblems(db: Db, { tournamentId, rows, database, problems }: TournamentShardCheck, record: any) {
  if (!database.shardingEnabled)
    problems.push('sharded, but record sharding is not enabled in this database (enable-record-sharding.sql)');
  if (rows.shell !== 1) problems.push(`expected one shell row, found ${rows.shell}`);
  if (!record) return;
  const draws = recordDraws(record);
  if (rows.draws !== draws.length) problems.push(`${rows.draws} draw rows for ${draws.length} draws`);
  if (rows.participantsRow !== (Array.isArray(record.participants) ? 1 : 0))
    problems.push('the participants row does not match the record’s participants');
  const expected = new Set(draws.flatMap(drawMatchUpIds));
  const { rows: indexed } = await db.query<{ match_up_id: string }>(
    'SELECT match_up_id FROM match_up_index WHERE tournament_id = $1',
    [tournamentId],
  );
  const listed = new Set(indexed.map((entry) => entry.match_up_id));
  const missing = [...expected].filter((id) => !listed.has(id)).length;
  const extra = [...listed].filter((id) => !expected.has(id)).length;
  if (missing || extra)
    problems.push(`match_up_index: ${missing} matchUp(s) missing, ${extra} not in any draw (${listed.size} rows)`);
}

async function wholeRecord(client: PoolClient, tournamentId: string) {
  const [read] = await readTournamentRows(client, [tournamentId]);
  return read?.data;
}

async function inTransaction<T>(
  pool: Pool,
  tournamentId: string,
  dryRun: boolean,
  work: (client: PoolClient, before: StorageLayoutState) => Promise<{ result: T; changed: boolean }>,
): Promise<{ result: T; outcome: OperatorResult['outcome']; before: StorageLayoutState }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A busy tournament's row is locked by each save for the length of its transaction: wait for one, not a queue.
    await client.query("SET LOCAL lock_timeout = '5s'");
    const {
      rows: [locked],
    } = await client.query(
      `SELECT t.data IS NULL AS shards_are_the_record, l.layout
         FROM tournaments t LEFT JOIN tournament_storage_layout l USING (tournament_id)
        WHERE t.tournament_id = $1 FOR UPDATE OF t`,
      [tournamentId],
    );
    if (!locked) throw new Error(`tournament not found: ${tournamentId}`);
    const before = layoutOf(true, locked.shards_are_the_record, locked.layout);
    const { result, changed } = await work(client, before);
    const outcome = !changed ? 'unchanged' : dryRun ? 'rolled-back' : 'changed';
    await client.query(changed && !dryRun ? 'COMMIT' : 'ROLLBACK');
    return { result, outcome, before };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function refuseUnless(check: TournamentShardCheck, layout: StorageLayoutState, step: string) {
  const problems = [...check.problems];
  if (check.layout !== layout) problems.unshift(`layout is ${check.layout}, expected ${layout}`);
  if (problems.length) throw new Error(`${step}: ${problems.join('; ')}; nothing changed`);
}

/**
 * Put one tournament in the `sharded` layout, so its shards are its record. Refused, changing nothing, unless record
 * sharding is enabled, the tournament is consistent before and after, and the record the server reads afterwards
 * equals the document it had. A tournament already sharded is checked and left as it is.
 */
export async function optInTournament(
  pool: Pool,
  tournamentId: string,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<OperatorResult> {
  const { result, outcome, before } = await inTransaction(pool, tournamentId, dryRun, async (client, layout) => {
    if (layout === 'sharded') return { result: await checkTournament(client, tournamentId), changed: false };
    refuseUnless(await checkTournament(client, tournamentId), layout, 'before the switch');
    const document = await wholeRecord(client, tournamentId);
    await client.query("SELECT set_tournament_storage_layout($1, 'sharded')", [tournamentId]);
    const after = await checkTournament(client, tournamentId);
    refuseUnless(after, 'sharded', 'after the switch');
    if (!isDeepStrictEqual(await wholeRecord(client, tournamentId), document))
      throw new Error('after the switch: the record read from the shards does not equal the document; nothing changed');
    return { result: after, changed: true };
  });
  return { tournamentId, action: 'opt-in', outcome, before, check: result };
}

/**
 * Return one tournament to the `document` layout by the server's own path (returnTournamentToDocument): its rows are
 * placed into one record here, never in Postgres. Refused, changing nothing, unless the record written to `data`
 * equals, deep and exact, the record the server read from the shards. A document tournament is checked and left.
 */
export async function revertTournament(
  pool: Pool,
  tournamentId: string,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<OperatorResult> {
  const { result, outcome, before } = await inTransaction(pool, tournamentId, dryRun, async (client, layout) => {
    if (layout === 'document') return { result: await checkTournament(client, tournamentId), changed: false };
    // Drift does not stop a revert that would still verify: returnTournamentToDocument refuses any record that does
    // not equal the shards, and the comparison below refuses any change to the record. It is reported in the check.
    const sharded = await wholeRecord(client, tournamentId);
    if (!sharded) throw new Error('the server cannot read a record from the shards; nothing changed');
    await returnTournamentToDocumentWithin(client, tournamentId);
    const after = await checkTournament(client, tournamentId);
    refuseUnless(after, 'document', 'after the switch');
    const {
      rows: [stored],
    } = await client.query('SELECT data FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    if (!isDeepStrictEqual(stored?.data, sharded))
      throw new Error('after the switch: the document does not equal the record read from the shards; nothing changed');
    return { result: after, changed: true };
  });
  return { tournamentId, action: 'revert', outcome, before, check: result };
}
