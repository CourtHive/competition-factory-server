import { PostgresTournamentStorage, TOURNAMENT_CHANGED_SINCE_READ } from './postgres-tournament.storage';
import { mocksEngine } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * A conditional whole-record save (`expectedServerUpdatedAt`) decides in the statement that writes, against a REAL
 * Postgres, on both storage layouts. The service also checks the stored time before it writes, but only inside its own
 * process's lock: a save another process makes between that check and this write must be refused, never overwritten.
 * Here a second storage instance (its own pool, as a second process would have) writes between the caller's read and
 * its save, which is exactly that interleaving.
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in a
 * scratch schema:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- conditionalSave
 */

const RUN = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'conditional_save_test';
const migration = (file: string) => readFileSync(join(__dirname, 'migrations', file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

const poolFor = () =>
  new Pool({
    host: process.env.PG_HOST || 'localhost',
    port: Number(process.env.PG_PORT) || 5432,
    user: process.env.PG_USER || process.env.USER,
    password: process.env.PG_PASSWORD || '',
    database: process.env.PG_DATABASE || 'courthive',
    options: `-c search_path=${SCHEMA}`,
  });

const generate = (): any => {
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({ drawProfiles: [{ drawSize: 4 }] });
  tournamentRecord.parentOrganisation = { organisationId: 'owner' };
  return tournamentRecord;
};

d('conditional whole-record save (real Postgres)', () => {
  let pool: Pool;
  let otherPool: Pool;
  let storage: PostgresTournamentStorage;
  let otherProcess: PostgresTournamentStorage;

  const one = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows[0];
  const serverUpdatedAt = async (id: string) =>
    ((await storage.fetchTournamentUpdatedAt({ tournamentId: id })) as any).serverUpdatedAt;
  const named = (record: any, tournamentName: string) => ({ ...structuredClone(record), tournamentName });
  const readBack = async (id: string) => (await storage.findTournamentRecord({ tournamentId: id })).tournamentRecord;

  beforeAll(async () => {
    pool = poolFor();
    otherPool = poolFor();
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    for (const file of [
      '001-initial-schema.sql',
      '039-add-projection-outbox.sql',
      '042-add-tournament-owner-epoch.sql',
      '061-tournament-storage-layout.sql',
      '062-tournament-shards.sql',
      '067-shard-cache-revisions.sql',
      '068-shards-are-the-record.sql',
      '071-shard-participants-row.sql',
      '079-tournament-updated-at-advances.sql',
    ]) {
      await pool.query(migration(file));
    }
    await pool.query(script('enable-record-sharding.sql'));
    storage = new PostgresTournamentStorage(pool as any);
    otherProcess = new PostgresTournamentStorage(otherPool as any);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
    await otherPool?.end();
  });

  describe.each(['document', 'sharded'] as const)('%s layout', (layout) => {
    let record: any;

    beforeEach(async () => {
      record = generate();
      expect((await storage.saveTournamentRecord({ tournamentRecord: record })).success).toBe(true);
      if (layout === 'sharded')
        await one('SELECT set_tournament_storage_layout($1, $2)', [record.tournamentId, 'sharded']);
      const row = await one('SELECT data IS NULL AS sharded FROM tournaments WHERE tournament_id = $1', [
        record.tournamentId,
      ]);
      expect(row.sharded).toBe(layout === 'sharded');
    });

    it('refuses a save whose read another process wrote over, and leaves that write in place', async () => {
      const id = record.tournamentId;
      const read = await serverUpdatedAt(id);
      // Another process saves between this caller's read (its check) and its write.
      const landed: any = await otherProcess.saveTournamentRecord({ tournamentRecord: named(record, 'Landed') });
      expect(landed.success).toBe(true);

      const stale: any = await storage.saveTournamentRecord({
        tournamentRecord: named(record, 'Stale'),
        expectedServerUpdatedAt: read,
      });
      expect(stale).toMatchObject({
        error: TOURNAMENT_CHANGED_SINCE_READ,
        conflict: true,
        expectedServerUpdatedAt: read,
        serverUpdatedAt: landed.serverUpdatedAt,
      });
      expect((await readBack(id)).tournamentName).toBe('Landed');

      const current: any = await storage.saveTournamentRecord({
        tournamentRecord: named(record, 'Current'),
        expectedServerUpdatedAt: landed.serverUpdatedAt,
      });
      expect(current.success).toBe(true);
      expect((await readBack(id)).tournamentName).toBe('Current');
    });

    it('matches the time a save answered with, though the row holds microseconds', async () => {
      const id = record.tournamentId;
      let seen = await serverUpdatedAt(id);
      for (const name of ['First', 'Second', 'Third']) {
        const saved: any = await storage.saveTournamentRecord({
          tournamentRecord: named(record, name),
          expectedServerUpdatedAt: seen,
        });
        expect(saved.success).toBe(true);
        seen = saved.serverUpdatedAt;
      }
      expect((await readBack(id)).tournamentName).toBe('Third');
    });

    it('moves the time on for a write in the same millisecond, so a save based on the first is refused', async () => {
      const id = record.tournamentId;
      // The row's time ahead of the clock: the next write's NOW() falls in the same (or an earlier) millisecond.
      await pool.query(
        "UPDATE tournaments SET updated_at = date_trunc('milliseconds', NOW()) + interval '1 minute' WHERE tournament_id = $1",
        [id],
      );
      const read = await serverUpdatedAt(id);
      const landed: any = await otherProcess.saveTournamentRecord({ tournamentRecord: named(record, 'Landed') });
      expect(Date.parse(landed.serverUpdatedAt) - Date.parse(read)).toBe(1);

      const stale: any = await storage.saveTournamentRecord({
        tournamentRecord: named(record, 'Stale'),
        expectedServerUpdatedAt: read,
      });
      expect(stale.conflict).toBe(true);
      expect((await readBack(id)).tournamentName).toBe('Landed');
    });

    it('says fenced, not changed, when a newer owner holds the row', async () => {
      const id = record.tournamentId;
      const read = await serverUpdatedAt(id);
      await pool.query('UPDATE tournaments SET owner_epoch = 5 WHERE tournament_id = $1', [id]);
      const fenced: any = await storage.saveTournamentRecord({
        tournamentRecord: named(record, 'Deposed'),
        expectedServerUpdatedAt: read,
        ownerEpoch: 4,
      });
      expect(fenced.fenced).toBe(true);
      expect(fenced.conflict).toBeUndefined();
      expect((await readBack(id)).tournamentName).toBe(record.tournamentName);
    });

    it('treats null as "must not exist yet"', async () => {
      const refused: any = await storage.saveTournamentRecord({
        tournamentRecord: named(record, 'Second create'),
        expectedServerUpdatedAt: null,
      });
      expect(refused).toMatchObject({ conflict: true, expectedServerUpdatedAt: null });
      expect((await readBack(record.tournamentId)).tournamentName).toBe(record.tournamentName);
    });
  });

  it('creates on a null expectation, and does not recreate a deleted row on an expected time', async () => {
    const record = generate();
    const created: any = await storage.saveTournamentRecord({
      tournamentRecord: record,
      expectedServerUpdatedAt: null,
    });
    expect(created.success).toBe(true);
    await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [record.tournamentId]);
    const gone: any = await storage.saveTournamentRecord({
      tournamentRecord: record,
      expectedServerUpdatedAt: created.serverUpdatedAt,
    });
    expect(gone).toMatchObject({ conflict: true, serverUpdatedAt: null });
    expect(await one('SELECT 1 AS present FROM tournaments WHERE tournament_id = $1', [record.tournamentId])).toBe(
      undefined,
    );
  });

  it('keeps a time set explicitly (079 moves on only a NOW() write)', async () => {
    const record = generate();
    await storage.saveTournamentRecord({ tournamentRecord: record });
    await pool.query("UPDATE tournaments SET updated_at = '2001-01-01T00:00:00Z' WHERE tournament_id = $1", [
      record.tournamentId,
    ]);
    expect(await serverUpdatedAt(record.tournamentId)).toBe('2001-01-01T00:00:00.000Z');
  });

  it('saves unconditionally when no expectation is named, as before', async () => {
    const record = generate();
    await storage.saveTournamentRecord({ tournamentRecord: record });
    await otherProcess.saveTournamentRecord({ tournamentRecord: named(record, 'Landed') });
    const result: any = await storage.saveTournamentRecord({ tournamentRecord: named(record, 'Overwrites') });
    expect(result.success).toBe(true);
    expect((await readBack(record.tournamentId)).tournamentName).toBe('Overwrites');
  });
});
