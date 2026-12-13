import { mocksEngine, tournamentEngine } from 'competition-factory';
import { resolveTieFormat } from '@courthive/competition-catalogue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

import { returnEveryShardedTournament, returnTournamentToDocument } from './returnToDocument';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { readTournamentRows } from './tournamentRows';
import { installDualWriteLayout, setDualWriteLayout } from './testing/dualWriteLayout';

/**
 * Optional record sharding (migrations 062, 068 and 071, and src/scripts/sharding), against a REAL Postgres.
 *
 * What it proves: sharding stays off until an operator enables it; a tournament set to `sharded` is a shell, one
 * participants row and one row per draw, each equal to its part of the record, and the server reads them back to the
 * record byte for byte, for every draw type the factory generates (round robin groups, TEAM tieMatchUps, AD_HOC,
 * absent keys); every later write keeps the rows equal and touches only the rows that changed; the match_up_index
 * holds every matchUp; deleting the tournament or returning it to `document` drops its shards; and a `document`
 * tournament is never sharded, trigger or not.
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in a
 * scratch schema, so no real `tournaments` row is in reach:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- storageShards
 */

const RUN = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'storage_shards_062_test';
const migration = (file: string) => readFileSync(join(__dirname, 'migrations', file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

const generate = (drawProfiles: any[], extra: any = {}) =>
  mocksEngine.generateTournamentRecord({ drawProfiles, completeAllMatchUps: true, ...extra }).tournamentRecord;

const RECORDS: Record<string, () => any> = {
  elimination: () => generate([{ drawSize: 16 }, { drawSize: 8, drawType: 'FEED_IN_CHAMPIONSHIP' }]),
  roundRobinWithPlayoff: () => generate([{ drawSize: 16, drawType: 'ROUND_ROBIN_WITH_PLAYOFF' }]),
  team: () => generate([{ drawSize: 4, eventType: 'TEAM', tieFormat: resolveTieFormat('COLLEGE_D3') }]),
  adHoc: () => generate([{ drawSize: 8, drawType: 'AD_HOC', automated: true, roundsCount: 2 }]),
  doubles: () => generate([{ drawSize: 8, eventType: 'DOUBLES' }]),
};

d('optional record sharding, dual-write (real Postgres)', () => {
  let pool: Pool;
  let storage: PostgresTournamentStorage;

  const one = async (sql: string, params: any[] = []) => (await pool.query(sql, params)).rows[0];
  const drift = async () => (await pool.query('SELECT tournament_id FROM tournament_shard_drift')).rows;
  // The record as every whole-record read returns it: the rows, read separately and placed by the server.
  const reassembled = async (id: string) => (await readTournamentRows(pool, [id]))[0]?.data;
  const shardCount = async (id: string) =>
    one(
      `SELECT (SELECT count(*)::int FROM tournament_shells WHERE tournament_id = $1) AS shells,
              (SELECT count(*)::int FROM draw_definitions WHERE tournament_id = $1) AS draws,
              (SELECT count(*)::int FROM tournament_rosters WHERE tournament_id = $1) AS participants,
              (SELECT count(*)::int FROM match_up_index WHERE tournament_id = $1) AS match_ups`,
      [id],
    );
  const save = async (tournamentRecord: any) => {
    const result: any = await storage.saveTournamentRecord({ tournamentRecord });
    expect(result.success).toBe(true);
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
      '042-add-tournament-owner-epoch.sql',
      '061-tournament-storage-layout.sql',
      '062-tournament-shards.sql',
      '067-shard-cache-revisions.sql',
      '068-shards-are-the-record.sql',
      '071-shard-participants-row.sql',
      '072-match-up-index-lock-free.sql',
    ]) {
      await pool.query(migration(file));
    }
    storage = new PostgresTournamentStorage(pool as any);
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  it('071 and 072 are idempotent', async () => {
    await pool.query(migration('071-shard-participants-row.sql'));
    await pool.query(migration('072-match-up-index-lock-free.sql'));
  });

  it('refuses to shard a tournament until sharding is enabled', async () => {
    const record = RECORDS.elimination();
    await save(record);
    await expect(
      pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]),
    ).rejects.toThrow(/record sharding is not enabled/);
    expect(await shardCount(record.tournamentId)).toEqual({ shells: 0, draws: 0, participants: 0, match_ups: 0 });
  });

  describe('with sharding enabled', () => {
    beforeAll(async () => {
      await pool.query(script('enable-record-sharding.sql'));
      await pool.query(script('enable-record-sharding.sql')); // idempotent
    });

    it.each(Object.keys(RECORDS))('%s: reassembles to its record, and indexes every matchUp', async (name) => {
      const record = RECORDS[name]();
      await save(record);
      const { set_tournament_storage_layout } = await one("SELECT set_tournament_storage_layout($1, 'sharded')", [
        record.tournamentId,
      ]);
      expect(set_tournament_storage_layout).toBe('sharded');
      expect(await reassembled(record.tournamentId)).toEqual(record);

      tournamentEngine.setState(record);
      const matchUps: any[] = tournamentEngine.allTournamentMatchUps({ inContext: false }).matchUps ?? [];
      // not vacuous: the TEAM record's collection lines (tieMatchUps) are among those indexed
      if (name === 'team') expect(matchUps.filter(({ collectionId }: any) => collectionId).length).toBeGreaterThan(0);
      const matchUpIds = matchUps.map(({ matchUpId }: any) => matchUpId).sort();
      const indexed = (
        await pool.query('SELECT match_up_id FROM match_up_index WHERE tournament_id = $1 ORDER BY match_up_id', [
          record.tournamentId,
        ])
      ).rows.map(({ match_up_id }) => match_up_id);
      expect(indexed.length).toBeGreaterThan(0);
      expect(indexed).toEqual(matchUpIds);
      expect(await drift()).toEqual([]);
    });

    it('absent and empty arrays reassemble as they were', async () => {
      const bare = { tournamentId: 'bare', parentOrganisation: { organisationId: 'p' } };
      const empty = { ...bare, tournamentId: 'empty', participants: [], events: [{ eventId: 'e' }] };
      for (const record of [bare, empty]) {
        await save(record);
        await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
        expect(await reassembled(record.tournamentId)).toEqual(record);
      }
      expect(await drift()).toEqual([]);
    });

    it('a later save keeps the shards equal and rewrites only the draw that changed', async () => {
      const record = RECORDS.elimination();
      await save(record);
      await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
      const versions = async () =>
        (
          await pool.query(
            `SELECT 'draw:' || draw_id AS k, xmin::text AS v FROM draw_definitions WHERE tournament_id = $1
             UNION ALL SELECT 'participants', xmin::text FROM tournament_rosters WHERE tournament_id = $1`,
            [record.tournamentId],
          )
        ).rows.reduce((acc, { k, v }) => ({ ...acc, [k]: v }), {});
      const before = await versions();

      tournamentEngine.setState(record);
      const [drawA] = record.events[0].drawDefinitions;
      // the final: nothing depends on it, so its score can be removed
      const target: any = (tournamentEngine.allTournamentMatchUps({ inContext: true }).matchUps ?? [])
        .filter(({ drawId }: any) => drawId === drawA.drawId)
        .sort((a: any, b: any) => b.roundNumber - a.roundNumber)[0];
      let result: any = tournamentEngine.setMatchUpStatus({
        matchUpId: target.matchUpId,
        drawId: drawA.drawId,
        outcome: { matchUpStatus: 'TO_BE_PLAYED' },
      });
      expect(result.success).toBe(true);
      result = tournamentEngine.getTournament();
      await save(result.tournamentRecord);

      expect(await reassembled(record.tournamentId)).toEqual(result.tournamentRecord);
      expect(await drift()).toEqual([]);
      const after = await versions();
      const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
      expect(changed).toEqual([`draw:${drawA.drawId}`]);
    });

    it('keeping match_up_index in step locks no row whose matchUp did not move (072)', async () => {
      const record = RECORDS.elimination();
      await save(record);
      await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
      // A row lock (ON CONFLICT DO UPDATE takes one before its WHERE is checked) stamps the row's xmax.
      const index = async () =>
        one(
          `SELECT count(*)::int AS rows, count(*) FILTER (WHERE xmax::text <> '0')::int AS locked
             FROM match_up_index WHERE tournament_id = $1`,
          [record.tournamentId],
        );
      const indexed = await index();
      expect(indexed.rows).toBeGreaterThan(0);
      expect(indexed.locked).toBe(0);

      // a whole-record save goes through shard_tournament
      tournamentEngine.setState(record);
      const [drawA] = record.events[0].drawDefinitions;
      const target: any = (tournamentEngine.allTournamentMatchUps({ inContext: true }).matchUps ?? [])
        .filter(({ drawId }: any) => drawId === drawA.drawId)
        .sort((a: any, b: any) => b.roundNumber - a.roundNumber)[0];
      const result: any = tournamentEngine.setMatchUpStatus({
        matchUpId: target.matchUpId,
        drawId: drawA.drawId,
        outcome: { matchUpStatus: 'TO_BE_PLAYED' },
      });
      expect(result.success).toBe(true);
      await save(tournamentEngine.getTournament().tournamentRecord);
      expect(await index()).toEqual(indexed);

      // a partial save's draw write goes through index_tournament_draw_match_ups
      await pool.query(
        `SELECT index_tournament_draw_match_ups($1,
                  (SELECT jsonb_agg(jsonb_build_object('event_ord', event_ord, 'ord', ord, 'event_id', event_id,
                                                       'draw_id', draw_id, 'draw', draw))
                     FROM draw_definitions WHERE tournament_id = $1),
                  ARRAY[$2])`,
        [record.tournamentId, drawA.drawId],
      );
      expect(await index()).toEqual(indexed);
      expect(await drift()).toEqual([]);
    });

    it('fetchMatchUpDraws answers from the index for a sharded tournament only', async () => {
      const sharded = RECORDS.elimination();
      const plain = RECORDS.elimination();
      for (const record of [sharded, plain]) await save(record);
      await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [sharded.tournamentId]);

      const idsOf = (record: any) => {
        tournamentEngine.setState(record);
        return (tournamentEngine.allTournamentMatchUps({ inContext: true }).matchUps ?? []).map(
          ({ matchUpId, drawId, eventId }: any) => ({ matchUpId, drawId, eventId }),
        );
      };
      const ids = idsOf(sharded);
      const [first, last] = [ids[0], ids[ids.length - 1]];
      expect(first.drawId).not.toEqual(last.drawId); // two draws, so the draw is read per matchUp
      expect(
        await storage.fetchMatchUpDraws({
          tournamentId: sharded.tournamentId,
          matchUpIds: [first.matchUpId, last.matchUpId, 'not-a-matchUp'],
        }),
      ).toEqual({
        [first.matchUpId]: { drawId: first.drawId, eventId: first.eventId },
        [last.matchUpId]: { drawId: last.drawId, eventId: last.eventId },
      });

      // a document tournament has no index: the caller resolves from the record
      const [plainMatchUp] = idsOf(plain);
      expect(
        await storage.fetchMatchUpDraws({ tournamentId: plain.tournamentId, matchUpIds: [plainMatchUp.matchUpId] }),
      ).toEqual({});
      await returnTournamentToDocument(pool, sharded.tournamentId);
      expect(
        await storage.fetchMatchUpDraws({ tournamentId: sharded.tournamentId, matchUpIds: [first.matchUpId] }),
      ).toEqual({});
    });

    it('fetchStoredDrawIds reads a sharded tournament from its draw rows', async () => {
      const record = RECORDS.elimination();
      await save(record);
      await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
      const drawIds = record.events.flatMap((event: any) => event.drawDefinitions.map((draw: any) => draw.drawId));
      const stored = await storage.fetchStoredDrawIds({ tournamentIds: [record.tournamentId] });
      expect(stored[record.tournamentId].sort()).toEqual(drawIds.sort());
    });

    it('a document tournament is never sharded', async () => {
      const record = RECORDS.doubles();
      await save(record);
      await save({ ...record, tournamentName: 'renamed' });
      expect(await shardCount(record.tournamentId)).toEqual({ shells: 0, draws: 0, participants: 0, match_ups: 0 });
    });

    it('returning to document, or deleting the tournament, drops its shards', async () => {
      const kept = RECORDS.adHoc();
      const deleted = RECORDS.adHoc();
      for (const record of [kept, deleted]) {
        await save(record);
        await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
        expect((await shardCount(record.tournamentId)).shells).toBe(1);
      }

      await returnTournamentToDocument(pool, kept.tournamentId);
      expect(await shardCount(kept.tournamentId)).toEqual({ shells: 0, draws: 0, participants: 0, match_ups: 0 });
      expect(await storage.fetchStorageLayouts({ tournamentIds: [kept.tournamentId] })).toEqual({
        [kept.tournamentId]: 'document',
      });

      await storage.removeTournamentRecords({ tournamentId: deleted.tournamentId });
      expect(await shardCount(deleted.tournamentId)).toEqual({ shells: 0, draws: 0, participants: 0, match_ups: 0 });
      expect(
        (
          await one('SELECT count(*)::int AS n FROM tournament_storage_layout WHERE tournament_id = $1', [
            deleted.tournamentId,
          ])
        ).n,
      ).toBe(0);
    });

    it('the drift view catches shards that disagree with their record (dual-write)', async () => {
      // Only where `data` is still written is there a record to compare the rows with; a tournament whose shards are
      // its record is checked for consistent rows instead (shardsAreTheRecord.e2e.spec.ts).
      const record = RECORDS.elimination();
      await save(record);
      await installDualWriteLayout(pool);
      await setDualWriteLayout(pool, record.tournamentId);
      await pool.query(
        'UPDATE tournament_shells SET shell = shell || \'{"tournamentName":"tampered"}\' WHERE tournament_id = $1',
        [record.tournamentId],
      );
      expect(await drift()).toEqual([{ tournament_id: record.tournamentId }]);
      await save(record); // the next write re-derives the shell
      expect(await drift()).toEqual([]);
    });

    it('disabling returns every tournament to document and removes the trigger', async () => {
      await returnEveryShardedTournament(pool);
      await pool.query(script('disable-record-sharding.sql'));
      expect((await one("SELECT count(*)::int AS n FROM tournament_storage_layout WHERE layout = 'sharded'")).n).toBe(
        0,
      );
      expect((await one('SELECT count(*)::int AS n FROM tournament_shells')).n).toBe(0);
      expect(
        (
          await one(
            // this schema's table: pg_trigger spans the database, where another schema may have sharding on
            "SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'tournaments_shard_sync' AND tgrelid = 'tournaments'::regclass AND NOT tgisinternal",
          )
        ).n,
      ).toBe(0);
    });
  });
});
