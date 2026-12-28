import { Inject, Injectable, Logger } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { afterCommandCommit, commandClient } from './commandTransaction';
import { readPhysicalFootprint } from './physicalFootprintReader';
import { OutboxWrittenSignal } from './projectionSignals';
import { placeShardedRecords } from './tournamentRows';
import { PG_POOL } from './postgres.config';
import {
  DeltaRequestBatch,
  FencedEnqueueResult,
  IProjectionOutboxStorage,
  ProjectionDelta,
  ProjectionSource,
  SnapshotRequest,
} from '../interfaces/projection-outbox-storage.interface';

/**
 * Postgres-backed writer for the read-model projection outbox
 * (`projection_queue`, migration 039). CFS is the SINGLE writer; the
 * courthive-query consumer reads + watermarks its own cursor.
 *
 * Gated by `PROJECTION_OUTBOX_ENABLED` so the whole producer path is inert
 * until switched on — when disabled, `isEnabled` is false and executionQueue
 * never builds a delta buffer, so no rows are ever written.
 */
const REQUEST_TABLES = {
  snapshot: 'projection_snapshot_requests',
  documents: 'projection_document_requests',
} as const;
type RequestTable = (typeof REQUEST_TABLES)[keyof typeof REQUEST_TABLES];
type CompleteParams = { tournamentId: string; requestedAt: string; updatedAt: string; deltas: ProjectionDelta[] };

/** Seven bind parameters per row: 5,000 rows is 35,000, well inside Postgres's 65,535. */
export const MAX_DELTAS_PER_STATEMENT = 5_000;

@Injectable()
export class PostgresProjectionOutboxStorage implements IProjectionOutboxStorage {
  private readonly logger = new Logger(PostgresProjectionOutboxStorage.name);
  readonly isEnabled: boolean;
  private readonly written: OutboxWrittenSignal;
  /** Connections of this storage's own transactions that have inserted outbox rows not yet committed. */
  private readonly inserted = new WeakSet<PoolClient>();

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    this.isEnabled = pool !== null && process.env.PROJECTION_OUTBOX_ENABLED === 'true';
    this.written = new OutboxWrittenSignal(pool);
  }

  async enqueue(deltas: ProjectionDelta[], options?: { client?: PoolClient }): Promise<void> {
    if (!deltas.length) return;
    const given = options?.client;
    if (given) {
      await this.insertedForCommand(given, () => this.insertChunks(given, deltas));
      return;
    }
    // Inside a durable command the span commits with the record and its receipt: a crash after COMMIT can no longer
    // lose it (C2). A savepoint keeps a failed span from aborting the command's transaction; the caller logs it, as
    // it always has, and reconciliation backstops the read model.
    const borrowed = commandClient(this.pool);
    if (borrowed) {
      await this.insertedForCommand(borrowed, () =>
        this.inSavepoint(borrowed, 'projection_enqueue', () => this.insertChunks(borrowed, deltas)),
      );
      return;
    }
    // One transaction even when the span needs several statements: the consumer must never see part of a span.
    await this.inTransaction((client) => this.insertChunks(client, deltas));
  }

  /**
   * The stored record for a projection build. With `drawIds`, a tournament whose shards are its record is read
   * draw-scoped: its shell, its participants row and those draws, in one statement, with the revision the fence then
   * compares. Anything the footprint reader cannot serve that way falls back to the whole record.
   */
  async readForProjection(
    tournamentId: string,
    options?: { drawIds?: string[] },
  ): Promise<ProjectionSource | undefined> {
    if (options?.drawIds?.length) {
      const read = await this.readDrawScoped(tournamentId, options.drawIds);
      if (read) return read;
    }
    const result = await this.pool.query(
      'SELECT tournament_id, data, updated_at::text AS updated_at FROM tournaments WHERE tournament_id = $1',
      [tournamentId],
    );
    const [row] = await placeShardedRecords(this.pool, result.rows);
    return row ? { tournamentRecord: row.data, updatedAt: row.updated_at } : undefined;
  }

  /**
   * The draw-scoped read, or undefined for the whole-record read: a tournament not sharded, a footprint the reader does
   * not serve, or a reader error (logged), since the whole read is always correct and this one only saves work.
   */
  private async readDrawScoped(tournamentId: string, drawIds: string[]): Promise<ProjectionSource | undefined> {
    try {
      const read = await readPhysicalFootprint(this.pool, {
        tournamentId,
        footprint: {
          tournament: false,
          shards: ['shell', 'draw', 'drawParticipants'],
          drawIds: [...drawIds],
          eventIds: [],
          wholeRecordMethods: [],
        },
        // the shards are the record (068), and never from the shared body cache
        authoritative: true,
      });
      if (read.kind === 'partial' && read.loadedFootprint.shards.includes('participants')) {
        return {
          tournamentRecord: read.tournamentRecord,
          updatedAt: read.previousServerUpdatedAt,
          revision: read.parentRevision,
        };
      }
    } catch (err: any) {
      this.logger.warn(`draw-scoped read of ${tournamentId} failed, reading it whole: ${err?.message}`);
    }
    return undefined;
  }

  async enqueueIfUnchanged({
    tournamentId,
    updatedAt,
    deltas,
  }: {
    tournamentId: string;
    updatedAt: string;
    deltas: ProjectionDelta[];
  }): Promise<FencedEnqueueResult> {
    return this.inTransaction((client) => this.fencedInsert(client, tournamentId, updatedAt, deltas));
  }

  async requestSnapshots(tournamentIds: string[], source: string, options?: { client?: PoolClient }): Promise<void> {
    await this.request(REQUEST_TABLES.snapshot, tournamentIds, source, options);
  }

  async pendingSnapshotRequests(limit: number, maxAttempts?: number): Promise<SnapshotRequest[]> {
    return this.pending(REQUEST_TABLES.snapshot, limit, maxAttempts);
  }

  async completeSnapshot(params: CompleteParams): Promise<FencedEnqueueResult> {
    return this.complete(REQUEST_TABLES.snapshot, params);
  }

  async recordSnapshotFailure(tournamentId: string, error: string): Promise<void> {
    await this.recordFailure(REQUEST_TABLES.snapshot, tournamentId, error);
  }

  async requestParticipantDocuments(
    tournamentIds: string[],
    source: string,
    options?: { client?: PoolClient; participantIds?: Record<string, string[]> },
  ): Promise<void> {
    const ids = [...new Set(tournamentIds)].filter(Boolean);
    if (!ids.length) return;
    // A tournament with named participants (076) asks for those documents; one without asks for them all (NULL). The
    // union of a burst's names coalesces, and a whole-tournament request, pending or arriving, absorbs a named one.
    const entries = ids.map((tournamentId) => {
      const named = options?.participantIds?.[tournamentId];
      return { tournamentId, participantIds: named?.length ? [...new Set(named)] : null };
    });
    await this.withRequestClient(REQUEST_TABLES.documents, options, (client) =>
      client.query(
        `INSERT INTO ${REQUEST_TABLES.documents} AS pending (tournament_id, source, participant_ids)
         SELECT entry->>'tournamentId', $2,
                CASE WHEN jsonb_typeof(entry->'participantIds') = 'array'
                     THEN ARRAY(SELECT jsonb_array_elements_text(entry->'participantIds')) END
           FROM jsonb_array_elements($1::jsonb) AS entry
         ON CONFLICT (tournament_id) DO UPDATE SET
           requested_at = NOW(), source = EXCLUDED.source, attempts = 0, last_error = NULL,
           participant_ids = CASE
             WHEN pending.participant_ids IS NULL OR EXCLUDED.participant_ids IS NULL THEN NULL
             ELSE ARRAY(SELECT DISTINCT unnest(pending.participant_ids || EXCLUDED.participant_ids)) END`,
        [JSON.stringify(entries), source],
      ),
    );
  }

  async pendingParticipantDocumentRequests(limit: number, maxAttempts?: number): Promise<SnapshotRequest[]> {
    return this.pending(REQUEST_TABLES.documents, limit, maxAttempts);
  }

  async completeParticipantDocuments(params: CompleteParams): Promise<FencedEnqueueResult> {
    return this.complete(REQUEST_TABLES.documents, params);
  }

  async recordParticipantDocumentFailure(tournamentId: string, error: string): Promise<void> {
    await this.recordFailure(REQUEST_TABLES.documents, tournamentId, error);
  }

  // Snapshot requests (055) and document requests (057) are the same mechanism over two tables: one pending request
  // per tournament, recorded inside the save's lock, served off it through the fence. `table` is one of
  // REQUEST_TABLES, never caller input.
  async requestDeltas(entries: { tournamentId: string; intents: any[] }[], options?: { client?: any }): Promise<void> {
    const rows = entries.filter((entry) => entry.tournamentId && entry.intents?.length);
    if (!rows.length) return;
    const insert = (client: Pool | PoolClient) =>
      client.query(
        `INSERT INTO projection_delta_requests (tournament_id, intents)
         SELECT entry->>'tournamentId', entry->'intents' FROM jsonb_array_elements($1::jsonb) AS entry`,
        [JSON.stringify(rows)],
      );
    if (options?.client) {
      await insert(options.client);
      return;
    }
    const borrowed = commandClient(this.pool);
    if (borrowed) {
      await this.inSavepoint(borrowed, 'projection_delta_request', () => insert(borrowed));
      return;
    }
    await insert(this.pool);
  }

  async pendingDeltaTournaments(limit: number, maxAttempts?: number): Promise<string[]> {
    const eligible = maxAttempts === undefined ? '' : 'WHERE attempts < $2';
    const result = await this.pool.query(
      `SELECT tournament_id FROM projection_delta_requests ${eligible}
        GROUP BY tournament_id ORDER BY min(seq) ASC LIMIT $1`,
      maxAttempts === undefined ? [limit] : [limit, maxAttempts],
    );
    return result.rows.map((row) => row.tournament_id);
  }

  async readDeltaRequests(tournamentId: string, limit = 500): Promise<DeltaRequestBatch | undefined> {
    const result = await this.pool.query(
      `SELECT seq::text AS seq, intents, attempts FROM projection_delta_requests
        WHERE tournament_id = $1 ORDER BY seq ASC LIMIT $2`,
      [tournamentId, limit],
    );
    if (!result.rows.length) return undefined;
    return {
      tournamentId,
      upToSeq: result.rows[result.rows.length - 1].seq,
      intents: result.rows.flatMap((row) => (Array.isArray(row.intents) ? row.intents : [])),
      attempts: Math.max(...result.rows.map((row) => Number(row.attempts))),
    };
  }

  async completeDeltas({
    tournamentId,
    upToSeq,
    updatedAt,
    revision,
    deltas,
  }: {
    tournamentId: string;
    upToSeq: string;
    updatedAt: string;
    revision?: string;
    deltas: ProjectionDelta[];
  }): Promise<FencedEnqueueResult> {
    return this.inTransaction(async (client) => {
      const outcome = await this.fencedInsert(client, tournamentId, updatedAt, deltas, revision);
      if (outcome !== 'changed') await this.deleteDeltaRequests(client, tournamentId, upToSeq);
      return outcome;
    });
  }

  async completeDeltasLocked({
    tournamentId,
    upToSeq,
    build,
  }: {
    tournamentId: string;
    upToSeq: string;
    build: (source: ProjectionSource) => Promise<ProjectionDelta[]>;
  }): Promise<FencedEnqueueResult> {
    return this.inTransaction(async (client) => {
      // The share lock first: from here no save of this tournament can commit until this transaction ends, so the
      // record read below is the stored one when the deltas are inserted.
      const locked = await client.query(
        'SELECT tournament_id, data, updated_at::text AS updated_at FROM tournaments WHERE tournament_id = $1 FOR SHARE',
        [tournamentId],
      );
      if (!locked.rows.length) {
        await this.deleteDeltaRequests(client, tournamentId, upToSeq);
        return 'missing';
      }
      const [row] = await placeShardedRecords(client, locked.rows);
      const deltas = await build({ tournamentRecord: row.data, updatedAt: row.updated_at });
      await this.insertChunks(client, deltas);
      await this.deleteDeltaRequests(client, tournamentId, upToSeq);
      return 'enqueued';
    });
  }

  async recordDeltaFailure(tournamentId: string, upToSeq: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE projection_delta_requests SET attempts = attempts + 1, last_error = $3
        WHERE tournament_id = $1 AND seq <= $2::bigint`,
      [tournamentId, upToSeq, error.slice(0, 2000)],
    );
  }

  private async deleteDeltaRequests(client: PoolClient, tournamentId: string, upToSeq: string): Promise<void> {
    await client.query('DELETE FROM projection_delta_requests WHERE tournament_id = $1 AND seq <= $2::bigint', [
      tournamentId,
      upToSeq,
    ]);
  }

  private async request(
    table: RequestTable,
    tournamentIds: string[],
    source: string,
    options?: { client?: PoolClient },
  ): Promise<void> {
    const ids = [...new Set(tournamentIds)].filter(Boolean);
    if (!ids.length) return;
    await this.withRequestClient(table, options, (client) =>
      client.query(
        `INSERT INTO ${table} (tournament_id, source)
         SELECT unnest($1::text[]), $2
         ON CONFLICT (tournament_id) DO UPDATE SET
           requested_at = NOW(), source = EXCLUDED.source, attempts = 0, last_error = NULL`,
        [ids, source],
      ),
    );
  }

  private async withRequestClient(
    table: RequestTable,
    options: { client?: PoolClient } | undefined,
    request: (client: Pool | PoolClient) => Promise<unknown>,
  ): Promise<void> {
    if (options?.client) {
      await request(options.client);
      return;
    }
    // Inside a durable save the request commits with the record, on the save's own connection (a second one could
    // deadlock a full pool, C1). The savepoint keeps a failed request from aborting the save.
    const borrowed = commandClient(this.pool);
    if (borrowed) {
      await this.inSavepoint(borrowed, `${table}_request`, () => request(borrowed));
      return;
    }
    await request(this.pool);
  }

  // Eligibility is filtered BEFORE the LIMIT: exhausted requests stay in the table as terminal evidence (attempts,
  // last_error), and must not occupy the batch, or `limit` of them starve every fresh request behind them.
  private async pending(table: RequestTable, limit: number, maxAttempts?: number): Promise<SnapshotRequest[]> {
    const eligible = maxAttempts === undefined ? '' : 'WHERE attempts < $2';
    // only document requests name participants (076)
    const scope = table === REQUEST_TABLES.documents ? ', participant_ids' : '';
    const result = await this.pool.query(
      `SELECT tournament_id, requested_at::text AS requested_at, source, attempts${scope}
         FROM ${table} ${eligible} ORDER BY requested_at ASC LIMIT $1`,
      maxAttempts === undefined ? [limit] : [limit, maxAttempts],
    );
    return result.rows.map((row) => ({
      tournamentId: row.tournament_id,
      requestedAt: row.requested_at,
      source: row.source ?? undefined,
      attempts: Number(row.attempts),
      ...(Array.isArray(row.participant_ids) ? { participantIds: row.participant_ids } : {}),
    }));
  }

  private async complete(
    table: RequestTable,
    { tournamentId, requestedAt, updatedAt, deltas }: CompleteParams,
  ): Promise<FencedEnqueueResult> {
    return this.inTransaction(async (client) => {
      const outcome = await this.fencedInsert(client, tournamentId, updatedAt, deltas);
      if (outcome !== 'changed') {
        // Only the request this span served. A save that re-requested it meanwhile changed requested_at, and its
        // request stays for the next build.
        await client.query(`DELETE FROM ${table} WHERE tournament_id = $1 AND requested_at::text = $2`, [
          tournamentId,
          requestedAt,
        ]);
      }
      return outcome;
    });
  }

  private async recordFailure(table: RequestTable, tournamentId: string, error: string): Promise<void> {
    await this.pool.query(`UPDATE ${table} SET attempts = attempts + 1, last_error = $2 WHERE tournament_id = $1`, [
      tournamentId,
      error.slice(0, 2000),
    ]);
  }

  /**
   * FOR SHARE: a save of this tournament (INSERT … ON CONFLICT DO UPDATE takes the row lock) waits for the calling
   * transaction, so its deltas land after these. Compared as text: `updated_at` keeps microseconds a JS Date drops.
   * A draw-scoped read is fenced on its `revision` instead, the expression the footprint reader returns as
   * `parentRevision`, so the comparison is exact.
   */
  private async fencedInsert(
    client: PoolClient,
    tournamentId: string,
    updatedAt: string,
    deltas: ProjectionDelta[],
    revision?: string,
  ): Promise<FencedEnqueueResult> {
    const fence = await client.query(
      revision === undefined
        ? 'SELECT updated_at::text = $2 AS unchanged FROM tournaments WHERE tournament_id = $1 FOR SHARE'
        : `SELECT xmin::text || '/' || extract(epoch FROM updated_at)::text = $2 AS unchanged
             FROM tournaments WHERE tournament_id = $1 FOR SHARE`,
      [tournamentId, revision ?? updatedAt],
    );
    if (!fence.rows.length) return 'missing';
    if (!fence.rows[0].unchanged) return 'changed';
    await this.insertChunks(client, deltas);
    return 'enqueued';
  }

  /**
   * Rows inserted on a connection whose transaction somebody else commits: the command's, or a caller's. The signal
   * goes out with the command's other post-commit effects, and not at all when the insert failed. Outside a command
   * it goes out now, which can be before the caller's commit; the read side then finds nothing and its poll picks
   * the rows up, as it did before the signal existed.
   */
  private async insertedForCommand(client: PoolClient, insert: () => Promise<void>): Promise<void> {
    try {
      await insert();
    } finally {
      // The mark is for this storage's own transactions, which read it at their COMMIT. This one is not ours.
      this.inserted.delete(client);
    }
    // The effect returns at once: the command's answer never waits for the notification.
    await afterCommandCommit(async () => this.written.send());
  }

  private async inSavepoint(client: PoolClient, name: string, work: () => Promise<unknown>): Promise<void> {
    await client.query(`SAVEPOINT ${name}`);
    try {
      await work();
      await client.query(`RELEASE SAVEPOINT ${name}`);
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      if (this.inserted.delete(client)) this.written.send();
      return result;
    } catch (err) {
      this.inserted.delete(client);
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Multi-row INSERTs of at most MAX_DELTAS_PER_STATEMENT rows. One statement used to carry the whole span: at seven
   * bind parameters a row, a span over ~9,300 deltas exceeds Postgres's 65,535 and failed (fail-soft, read model
   * silently stale). Records near the 8 MB body limit can produce spans that large.
   */
  private async insertChunks(client: PoolClient, deltas: ProjectionDelta[]): Promise<void> {
    if (deltas.length) this.inserted.add(client);
    for (let start = 0; start < deltas.length; start += MAX_DELTAS_PER_STATEMENT) {
      const chunk = deltas.slice(start, start + MAX_DELTAS_PER_STATEMENT);
      const valueGroups: string[] = [];
      const params: any[] = [];
      for (const delta of chunk) {
        const base = params.length;
        valueGroups.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`,
        );
        params.push(
          delta.tournamentId,
          delta.op,
          delta.table,
          JSON.stringify(delta.key),
          delta.row === undefined ? null : JSON.stringify(delta.row),
          delta.topic ?? null,
          delta.snapshotId ?? null,
        );
      }
      await client.query(
        `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic, snapshot_id)
         VALUES ${valueGroups.join(', ')}`,
        params,
      );
    }
    this.logger.debug(`enqueued ${deltas.length} projection delta(s)`);
  }
}
