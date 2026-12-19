import { checkTournament, optInTournament, revertTournament } from './shardingOperator';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { mocksEngine } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * The operator path (program item 1.7) against a REAL Postgres: one tournament opted in to `sharded`, checked, and
 * reverted to `document` by shardingOperator.ts, the module src/scripts/sharding/shard-tournament.mjs drives. The exit
 * evidence the program asks for: a round trip of a large record, both directions, each verified against the whole
 * record; a planted drift that `check` reports and that stops a revert from changing anything.
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in
 * a scratch schema:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- shardingOperator
 */

const RUN = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'sharding_operator_17_test';
const migration = (file: string) => readFileSync(join(__dirname, 'migrations', file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

/** A large generated record: six events, singles and doubles, elimination, round robin and feed-in, all scored. */
function largeRecord(tournamentId: string): any {
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
    nonRandom: 17,
    tournamentAttributes: { tournamentId },
    participantsProfile: { participantsCount: 400 },
    drawProfiles: [
      { drawSize: 128 },
      { drawSize: 128, eventName: 'Second' },
      { drawSize: 64 },
      { drawSize: 32, drawType: 'ROUND_ROBIN' },
      { drawSize: 64, eventType: 'DOUBLES' },
      { drawSize: 32, drawType: 'FEED_IN_CHAMPIONSHIP' },
    ],
    completeAllMatchUps: true,
  });
  tournamentRecord.parentOrganisation = { organisationId: 'owner' };
  return tournamentRecord;
}

function smallRecord(tournamentId: string): any {
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
    tournamentAttributes: { tournamentId },
    drawProfiles: [{ drawSize: 8 }, { drawSize: 4 }],
    completeAllMatchUps: true,
  });
  return tournamentRecord;
}

d('sharding operator path (real Postgres)', () => {
  let pool: Pool;
  let storage: PostgresTournamentStorage;

  const one = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows[0];
  const stored = async (id: string) => (await one('SELECT data FROM tournaments WHERE tournament_id = $1', [id])).data;
  const row = (id: string) =>
    one('SELECT updated_at, owner_epoch::text AS owner_epoch FROM tournaments WHERE tournament_id = $1', [id]);
  const save = async (record: any) =>
    expect((await storage.saveTournamentRecord({ tournamentRecord: structuredClone(record) })).success).toBe(true);
  const read = async (id: string) => (await storage.findTournamentRecord({ tournamentId: id })).tournamentRecord;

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
      '072-match-up-index-lock-free.sql',
      '078-tournament-owner-process.sql',
      '079-tournament-updated-at-advances.sql',
    ])
      await pool.query(migration(file));
    storage = new PostgresTournamentStorage(pool as any);
  }, 60_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  it('refuses to opt in until enable-record-sharding.sql has run, and changes nothing', async () => {
    const record = smallRecord('operator-not-enabled');
    await save(record);
    const check = await checkTournament(pool, record.tournamentId);
    expect(check).toMatchObject({ layout: 'document', problems: [], database: { shardingEnabled: false } });
    await expect(optInTournament(pool, record.tournamentId)).rejects.toThrow(/record sharding is not enabled/);
    expect(await stored(record.tournamentId)).toEqual(record);
    expect((await checkTournament(pool, record.tournamentId)).layout).toBe('document');
  });

  it('check reports a tournament that does not exist', async () => {
    const check = await checkTournament(pool, 'operator-nobody');
    expect(check.layout).toBe('missing');
    expect(check.problems).toEqual(['tournament not found']);
    await expect(optInTournament(pool, 'operator-nobody')).rejects.toThrow(/tournament not found/);
    await expect(revertTournament(pool, 'operator-nobody')).rejects.toThrow(/tournament not found/);
  });

  describe('with record sharding enabled', () => {
    beforeAll(async () => {
      await pool.query(script('enable-record-sharding.sql'));
    });

    it('round-trips a large record document → sharded → document, equal to the whole record each way', async () => {
      const record = largeRecord('operator-large');
      const draws = record.events.flatMap((event: any) => event.drawDefinitions);
      expect(Buffer.byteLength(JSON.stringify(record))).toBeGreaterThan(1_000_000);
      expect(draws.length).toBe(6);
      await save(record);
      const original = await row(record.tournamentId);

      // a dry run verifies the switch and rolls it back
      const rehearsal = await optInTournament(pool, record.tournamentId, { dryRun: true });
      expect(rehearsal).toMatchObject({ outcome: 'rolled-back', before: 'document' });
      expect(rehearsal.check).toMatchObject({ layout: 'sharded', problems: [] });
      expect(await stored(record.tournamentId)).toEqual(record);
      expect((await checkTournament(pool, record.tournamentId)).rows).toEqual({
        shell: 0,
        participantsRow: 0,
        draws: 0,
        matchUpIndex: 0,
        layoutRow: 0,
      });

      const optedIn = await optInTournament(pool, record.tournamentId);
      expect(optedIn).toMatchObject({ outcome: 'changed', before: 'document' });
      expect(optedIn.check).toMatchObject({
        layout: 'sharded',
        shardsAreTheRecord: true,
        drift: false,
        problems: [],
        rows: { shell: 1, participantsRow: 1, draws: 6, layoutRow: 1 },
        record: { events: 6, draws: 6 },
      });
      expect(optedIn.check.rows.matchUpIndex).toBe(optedIn.check.record?.matchUps);
      expect(optedIn.check.record?.matchUps).toBeGreaterThan(400);
      expect(await stored(record.tournamentId)).toBeNull();
      // the whole record, read from the shards, is the original
      expect(await read(record.tournamentId)).toEqual(record);
      // the switch does not move the row's time (a client's serverUpdatedAt stays current) or its owner
      expect(await row(record.tournamentId)).toEqual(original);
      // asking again changes nothing
      expect((await optInTournament(pool, record.tournamentId)).outcome).toBe('unchanged');

      const rehearsedRevert = await revertTournament(pool, record.tournamentId, { dryRun: true });
      expect(rehearsedRevert).toMatchObject({ outcome: 'rolled-back', before: 'sharded' });
      expect(rehearsedRevert.check).toMatchObject({ layout: 'document', problems: [] });
      expect(await stored(record.tournamentId)).toBeNull();

      const reverted = await revertTournament(pool, record.tournamentId);
      expect(reverted).toMatchObject({ outcome: 'changed', before: 'sharded' });
      expect(reverted.check).toMatchObject({
        layout: 'document',
        problems: [],
        rows: { shell: 0, participantsRow: 0, draws: 0, matchUpIndex: 0, layoutRow: 0 },
      });
      expect(await stored(record.tournamentId)).toEqual(record);
      expect(await row(record.tournamentId)).toEqual(original);
      expect((await revertTournament(pool, record.tournamentId)).outcome).toBe('unchanged');
    }, 120_000);

    it('keeps a change made while sharded through the revert: the document is the shards’ record, not the old one', async () => {
      const record = smallRecord('operator-changed');
      await save(record);
      await optInTournament(pool, record.tournamentId);
      const changed = structuredClone(record);
      changed.tournamentName = 'Renamed while sharded';
      changed.events[0].drawDefinitions[0].drawName = 'Renamed draw';
      await save(changed); // a whole-record save of a sharded tournament goes into its shards
      expect(await stored(record.tournamentId)).toBeNull();
      await revertTournament(pool, record.tournamentId);
      expect(await stored(record.tournamentId)).toEqual(changed);
    });

    describe('planted drift', () => {
      const plant = async (id: string, sql: string) => {
        const record = smallRecord(id);
        await save(record);
        await optInTournament(pool, id);
        expect((await checkTournament(pool, id)).problems).toEqual([]);
        await pool.query(sql, [id]);
        return record;
      };

      it('a draw row whose body names another draw: check fails, and revert changes nothing', async () => {
        await plant(
          'operator-drift-draw',
          `UPDATE draw_definitions SET draw = jsonb_set(draw, '{drawId}', '"elsewhere"')
            WHERE tournament_id = $1 AND ord = 0 AND event_ord = 0`,
        );
        const check = await checkTournament(pool, 'operator-drift-draw');
        expect(check.drift).toBe(true);
        expect(check.problems.join('\n')).toMatch(/tournament_shard_drift/);
        await expect(revertTournament(pool, 'operator-drift-draw')).rejects.toThrow();
        expect((await checkTournament(pool, 'operator-drift-draw')).layout).toBe('sharded');
        expect(await stored('operator-drift-draw')).toBeNull();
      });

      it('a missing participants row: check fails, and revert changes nothing', async () => {
        await plant('operator-drift-roster', 'DELETE FROM tournament_rosters WHERE tournament_id = $1');
        const check = await checkTournament(pool, 'operator-drift-roster');
        expect(check.drift).toBe(true);
        expect(check.problems.join('\n')).toMatch(/cannot read the whole record|participants/);
        await expect(revertTournament(pool, 'operator-drift-roster')).rejects.toThrow(/participants row/);
        expect((await checkTournament(pool, 'operator-drift-roster')).layout).toBe('sharded');
      });

      it('a match_up_index that has lost a matchUp: the drift view misses it, check does not', async () => {
        await plant(
          'operator-drift-index',
          'DELETE FROM match_up_index WHERE match_up_id = (SELECT min(match_up_id) FROM match_up_index WHERE tournament_id = $1)',
        );
        const check = await checkTournament(pool, 'operator-drift-index');
        expect(check.drift).toBe(false);
        expect(check.problems).toEqual([
          expect.stringMatching(/^match_up_index: 1 matchUp\(s\) missing, 0 not in any draw/),
        ]);
        // the rows themselves are whole, so the revert verifies and goes through
        await revertTournament(pool, 'operator-drift-index');
        expect((await checkTournament(pool, 'operator-drift-index')).problems).toEqual([]);
      });

      it('shard rows left behind by a document tournament: check fails', async () => {
        const record = smallRecord('operator-stray');
        await save(record);
        await pool.query(
          `INSERT INTO tournament_shells (tournament_id, shell, cache_revision) VALUES ($1, '{}'::jsonb, gen_random_uuid())`,
          [record.tournamentId],
        );
        const check = await checkTournament(pool, record.tournamentId);
        expect(check.layout).toBe('document');
        expect(check.problems).toEqual(['a document tournament with shard rows left behind']);
        await pool.query('DELETE FROM tournament_shells WHERE tournament_id = $1', [record.tournamentId]);
      });
    });

    it('control: check finds nothing on a clean sharded tournament and a clean document one', async () => {
      const sharded = smallRecord('operator-clean-sharded');
      const document = smallRecord('operator-clean-document');
      await save(sharded);
      await save(document);
      await optInTournament(pool, sharded.tournamentId);
      expect((await checkTournament(pool, sharded.tournamentId)).problems).toEqual([]);
      expect((await checkTournament(pool, document.tournamentId)).problems).toEqual([]);
    });
  });
});
