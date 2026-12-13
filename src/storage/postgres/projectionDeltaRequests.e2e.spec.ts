import { mocksEngine } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

import { drainDeltaRequests, OPTIMISTIC_ATTEMPTS } from 'src/modules/factory/projection/deltaProducer';
import { PostgresProjectionOutboxStorage } from './postgres-projection-outbox.storage';
import asyncGlobalState from 'src/modules/factory/engines/asyncGlobalState';

/**
 * Deferred projection deltas against a REAL Postgres (migration 073; Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md 2.7):
 * the request rows join the caller's transaction, the producer's commit is fenced and deletes exactly the rows it
 * covered, and a tournament written faster than a build completes still makes progress under the share lock.
 *
 * In its own scratch schema, like `projectionOutboxFence.e2e.spec.ts`, and behind the same switch:
 *
 *   PROJECTION_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- projectionDeltaRequests
 */

const RUN = process.env.PROJECTION_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'projection_delta_test';

const connection = (extra: Record<string, any> = {}) => ({
  host: process.env.PG_HOST || 'localhost',
  port: Number(process.env.PG_PORT) || 5432,
  user: process.env.PG_USER || process.env.USER,
  password: process.env.PG_PASSWORD || '',
  database: process.env.PG_DATABASE || 'courthive',
  ...extra,
});

d('projection delta requests (real Postgres)', () => {
  let pool: Pool;
  let outbox: PostgresProjectionOutboxStorage;

  const requests = async (tournamentId: string) =>
    (
      await pool.query('SELECT seq::text AS seq, attempts FROM projection_delta_requests WHERE tournament_id = $1', [
        tournamentId,
      ])
    ).rows;
  const queued = async (tournamentId: string) =>
    (
      await pool.query('SELECT table_name, op FROM projection_queue WHERE tournament_id = $1 ORDER BY seq', [
        tournamentId,
      ])
    ).rows;
  const store = async (record: any) =>
    pool.query(
      `INSERT INTO tournaments (tournament_id, data) VALUES ($1, $2)
       ON CONFLICT (tournament_id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [record.tournamentId, record],
    );
  const touch = (tournamentId: string) =>
    pool.query('UPDATE tournaments SET updated_at = clock_timestamp() WHERE tournament_id = $1', [tournamentId]);

  const generated = () =>
    asyncGlobalState.runWithInstanceState(async () => {
      const { tournamentRecord } = mocksEngine.generateTournamentRecord({
        drawProfiles: [{ drawSize: 8 }],
        nonRandom: 1,
      });
      return tournamentRecord;
    });
  const intentsFor = (record: any) => [
    { kind: 'draw', tournamentId: record.tournamentId, drawId: record.events[0].drawDefinitions[0].drawId },
    { kind: 'touchTournament', tournamentId: record.tournamentId },
  ];

  beforeAll(async () => {
    const admin = new Pool(connection());
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await admin.end();
    pool = new Pool(connection({ options: `-c search_path=${SCHEMA}` }));
    await pool.query(
      'CREATE TABLE IF NOT EXISTS tournaments (tournament_id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
    );
    // the layout seam (061): a document tournament's record is its `data`
    await pool.query(readFileSync(join(__dirname, 'migrations', '061-tournament-storage-layout.sql'), 'utf8'));
    await pool.query(readFileSync(join(__dirname, 'migrations', '073-projection-delta-requests.sql'), 'utf8'));
    await pool.query(`CREATE TABLE IF NOT EXISTS projection_queue (
      seq BIGSERIAL PRIMARY KEY, tournament_id TEXT, op TEXT, table_name TEXT, row_key JSONB, row_data JSONB,
      topic TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), snapshot_id TEXT)`);
    process.env.PROJECTION_OUTBOX_ENABLED = 'true';
    outbox = new PostgresProjectionOutboxStorage(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE tournaments, projection_delta_requests, projection_queue');
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it('records intents in the caller’s transaction: a rolled-back mutation leaves none', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await outbox.requestDeltas([{ tournamentId: 't-rollback', intents: [{ kind: 'touchTournament' }] }], { client });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await requests('t-rollback')).toEqual([]);
    await outbox.requestDeltas([
      { tournamentId: 't-a', intents: [{ kind: 'touchTournament', tournamentId: 't-a' }] },
      { tournamentId: 't-b', intents: [] }, // nothing to build: no row
    ]);
    expect(await requests('t-a')).toHaveLength(1);
    expect(await requests('t-b')).toHaveLength(0);
  });

  it('commits through the fence and deletes only the rows the batch read', async () => {
    const record = await generated();
    const id = record.tournamentId;
    await store(record);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    expect(await outbox.pendingDeltaTournaments(10)).toEqual([id]);

    const batch = await outbox.readDeltaRequests(id);
    expect(batch?.intents).toHaveLength(4); // both rows, in seq order
    // A mutation that commits after the batch was read keeps its own row.
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    const source = await outbox.readForProjection(id);
    const outcome = await outbox.completeDeltas({
      tournamentId: id,
      upToSeq: batch!.upToSeq,
      updatedAt: source!.updatedAt,
      deltas: [{ tournamentId: id, op: 'upsert', table: 'tournaments', key: { tournament_id: id }, row: {} }],
    });
    expect(outcome).toBe('enqueued');
    expect(await requests(id)).toHaveLength(1);
    expect(await queued(id)).toHaveLength(1);
  });

  it('refuses a batch whose record changed after it was read, and keeps every row', async () => {
    const record = await generated();
    const id = record.tournamentId;
    await store(record);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    const batch = await outbox.readDeltaRequests(id);
    const source = await outbox.readForProjection(id);
    await touch(id); // a save lands between the read and the fence
    const outcome = await outbox.completeDeltas({
      tournamentId: id,
      upToSeq: batch!.upToSeq,
      updatedAt: source!.updatedAt,
      deltas: [{ tournamentId: id, op: 'upsert', table: 'tournaments', key: { tournament_id: id }, row: {} }],
    });
    expect(outcome).toBe('changed');
    expect(await requests(id)).toHaveLength(1);
    expect(await queued(id)).toHaveLength(0);
  });

  it('drains: builds the rows from the stored record and empties the requests', async () => {
    const record = await generated();
    const id = record.tournamentId;
    await store(record);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    const result = await drainDeltaRequests(outbox);
    expect(result).toMatchObject({ examined: 1, enqueued: 1, failed: 0 });
    const tables = new Set((await queued(id)).map((row) => row.table_name));
    expect(tables.has('draws')).toBe(true);
    expect(tables.has('tournaments')).toBe(true);
    expect(await requests(id)).toEqual([]);
  });

  it('a tournament saved during every optimistic build is built under the share lock instead', async () => {
    const record = await generated();
    const id = record.tournamentId;
    await store(record);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    // Every optimistic read is followed by a save, so every optimistic fence refuses.
    let reads = 0;
    const racing = Object.create(outbox) as PostgresProjectionOutboxStorage;
    racing.readForProjection = async (tournamentId: string) => {
      const source = await outbox.readForProjection(tournamentId);
      reads += 1;
      await touch(tournamentId);
      return source;
    };
    const result = await drainDeltaRequests(racing);
    expect(reads).toBe(OPTIMISTIC_ATTEMPTS);
    expect(result).toMatchObject({ examined: 1, locked: 1, failed: 0 });
    expect((await queued(id)).length).toBeGreaterThan(0);
    expect(await requests(id)).toEqual([]);
  });

  it('the locked build holds off a save of the tournament until it commits', async () => {
    const record = await generated();
    const id = record.tournamentId;
    await store(record);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    const batch = await outbox.readDeltaRequests(id);
    let release!: () => void;
    const building = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const inBuild = new Promise<void>((resolve) => (started = resolve));
    const locked = outbox.completeDeltasLocked({
      tournamentId: id,
      upToSeq: batch!.upToSeq,
      build: async () => {
        started();
        await building;
        return [];
      },
    });
    await inBuild;
    const saver = await pool.connect();
    try {
      await saver.query(`SET lock_timeout = '300ms'`);
      await expect(
        saver.query('UPDATE tournaments SET updated_at = NOW() WHERE tournament_id = $1', [id]),
      ).rejects.toThrow(/lock timeout/);
    } finally {
      saver.release();
    }
    release();
    expect(await locked).toBe('enqueued');
    expect(await requests(id)).toEqual([]);
  });

  it('counts a failed build against the batch and stops offering it after the attempt limit', async () => {
    const record = await generated();
    const id = record.tournamentId;
    await store(record);
    await outbox.requestDeltas([{ tournamentId: id, intents: intentsFor(record) }]);
    const batch = await outbox.readDeltaRequests(id);
    await outbox.recordDeltaFailure(id, batch!.upToSeq, 'build failed');
    await outbox.recordDeltaFailure(id, batch!.upToSeq, 'build failed');
    expect((await requests(id))[0].attempts).toBe(2);
    expect(await outbox.pendingDeltaTournaments(10, 3)).toEqual([id]);
    expect(await outbox.pendingDeltaTournaments(10, 2)).toEqual([]);
  });

  it('a tournament deleted before its batch is built drops the batch', async () => {
    await outbox.requestDeltas([
      { tournamentId: 't-gone', intents: [{ kind: 'touchTournament', tournamentId: 't-gone' }] },
    ]);
    const result = await drainDeltaRequests(outbox);
    expect(result).toMatchObject({ examined: 1, missing: 1 });
    expect(await requests('t-gone')).toEqual([]);
  });
});
