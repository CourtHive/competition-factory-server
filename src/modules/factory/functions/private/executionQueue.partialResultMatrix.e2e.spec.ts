import { partialShardMutationStats, resetPartialShardMutationStats } from '../../helpers/executionQueuePartial';
import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { commandFingerprint, CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { buildSnapshotDeltas } from 'src/modules/factory/projection/buildSnapshotDeltas';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import asyncGlobalState from 'src/modules/factory/engines/asyncGlobalState';
import { applyDeltas, snapshot } from 'src/tests/helpers/readModelReducer';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { readTournamentRows } from 'src/storage/postgres/tournamentRows';
import { jsonbRoundTrip } from 'src/tests/helpers/jsonbRoundTrip';
import { tournamentEngine } from 'competition-factory';
import { defined } from 'src/tests/helpers/defined';
import { executionQueue } from './executionQueue';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  generateResultMatrixTournament,
  hydratedMatchUps,
  RESULT_GROUPS,
  resultMethods,
} from 'src/tests/helpers/resultMatrix';

import type { ProjectionDelta } from 'src/storage/interfaces/projection-outbox-storage.interface';
import type { ResultStep } from 'src/tests/helpers/resultMatrix';

type Narrowing = 'shadow' | 'on';
type Tables = Record<string, Map<string, any>>;

/**
 * `shadow` is what production runs: every loaded row is written, and the rows the notices did not name are counted.
 * `on` writes only the rows the notices named, so a notice that missed a row would lose the change.
 */
const NARROWINGS: Narrowing[] = ['shadow', 'on'];

const NO_PARTIAL_PATH = {
  partial: 0,
  saved: 0,
  refused: 0,
  failed: 0,
  narrowed: 0,
  narrowingMisses: 0,
  missedRows: 0,
  wholeRecord: 0,
  unsupported: 0,
  fallback: 0,
  quarantined: 0,
  sampledWhole: 0,
  assertedWhole: 0,
};

/**
 * RESULTS ON A PARTLY SAVED TOURNAMENT against a REAL Postgres: the result matrix (src/tests/helpers/resultMatrix.ts:
 * a draw of each kind; results, corrections, removals, walkovers, several results in one request, team rubbers) run
 * through `executionQueue` on the partial path, where a mutation loads the shell, the one draw it names and the
 * roster, and saves that part back.
 *
 * executionQueue.partialShardMutations.e2e.spec.ts proves the path for one score on one single-elimination draw. A
 * result is the mutation whose effect reaches furthest inside a draw: the winner or loser moves into another matchUp,
 * sometimes in another structure, and the read model must name them there. This spec asks whether that holds for
 * every kind of draw and result when only part of the record was loaded.
 *
 * Each step runs from the same stored record once whole (the flag off) and once partial under each narrowing, and
 * each partial run must:
 *   - really be partial: one partial read, one partial save, no whole-record fetch, no missed row;
 *   - leave exactly what the whole-record run leaves: the record, the read-model outbox, the indexes;
 *   - write the row of the draw it names and of no other draw;
 *   - write read-model rows that, applied to the rows of the record before the step, give the rows a rebuild of the
 *     stored record gives (the factory's own projection of the record, through buildSnapshotDeltas).
 * Where the step moves a participant, the competitors of a matchUp it did not name must change. The next step starts
 * from the record the step stored, so a partial save that wrote the record wrongly would be carried into every later
 * step of that draw.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- partialResultMatrix
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')(
  'results on a partly saved tournament (real Postgres)',
  partialResultMatrix,
);

function partialResultMatrix() {
  const schema = 'queue_results_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'partial-result-matrix';
  let pool: Pool, peer: Pool;
  let storage: PostgresTournamentStorage, facade: TournamentStorageService;
  let commandReceipts: CommandReceipts, projectionOutbox: PostgresProjectionOutboxStorage;
  let template: any;

  function command(methods: any[]) {
    const intent = { tournamentIds: [tournamentId], methods, rollbackOnError: true };
    return {
      ...intent,
      commandId: randomUUID(),
      commandActor: 'result-matrix-test',
      commandFingerprint: commandFingerprint(intent),
    };
  }

  /** Partial under `narrowing`; whole (the flag off) without one. */
  function configure(narrowing?: Narrowing) {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', narrowing ? 'true' : 'false');
    vi.stubEnv('CFS_NARROWED_SHARD_WRITES', narrowing ?? 'off');
    vi.stubEnv('CFS_SHARD_CACHE_WRITE_PATH', '');
    storage = new PostgresTournamentStorage(pool);
    facade = new TournamentStorageService(
      storage,
      new PostgresProviderStorage(pool),
      new PostgresCalendarStorage(pool),
      projectionOutbox,
      new PostgresParticipationStorage(pool),
    );
  }

  /** The tournament stored as `tournamentRecord`, its shards its record, with nothing queued. */
  async function prepare(tournamentRecord: any) {
    await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    // DELETE, not TRUNCATE: these hold one command's rows, and this runs before every command of the matrix
    for (const table of ['projection_queue', 'projection_snapshot_requests', 'command_receipts', 'participation_index'])
      await pool.query(`DELETE FROM ${table}`);
    const saved = await storage.saveTournamentRecord({ tournamentRecord: structuredClone(tournamentRecord) });
    expect(saved.success).toBe(true);
    await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [tournamentId]);
    resetPartialShardMutationStats();
  }

  const rows = async (sql: string) => (await peer.query(sql, [tournamentId])).rows;
  const drawRows = () =>
    rows('SELECT draw_id, updated_at, cache_revision FROM draw_definitions WHERE tournament_id=$1 ORDER BY draw_id');

  async function settled() {
    const [record] = await readTournamentRows(peer, [tournamentId]);
    return {
      record: record?.data,
      outbox: await rows(
        'SELECT tournament_id, op, table_name, row_key, row_data, topic, snapshot_id FROM projection_queue WHERE tournament_id=$1 ORDER BY seq',
      ),
      matchUpIndex: await rows(
        'SELECT match_up_id, event_id, draw_id FROM match_up_index WHERE tournament_id=$1 ORDER BY match_up_id',
      ),
      participation: await rows(
        'SELECT subject_type, subject_id, participant_id FROM participation_index WHERE tournament_id=$1 ORDER BY 1,2,3',
      ),
      drift: await rows('SELECT tournament_id FROM tournament_shard_drift WHERE tournament_id=$1'),
      // a projection flush that fails is not reported to the caller: it asks for a snapshot of the tournament instead
      snapshotRequests: await rows('SELECT source FROM projection_snapshot_requests WHERE tournament_id=$1'),
    };
  }

  /** One command from `tournamentRecord`, whole or partial: what it left, and what the server says of how it ran. */
  async function run(tournamentRecord: any, methods: any[], narrowing?: Narrowing) {
    configure(narrowing);
    await prepare(tournamentRecord);
    const drawsBefore = await drawRows();
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    const save = vi.spyOn(storage, 'saveTournamentFootprint');
    const ack = await executionQueue(command(methods), { commandReceipts, projectionOutbox }, facade);
    const saved: any = save.mock.results.length ? await save.mock.results[0].value : undefined;
    const drawsAfter = await drawRows();
    const writtenDrawIds = drawsAfter
      .filter((row, index) => JSON.stringify(row) !== JSON.stringify(drawsBefore[index]))
      .map((row) => row.draw_id);
    return {
      ack,
      left: await settled(),
      stats: partialShardMutationStats(),
      wholeRecordFetches: fetch.mock.calls.length,
      written: saved?.written,
      writtenDrawIds,
    };
  }

  // ── the read model, from the factory's projection of a record ──────────────────────────────────────────────────

  const body = (deltas: ProjectionDelta[]) =>
    deltas.filter((delta) => ['upsert', 'update', 'delete'].includes(delta.op));

  /** Every read-model row of a record, as a rebuild writes them. */
  async function rebuildOf(tournamentRecord: any): Promise<ProjectionDelta[]> {
    return asyncGlobalState.runWithInstanceState(async () =>
      jsonbRoundTrip(body(await buildSnapshotDeltas({ tournamentRecord, snapshotId: 'rebuild', source: 'test' }))),
    );
  }

  const queued = (outbox: any[]): ProjectionDelta[] =>
    outbox.map((row) => ({
      tournamentId: row.tournament_id,
      op: row.op,
      table: row.table_name,
      key: row.row_key,
      row: row.row_data ?? undefined,
    }));

  /** A column that is null and a column that is absent are the same row to a reader. */
  const present = (row: Record<string, any>) =>
    Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined));

  function rowsOf(tables: Tables): Record<string, any[]> {
    const all: Record<string, any[]> = {};
    for (const table of Object.keys(tables).sort()) {
      const tableRows = snapshot(tables, table).map(present);
      if (tableRows.length) all[table] = tableRows;
    }
    return all;
  }

  /** The competitors of every matchUp a step did not name. */
  const competitorsElsewhere = (tables: Tables, named: Set<string>) =>
    snapshot(tables, 'match_up_competitors')
      .filter((row) => !named.has(row.match_up_id))
      .map(present);

  /** What one partial run must be, measured against the whole-record run of the same step. */
  function expectPartial(label: string, partial: any, whole: any, drawIds: string[], narrowing: Narrowing) {
    expect(partial.ack, label).toMatchObject({ success: true, durableReceipt: true });
    // one partial read and one partial save, and nothing fetched the whole record
    expect(partial.stats, label).toEqual({
      ...NO_PARTIAL_PATH,
      partial: 1,
      saved: 1,
      narrowed: narrowing === 'on' ? 1 : 0,
    });
    expect(partial.wholeRecordFetches, label).toBe(0);
    // a result changes its draw and nothing else, and in shadow the notices named every row that changed
    expect(partial.written?.changed, label).toEqual({ shell: false, drawIds, participants: false });
    if (narrowing === 'shadow') expect(partial.written.misses, label).toEqual([]);
    expect(partial.written.mode, label).toBe(narrowing === 'on' ? 'narrowed' : 'full');
    expect(partial.writtenDrawIds, label).toEqual(drawIds);

    expect(partial.left, label).toEqual(whole.left);
    expect(partial.left.drift, label).toEqual([]);
    expect(partial.left.snapshotRequests, label).toEqual([]);
  }

  /** One step from `before`: whole, then partial under each narrowing. Returns the record the step stored. */
  async function expectStep(
    label: string,
    before: any,
    step: Pick<ResultStep, 'moves'>,
    methods: any[],
    named: Set<string>,
  ) {
    const drawIds = [...new Set(methods.map(({ params }) => params.drawId))].sort();
    const baseline = await rebuildOf(before);

    // the comparison run never reaches the partial path
    const whole = await run(before, methods);
    expect(whole.ack, label).toMatchObject({ success: true, durableReceipt: true });
    expect(whole.stats, label).toEqual(NO_PARTIAL_PATH);
    const rebuilt = applyDeltas(await rebuildOf(whole.left.record));

    for (const narrowing of NARROWINGS) {
      const at = `${label} (narrowing ${narrowing})`;
      const partial = await run(before, methods, narrowing);
      expectPartial(at, partial, whole, drawIds, narrowing);
      // the rows the step queued, on top of the rows of the record before it, are the rows of the stored record
      const incremental = applyDeltas([...baseline, ...queued(partial.left.outbox)]);
      expect(rowsOf(incremental), at).toEqual(rowsOf(rebuilt));
    }

    // and the step did what its name says: a participant moved into, or out of, a matchUp it did not name
    const elsewhereBefore = competitorsElsewhere(applyDeltas(baseline), named);
    const elsewhereAfter = competitorsElsewhere(rebuilt, named);
    expect(JSON.stringify(elsewhereAfter) !== JSON.stringify(elsewhereBefore), label).toBe(step.moves);

    return whole.left.record;
  }

  beforeAll(async () => {
    const config = { ...getPostgresConfig(), options: `-c search_path=${schema}` };
    peer = new Pool(config);
    await peer.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ ...config, max: 1, connectionTimeoutMillis: 2000 });
    for (const name of [
      '001-initial-schema',
      '039-add-projection-outbox',
      '042-add-tournament-owner-epoch',
      '045-add-participation-index',
      '046-participation-issuing-organisation',
      '047-add-calendar-tournaments',
      '054-command-receipts',
      '055-projection-snapshot-id-and-requests',
      '061-tournament-storage-layout',
      '062-tournament-shards',
      '067-shard-cache-revisions',
      '068-shards-are-the-record',
      '069-write-tournament-footprint',
      '070-write-tournament-rows',
      '071-shard-participants-row',
      '079-tournament-updated-at-advances',
    ])
      await pool.query(
        await readFile(join(__dirname, '../../../../storage/postgres/migrations', `${name}.sql`), 'utf8'),
      );
    await pool.query(
      await readFile(join(__dirname, '../../../../scripts/sharding/enable-record-sharding.sql'), 'utf8'),
    );
    vi.stubEnv('PROJECTION_OUTBOX_ENABLED', 'true');
    vi.stubEnv('SHARD_SHADOW_SAMPLE_RATE', '0');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
    projectionOutbox = new PostgresProjectionOutboxStorage(pool);
    commandReceipts = new CommandReceipts(pool);

    tournamentEngine.setClock('2026-11-23T12:00:00Z');
    template = await generateResultMatrixTournament(tournamentId);
    template.parentOrganisation = { organisationId: 'p-1' };
    await pool.query(
      "INSERT INTO providers(provider_id,organisation_abbreviation,organisation_name,data) VALUES ('p-1','P1','Provider','{}')",
    );
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    tournamentEngine.setClock();
    vi.unstubAllEnvs();
    await pool?.end();
    if (peer) {
      try {
        await peer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await peer.end();
      }
    }
  });

  it.each(RESULT_GROUPS)('$event: every step leaves what a whole-record run leaves', async ({ event, steps }) => {
    let tournamentRecord = template;
    for (const step of steps) {
      const { methods, named } = resultMethods(step, await hydratedMatchUps(tournamentRecord));
      tournamentRecord = await expectStep(`${event}: ${step.name}`, tournamentRecord, step, methods, named);
    }
  });

  it('results in two draws in one request load and save both draws, and no other', async () => {
    const matchUps = await hydratedMatchUps(template);
    const firstStepOf = (event: string) => {
      const group = defined(
        RESULT_GROUPS.find((candidate) => candidate.event === event),
        `the ${event} group`,
      );
      return resultMethods(group.steps[0], matchUps);
    };
    const [singles, doubles] = [firstStepOf('Singles'), firstStepOf('Doubles')];
    const methods = [...singles.methods, ...doubles.methods];
    expect(new Set(methods.map(({ params }) => params.drawId)).size).toBe(2);

    await expectStep('two draws', template, { moves: true }, methods, new Set([...singles.named, ...doubles.named]));
  });
}
