import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

import { drainParticipantDocumentRequests } from 'src/modules/factory/projection/participantDocumentProducer';
import { MAX_DELTAS_PER_STATEMENT, PostgresProjectionOutboxStorage } from './postgres-projection-outbox.storage';
import { drainSnapshotRequests } from 'src/modules/factory/projection/snapshotProducer';

/**
 * The projection outbox's fence and chunking against a REAL Postgres (Mentat/planning/CFS_LARGE_SAVES.md §10, P2/P4).
 *
 * The fence is a property of SQL (`FOR SHARE`, a text compare of `updated_at`) and of transactions, which a mocked pool
 * cannot show. Opt-in like `calendarTournaments.e2e.spec.ts`, and in its own scratch schema, set on every pooled
 * connection, so neither a real `tournaments` nor a real `projection_queue` is ever in reach:
 *
 *   PROJECTION_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- projectionOutboxFence
 */

const RUN = process.env.PROJECTION_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'projection_fence_test';

d('projection outbox fence and chunking (real Postgres)', () => {
  let pool: Pool;
  let outbox: PostgresProjectionOutboxStorage;

  const delta = (tournamentId: string, n: number) => ({
    tournamentId,
    op: 'upsert' as const,
    table: 'match_ups',
    key: { match_up_id: `m-${n}` },
    row: { match_up_id: `m-${n}`, tournament_id: tournamentId },
    topic: 'test',
  });

  const queued = async (tournamentId: string) =>
    (
      await pool.query('SELECT op, snapshot_id FROM projection_queue WHERE tournament_id = $1 ORDER BY seq', [
        tournamentId,
      ])
    ).rows;

  beforeAll(async () => {
    const admin = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: Number(process.env.PG_PORT) || 5432,
      user: process.env.PG_USER || process.env.USER,
      password: process.env.PG_PASSWORD || '',
      database: process.env.PG_DATABASE || 'courthive',
    });
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await admin.end();

    pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: Number(process.env.PG_PORT) || 5432,
      user: process.env.PG_USER || process.env.USER,
      password: process.env.PG_PASSWORD || '',
      database: process.env.PG_DATABASE || 'courthive',
      options: `-c search_path=${SCHEMA}`,
    });
    await pool.query(
      'CREATE TABLE IF NOT EXISTS tournaments (tournament_id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
    );
    // the layout seam (061): a document tournament's record is its `data`
    await pool.query(readFileSync(join(__dirname, 'migrations', '061-tournament-storage-layout.sql'), 'utf8'));
    await pool.query(`CREATE TABLE IF NOT EXISTS projection_snapshot_requests (
      tournament_id TEXT PRIMARY KEY, requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), source TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS projection_document_requests (
      tournament_id TEXT PRIMARY KEY, requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), source TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
    await pool.query(readFileSync(join(__dirname, 'migrations', '076-projection-document-request-scope.sql'), 'utf8'));
    await pool.query(`CREATE TABLE IF NOT EXISTS projection_queue (
      seq BIGSERIAL PRIMARY KEY, tournament_id TEXT, op TEXT, table_name TEXT, row_key JSONB, row_data JSONB,
      topic TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), snapshot_id TEXT)`);
    await pool.query(
      readFileSync(join(__dirname, 'migrations', '077-projection-queue-snapshot-marker-index.sql'), 'utf8'),
    );
    process.env.PROJECTION_OUTBOX_ENABLED = 'true';
    outbox = new PostgresProjectionOutboxStorage(pool);
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE tournaments, projection_queue, projection_snapshot_requests, projection_document_requests',
    );
    await pool.query(`INSERT INTO tournaments (tournament_id, data) VALUES ('t-1', '{"tournamentId":"t-1"}')`);
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it('enqueues deltas built from the record still stored, with their span id', async () => {
    const source = await outbox.readForProjection('t-1');
    const deltas = [delta('t-1', 1), { ...delta('t-1', 2), snapshotId: 'snap-1' }];

    const outcome = await outbox.enqueueIfUnchanged({ tournamentId: 't-1', updatedAt: source!.updatedAt, deltas });

    expect(outcome).toBe('enqueued');
    expect(await queued('t-1')).toEqual([
      { op: 'upsert', snapshot_id: null },
      { op: 'upsert', snapshot_id: 'snap-1' },
    ]);
  });

  // The window the fence closes: a save committed between the unlocked read and the enqueue
  it('writes nothing when the record changed after it was read', async () => {
    const source = await outbox.readForProjection('t-1');
    await pool.query(
      `UPDATE tournaments SET data = '{"tournamentId":"t-1","v":2}', updated_at = NOW() WHERE tournament_id = 't-1'`,
    );

    const outcome = await outbox.enqueueIfUnchanged({
      tournamentId: 't-1',
      updatedAt: source!.updatedAt,
      deltas: [delta('t-1', 1)],
    });

    expect(outcome).toBe('changed');
    expect(await queued('t-1')).toEqual([]);
  });

  // updated_at keeps microseconds; a value that round-tripped through a JS Date would not match itself
  it('compares the row version to the microsecond', async () => {
    const { rows } = await pool.query(`SELECT updated_at::text AS v FROM tournaments WHERE tournament_id = 't-1'`);
    const millisecondsOnly = new Date(rows[0].v).toISOString();
    expect(rows[0].v).not.toEqual(millisecondsOnly);

    const outcome = await outbox.enqueueIfUnchanged({ tournamentId: 't-1', updatedAt: millisecondsOnly, deltas: [] });
    expect(outcome).toBe('changed');
  });

  it('reports a tournament that no longer exists', async () => {
    const outcome = await outbox.enqueueIfUnchanged({
      tournamentId: 'gone',
      updatedAt: 'x',
      deltas: [delta('gone', 1)],
    });
    expect(outcome).toBe('missing');
    expect(await queued('gone')).toEqual([]);
  });

  // A span used to be ONE statement: over ~9,300 rows it exceeded Postgres's 65,535 bind parameters and failed
  it('writes a span larger than one statement allows, whole', async () => {
    // 15,007 rows: one statement at the old six parameters a row would need 90,042, over the limit
    const count = MAX_DELTAS_PER_STATEMENT * 3 + 7;
    const deltas = Array.from({ length: count }, (_, n) => delta('t-1', n));

    await outbox.enqueue(deltas);

    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM projection_queue WHERE tournament_id = 't-1'`);
    expect(rows[0].n).toBe(count);
  });

  it('writes no part of a span when one of its statements fails', async () => {
    const good = Array.from({ length: MAX_DELTAS_PER_STATEMENT }, (_, n) => delta('t-1', n));
    // a key that cannot be serialised as JSON fails the second statement after the first succeeded
    const circular: any = { match_up_id: 'm-loop' };
    circular.self = circular;
    const bad = { ...delta('t-1', -1), key: circular };

    await expect(outbox.enqueue([...good, bad])).rejects.toThrow();
    expect(await queued('t-1')).toEqual([]);
  });

  // The ordering the producer relies on: a save that starts while the fence holds its share lock waits for it
  it('makes a concurrent save of the same tournament wait for the fenced insert', async () => {
    const source = await outbox.readForProjection('t-1');
    const locker = await pool.connect();
    const saver = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query(`SELECT 1 FROM tournaments WHERE tournament_id = 't-1' FOR SHARE`);

      let saved = false;
      const save = saver
        .query(
          `INSERT INTO tournaments (tournament_id, data) VALUES ('t-1', '{}')
           ON CONFLICT (tournament_id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        )
        .then(() => {
          saved = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(saved).toBe(false);

      await locker.query('COMMIT');
      await save;
      expect(saved).toBe(true);

      // and the fence, read before that save, now refuses
      const outcome = await outbox.enqueueIfUnchanged({
        tournamentId: 't-1',
        updatedAt: source!.updatedAt,
        deltas: [],
      });
      expect(outcome).toBe('changed');
    } finally {
      locker.release();
      saver.release();
    }
  });

  // Migration 077. courthive-query finds a span's markers by `row_key->>'snapshotId'` (projection-consumer.service.ts:
  // spanBeginIsBehindCursor, applySnapshotSpan); the queries below are its text. Without the index each read every row
  // the tournament had in the retained queue.
  it('serves the consumer’s marker lookups from the snapshot-marker index', async () => {
    const lookups: [string, unknown[]][] = [
      [
        `SELECT seq FROM projection_queue
          WHERE op = $1 AND tournament_id = $2 AND row_key->>'snapshotId' = $3 AND seq < $4
          ORDER BY seq DESC LIMIT 1`,
        ['snapshot_begin', 't-1', 'snap-1', 100],
      ],
      [
        `SELECT seq FROM projection_queue
          WHERE op = $1 AND tournament_id = $2 AND row_key->>'snapshotId' = $3 AND seq > $4
          ORDER BY seq ASC LIMIT 1`,
        ['snapshot_end', 't-1', 'snap-1', 1],
      ],
    ];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // can the index serve them at all, whatever a tiny table's costs would prefer
      await client.query('SET LOCAL enable_seqscan = off');
      for (const [text, values] of lookups) {
        const plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map((row) => row['QUERY PLAN']).join('\n');
        expect(plan).toContain('idx_projection_queue_snapshot_marker');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  describe('snapshot requests', () => {
    const pending = async () => outbox.pendingSnapshotRequests(10);

    it('coalesces repeat requests for one tournament and resets a failed one', async () => {
      await outbox.requestSnapshots(['t-1', 't-1'], 'factory-save');
      await outbox.recordSnapshotFailure('t-1', 'boom');
      await outbox.requestSnapshots(['t-1'], 'provider-key');

      const requests = await pending();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ tournamentId: 't-1', source: 'provider-key', attempts: 0 });
    });

    it('completes a request: span written and request removed, in one commit', async () => {
      await outbox.requestSnapshots(['t-1'], 'factory-save');
      const [request] = await pending();
      const source = await outbox.readForProjection('t-1');

      const outcome = await outbox.completeSnapshot({
        tournamentId: 't-1',
        requestedAt: request.requestedAt,
        updatedAt: source!.updatedAt,
        deltas: [{ ...delta('t-1', 1), snapshotId: 's' }],
      });

      expect(outcome).toBe('enqueued');
      expect(await pending()).toEqual([]);
      expect(await queued('t-1')).toHaveLength(1);
    });

    // A save that re-requests the snapshot while it is being built must not lose that request to the build's commit
    it('keeps a request re-made while its span was being built', async () => {
      await outbox.requestSnapshots(['t-1'], 'factory-save');
      const [request] = await pending();
      const source = await outbox.readForProjection('t-1');
      await outbox.requestSnapshots(['t-1'], 'factory-save');

      await outbox.completeSnapshot({
        tournamentId: 't-1',
        requestedAt: request.requestedAt,
        updatedAt: source!.updatedAt,
        deltas: [],
      });

      expect(await pending()).toHaveLength(1);
    });

    it('keeps the request, and writes nothing, when the record changed during the build', async () => {
      await outbox.requestSnapshots(['t-1'], 'factory-save');
      const [request] = await pending();
      const source = await outbox.readForProjection('t-1');
      await pool.query(`UPDATE tournaments SET updated_at = NOW() WHERE tournament_id = 't-1'`);

      const outcome = await outbox.completeSnapshot({
        tournamentId: 't-1',
        requestedAt: request.requestedAt,
        updatedAt: source!.updatedAt,
        deltas: [delta('t-1', 1)],
      });

      expect(outcome).toBe('changed');
      expect(await pending()).toHaveLength(1);
      expect(await queued('t-1')).toEqual([]);
    });
  });
  // RECOVERY-001 (2026-11-13 ecosystem review): exhausted requests are kept as terminal evidence, and a full batch of
  // them used to fill the LIMIT before the producer's attempts filter ran, so fresh work behind them never drained.
  describe.each([
    {
      queue: 'snapshot',
      table: 'projection_snapshot_requests',
      drain: drainSnapshotRequests,
      pending: (limit: number, maxAttempts?: number) => outbox.pendingSnapshotRequests(limit, maxAttempts),
    },
    {
      queue: 'participant documents',
      table: 'projection_document_requests',
      drain: drainParticipantDocumentRequests,
      pending: (limit: number, maxAttempts?: number) => outbox.pendingParticipantDocumentRequests(limit, maxAttempts),
    },
  ])('$queue requests behind a full batch of exhausted ones', ({ table, drain, pending }) => {
    const LIMIT = 25;
    const MAX_ATTEMPTS = 5;

    beforeEach(async () => {
      // LIMIT exhausted requests, all older than the fresh one
      await pool.query(
        `INSERT INTO ${table} (tournament_id, requested_at, source, attempts, last_error)
           SELECT 'exhausted-' || n, NOW() - INTERVAL '1 day' + n * INTERVAL '1 second', 'factory-save', $1, 'boom'
             FROM generate_series(1, $2) AS n`,
        [MAX_ATTEMPTS, LIMIT],
      );
      await pool.query(`INSERT INTO ${table} (tournament_id, source) VALUES ('fresh', 'factory-save')`);
    });

    it('selects the fresh request within the batch', async () => {
      const requests = await pending(LIMIT, MAX_ATTEMPTS);
      expect(requests.map((r) => r.tournamentId)).toEqual(['fresh']);
    });

    it('drains the fresh request and keeps the exhausted ones as evidence', async () => {
      // 'fresh' has no tournament row, so the real producer serves it as 'missing' and deletes the request
      const result = await drain(outbox, { limit: LIMIT, maxAttempts: MAX_ATTEMPTS });
      expect(result).toMatchObject({ examined: 1, missing: 1, failed: 0 });

      const rows = (await pool.query(`SELECT tournament_id, attempts, last_error FROM ${table} ORDER BY tournament_id`))
        .rows;
      expect(rows.some((row) => row.tournament_id === 'fresh')).toBe(false);
      expect(rows).toHaveLength(LIMIT);
      expect(rows.every((row) => row.attempts === MAX_ATTEMPTS && row.last_error === 'boom')).toBe(true);
    });

    it('a re-request brings one exhausted tournament back into selection', async () => {
      await drain(outbox, { limit: LIMIT, maxAttempts: MAX_ATTEMPTS });
      await pool.query(`UPDATE ${table} SET attempts = 0, last_error = NULL WHERE tournament_id = 'exhausted-3'`);
      const requests = await pending(LIMIT, MAX_ATTEMPTS);
      expect(requests.map((r) => r.tournamentId)).toEqual(['exhausted-3']);
    });
  });
  // Migration 057: the same mechanism over its own table, so a participant change and a wholesale save never consume
  // each other's request.
  describe('participant document requests', () => {
    const pending = async () => outbox.pendingParticipantDocumentRequests(10);

    it('coalesces repeat requests for one tournament and resets a failed one', async () => {
      await outbox.requestParticipantDocuments(['t-1', 't-1'], 'mutation');
      await outbox.recordParticipantDocumentFailure('t-1', 'boom');
      await outbox.requestParticipantDocuments(['t-1'], 'factory-save');

      const requests = await pending();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ tournamentId: 't-1', source: 'factory-save', attempts: 0 });
    });

    // 076: a request names its participants; a burst joins the names, and a whole-tournament request absorbs them
    it('joins the participants a burst of requests named', async () => {
      await outbox.requestParticipantDocuments(['t-1'], 'mutation', { participantIds: { 't-1': ['p-2', 'p-1'] } });
      await outbox.requestParticipantDocuments(['t-1'], 'mutation', { participantIds: { 't-1': ['p-3', 'p-1'] } });

      const [request] = await pending();
      expect([...(request.participantIds ?? [])].sort()).toEqual(['p-1', 'p-2', 'p-3']);
    });

    it('a whole-tournament request absorbs a named one, whichever arrives first', async () => {
      for (const order of [
        [{ 't-1': ['p-1'] }, undefined],
        [undefined, { 't-1': ['p-1'] }],
      ]) {
        await pool.query('TRUNCATE projection_document_requests');
        for (const participantIds of order) {
          await outbox.requestParticipantDocuments(['t-1'], 'mutation', participantIds ? { participantIds } : {});
        }
        const [request] = await pending();
        expect(request.participantIds).toBeUndefined();
      }
    });

    it('a tournament the request does not name participants for is requested whole', async () => {
      await outbox.requestParticipantDocuments(['t-1', 't-2'], 'mutation', { participantIds: { 't-2': ['p-1'] } });
      const requests = await outbox.pendingParticipantDocumentRequests(10);
      const byTournament = Object.fromEntries(requests.map((r) => [r.tournamentId, r.participantIds]));
      expect(byTournament).toEqual({ 't-1': undefined, 't-2': ['p-1'] });
    });

    it('is separate from snapshot requests', async () => {
      await outbox.requestParticipantDocuments(['t-1'], 'mutation');
      expect(await outbox.pendingSnapshotRequests(10)).toEqual([]);

      await outbox.requestSnapshots(['t-1'], 'factory-save');
      const [snapshot] = await outbox.pendingSnapshotRequests(10);
      const source = await outbox.readForProjection('t-1');
      await outbox.completeSnapshot({
        tournamentId: 't-1',
        requestedAt: snapshot.requestedAt,
        updatedAt: source!.updatedAt,
        deltas: [],
      });
      expect(await pending()).toHaveLength(1);
    });

    it('completes a request: span written and request removed, in one commit', async () => {
      await outbox.requestParticipantDocuments(['t-1'], 'mutation');
      const [request] = await pending();
      const source = await outbox.readForProjection('t-1');

      const outcome = await outbox.completeParticipantDocuments({
        tournamentId: 't-1',
        requestedAt: request.requestedAt,
        updatedAt: source!.updatedAt,
        deltas: [{ ...delta('t-1', 1), snapshotId: 's' }],
      });

      expect(outcome).toBe('enqueued');
      expect(await pending()).toEqual([]);
      expect(await queued('t-1')).toHaveLength(1);
    });

    it('keeps the request, and writes nothing, when the record changed during the build', async () => {
      await outbox.requestParticipantDocuments(['t-1'], 'mutation');
      const [request] = await pending();
      const source = await outbox.readForProjection('t-1');
      await pool.query(`UPDATE tournaments SET updated_at = NOW() WHERE tournament_id = 't-1'`);

      const outcome = await outbox.completeParticipantDocuments({
        tournamentId: 't-1',
        requestedAt: request.requestedAt,
        updatedAt: source!.updatedAt,
        deltas: [delta('t-1', 1)],
      });

      expect(outcome).toBe('changed');
      expect(await pending()).toHaveLength(1);
      expect(await queued('t-1')).toEqual([]);
    });
  });
});
