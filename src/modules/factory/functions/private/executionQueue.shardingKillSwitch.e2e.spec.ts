import { partialShardMutationStats, resetPartialShardMutationStats } from '../../helpers/executionQueuePartial';
import { optInTournament, revertTournament, checkTournament } from 'src/storage/postgres/shardingOperator';
import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { commandFingerprint, CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { returnEveryShardedTournament } from 'src/storage/postgres/returnToDocument';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { readTournamentRows } from 'src/storage/postgres/tournamentRows';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { mocksEngine, tournamentEngine } from 'competition-factory';
import { executionQueue } from './executionQueue';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * The KILL SWITCH for record sharding, exercised against a REAL Postgres (program item 1.7). What turns the sharded
 * paths off, at each level, and what a mutation on a sharded tournament does afterwards:
 *
 *   1. CFS_PARTIAL_SHARD_MUTATIONS off (a restart of CFS with the flag unset): the tournament STAYS sharded. A mutation
 *      loads the whole record (the server places the shard rows into it) and saves the whole record, which
 *      tournaments_shard_authority writes into the shards in the same statement. It succeeds; nothing is reverted.
 *   2. The operator's revert of one tournament (shard-tournament.mjs revert): the tournament is a document again, and
 *      its mutations succeed through the whole-record path even with the partial flags still on.
 *   3. Sharding off for the database: return-sharded-tournaments.mjs, then disable-record-sharding.sql. Every
 *      tournament is a document, the triggers are gone, and mutations succeed.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardingKillSwitch
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('sharding kill switch (real Postgres)', () => {
  const schema = 'kill_switch_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'kill-switch';
  let pool: Pool, peer: Pool;
  let storage: PostgresTournamentStorage, facade: TournamentStorageService;
  let commandReceipts: CommandReceipts, projectionOutbox: PostgresProjectionOutboxStorage;
  let template: any, drawId: string, matchUpIds: string[];

  const sharding = (file: string) => readFile(join(__dirname, '../../../../scripts/sharding', file), 'utf8');
  const score = (matchUpId: string) => ({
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
  function command(methods: any[]) {
    const intent = { tournamentIds: [tournamentId], methods, rollbackOnError: true };
    return {
      ...intent,
      commandId: randomUUID(),
      commandActor: 'kill-switch',
      commandFingerprint: commandFingerprint(intent),
    };
  }
  const execute = (methods: any[]) =>
    executionQueue(command(methods), { commandReceipts, projectionOutbox }, facade) as Promise<any>;

  /** What a restart with these settings gives: CFS reads the flags when its storage is constructed and per call. */
  function restart(partial: boolean) {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', partial ? 'true' : 'false');
    vi.stubEnv('CFS_NARROWED_SHARD_WRITES', partial ? 'on' : 'off');
    storage = new PostgresTournamentStorage(pool);
    facade = new TournamentStorageService(
      storage,
      new PostgresProviderStorage(pool),
      new PostgresCalendarStorage(pool),
      projectionOutbox,
      new PostgresParticipationStorage(pool),
    );
    resetPartialShardMutationStats();
  }

  const stored = async () =>
    (await peer.query('SELECT data FROM tournaments WHERE tournament_id = $1', [tournamentId])).rows[0].data;
  const record = async () => (await readTournamentRows(peer, [tournamentId]))[0].data;
  const statusOf = (data: any, matchUpId: string) =>
    data.events
      .flatMap((event: any) => event.drawDefinitions)
      .flatMap((draw: any) => draw.structures.flatMap((structure: any) => structure.matchUps))
      .find((matchUp: any) => matchUp.matchUpId === matchUpId)?.matchUpStatus;

  beforeAll(async () => {
    const config = { ...getPostgresConfig(), options: `-c search_path=${schema}` };
    peer = new Pool(config);
    await peer.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ ...config, max: 2, connectionTimeoutMillis: 2000 });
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
      '072-match-up-index-lock-free',
      '078-tournament-owner-process',
      '079-tournament-updated-at-advances',
      '080-shard-by-default-never-refuses-a-tournament',
    ])
      await pool.query(
        await readFile(join(__dirname, '../../../../storage/postgres/migrations', `${name}.sql`), 'utf8'),
      );
    await pool.query(await sharding('enable-record-sharding.sql'));
    vi.stubEnv('PROJECTION_OUTBOX_ENABLED', 'true');
    vi.stubEnv('SHARD_SHADOW_SAMPLE_RATE', '0');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
    projectionOutbox = new PostgresProjectionOutboxStorage(pool);
    commandReceipts = new CommandReceipts(pool);
    restart(true);

    const generated = mocksEngine.generateTournamentRecord({
      nonRandom: 1721,
      tournamentAttributes: { tournamentId },
      participantsProfile: { participantsCount: 24 },
      drawProfiles: [{ drawSize: 8 }, { drawSize: 8 }],
    });
    template = generated.tournamentRecord;
    template.parentOrganisation = { organisationId: 'p-1' };
    await pool.query(
      "INSERT INTO providers(provider_id,organisation_abbreviation,organisation_name,data) VALUES ('p-1','P1','Provider','{}')",
    );
    [drawId] = generated.drawIds;
    const draw = template.events.flatMap((e: any) => e.drawDefinitions).find((d: any) => d.drawId === drawId);
    matchUpIds = draw.structures[0].matchUps.filter((m: any) => m.roundNumber === 1).map((m: any) => m.matchUpId);
    expect(matchUpIds.length).toBe(4);
    tournamentEngine.setClock('2026-12-21T12:00:00Z');
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
  }, 60_000);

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

  it('runs in order: opted in, partial on, then each level of the kill switch', async () => {
    // Opted in with the operator path; with the flags on, a score is a partial mutation.
    expect((await optInTournament(pool, tournamentId)).check).toMatchObject({ layout: 'sharded', problems: [] });
    restart(true);
    const footprintSave = vi.spyOn(storage, 'saveTournamentFootprint');
    expect(await execute([score(matchUpIds[0])])).toMatchObject({ success: true });
    expect(partialShardMutationStats().partial).toBe(1);
    expect(footprintSave).toHaveBeenCalledOnce();

    // 1. CFS_PARTIAL_SHARD_MUTATIONS off: still sharded, the mutation loads and saves the whole record, and succeeds.
    restart(false);
    const wholeFetch = vi.spyOn(facade, 'fetchTournamentRecords');
    const partialSave = vi.spyOn(storage, 'saveTournamentFootprint');
    expect(await execute([score(matchUpIds[1])])).toMatchObject({ success: true });
    expect(partialShardMutationStats()).toMatchObject({ partial: 0, fallback: 0 });
    expect(wholeFetch).toHaveBeenCalled();
    expect(partialSave).not.toHaveBeenCalled();
    expect(await stored()).toBeNull(); // the whole-record save went into the shards
    let check = await checkTournament(peer, tournamentId);
    expect(check).toMatchObject({ layout: 'sharded', drift: false, problems: [] });
    expect(statusOf(await record(), matchUpIds[0])).toBe('COMPLETED');
    expect(statusOf(await record(), matchUpIds[1])).toBe('COMPLETED');

    // 2. The operator reverts the tournament; with the partial flags back on, its mutations take the whole path.
    const before = await record();
    expect((await revertTournament(pool, tournamentId)).outcome).toBe('changed');
    expect(await stored()).toEqual(before);
    restart(true);
    const footprintAfterRevert = vi.spyOn(storage, 'saveTournamentFootprint');
    expect(await execute([score(matchUpIds[2])])).toMatchObject({ success: true });
    expect(partialShardMutationStats().partial).toBe(0);
    expect(footprintAfterRevert).not.toHaveBeenCalled();
    expect(statusOf(await stored(), matchUpIds[2])).toBe('COMPLETED');
    check = await checkTournament(peer, tournamentId);
    expect(check).toMatchObject({ layout: 'document', problems: [], rows: { shell: 0, draws: 0, matchUpIndex: 0 } });

    // 3. Sharding off for the database: opted in again, then returned and disabled as the runbook says.
    await peer.query(await sharding('shard-new-tournaments.sql'));
    await optInTournament(pool, tournamentId);
    // disable-record-sharding.sql refuses while any tournament's shards are its record, changing nothing
    await expect(peer.query(await sharding('disable-record-sharding.sql'))).rejects.toThrow(
      /return-sharded-tournaments\.mjs first/,
    );
    expect((await checkTournament(peer, tournamentId)).database).toEqual({
      shardingEnabled: true,
      newTournamentsSharded: true,
    });
    expect(await returnEveryShardedTournament(pool)).toBe(1);
    await peer.query(await sharding('disable-record-sharding.sql'));
    check = await checkTournament(peer, tournamentId);
    expect(check).toMatchObject({
      layout: 'document',
      problems: [],
      database: { shardingEnabled: false, newTournamentsSharded: false },
    });
    // the database refuses to shard anything now, and mutations succeed
    await expect(optInTournament(pool, tournamentId)).rejects.toThrow(/record sharding is not enabled/);
    expect(await execute([score(matchUpIds[3])])).toMatchObject({ success: true });
    const data = await stored();
    for (const matchUpId of matchUpIds) expect(statusOf(data, matchUpId)).toBe('COMPLETED');
  }, 120_000);
});
