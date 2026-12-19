import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { returnTournamentToDocument } from './returnToDocument';
import { commandTransaction } from './commandTransaction';
import { getPostgresConfig } from './postgres.config';
import { readTournamentRows } from './tournamentRows';
import { mocksEngine } from 'competition-factory';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * STORAGE FAULTS with two writers on one database (Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md, 1.3). Two storage stacks,
 * each with its own pool and connections, stand in for two CFS processes: what the database refuses is what keeps a
 * second process from losing the first one's update. Each case asserts the invariant and, where it can, a control shows
 * the assertion catches the failure it guards against.
 *
 * Each case runs twice: with the locked read plain, and with it reusing revision-validated bodies from the shard cache
 * (CFS_SHARD_CACHE_WRITE_PATH, program 2.2). With it on, every partial read is preceded by a warming read and must
 * reuse at least one body, so the second run exercises the cached path rather than a cold one.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- storageFaults
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true').each(['off', 'on'] as const)(
  'storage faults with two writers (real Postgres; shard cache write path %s)',
  (writePath) => {
    const schema = 'storage_faults_' + randomUUID().replace(/-/g, '');
    const tournamentId = 'storage-faults';
    let peer: Pool, poolA: Pool, poolB: Pool;
    let a: PostgresTournamentStorage, b: PostgresTournamentStorage;
    let template: any, drawIds: string[], spare: { eventIndex: number; draw: any };

    const footprint = (drawId: string) => ({
      tournament: false,
      shards: ['shell', 'draw', 'drawParticipants'] as any[],
      drawIds: [drawId],
      eventIds: [],
      wholeRecordMethods: [],
    });

    /** A writer's partial read of one draw, and the basis its save must present. */
    async function partialRead(storage: PostgresTournamentStorage, drawId: string) {
      const reader = storage.readerForTournament(tournamentId)!;
      const cache = (storage as any).shardCache;
      const hitsBefore = cache?.writePathCounters().hits ?? 0;
      // write path on: warm the cache with an ordinary read, so the locked read below reuses validated bodies
      if (writePath === 'on') expect((await reader({ footprint: footprint(drawId) })).kind).toBe('partial');
      const result: any = await reader({ footprint: footprint(drawId), authoritative: true });
      expect(result.kind).toBe('partial');
      if (writePath === 'on') expect(cache.writePathCounters().hits).toBeGreaterThan(hitsBefore);
      else expect(cache?.writePathCounters().hits ?? 0).toBe(0);
      const record = result.tournamentRecord;
      const basis = {
        parentRevision: result.parentRevision,
        drawLocations: result.drawLocations,
        eventIds: record.events.map((e: any) => e.eventId),
        loadedFootprint: result.loadedFootprint,
      };
      return { record, basis };
    }

    const drawsOf = (record: any) => (record?.events ?? []).flatMap((e: any) => e.drawDefinitions ?? []);
    const drawIn = (record: any, drawId: string) => drawsOf(record).find((d: any) => d.drawId === drawId);
    const rename = (record: any, drawId: string, drawName: string) => {
      drawIn(record, drawId).drawName = drawName;
      return record;
    };
    async function stored() {
      const [row] = await readTournamentRows(peer, [tournamentId]);
      return row?.data;
    }
    const drift = async () =>
      (await peer.query('SELECT 1 FROM tournament_shard_drift WHERE tournament_id = $1', [tournamentId])).rows.length;
    const revision = async () =>
      (
        await peer.query(
          "SELECT xmin::text || '/' || extract(epoch FROM updated_at)::text AS r FROM tournaments WHERE tournament_id = $1",
          [tournamentId],
        )
      ).rows[0]?.r;

    async function prepare(record = template) {
      await peer.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
      expect((await a.saveTournamentRecord({ tournamentRecord: structuredClone(record) })).success).toBe(true);
      await peer.query("SELECT set_tournament_storage_layout($1, 'sharded')", [tournamentId]);
    }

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
      ])
        await peer.query(await readFile(join(__dirname, 'migrations', `${name}.sql`), 'utf8'));
      await peer.query(await readFile(join(__dirname, '../../scripts/sharding/enable-record-sharding.sql'), 'utf8'));
      // read when a storage is constructed
      vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
      vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', tournamentId);
      vi.stubEnv('CFS_SHARD_CACHE_WRITE_PATH', writePath === 'on' ? 'true' : '');
      poolA = new Pool({ ...config, max: 2 });
      poolB = new Pool({ ...config, max: 2 });
      // the dying-writer case terminates one of A's connections on purpose
      poolA.on('error', () => undefined);
      a = new PostgresTournamentStorage(poolA);
      b = new PostgresTournamentStorage(poolB);

      const generated = mocksEngine.generateTournamentRecord({
        nonRandom: 1313,
        tournamentAttributes: { tournamentId },
        participantsProfile: { participantsCount: 32 },
        eventProfiles: [
          { eventName: 'One', drawProfiles: [{ drawSize: 8 }, { drawSize: 8 }] },
          { eventName: 'Two', drawProfiles: [{ drawSize: 8 }] },
        ],
      });
      const full: any = generated.tournamentRecord;
      full.parentOrganisation = { organisationId: 'p-1' };
      // The third draw starts outside the stored record, so a writer can add a draw no one has read.
      const eventIndex = 1;
      spare = { eventIndex, draw: structuredClone(full.events[eventIndex].drawDefinitions[0]) };
      template = structuredClone(full);
      template.events[eventIndex].drawDefinitions = [];
      drawIds = drawsOf(template).map((d: any) => d.drawId);
      expect(drawIds).toHaveLength(2);
    });

    afterAll(async () => {
      vi.unstubAllEnvs();
      await poolA?.end();
      await poolB?.end();
      if (peer) {
        await peer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await peer.end();
      }
    });

    it('two writers on different draws: the later save is refused as stale, and its retry keeps both changes', async () => {
      await prepare();
      const [first, second] = drawIds;
      const readA = await partialRead(a, first);
      const readB = await partialRead(b, second);

      expect(
        (await a.saveTournamentFootprint({ tournamentRecord: rename(readA.record, first, 'by A'), basis: readA.basis }))
          .success,
      ).toBe(true);
      const refused: any = await b.saveTournamentFootprint({
        tournamentRecord: rename(readB.record, second, 'by B'),
        basis: readB.basis,
      });
      expect(refused).toMatchObject({ retryable: true });
      expect(refused.success).toBeFalsy();
      expect(drawIn(await stored(), second).drawName).not.toBe('by B');

      const retry = await partialRead(b, second);
      expect(
        (
          await b.saveTournamentFootprint({
            tournamentRecord: rename(retry.record, second, 'by B'),
            basis: retry.basis,
          })
        ).success,
      ).toBe(true);
      const record = await stored();
      expect([drawIn(record, first).drawName, drawIn(record, second).drawName]).toEqual(['by A', 'by B']);
      expect(await drift()).toBe(0);
    });

    it('a whole-record save between a partial read and its save: the partial save is refused, and changes nothing', async () => {
      await prepare();
      const [first] = drawIds;
      const readA = await partialRead(a, first);
      const whole = structuredClone(await stored());
      whole.tournamentName = 'renamed by B';
      expect((await b.saveTournamentRecord({ tournamentRecord: whole })).success).toBe(true);

      const before = await stored();
      expect(
        await a.saveTournamentFootprint({ tournamentRecord: rename(readA.record, first, 'by A'), basis: readA.basis }),
      ).toMatchObject({
        retryable: true,
      });
      expect(await stored()).toEqual(before);
      expect(before.tournamentName).toBe('renamed by B');
    });

    it('once ownership moves, the old owner’s whole-record save from a stale read is fenced (control: at an equal epoch it is not)', async () => {
      await prepare();
      const [first] = drawIds;
      // B read the whole record, then lost ownership: A claims the next epoch and writes.
      const staleWhole = structuredClone(await stored());
      await peer.query('UPDATE tournaments SET owner_epoch = 2 WHERE tournament_id = $1', [tournamentId]);
      const readA = await partialRead(a, first);
      expect(
        (
          await a.saveTournamentFootprint({
            tournamentRecord: rename(readA.record, first, 'by A'),
            basis: readA.basis,
            ownerEpoch: 2,
          })
        ).success,
      ).toBe(true);

      expect(
        await b.saveTournamentRecord({ tournamentRecord: structuredClone(staleWhole), ownerEpoch: 1 }),
      ).toMatchObject({ fenced: true });
      expect(drawIn(await stored(), first).drawName).toBe('by A');

      // CONTROL: a whole-record save carries no revision check, so at an equal epoch the stale copy wins and A's change is
      // lost. The fence is the only guard against it, which is why two processes must not write one tournament before
      // ownership grants exist (hive routing design, R1).
      expect(
        (await b.saveTournamentRecord({ tournamentRecord: structuredClone(staleWhole), ownerEpoch: 2 })).success,
      ).toBe(true);
      expect(drawIn(await stored(), first).drawName).not.toBe('by A');
    });

    it('a writer that dies before COMMIT leaves nothing behind (control: the same write committed lands)', async () => {
      for (const commit of [false, true]) {
        await prepare();
        const [first] = drawIds;
        const before = await stored();
        const revisionBefore = await revision();
        const readA = await partialRead(a, first);
        const client = await poolA.connect();
        const backend = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await client.query('BEGIN');
        const saved: any = await commandTransaction.run({ pool: poolA, client, afterCommit: [] }, () =>
          a.saveTournamentFootprint({
            tournamentRecord: rename(readA.record, first, 'died writing'),
            basis: readA.basis,
          }),
        );
        expect(saved.success).toBe(true); // written inside the transaction, not yet committed
        if (commit) {
          await client.query('COMMIT');
          client.release();
          expect(drawIn(await stored(), first).drawName).toBe('died writing');
        } else {
          client.on('error', () => undefined); // the terminated connection reports it
          await peer.query('SELECT pg_terminate_backend($1)', [backend]);
          client.release(true);
          expect(await stored()).toEqual(before);
          expect(await revision()).toBe(revisionBefore);
        }
        expect(await drift()).toBe(0);
      }
    });

    it('a layout switch while a partial mutation is in flight: the partial save is refused, and the document stands', async () => {
      await prepare();
      const [first] = drawIds;
      const readA = await partialRead(a, first);
      await returnTournamentToDocument(poolB, tournamentId);
      const documentNow = await stored();
      const layout = async () =>
        (await peer.query('SELECT layout FROM tournament_storage_layout WHERE tournament_id = $1', [tournamentId]))
          .rows[0]?.layout ?? 'document';
      expect(await layout()).toBe('document');

      let outcome: any;
      try {
        outcome = await a.saveTournamentFootprint({
          tournamentRecord: rename(readA.record, first, 'by A'),
          basis: readA.basis,
        });
      } catch (error) {
        outcome = { thrown: String(error) };
      }
      expect(outcome?.success).toBeFalsy();
      expect(await stored()).toEqual(documentNow);
      expect(await layout()).toBe('document');
    });

    it('a draw added under a partial read: the partial save is refused, and its retry keeps the new draw', async () => {
      await prepare();
      const [first] = drawIds;
      const readA = await partialRead(a, first);
      const whole = structuredClone(await stored());
      whole.events[spare.eventIndex].drawDefinitions = [structuredClone(spare.draw)];
      expect((await b.saveTournamentRecord({ tournamentRecord: whole })).success).toBe(true);

      expect(
        await a.saveTournamentFootprint({ tournamentRecord: rename(readA.record, first, 'by A'), basis: readA.basis }),
      ).toMatchObject({
        retryable: true,
      });
      const retry = await partialRead(a, first);
      expect(
        (await a.saveTournamentFootprint({ tournamentRecord: rename(retry.record, first, 'by A'), basis: retry.basis }))
          .success,
      ).toBe(true);
      const record = await stored();
      expect(drawIn(record, spare.draw.drawId)).toBeDefined();
      expect(drawIn(record, first).drawName).toBe('by A');
      expect(await drift()).toBe(0);
    });

    it('a draw removed under a partial read: the partial save is refused, and its retry does not bring the draw back', async () => {
      await prepare();
      const [first, second] = drawIds;
      const readA = await partialRead(a, first);
      const whole = structuredClone(await stored());
      for (const event of whole.events)
        event.drawDefinitions = (event.drawDefinitions ?? []).filter((d: any) => d.drawId !== second);
      expect((await b.saveTournamentRecord({ tournamentRecord: whole })).success).toBe(true);

      expect(
        await a.saveTournamentFootprint({ tournamentRecord: rename(readA.record, first, 'by A'), basis: readA.basis }),
      ).toMatchObject({
        retryable: true,
      });
      const retry = await partialRead(a, first);
      expect(
        (await a.saveTournamentFootprint({ tournamentRecord: rename(retry.record, first, 'by A'), basis: retry.basis }))
          .success,
      ).toBe(true);
      const record = await stored();
      expect(drawIn(record, second)).toBeUndefined();
      expect(drawIn(record, first).drawName).toBe('by A');
      expect(await drift()).toBe(0);
    });
  },
);
