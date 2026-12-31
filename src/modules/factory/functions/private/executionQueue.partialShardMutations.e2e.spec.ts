import { partialShardMutationStats, resetPartialShardMutationStats } from '../../helpers/executionQueuePartial';
import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { MutationServicesService } from 'src/modules/mutation-services/mutation-services.service';
import { SnapshotProjectionService } from 'src/modules/factory/projection/snapshot-projection.service';
import { installDualWriteLayout, setDualWriteLayout } from 'src/storage/postgres/testing/dualWriteLayout';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { commandFingerprint, CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { resetShardShadowStats, shardShadowStats } from '../../helpers/executionQueueShadow';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { readTournamentRows } from 'src/storage/postgres/tournamentRows';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { operatorScorePrecondition } from 'src/modules/operator/scoreRequest';
import { FactoryService } from 'src/modules/factory/factory.service';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { mocksEngine, tournamentEngine } from 'competition-factory';
import { SUPER_ADMIN } from 'src/common/constants/roles';
import { executionQueue } from './executionQueue';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

type Narrowing = 'off' | 'shadow' | 'on';

/**
 * PARTIAL SHARD MUTATIONS against a REAL Postgres (migrations 068 + 069): a mutation on a tournament whose shards are
 * its record loads only the draws its footprint names (and the roster), and writes only those rows back. The proof is
 * equivalence: the same command, run once whole and once partial from the same starting state, must leave the same
 * record, read-model outbox, match_up_index, participation index and receipt, while every draw row it did not load is
 * left untouched.
 *
 * Every case runs twice: with the locked fetch plain, and with it reusing revision-validated bodies from the shard cache
 * (CFS_SHARD_CACHE_WRITE_PATH, program 2.2). With it on, each sharded tournament is warmed by an ordinary read as it is
 * prepared, and a partial command must reuse at least one body, so the second run exercises the cached path.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- partialShardMutations
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true').each(['off', 'on'] as const)(
  'partial shard mutations (real Postgres; shard cache write path %s)',
  partialShardMutations,
);

function partialShardMutations(writePath: 'off' | 'on') {
  const schema = 'queue_partial_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'partial-mutation';
  let pool: Pool, peer: Pool;
  let storage: PostgresTournamentStorage, facade: TournamentStorageService;
  let commandReceipts: CommandReceipts, projectionOutbox: PostgresProjectionOutboxStorage;
  let template: any, drawId: string, otherDrawId: string, matchUpId: string, eventId: string;

  const score = () => ({
    method: 'setMatchUpStatus',
    params: {
      matchUpId,
      outcome: {
        winningSide: 1,
        matchUpStatus: 'COMPLETED',
        sets: [{ setNumber: 1, side1Score: 6, side2Score: 0, winningSide: 1 }],
      },
    },
  });
  const schedule = () => ({
    method: 'addMatchUpScheduleItems',
    params: { drawId, matchUpId, schedule: { scheduledDate: template.startDate, scheduledTime: '10:00' } },
  });
  const addEvent = () => ({ method: 'addEvent', params: { event: { eventName: 'Added', eventId: 'added-event' } } });

  function command(methods: any[]) {
    const intent = { tournamentIds: [tournamentId], methods, rollbackOnError: true };
    return {
      ...intent,
      commandId: randomUUID(),
      commandActor: 'partial-test',
      commandFingerprint: commandFingerprint(intent),
    };
  }
  const execute = (payload: any) => executionQueue(payload, { commandReceipts, projectionOutbox }, facade);

  function configure(partial: boolean, narrowing: Narrowing = 'off') {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', partial ? 'true' : 'false');
    vi.stubEnv('CFS_NARROWED_SHARD_WRITES', narrowing);
    vi.stubEnv('CFS_SHARD_CACHE_WRITE_PATH', writePath === 'on' ? 'true' : '');
    storage = new PostgresTournamentStorage(pool);
    facade = new TournamentStorageService(
      storage,
      new PostgresProviderStorage(pool),
      new PostgresCalendarStorage(pool),
      projectionOutbox,
      new PostgresParticipationStorage(pool),
    );
  }

  async function prepare(layout: 'sharded' | 'document' | 'dual-write' = 'sharded') {
    await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    await pool.query('TRUNCATE projection_queue, projection_snapshot_requests, command_receipts, participation_index');
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
    if (layout === 'sharded') await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [tournamentId]);
    if (layout === 'dual-write') await setDualWriteLayout(pool, tournamentId);
    if (layout === 'sharded') await warm();
    resetPartialShardMutationStats();
  }

  const writePathHits = (): number => (storage as any).shardCache?.writePathCounters().hits ?? 0;
  /** Write path on: an ordinary read of the shell, the draw and the participants row, as a viewer's would. */
  async function warm() {
    const reader = storage.readerForTournament(tournamentId);
    if (writePath !== 'on' || !reader) return;
    const footprint = { tournament: false, shards: ['shell', 'draw', 'drawParticipants'] as any[], eventIds: [] };
    expect((await reader({ footprint: { ...footprint, drawIds: [drawId], wholeRecordMethods: [] } })).kind).toBe(
      'partial',
    );
  }
  /** A partial command or read reused cached bodies exactly when the write path is on. */
  function expectWritePathUsed(hitsBefore: number) {
    if (writePath === 'on') expect(writePathHits()).toBeGreaterThan(hitsBefore);
    else expect(writePathHits()).toBe(0);
  }

  const rows = async (sql: string) => (await peer.query(sql, [tournamentId])).rows;
  async function settled() {
    const [columns] = await rows(
      'SELECT provider_id, tournament_name, start_date, end_date FROM tournaments WHERE tournament_id=$1',
    );
    const [record] = await readTournamentRows(peer, [tournamentId]);
    return {
      parent: { data: record?.data, ...columns },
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
  const drawRow = async (id: string) =>
    (
      await rows(`SELECT updated_at, cache_revision FROM draw_definitions WHERE tournament_id=$1 AND draw_id='${id}'`)
    )[0];

  /** The same command, whole then partial, from the same state: what each left behind, and what the save reported. */
  async function bothWays(methods: () => any[], narrowing: Narrowing = 'off') {
    configure(false);
    await prepare();
    const wholeAck = await execute(command(methods()));
    const whole = await settled();

    configure(true, narrowing);
    await prepare();
    const untouched = await drawRow(otherDrawId);
    const payload = command(methods());
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    const save = vi.spyOn(storage, 'saveTournamentFootprint');
    const hitsBefore = writePathHits();
    const partialAck = await execute(payload);
    if (partialShardMutationStats().partial) expectWritePathUsed(hitsBefore);
    const saved: any = save.mock.results.length ? await save.mock.results[0].value : undefined;
    return {
      wholeAck,
      whole,
      partialAck,
      partial: await settled(),
      untouched,
      fetch,
      payload,
      written: saved?.written,
    };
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
    await installDualWriteLayout(pool);
    vi.stubEnv('PROJECTION_OUTBOX_ENABLED', 'true');
    vi.stubEnv('SHARD_SHADOW_SAMPLE_RATE', '0');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
    projectionOutbox = new PostgresProjectionOutboxStorage(pool);
    commandReceipts = new CommandReceipts(pool);
    configure(false);

    const generated = mocksEngine.generateTournamentRecord({
      nonRandom: 4891,
      tournamentAttributes: { tournamentId },
      participantsProfile: { participantsCount: 24, scaledParticipantsCount: 24 },
      drawProfiles: [{ drawSize: 8 }, { drawSize: 8 }],
    });
    template = generated.tournamentRecord;
    template.parentOrganisation = { organisationId: 'p-1' };
    await pool.query(
      "INSERT INTO providers(provider_id,organisation_abbreviation,organisation_name,data) VALUES ('p-1','P1','Provider','{}')",
    );
    [drawId, otherDrawId] = generated.drawIds;
    const draw = template.events.flatMap((e) => e.drawDefinitions).find((d) => d.drawId === drawId);
    eventId = template.events.find((e) => e.drawDefinitions.some((d) => d.drawId === drawId)).eventId;
    matchUpId = draw.structures[0].matchUps.find((m) => m.roundNumber === 1).matchUpId;
    tournamentEngine.setClock('2026-11-23T12:00:00Z');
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

  const families: [string, () => any[]][] = [
    ['a score', () => [score()]],
    ['a schedule item', () => [schedule()]],
    ['a score and a schedule item in one queue', () => [score(), schedule()]],
  ];
  it.each(
    (['off', 'shadow', 'on'] as const).flatMap((narrowing) =>
      families.map(([name, methods]) => [name, narrowing, methods] as const),
    ),
  )(
    '%s, narrowing %s: the partial command leaves exactly what the whole one does, and no other draw row is written',
    async (_, narrowing, methods) => {
      const { wholeAck, whole, partialAck, partial, untouched, fetch, payload, written } = await bothWays(
        methods,
        narrowing,
      );
      expect(wholeAck).toMatchObject({ success: true, durableReceipt: true });
      expect(partialAck).toMatchObject({ success: true, durableReceipt: true });
      // it really was partial: one partial read, no whole-record fetch
      expect(partialShardMutationStats()).toMatchObject({ partial: 1, wholeRecord: 0, fallback: 0 });
      expect(fetch).not.toHaveBeenCalled();

      expect(partial).toEqual(whole);
      expect(partial.drift).toEqual([]);
      expect(whole.outbox.length).toBeGreaterThan(0);
      // what was sent: everything loaded, unless narrowed to the one draw the notices named
      if (narrowing === 'on')
        expect(written).toMatchObject({ mode: 'narrowed', sent: { shell: false, draws: 1, participants: false } });
      else expect(written).toMatchObject({ mode: 'full', sent: { shell: true, draws: 1, participants: true } });
      // the database's account: only the one draw changed, and in shadow the notices named it
      expect(written.changed).toEqual({ shell: false, drawIds: [drawId], participants: false });
      if (narrowing === 'shadow') expect(written.misses).toEqual([]);
      expect(await drawRow(otherDrawId)).toEqual(untouched);
      // and the row it did load was written
      const mutated = partial.parent.data.events.flatMap((e) => e.drawDefinitions).find((d) => d.drawId === drawId);
      expect(mutated).not.toEqual(template.events.flatMap((e) => e.drawDefinitions).find((d) => d.drawId === drawId));

      const receipt = await peer.query('SELECT result FROM command_receipts WHERE command_id=$1', [payload.commandId]);
      expect(receipt.rows[0]?.result).toMatchObject({ success: true, durableReceipt: true });
      expect(await execute(payload)).toMatchObject({ success: true, deduplicated: true });
      expect(await settled()).toEqual(partial);
    },
  );

  it('a score on a partial record writes the competitor row of the matchUp its winner moves into', async () => {
    const { whole, partial } = await bothWays(() => [score()]);
    expect(partialShardMutationStats()).toMatchObject({ partial: 1, wholeRecord: 0, fallback: 0 });

    const structure = partial.parent.data.events.flatMap((e) => e.drawDefinitions).find((d) => d.drawId === drawId)
      .structures[0];
    const scored = structure.matchUps.find((m) => m.matchUpId === matchUpId);
    const next = structure.matchUps.find(
      (m) => m.roundNumber === 2 && m.drawPositions?.some((position) => scored.drawPositions.includes(position)),
    );
    const advanced = next.drawPositions.find((position) => scored.drawPositions.includes(position));
    const winner = structure.positionAssignments.find((a) => a.drawPosition === advanced).participantId;
    expect(winner).toBeTruthy();

    // the flush flattened the draw from the partial record (the shell, this draw, the participants) and built the rows
    const competitorsOfNext = (outbox: any[]) =>
      outbox
        .filter((row) => row.table_name === 'match_up_competitors' && row.op === 'upsert')
        .filter((row) => row.row_data.match_up_id === next.matchUpId)
        .map((row) => row.row_data.side_participant_id);
    expect(competitorsOfNext(partial.outbox)).toEqual([winner]);
    expect(competitorsOfNext(whole.outbox)).toEqual([winner]);
    // and it did not fail: nothing asked for the tournament to be rebuilt from its stored record
    expect(partial.snapshotRequests).toEqual([]);
  });

  it('serves the event-draws footprint too (a draw named with its event)', async () => {
    const { partialAck, whole, partial } = await bothWays(() => [
      { ...schedule(), params: { ...schedule().params, eventId } },
    ]);
    expect(partialAck).toMatchObject({ success: true });
    expect(partialShardMutationStats().partial).toBe(1);
    expect(partial).toEqual(whole);
  });

  it('loads the whole record for a mutation whose footprint needs it', async () => {
    const { partialAck, whole, partial, fetch } = await bothWays(() => [addEvent()]);
    expect(partialAck).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, wholeRecord: 1 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(partial).toEqual(whole);
  });

  /** One score with the shadow sampler at 100%, after the same score whole (flag off) from the same start. */
  async function sampledScore(layout: 'sharded' | 'dual-write') {
    configure(false);
    await prepare(layout);
    await execute(command([score()]));
    const whole = await settled();

    configure(true);
    await prepare(layout);
    resetShardShadowStats();
    vi.stubEnv('SHARD_SHADOW_SAMPLE_RATE', '1');
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    try {
      expect(await execute(command([score()]))).toMatchObject({ success: true });
    } finally {
      vi.stubEnv('SHARD_SHADOW_SAMPLE_RATE', '0');
    }
    return { whole, fetch };
  }
  const noCount = () => Object.fromEntries(Object.keys(partialShardMutationStats()).map((name) => [name, 0]));

  // The sampler used to force the whole record on every mutation it picked: at SHARD_SHADOW_SAMPLE_RATE=0.1 a tenth of
  // the writes on a tournament that is saved partly were whole-record writes.
  it('a mutation the shadow sampler picks is still read and saved partly, and is counted, not checked', async () => {
    const { whole, fetch } = await sampledScore('sharded');
    expect(partialShardMutationStats()).toEqual({ ...noCount(), partial: 1, saved: 1 });
    expect(fetch).not.toHaveBeenCalled();
    expect(await settled()).toEqual(whole);
    const checked = { sampled: 0, match: 0, mismatch: 0, refused: 0, error: 0 };
    expect(shardShadowStats()).toMatchObject({ pending: 0, partial: 1, wholeRecord: 0, ...checked });
  });

  it('a sampled mutation the partial path does not serve runs on the whole record and is checked', async () => {
    // a dual-write tournament has a reader, and its read falls back: `data` is the record
    const { whole, fetch } = await sampledScore('dual-write');
    expect(partialShardMutationStats()).toEqual({ ...noCount(), fallback: 1 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(await settled()).toEqual(whole);
    const failed = { mismatch: 0, refused: 0, error: 0 };
    await vi.waitFor(() =>
      expect(shardShadowStats()).toMatchObject({ pending: 0, partial: 0, sampled: 1, match: 1, ...failed }),
    );
  });

  // Before it was counted, every operator-desk write on a tournament that is saved partly was in no count.
  it('a mutation that carries an operator precondition loads the whole record and is counted', async () => {
    configure(false);
    await prepare();
    await execute(command([score()]));
    const whole = await settled();

    configure(true);
    await prepare();
    const payload: any = command([score()]);
    payload[operatorScorePrecondition] = async () => undefined;
    const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
    expect(await execute(payload)).toMatchObject({ success: true });

    // off the partial path, and in exactly one count
    expect(partialShardMutationStats()).toEqual({ ...noCount(), assertedWhole: 1 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(await settled()).toEqual(whole);
  });

  it.each(['document', 'dual-write'] as const)(
    'loads the whole record for a %s tournament, whose shards are not its record',
    async (layout) => {
      configure(false);
      await prepare(layout);
      await execute(command([score()]));
      const whole = await settled();

      configure(true);
      await prepare(layout);
      const fetch = vi.spyOn(facade, 'fetchTournamentRecords');
      expect(await execute(command([score()]))).toMatchObject({ success: true });
      // A document tournament keeps no match_up_index, so a score that names only its matchUp plans as whole-record
      // before any read; a dual-write one is read and falls back, its `data` being the record.
      expect(partialShardMutationStats()).toMatchObject(
        layout === 'document' ? { partial: 0, wholeRecord: 1 } : { partial: 0, fallback: 1 },
      );
      expect(fetch).toHaveBeenCalledOnce();
      expect(await settled()).toEqual(whole);
    },
  );

  it('is off unless CFS_PARTIAL_SHARD_MUTATIONS is true, and off for a tournament without a reader', async () => {
    configure(false);
    await prepare();
    await execute(command([score()]));
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, fallback: 0, wholeRecord: 0 });

    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', 'another-tournament');
    configure(true);
    await prepare();
    await execute(command([score()]));
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, fallback: 0, wholeRecord: 0 });
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
  });

  describe('the save', () => {
    async function partialRead() {
      configure(true);
      await prepare();
      const read = storage.readerForTournament(tournamentId)!;
      const hitsBefore = writePathHits();
      const result: any = await read({
        footprint: {
          tournament: false,
          shards: ['shell', 'draw', 'drawParticipants'],
          drawIds: [drawId],
          eventIds: [],
          wholeRecordMethods: [],
        },
        authoritative: true,
      });
      expect(result.kind).toBe('partial');
      expectWritePathUsed(hitsBefore);
      const record = result.tournamentRecord;
      const basis = {
        parentRevision: result.parentRevision,
        drawLocations: result.drawLocations,
        eventIds: record.events.map((e) => e.eventId),
        loadedFootprint: result.loadedFootprint,
      };
      return { record, basis };
    }
    const stored = async () => (await settled()).parent.data;

    it('writes nothing when the row moved since the read (compare-and-swap)', async () => {
      const { record, basis } = await partialRead();
      const before = await stored();
      await peer.query('UPDATE tournaments SET updated_at = updated_at WHERE tournament_id=$1', [tournamentId]);
      record.tournamentName = 'changed';
      expect(await storage.saveTournamentFootprint({ tournamentRecord: record, basis })).toMatchObject({
        retryable: true,
      });
      expect(await stored()).toEqual(before);
    });

    it('is fenced by a newer owner, like a whole-record save', async () => {
      const { record, basis } = await partialRead();
      const before = await stored();
      await peer.query('UPDATE tournaments SET owner_epoch = 5 WHERE tournament_id=$1', [tournamentId]);
      const { basis: fresh } = {
        basis: {
          ...basis,
          parentRevision: (
            await peer.query(
              "SELECT xmin::text || '/' || extract(epoch FROM updated_at)::text AS r FROM tournaments WHERE tournament_id=$1",
              [tournamentId],
            )
          ).rows[0].r,
        },
      };
      record.tournamentName = 'changed';
      expect(
        await storage.saveTournamentFootprint({ tournamentRecord: record, basis: fresh, ownerEpoch: 4 }),
      ).toMatchObject({
        fenced: true,
      });
      expect(await stored()).toEqual(before);
      expect(
        (await storage.saveTournamentFootprint({ tournamentRecord: record, basis: fresh, ownerEpoch: 5 })).success,
      ).toBe(true);
      expect((await stored()).tournamentName).toBe('changed');
    });

    it('refuses, writing nothing, a record that no longer fits the rows it was read from', async () => {
      const { record, basis } = await partialRead();
      const before = await stored();
      record.events.find((e) => e.eventId === eventId).drawDefinitions = [];
      expect(await storage.saveTournamentFootprint({ tournamentRecord: record, basis })).toMatchObject({
        refused: `draw ${drawId} removed`,
      });
      expect(await stored()).toEqual(before);
    });

    it('the database refuses a draw sent to a row it was not read from, and writes nothing', async () => {
      const { record, basis } = await partialRead();
      const before = await stored();
      const location = basis.drawLocations[drawId];
      await expect(
        peer.query('SELECT * FROM write_tournament_footprint($1, $2, 0, $3::jsonb, $4::jsonb, NULL)', [
          tournamentId,
          basis.parentRevision,
          JSON.stringify({
            ...record,
            participants: [],
            events: record.events.map((e) => ({ ...e, drawDefinitions: [] })),
          }),
          JSON.stringify([
            {
              event_ord: location.eventOrd,
              ord: location.ord + 1,
              event_id: location.eventId,
              draw_id: drawId,
              draw: {},
            },
          ]),
        ]),
      ).rejects.toThrow(/0 of 1 draws found/);
      expect(await stored()).toEqual(before);
    });

    it('the database refuses a shell whose events differ from the stored ones', async () => {
      const { record, basis } = await partialRead();
      const before = await stored();
      await expect(
        peer.query('SELECT * FROM write_tournament_footprint($1, $2, 0, $3::jsonb, $4::jsonb, NULL)', [
          tournamentId,
          basis.parentRevision,
          JSON.stringify({ ...record, participants: [], events: [] }),
          '[]',
        ]),
      ).rejects.toThrow(/events differ/);
      expect(await stored()).toEqual(before);
    });

    const scopeOf = (over: Partial<Record<string, any>> = {}) => ({
      full: false,
      shell: false,
      allDraws: false,
      drawIds: new Set<string>(),
      wholeRoster: false,
      participantIds: new Set<string>(),
      ...over,
    });
    const rosterRow = async () =>
      (await rows('SELECT participants, cache_revision, updated_at FROM tournament_rosters WHERE tournament_id=$1'))[0];

    it('narrowed, writes the participants row whole when a participant is named, and no other row', async () => {
      const { record, basis } = await partialRead();
      const target = record.participants[5];
      target.participantName = 'Renamed';
      const before = await rosterRow();
      const untouched = await drawRow(drawId);
      const saved = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'on',
        scope: scopeOf({ shell: true, participantIds: new Set([target.participantId]) }),
      });
      expect(saved).toMatchObject({
        success: true,
        written: { mode: 'narrowed', sent: { shell: true, draws: 0, participants: true } },
      });
      expect(saved.written!.changed.participants).toBe(true);
      const after = await rosterRow();
      expect(after.participants[5].participantName).toBe('Renamed');
      expect(after.participants).toHaveLength(before.participants.length);
      expect(after.cache_revision).not.toBe(before.cache_revision);
      expect(await drawRow(drawId)).toEqual(untouched);
    });

    it('an unchanged participants row keeps its revision', async () => {
      const { record, basis } = await partialRead();
      const before = await rosterRow();
      const saved = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'on',
        scope: scopeOf({ wholeRoster: true }),
      });
      expect(saved.written).toMatchObject({ sent: { participants: true }, changed: { participants: false } });
      expect((await rosterRow()).cache_revision).toBe(before.cache_revision);
    });

    it('a scope too narrow loses the change when on, and shadow names exactly what it would have lost', async () => {
      const tooNarrow = () => scopeOf({ drawIds: new Set([drawId]) });

      let { record, basis } = await partialRead();
      const original = structuredClone(record.participants[3]);
      record.participants[3].participantName = 'Lost';
      const on = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'on',
        scope: tooNarrow(),
      });
      expect(on.success).toBe(true);
      expect((await rosterRow()).participants[3]).toEqual(original);

      ({ record, basis } = await partialRead());
      record.participants[3].participantName = 'Kept';
      const shadow = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'shadow',
        scope: tooNarrow(),
      });
      expect(shadow.written).toMatchObject({ mode: 'full', misses: ['participants'] });
      expect((await rosterRow()).participants[3].participantName).toBe('Kept');
    });

    it('the database refuses participants that are not an array, and writes nothing', async () => {
      const { basis } = await partialRead();
      const before = await stored();
      await expect(
        peer.query('SELECT * FROM write_tournament_rows($1, $2, 0, NULL, $3::jsonb, $4::jsonb)', [
          tournamentId,
          basis.parentRevision,
          '[]',
          '{"participantId":"p"}',
        ]),
      ).rejects.toThrow(/malformed payload/);
      expect(await stored()).toEqual(before);
    });

    it('a roster that shrank is written whole', async () => {
      const { record, basis } = await partialRead();
      // drop the last participant, who is in no draw entry of the loaded draw
      const inDraw = new Set(
        record.events
          .flatMap((e) => e.drawDefinitions ?? [])
          .flatMap((d) => d.entries ?? [])
          .map((entry) => entry.participantId),
      );
      const ord = record.participants.findLastIndex((p) => !inDraw.has(p.participantId));
      record.participants.splice(ord, 1);
      const saved = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'on',
        scope: scopeOf({ shell: true, wholeRoster: true }),
      });
      expect(saved.success).toBe(true);
      expect(saved.written).toMatchObject({ sent: { participants: true }, changed: { participants: true } });
      expect((await stored()).participants.map((p) => p.participantId)).toEqual(
        record.participants.map((p) => p.participantId),
      );
    });

    it('071 is idempotent', async () => {
      await pool.query(
        await readFile(
          join(__dirname, '../../../../storage/postgres/migrations/071-shard-participants-row.sql'),
          'utf8',
        ),
      );
      expect((await settled()).drift).toEqual([]);
    });
  });

  /**
   * OFFLINE SYNC (scaling item 1.6). A client that read the tournament at S0 goes offline. Meanwhile a mutation moves
   * the tournament to S1, written partially (only the rows it loaded) on a sharded tournament. The client's whole-record
   * save based on S0 must be refused (409) and leave every row as the mutation left it; a save based on S1 is accepted.
   * The same body runs on a document tournament, and with narrowed writes.
   */
  describe('offline sync: a stale whole-record save after a mutation', () => {
    const USER = { roles: [SUPER_ADMIN], email: 'sa@test.com', userId: 'offline-client' };
    const serverUpdatedAt = async () =>
      ((await facade.fetchTournamentUpdatedAt({ tournamentId })) as any).serverUpdatedAt as string;
    const wholeRecord = async () =>
      structuredClone(
        ((await facade.fetchTournamentRecords({ tournamentIds: [tournamentId] })) as any).tournamentRecords[
          tournamentId
        ],
      );
    function wholeSave(tournamentRecord: any, expected: string) {
      const service = new FactoryService(
        facade,
        new SnapshotProjectionService(projectionOutbox),
        new MutationServicesService(projectionOutbox, { record: vi.fn(), isEnabled: false } as any, commandReceipts),
        { getAssignedRoles: vi.fn().mockResolvedValue(new Map()) } as any,
        {} as any,
        {} as any,
        {} as any,
        new PostgresProviderStorage(pool),
      );
      return service.saveTournamentRecords(
        { tournamentRecord, expectedServerUpdatedAt: { [tournamentId]: expected } },
        USER,
      );
    }
    const matchUpStatus = (record: any) =>
      record.events
        .flatMap((e) => e.drawDefinitions)
        .flatMap((d) => d.structures.flatMap((s) => s.matchUps))
        .find((m) => m.matchUpId === matchUpId)?.matchUpStatus;

    const cases: [string, 'sharded' | 'document', boolean, Narrowing][] = [
      ['a sharded tournament, written partially', 'sharded', true, 'off'],
      ['a sharded tournament, narrowed writes in shadow', 'sharded', true, 'shadow'],
      ['a sharded tournament, narrowed writes', 'sharded', true, 'on'],
      ['a document tournament', 'document', false, 'off'],
    ];
    it.each(cases)('%s', async (_name, layout, partial, narrowing) => {
      configure(partial, narrowing);
      await prepare(layout);
      const s0 = await serverUpdatedAt();
      const offline = await wholeRecord();
      offline.tournamentName = 'Edited offline';

      const hitsBefore = writePathHits();
      const ack: any = await execute(command([score()]));
      expect(ack.success).toBe(true);
      expect(partialShardMutationStats().partial).toBe(partial ? 1 : 0);
      if (partial) expectWritePathUsed(hitsBefore);
      const s1 = await serverUpdatedAt();
      expect(s1).not.toBe(s0);
      const afterMutation = await settled();
      expect(matchUpStatus(afterMutation.parent.data)).toBe('COMPLETED');

      await expect(wholeSave(offline, s0)).rejects.toMatchObject({ status: 409 });
      const afterRefusal = await settled();
      expect(afterRefusal.parent).toEqual(afterMutation.parent);
      expect(afterRefusal.matchUpIndex).toEqual(afterMutation.matchUpIndex);
      expect(afterRefusal.participation).toEqual(afterMutation.participation);
      expect(await serverUpdatedAt()).toBe(s1);

      const current = await wholeRecord();
      current.tournamentName = 'Edited after sync';
      const saved: any = await wholeSave(current, s1);
      expect(saved.success).toBe(true);
      const final = (await settled()).parent.data;
      expect(final.tournamentName).toBe('Edited after sync');
      expect(matchUpStatus(final)).toBe('COMPLETED');
      expect((await settled()).drift).toEqual([]);
    });

    it('refuses the stale save when the mutation lands in the same millisecond as the read', async () => {
      configure(true, 'on');
      await prepare('sharded');
      // The row's time ahead of the clock: the mutation's NOW() falls before the millisecond the client read.
      await peer.query(
        "UPDATE tournaments SET updated_at = date_trunc('milliseconds', NOW()) + interval '1 minute' WHERE tournament_id=$1",
        [tournamentId],
      );
      const s0 = await serverUpdatedAt();
      const offline = await wholeRecord();
      offline.tournamentName = 'Edited offline';

      expect(((await execute(command([score()]))) as any).success).toBe(true);
      expect(partialShardMutationStats().partial).toBe(1);
      const s1 = await serverUpdatedAt();
      expect(Date.parse(s1) - Date.parse(s0)).toBe(1);

      await expect(wholeSave(offline, s0)).rejects.toMatchObject({ status: 409 });
      expect(matchUpStatus((await settled()).parent.data)).toBe('COMPLETED');
    });
  });
}
