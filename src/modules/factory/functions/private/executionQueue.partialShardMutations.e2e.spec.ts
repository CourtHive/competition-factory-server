import { partialShardMutationStats, resetPartialShardMutationStats } from '../../helpers/executionQueuePartial';
import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { installDualWriteLayout, setDualWriteLayout } from 'src/storage/postgres/testing/dualWriteLayout';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { commandFingerprint, CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { mocksEngine, tournamentEngine } from 'competition-factory';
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
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- partialShardMutations
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('partial shard mutations (real Postgres)', () => {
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
    await pool.query('TRUNCATE projection_queue, command_receipts, participation_index');
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
    if (layout === 'sharded') await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [tournamentId]);
    if (layout === 'dual-write') await setDualWriteLayout(pool, tournamentId);
    resetPartialShardMutationStats();
  }

  const rows = async (sql: string) => (await peer.query(sql, [tournamentId])).rows;
  async function settled() {
    const [parent] = await rows(
      'SELECT tournament_document(tournament_id, data) AS data, provider_id, tournament_name, start_date, end_date FROM tournaments WHERE tournament_id=$1',
    );
    return {
      parent,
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
    const partialAck = await execute(payload);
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
        expect(written).toMatchObject({ mode: 'narrowed', sent: { shell: false, draws: 1, participants: 0 } });
      else expect(written).toMatchObject({ mode: 'full', sent: { shell: true, draws: 1, participants: 24 } });
      // the database's account: only the one draw changed, and in shadow the notices named it
      expect(written.changed).toEqual({ shell: false, drawIds: [drawId], participantOrds: [] });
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
      const record = result.tournamentRecord;
      const basis = {
        parentRevision: result.parentRevision,
        drawLocations: result.drawLocations,
        eventIds: record.events.map((e) => e.eventId),
        participantIds: record.participants.map((p) => p.participantId),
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
    const storedParticipant = async (ord: number) =>
      (await rows(`SELECT participant FROM tournament_participants WHERE tournament_id=$1 AND ord=${ord}`))[0]
        ?.participant;

    it('narrowed, writes one named participant at the position it was read from, and only that row', async () => {
      const { record, basis } = await partialRead();
      const ord = 5;
      const target = record.participants[ord];
      target.participantName = 'Renamed';
      const before = await rows(
        'SELECT ord, updated_at FROM tournament_participants WHERE tournament_id=$1 ORDER BY ord',
      );
      const saved = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'on',
        scope: scopeOf({ shell: true, participantIds: new Set([target.participantId]) }),
      });
      expect(saved).toMatchObject({
        success: true,
        written: { mode: 'narrowed', sent: { shell: true, draws: 0, participants: 1 } },
      });
      expect(saved.written!.changed.participantOrds).toEqual([ord]);
      expect((await storedParticipant(ord)).participantName).toBe('Renamed');
      const after = await rows(
        'SELECT ord, updated_at FROM tournament_participants WHERE tournament_id=$1 ORDER BY ord',
      );
      expect(after.filter((row, i) => row.updated_at.getTime() !== before[i].updated_at.getTime())).toEqual([
        after[ord],
      ]);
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
      expect(await storedParticipant(3)).toEqual(original);

      ({ record, basis } = await partialRead());
      record.participants[3].participantName = 'Kept';
      const shadow = await storage.saveTournamentFootprint({
        tournamentRecord: record,
        basis,
        narrowing: 'shadow',
        scope: tooNarrow(),
      });
      expect(shadow.written).toMatchObject({ mode: 'full', misses: [`participant ${original.participantId}`] });
      expect((await storedParticipant(3)).participantName).toBe('Kept');
    });

    it('the database refuses a participant named at a position it does not hold, and writes nothing', async () => {
      const { record, basis } = await partialRead();
      const before = await stored();
      await expect(
        peer.query('SELECT * FROM write_tournament_rows($1, $2, 0, NULL, $3::jsonb, $4::jsonb, NULL)', [
          tournamentId,
          basis.parentRevision,
          '[]',
          JSON.stringify([{ ord: 1, participant: { ...record.participants[2], participantName: 'Moved' } }]),
        ]),
      ).rejects.toThrow(/0 of 1 participants found/);
      expect(await stored()).toEqual(before);
    });

    it('the database refuses a whole roster whose length is not the one declared', async () => {
      const { basis } = await partialRead();
      await expect(
        peer.query('SELECT * FROM write_tournament_rows($1, $2, 0, NULL, $3::jsonb, $4::jsonb, 3)', [
          tournamentId,
          basis.parentRevision,
          '[]',
          '[]',
        ]),
      ).rejects.toThrow(/malformed payload/);
    });

    it('a whole roster that shrank reports the deleted positions as changed', async () => {
      const { record, basis } = await partialRead();
      const count = record.participants.length;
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
      expect(saved.written!.sent.participants).toBe(count - 1);
      expect(saved.written!.changed.participantOrds).toContain(count - 1);
      expect((await stored()).participants.map((p) => p.participantId)).toEqual(
        record.participants.map((p) => p.participantId),
      );
    });

    it('070 is idempotent', async () => {
      await pool.query(
        await readFile(
          join(__dirname, '../../../../storage/postgres/migrations/070-write-tournament-rows.sql'),
          'utf8',
        ),
      );
    });

    it('069 is idempotent', async () => {
      await pool.query(
        await readFile(
          join(__dirname, '../../../../storage/postgres/migrations/069-write-tournament-footprint.sql'),
          'utf8',
        ),
      );
    });
  });
});
