import { PostgresProjectionOutboxStorage } from './postgres-projection-outbox.storage';
import { installDualWriteLayout, setDualWriteLayout } from './testing/dualWriteLayout';
import { returnEveryShardedTournament, returnTournamentToDocument } from './returnToDocument';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { mocksEngine } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * Migration 068 against a REAL Postgres: for a tournament in the `sharded` layout the shard rows are the record and
 * `tournaments.data` is NULL. Every read returns the record from its rows (a shell, one participants row and one row
 * per draw, 071), every whole-record write lands in the shards, the `owner_epoch` fence still stops a deposed writer
 * before it reaches them, and returning to `document` (one tournament, or all of them before
 * disable-record-sharding.sql) puts the record, placed by the server and checked row by row, back into `data`.
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in a
 * scratch schema:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardsAreTheRecord
 */

const RUN = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'shards_are_the_record_068_test';
const migration = (file: string) => readFileSync(join(__dirname, 'migrations', file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

const generate = (): any => {
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
    drawProfiles: [{ drawSize: 8 }, { drawSize: 4 }],
    completeAllMatchUps: true,
  });
  tournamentRecord.parentOrganisation = { organisationId: 'owner' };
  tournamentRecord.extensions = [{ name: 'createdByUserId', value: 'director' }];
  return tournamentRecord;
};

d('shards are the record (real Postgres)', () => {
  let pool: Pool;
  let storage: PostgresTournamentStorage;
  let outbox: PostgresProjectionOutboxStorage;

  const one = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows[0];
  const stored = async (id: string) => (await one('SELECT data FROM tournaments WHERE tournament_id = $1', [id])).data;
  const drift = async () =>
    (await pool.query('SELECT tournament_id FROM tournament_shard_drift ORDER BY 1')).rows.map((r) => r.tournament_id);
  const layout = async (id: string, kind: 'document' | 'sharded') =>
    kind === 'document'
      ? returnTournamentToDocument(pool, id)
      : (await one('SELECT set_tournament_storage_layout($1, $2) AS l', [id, kind])).l;
  const drawRows = async (id: string) =>
    (
      await pool.query(
        'SELECT draw_id, cache_revision FROM draw_definitions WHERE tournament_id = $1 ORDER BY event_ord, ord',
        [id],
      )
    ).rows;
  const save = async (tournamentRecord: any, ownerEpoch = 0) =>
    (await storage.saveTournamentRecord({ tournamentRecord, ownerEpoch })) as any;
  const readsEqual = async (record: any) => {
    const id = record.tournamentId;
    expect((await storage.findTournamentRecord({ tournamentId: id })).tournamentRecord).toEqual(record);
    expect(((await storage.fetchTournamentRecords({ tournamentIds: [id] })) as any).tournamentRecords[id]).toEqual(
      record,
    );
    expect((await outbox.readForProjection(id))?.tournamentRecord).toEqual(record);
    const [metadata] = await storage.fetchTournamentMetadata([id]);
    expect(metadata).toMatchObject({
      tournamentId: id,
      providerId: record.parentOrganisation.organisationId,
      extensions: record.extensions,
    });
  };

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
    ]) {
      await pool.query(migration(file));
    }
    storage = new PostgresTournamentStorage(pool as any);
    outbox = new PostgresProjectionOutboxStorage(pool as any);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  it('071 is idempotent', async () => {
    await pool.query(migration('071-shard-participants-row.sql'));
  });

  it('refuses to make the shards the record until enable-record-sharding.sql has run', async () => {
    const record = generate();
    expect((await save(record)).success).toBe(true);
    // 062's trigger alone is not enough: 068 also needs `data` nullable and the authority trigger.
    await pool.query(`CREATE OR REPLACE TRIGGER tournaments_shard_sync
                        AFTER INSERT OR UPDATE OF data OR DELETE ON tournaments
                        FOR EACH ROW EXECUTE FUNCTION tournaments_shard_sync()`);
    await expect(layout(record.tournamentId, 'sharded')).rejects.toThrow(/record sharding is not enabled/);
    expect(await stored(record.tournamentId)).toEqual(record);
    await pool.query('DROP TRIGGER tournaments_shard_sync ON tournaments');
  });

  describe('with sharding enabled', () => {
    beforeAll(async () => {
      await pool.query(script('enable-record-sharding.sql'));
      await pool.query(script('enable-record-sharding.sql')); // idempotent
      await installDualWriteLayout(pool);
    });

    it('hands the record to the shards: data is NULL and every read returns the record', async () => {
      const record = generate();
      await save(record);
      expect(await layout(record.tournamentId, 'sharded')).toBe('sharded');
      expect(await stored(record.tournamentId)).toBeNull();
      await readsEqual(record);
      expect(await drift()).toEqual([]);
      // Asking again changes nothing.
      expect(await layout(record.tournamentId, 'sharded')).toBe('sharded');
      expect(await stored(record.tournamentId)).toBeNull();
    });

    it('a whole-record save lands in the shards, rewrites only the draw that changed, and moves serverUpdatedAt', async () => {
      const record = generate();
      const first = await save(record);
      await layout(record.tournamentId, 'sharded');
      const before = await drawRows(record.tournamentId);
      expect(before.length).toBe(2);

      record.events[0].drawDefinitions[0].drawName = 'changed';
      record.tournamentName = 'renamed';
      const second = await save(record);
      expect(second.success).toBe(true);
      expect(new Date(second.serverUpdatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(first.serverUpdatedAt).getTime(),
      );
      expect(await stored(record.tournamentId)).toBeNull();
      await readsEqual(record);

      const after = await drawRows(record.tournamentId);
      const changedDrawId = record.events[0].drawDefinitions[0].drawId;
      for (const [index, row] of after.entries()) {
        if (row.draw_id === changedDrawId) expect(row.cache_revision).not.toBe(before[index].cache_revision);
        else expect(row.cache_revision).toBe(before[index].cache_revision);
      }
      expect(await drift()).toEqual([]);
    });

    it('a write by any other path (a script, psql) also lands in the shards', async () => {
      const record = generate();
      await save(record);
      await layout(record.tournamentId, 'sharded');
      const edited = { ...record, tournamentName: 'edited in psql' };
      await pool.query('UPDATE tournaments SET data = $2 WHERE tournament_id = $1', [record.tournamentId, edited]);
      expect(await stored(record.tournamentId)).toBeNull();
      await readsEqual(edited);
    });

    it('the owner_epoch fence stops a deposed writer before it reaches the shards', async () => {
      const record = generate();
      expect((await save(record, 5)).success).toBe(true);
      await layout(record.tournamentId, 'sharded');
      const before = await drawRows(record.tournamentId);

      const stale = structuredClone(record);
      stale.events[0].drawDefinitions[0].drawName = 'written by a deposed owner';
      stale.tournamentName = 'written by a deposed owner';
      const fenced = await save(stale, 4);
      expect(fenced.fenced).toBe(true);

      expect(await drawRows(record.tournamentId)).toEqual(before);
      await readsEqual(record);
      expect(await stored(record.tournamentId)).toBeNull();

      // The current owner still writes.
      record.tournamentName = 'current owner';
      expect((await save(record, 5)).success).toBe(true);
      await readsEqual(record);
    });

    it('returning to document puts the reassembled record back into data and drops the shards', async () => {
      const record = generate();
      await save(record);
      await layout(record.tournamentId, 'sharded');
      record.tournamentName = 'saved while sharded';
      await save(record);

      expect(await layout(record.tournamentId, 'document')).toBe('document');
      expect(await stored(record.tournamentId)).toEqual(record);
      const shells = await one('SELECT count(*)::int AS n FROM tournament_shells WHERE tournament_id = $1', [
        record.tournamentId,
      ]);
      expect(shells.n).toBe(0);
      await readsEqual(record);
      // And the restore flag does not outlive the restore: sharding it again hands the record back to the shards.
      await layout(record.tournamentId, 'sharded');
      expect(await stored(record.tournamentId)).toBeNull();
      await readsEqual(record);
    });

    it('Postgres never builds the record: returning to document without one is refused, and a wrong one too', async () => {
      const record = generate();
      await save(record);
      await layout(record.tournamentId, 'sharded');
      await expect(
        one("SELECT set_tournament_storage_layout($1, 'document') AS l", [record.tournamentId]),
      ).rejects.toThrow(/are its record/);
      const wrong = { ...record, participants: record.participants.slice(1) };
      await expect(
        one("SELECT set_tournament_storage_layout($1, 'document', $2::jsonb) AS l", [record.tournamentId, wrong]),
      ).rejects.toThrow(/does not equal its shards/);
      expect(await stored(record.tournamentId)).toBeNull();
      await readsEqual(record);
    });

    it('a sharded tournament is a shell, one participants row and one row per draw', async () => {
      const record = generate();
      await save(record);
      await layout(record.tournamentId, 'sharded');
      const rows = await one(
        `SELECT (SELECT count(*)::int FROM tournament_shells WHERE tournament_id = $1) AS shells,
                (SELECT count(*)::int FROM tournament_rosters WHERE tournament_id = $1) AS rosters,
                (SELECT count(*)::int FROM draw_definitions WHERE tournament_id = $1) AS draws,
                (SELECT participants FROM tournament_rosters WHERE tournament_id = $1) AS participants`,
        [record.tournamentId],
      );
      expect(rows).toEqual({ shells: 1, rosters: 1, draws: 2, participants: record.participants });
    });

    it('a tournament sharded before 068 (dual-write) keeps data until it is sharded again', async () => {
      const record = generate();
      await save(record);
      await setDualWriteLayout(pool, record.tournamentId);
      expect(await stored(record.tournamentId)).toEqual(record);
      record.tournamentName = 'dual-write save';
      await save(record);
      expect(await stored(record.tournamentId)).toEqual(record);
      expect(await drift()).toEqual([]);

      await layout(record.tournamentId, 'sharded');
      expect(await stored(record.tournamentId)).toBeNull();
      await readsEqual(record);
    });

    it.each([
      [
        'the shell',
        'UPDATE tournament_shells SET shell = shell || \'{"tournamentName": "tampered"}\' WHERE tournament_id = $1',
      ],
      [
        'the participants row',
        'UPDATE tournament_rosters SET participants = participants - 0 WHERE tournament_id = $1',
      ],
      [
        'a draw',
        'UPDATE draw_definitions SET draw = draw || \'{"drawName": "tampered"}\' WHERE tournament_id = $1 AND ord = 0',
      ],
    ])('the drift view finds %s disagreeing with a dual-write record', async (_, tamper) => {
      const dual = generate();
      await save(dual);
      await setDualWriteLayout(pool, dual.tournamentId);
      expect(await drift()).toEqual([]);
      await pool.query(tamper, [dual.tournamentId]);
      expect(await drift()).toEqual([dual.tournamentId]);
      await pool.query('DELETE FROM tournament_storage_layout WHERE tournament_id = $1', [dual.tournamentId]);
      await pool.query('SELECT drop_tournament_shards($1)', [dual.tournamentId]);
      await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [dual.tournamentId]);
      expect(await drift()).toEqual([]);
    });

    it.each([
      ['no shell', 'DELETE FROM tournament_shells WHERE tournament_id = $1'],
      ['no participants row', 'DELETE FROM tournament_rosters WHERE tournament_id = $1'],
      [
        'a draw under the wrong event',
        "UPDATE draw_definitions SET event_id = 'elsewhere' WHERE tournament_id = $1 AND ord = 0",
      ],
      [
        'a draw whose JSON names another draw',
        'UPDATE draw_definitions SET draw = draw || \'{"drawId": "other"}\' WHERE tournament_id = $1 AND ord = 0',
      ],
    ])('the drift view finds a tournament whose shards are its record with %s', async (_, tamper) => {
      const authoritative = generate();
      await save(authoritative);
      await layout(authoritative.tournamentId, 'sharded');
      expect(await drift()).toEqual([]);
      await pool.query(tamper, [authoritative.tournamentId]);
      expect(await drift()).toEqual([authoritative.tournamentId]);
      await pool.query('DELETE FROM tournament_storage_layout WHERE tournament_id = $1', [authoritative.tournamentId]);
      await pool.query('SELECT drop_tournament_shards($1)', [authoritative.tournamentId]);
      await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [authoritative.tournamentId]);
      expect(await drift()).toEqual([]);
    });

    it('returning to document refuses a tournament whose record cannot be reassembled', async () => {
      const record = generate();
      await save(record);
      await layout(record.tournamentId, 'sharded');
      await pool.query('DELETE FROM tournament_shells WHERE tournament_id = $1', [record.tournamentId]);
      await expect(layout(record.tournamentId, 'document')).rejects.toThrow(/has no record/);
      await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [record.tournamentId]);
    });

    it('deleting a tournament whose shards are the record deletes them', async () => {
      const record = generate();
      await save(record);
      await layout(record.tournamentId, 'sharded');
      await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [record.tournamentId]);
      const left = await one(
        `SELECT (SELECT count(*)::int FROM tournament_shells WHERE tournament_id = $1)
              + (SELECT count(*)::int FROM draw_definitions WHERE tournament_id = $1)
              + (SELECT count(*)::int FROM tournament_rosters WHERE tournament_id = $1)
              + (SELECT count(*)::int FROM tournament_storage_layout WHERE tournament_id = $1) AS n`,
        [record.tournamentId],
      );
      expect(left.n).toBe(0);
    });

    it('disabling returns every tournament to document with its record in data, and removes both triggers', async () => {
      const a = generate();
      const b = generate();
      for (const record of [a, b]) {
        await save(record);
        await layout(record.tournamentId, 'sharded');
        record.tournamentName = 'saved while sharded ' + record.tournamentId;
        await save(record);
      }
      // Postgres never builds a record: disabling refuses while any tournament's shards are its record.
      await expect(pool.query(script('disable-record-sharding.sql'))).rejects.toThrow(/run return-sharded-tournaments/);
      expect(await returnEveryShardedTournament(pool)).toBeGreaterThanOrEqual(2);
      await pool.query(script('disable-record-sharding.sql'));
      for (const record of [a, b]) {
        expect(await stored(record.tournamentId)).toEqual(record);
        await readsEqual(record);
      }
      const triggers = await one(
        `SELECT count(*)::int AS n FROM pg_trigger
          WHERE tgrelid = 'tournaments'::regclass
            AND tgname IN ('tournaments_shard_sync', 'tournaments_shard_authority')`,
      );
      expect(triggers.n).toBe(0);
      const sharded = await one("SELECT count(*)::int AS n FROM tournament_storage_layout WHERE layout = 'sharded'");
      expect(sharded.n).toBe(0);
    });
  });
});
