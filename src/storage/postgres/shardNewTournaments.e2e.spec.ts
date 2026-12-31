import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { storedRecord } from 'src/tests/helpers/storageLayouts';
import { mocksEngine } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * Sharding by default, as production does it, against a REAL Postgres: enable-record-sharding.sql, then
 * shard-new-tournaments.sql. Every tournament created afterwards is sharded from its first write, whichever way it is
 * inserted; nothing existing is converted; the script refuses until sharding is enabled; and a tournament is never
 * refused because of its layout (080).
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in a
 * scratch schema:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardNewTournaments
 */

const RUN = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'shard_new_tournaments_test';
const migration = (file: string) => readFileSync(join(__dirname, 'migrations', file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

const generate = (): any => {
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
    drawProfiles: [{ drawSize: 8 }, { drawSize: 4 }],
    completeAllMatchUps: true,
  });
  tournamentRecord.parentOrganisation = { organisationId: 'owner' };
  return tournamentRecord;
};

d('shard-new-tournaments.sql (real Postgres)', () => {
  let pool: Pool;
  let storage: PostgresTournamentStorage;

  const one = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows[0];
  const sharded = async (id: string) =>
    (await one('SELECT data IS NULL AS sharded FROM tournaments WHERE tournament_id = $1', [id])).sharded;
  const defaultTrigger = async () =>
    Number(
      (
        await one(
          "SELECT count(*) FROM pg_trigger WHERE tgname = 'tournaments_shard_by_default' AND tgrelid = 'tournaments'::regclass",
        )
      ).count,
    );
  const save = async (record: any) => (await storage.saveTournamentRecord({ tournamentRecord: record })).success;

  beforeAll(async () => {
    pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: Number(process.env.PG_PORT) || 5432,
      user: process.env.PG_USER || process.env.USER,
      password: process.env.PG_PASSWORD || '',
      database: process.env.PG_DATABASE || 'courthive',
      options: `-c search_path=${SCHEMA}`,
    });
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
      '080-shard-by-default-never-refuses-a-tournament.sql',
    ]) {
      await pool.query(migration(file));
    }
    storage = new PostgresTournamentStorage(pool as any);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  // In order: each step builds on the state the one before left.
  let existing: any;

  it('refuses, changing nothing, until record sharding is enabled', async () => {
    existing = generate();
    expect(await save(existing)).toBe(true);
    await expect(pool.query(script('shard-new-tournaments.sql'))).rejects.toThrow(/record sharding is not enabled/);
    expect(await defaultTrigger()).toBe(0);
  });

  it('shards every tournament created afterwards, and converts nothing that exists', async () => {
    await pool.query(script('enable-record-sharding.sql'));
    await pool.query(script('shard-new-tournaments.sql'));
    await pool.query(script('shard-new-tournaments.sql')); // idempotent
    expect(await defaultTrigger()).toBe(1);

    expect(await sharded(existing.tournamentId)).toBe(false);
    expect(await storedRecord(pool, existing.tournamentId)).toEqual(existing);

    // Nor does a later save of it: the default acts when a tournament's row is created, never on a write to one.
    existing = { ...structuredClone(existing), tournamentName: 'Saved again' };
    expect(await save(existing)).toBe(true);
    expect(await sharded(existing.tournamentId)).toBe(false);
    expect(await storedRecord(pool, existing.tournamentId)).toEqual(existing);

    const created = generate();
    expect(await save(created)).toBe(true);
    expect(await sharded(created.tournamentId)).toBe(true);
    expect(await storedRecord(pool, created.tournamentId)).toEqual(created);
    expect((await storage.findTournamentRecord({ tournamentId: created.tournamentId })).tournamentRecord).toEqual(
      created,
    );

    // Its later whole-record writes land in its shards.
    const renamed = { ...structuredClone(created), tournamentName: 'Renamed' };
    expect(await save(renamed)).toBe(true);
    expect(await sharded(created.tournamentId)).toBe(true);
    expect(await storedRecord(pool, created.tournamentId)).toEqual(renamed);
    expect((await pool.query('SELECT tournament_id FROM tournament_shard_drift')).rows).toEqual([]);
  });

  it('shards rows a restore inserts directly, as revive-provider.mjs does', async () => {
    const [a, b] = [generate(), generate()];
    await pool.query(`INSERT INTO tournaments (tournament_id, provider_id, data) VALUES ($1, $2, $3), ($4, $5, $6)`, [
      a.tournamentId,
      'owner',
      a,
      b.tournamentId,
      'owner',
      b,
    ]);
    for (const record of [a, b]) {
      expect(await sharded(record.tournamentId)).toBe(true);
      expect(await storedRecord(pool, record.tournamentId)).toEqual(record);
    }
  });

  it('never refuses a new tournament when sharding was removed by hand with the default trigger left behind', async () => {
    await pool.query('DROP TRIGGER tournaments_shard_authority ON tournaments');
    const created = generate();
    expect(await save(created)).toBe(true);
    expect(await sharded(created.tournamentId)).toBe(false);
    expect(await storedRecord(pool, created.tournamentId)).toEqual(created);
  });

  it('is removed first by disable-record-sharding.sql', async () => {
    await pool.query(script('enable-record-sharding.sql'));
    // disable-record-sharding.sql refuses while any tournament's shards are its record. Returning them is
    // return-sharded-tournaments.mjs's job (shardsAreTheRecord.e2e.spec.ts); here they are simply deleted.
    await pool.query('DELETE FROM tournaments WHERE data IS NULL');
    await pool.query(script('disable-record-sharding.sql'));
    expect(await defaultTrigger()).toBe(0);
  });
});
