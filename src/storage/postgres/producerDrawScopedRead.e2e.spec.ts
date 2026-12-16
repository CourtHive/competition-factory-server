import { mocksEngine, type Tournament } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

import { deltasFor, drainDeltaRequests } from '../../modules/factory/projection/deltaProducer';
import { jsonbRoundTrip } from '../../tests/helpers/jsonbRoundTrip';
import { PostgresProjectionOutboxStorage } from './postgres-projection-outbox.storage';
import asyncGlobalState from '../../modules/factory/engines/asyncGlobalState';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { defined } from '../../tests/helpers/defined';

/**
 * Projection-Producer reads a sharded tournament draw-scoped (projectionFootprint.ts): a batch whose intents name
 * draws, and need nothing else of the record, reads the shell, the participants row and those draws, and is fenced on
 * the revision read with them. Against real Postgres with the shard migrations, in a scratch schema.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true pnpm test -- producerDrawScopedRead
 */
describe.skipIf(process.env.STORAGE_LAYOUT_DB_TESTS !== 'true')('Projection-Producer draw-scoped reads', () => {
  const schema = 'producer_read_' + randomUUID().replace(/-/g, '');
  let pool: Pool;
  let storage: PostgresTournamentStorage;
  let outbox: PostgresProjectionOutboxStorage;

  const generated = () =>
    asyncGlobalState.runWithInstanceState(async () => {
      const { tournamentRecord } = mocksEngine.generateTournamentRecord({
        drawProfiles: [{ drawSize: 8 }, { drawSize: 4 }],
        completeAllMatchUps: true,
        nonRandom: 1,
      });
      // nonRandom ids repeat: each case needs a tournament of its own
      return { ...tournamentRecord, tournamentId: randomUUID() } as Tournament;
    });
  const drawIdsOf = (record: Tournament) =>
    (record.events ?? []).flatMap((event) => (event.drawDefinitions ?? []).map((draw) => draw.drawId));
  const store = async (record: Tournament, sharded: boolean) => {
    expect((await storage.saveTournamentRecord({ tournamentRecord: record })).success).toBe(true);
    if (sharded) await pool.query("SELECT set_tournament_storage_layout($1, 'sharded')", [record.tournamentId]);
  };
  const scoreIntents = (record: Tournament, drawId: string) => [
    { kind: 'flattenDraw' as const, tournamentId: record.tournamentId, drawId },
    { kind: 'touchTournament' as const, tournamentId: record.tournamentId },
  ];

  beforeAll(async () => {
    pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: Number(process.env.PG_PORT) || 5432,
      user: process.env.PG_USER || process.env.USER,
      password: process.env.PG_PASSWORD || '',
      database: process.env.PG_DATABASE || 'courthive',
      options: `-c search_path=${schema}`,
    });
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const file of [
      'migrations/001-initial-schema.sql',
      'migrations/042-add-tournament-owner-epoch.sql',
      'migrations/061-tournament-storage-layout.sql',
      'migrations/062-tournament-shards.sql',
      'migrations/067-shard-cache-revisions.sql',
      'migrations/068-shards-are-the-record.sql',
      'migrations/071-shard-participants-row.sql',
      'migrations/073-projection-delta-requests.sql',
      '../../scripts/sharding/enable-record-sharding.sql',
    ]) {
      await pool.query(readFileSync(join(__dirname, file), 'utf8'));
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS projection_queue (
      seq BIGSERIAL PRIMARY KEY, tournament_id TEXT, op TEXT, table_name TEXT, row_key JSONB, row_data JSONB,
      topic TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), snapshot_id TEXT)`);
    storage = new PostgresTournamentStorage(pool);
    outbox = new PostgresProjectionOutboxStorage(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE projection_delta_requests, projection_queue');
  });

  afterAll(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  });

  it('reads only the named draws of a sharded tournament, with the revision, and builds the same deltas', async () => {
    const record = await generated();
    await store(record, true);
    const [named, other] = drawIdsOf(record);

    const scoped = defined(await outbox.readForProjection(record.tournamentId, { drawIds: [named] }));
    const whole = defined(await outbox.readForProjection(record.tournamentId));
    expect(scoped.revision).toEqual(expect.any(String));
    expect(whole.revision).toBeUndefined();
    expect(drawIdsOf(scoped.tournamentRecord)).toEqual([named]);
    expect(drawIdsOf(whole.tournamentRecord)).toEqual([named, other]);
    expect(scoped.tournamentRecord.participants.length).toBe(whole.tournamentRecord.participants.length);

    const intents = scoreIntents(record, named);
    expect(jsonbRoundTrip(await deltasFor(intents, scoped))).toEqual(jsonbRoundTrip(await deltasFor(intents, whole)));
  });

  it('fences a draw-scoped read on its revision: unchanged commits, a save in between refuses', async () => {
    const record = await generated();
    await store(record, true);
    const [named] = drawIdsOf(record);
    const complete = async (source: any) => {
      await outbox.requestDeltas([{ tournamentId: record.tournamentId, intents: scoreIntents(record, named) }]);
      const batch = defined(await outbox.readDeltaRequests(record.tournamentId));
      return outbox.completeDeltas({
        tournamentId: record.tournamentId,
        upToSeq: batch.upToSeq,
        updatedAt: source.updatedAt,
        revision: source.revision,
        deltas: [],
      });
    };

    const fresh = defined(await outbox.readForProjection(record.tournamentId, { drawIds: [named] }));
    expect(await complete(fresh)).toBe('enqueued');

    const stale = defined(await outbox.readForProjection(record.tournamentId, { drawIds: [named] }));
    await storage.saveTournamentRecord({ tournamentRecord: { ...record, tournamentName: 'Saved meanwhile' } });
    expect(await complete(stale)).toBe('changed');
  });

  it('reads a tournament that is not sharded whole, fenced on updated_at as before', async () => {
    const record = await generated();
    await store(record, false);
    const [named, other] = drawIdsOf(record);
    const source = defined(await outbox.readForProjection(record.tournamentId, { drawIds: [named] }));
    expect(source.revision).toBeUndefined();
    expect(drawIdsOf(source.tournamentRecord)).toEqual([named, other]);
  });

  it('drains a draw-scoped batch of a sharded tournament through the fence', async () => {
    const record = await generated();
    await store(record, true);
    const [named] = drawIdsOf(record);
    await outbox.requestDeltas([{ tournamentId: record.tournamentId, intents: scoreIntents(record, named) }]);

    const result = await drainDeltaRequests(outbox);

    expect(result).toMatchObject({ examined: 1, enqueued: 1, failed: 0 });
    const queued = await pool.query('SELECT count(*)::int AS n FROM projection_queue WHERE tournament_id = $1', [
      record.tournamentId,
    ]);
    expect(queued.rows[0].n).toBeGreaterThan(0);
  });
});
