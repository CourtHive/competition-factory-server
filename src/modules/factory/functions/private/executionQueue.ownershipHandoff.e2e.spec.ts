import { PostgresProjectionOutboxStorage } from 'src/storage/postgres/postgres-projection-outbox.storage';
import { PostgresParticipationStorage } from 'src/storage/postgres/postgres-participation.storage';
import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { PostgresCalendarStorage } from 'src/storage/postgres/postgres-calendar.storage';
import { PostgresProviderStorage } from 'src/storage/postgres/postgres-provider.storage';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { readTournamentRows } from 'src/storage/postgres/tournamentRows';
import { withTournamentLock } from 'src/services/tournamentMutex';
import { executionQueue } from './executionQueue';
import { mocksEngine } from 'competition-factory';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * OWNERSHIP HAND-OFF through executionQueue (CFS_OWNER_EPOCH_GRANTS; Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §5).
 * Two storage stacks with their own pools stand in for two CFS processes. B, the new owner, runs a mutation; between
 * B's read and B's save, A, the old owner, commits a write.
 *
 * B claims the tournament BEFORE it reads, so A's late write is fenced: it is never acknowledged, and nothing that was
 * acknowledged is lost. The control is the bug this closes: without the claim before the read, A's write is
 * acknowledged and B's save, made from a read that predates it, replaces it.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- ownershipHandoff
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('ownership hand-off (real Postgres)', () => {
  const schema = 'ownership_handoff_' + randomUUID().replace(/-/g, '');
  const tournamentId = 'ownership-handoff';
  let peer: Pool, poolA: Pool, poolB: Pool;
  let template: any;

  function facadeOn(pool: Pool) {
    const storage = new PostgresTournamentStorage(pool);
    const facade = new TournamentStorageService(
      storage,
      new PostgresProviderStorage(pool),
      new PostgresCalendarStorage(pool),
      new PostgresProjectionOutboxStorage(pool),
      new PostgresParticipationStorage(pool),
    );
    return { storage, facade };
  }
  async function stored() {
    const [row] = await readTournamentRows(peer, [tournamentId]);
    return row?.data;
  }

  /** B's storage: after B's read for the mutation, A commits a write of its own. `claim` false is the old order. */
  function interleaved(b: TournamentStorageService, lateWrite: () => Promise<any>, claim: boolean) {
    let injected: any;
    const storage = Object.create(b) as TournamentStorageService;
    storage.fetchTournamentRecords = async (params: any) => {
      const read = await b.fetchTournamentRecords(params);
      if (!injected) injected = await lateWrite();
      return read;
    };
    if (!claim) (storage as any).claimTournaments = undefined;
    return { storage, lateResult: () => injected };
  }

  async function prepare() {
    await peer.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    const { storage } = facadeOn(poolA);
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(template) })).success).toBe(true);
  }

  const rename = (tournamentName: string) => ({
    tournamentIds: [tournamentId],
    methods: [{ method: 'setTournamentName', params: { tournamentId, tournamentName } }],
  });

  beforeAll(async () => {
    const config = { ...getPostgresConfig(), options: `-c search_path=${schema}` };
    peer = new Pool(config);
    await peer.query(`CREATE SCHEMA ${schema}`);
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
    ])
      await peer.query(
        await readFile(join(__dirname, '../../../../storage/postgres/migrations', `${name}.sql`), 'utf8'),
      );
    await peer.query(
      "INSERT INTO providers(provider_id,organisation_abbreviation,organisation_name,data) VALUES ('p-1','P1','Provider','{}')",
    );
    poolA = new Pool({ ...config, max: 3 });
    poolB = new Pool({ ...config, max: 3 });
    const generated = mocksEngine.generateTournamentRecord({
      nonRandom: 7171,
      tournamentAttributes: { tournamentId, tournamentName: 'Original' },
      drawProfiles: [{ drawSize: 4 }],
    });
    template = generated.tournamentRecord;
    template.parentOrganisation = { organisationId: 'p-1' };
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await poolA?.end();
    await poolB?.end();
    if (peer) {
      await peer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await peer.end();
    }
  });

  for (const claimFirst of [true, false]) {
    it(
      claimFirst
        ? 'the new owner claims before it reads: the old owner’s late write is fenced, so nothing acknowledged is lost'
        : 'CONTROL, claim at save time: the old owner’s late write is acknowledged and then replaced',
      async () => {
        vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
        await prepare();
        const a = facadeOn(poolA);
        const b = facadeOn(poolB);

        // A owns the tournament: its first write claims it.
        expect((await executionQueue(rename('A owns it'), {}, a.facade)).success).toBe(true);

        // A's late write: another field of the record, read and saved by A's own storage.
        const lateWrite = async () => {
          const { tournamentRecord } = await a.storage.findTournamentRecord({ tournamentId });
          tournamentRecord.startDate = '2031-01-01';
          return a.storage.saveTournamentRecord({ tournamentRecord });
        };
        const { storage, lateResult } = interleaved(b.facade, lateWrite, claimFirst);
        expect((await executionQueue(rename('B took over'), {}, storage)).success).toBe(true);

        const record = await stored();
        expect(record.tournamentName).toBe('B took over');
        if (claimFirst) {
          expect(lateResult()).toMatchObject({ fenced: true });
          expect(record.startDate).not.toBe('2031-01-01');
        } else {
          // The bug: A's write was acknowledged, and B's save from an earlier read replaced it.
          expect(lateResult().success).toBe(true);
          expect(record.startDate).not.toBe('2031-01-01');
        }
      },
    );
  }

  for (const refuseQueued of [true, false]) {
    it(
      refuseQueued
        ? 'a command queued at the deposed owner is refused, so the new owner is not fenced back: no bounce'
        : 'CONTROL, queued commands claim: the deposed owner takes the tournament back and fences the new owner',
      async () => {
        vi.stubEnv('CFS_OWNER_EPOCH_GRANTS', 'true');
        await prepare();
        const a = facadeOn(poolA);
        const b = facadeOn(poolB);
        expect((await executionQueue(rename('A owns it'), {}, a.facade)).success).toBe(true);
        // The control claims as before this change: no arrival time reaches the claim.
        const aFacade = Object.create(a.facade) as TournamentStorageService;
        if (!refuseQueued) aFacade.claimTournaments = (ids: string[]) => a.facade.claimTournaments(ids);

        // A command reaches A and queues behind the tournament lock.
        let release!: () => void;
        let locked!: () => void;
        const held = new Promise<void>((done) => (release = done));
        const inLock = new Promise<void>((done) => (locked = done));
        const holder = withTournamentLock([tournamentId], async () => {
          locked();
          await held;
        });
        await inLock;
        const queued = executionQueue(rename('queued at A'), {}, aFacade);

        // Meanwhile B takes the tournament, and the write A had in hand is fenced.
        await b.storage.claimTournaments([tournamentId]);
        const { tournamentRecord } = await a.storage.findTournamentRecord({ tournamentId });
        tournamentRecord.startDate = '2031-01-01';
        expect(await a.storage.saveTournamentRecord({ tournamentRecord })).toMatchObject({ fenced: true });
        release();
        await holder;

        const epoch = async () =>
          Number(
            (await peer.query('SELECT owner_epoch FROM tournaments WHERE tournament_id = $1', [tournamentId])).rows[0]
              .owner_epoch,
          );
        const queuedResult = await queued;
        const next = await executionQueue(rename('B writes next'), {}, b.facade);
        if (refuseQueued) {
          expect(queuedResult).toMatchObject({ fenced: true });
          expect(await epoch()).toBe(2);
          // B is still the owner: its next command is not fenced
          expect(next.success).toBe(true);
          expect((await stored()).tournamentName).toBe('B writes next');
        } else {
          // the bounce: A claimed again for its queued command, and B's next command is fenced
          expect(queuedResult.success).toBe(true);
          expect(await epoch()).toBe(3);
          expect(next).toMatchObject({ fenced: true });
          expect((await stored()).tournamentName).toBe('queued at A');
        }
      },
    );
  }
});
