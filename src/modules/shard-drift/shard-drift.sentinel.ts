import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sentinelConfig, TICK_STATEMENT_TIMEOUT_MS } from './shardDriftConfig';
import { PG_POOL } from 'src/storage/postgres/postgres.config';
import { CFS_PROCESS_ID } from 'src/common/processIdentity';
import type { Pool, PoolClient } from 'pg';

/**
 * DRIFT SENTINEL (Mentat planning/CFS_HIVE_SCALE_PROGRAM.md, item 1.4). A scheduled check of the drift view
 * (`tournament_shard_drift`, migration 071) over sharded tournaments. A tournament it finds drifted is quarantined
 * (migration 081): partial saves stop for it until an operator clears it (executionQueuePartial.ts, the fence), and an
 * alert goes out once per quarantine.
 *
 * Bounded: one tick checks at most CFS_SHARD_DRIFT_SENTINEL_BATCH sharded tournaments, in tournament_id order from
 * where the last tick stopped, under a statement timeout. The drift view compares each row with its part of the record
 * (or the rows with each other); no record is combined in Postgres.
 *
 * One tick at a time across every CFS process: a tick holds a transaction-scoped advisory lock, and reads the shared
 * state row (081) under it; a tick that finds the last one ran less than an interval ago does nothing. The walk's
 * cursor lives in that row, so it resumes on whichever process ticks next.
 *
 * The alert is an ERROR line through the Nest logger, the path every CFS alert takes today: the production Ntfy-Watcher
 * reads PM2's stderr and posts Nest ERRORs to the CFS errors topic (courthive-notify, watcher/). It is written inside the
 * tick's transaction, before the row is marked alerted: a tick that fails to commit alerts again on the next one, so
 * the alert is at least once, and once per quarantine otherwise.
 *
 * Off by default (CFS_SHARD_DRIFT_SENTINEL_MS unset), as every sharding switch in CFS is: off starts no timer.
 */

const SENTINEL_LOCK_KEY = 'courthive:shard-drift-sentinel';

export interface ShardDriftQuarantine {
  quarantine_id: string;
  tournament_id: string;
  detected_at: Date;
  detail: Record<string, any>;
}

export interface TickResult {
  ran: boolean;
  /** why a tick did nothing: another process holds the tick, or one ran less than an interval ago */
  skipped?: 'lock-held' | 'recent';
  checked?: number;
  drifted?: string[];
  quarantined?: string[];
  alerted?: string[];
  /** the walk reached the end and starts again from the first sharded tournament */
  wrapped?: boolean;
  error?: string;
}

/** The transport's boundary: one call per quarantine to alert on. */
export type ShardDriftAlert = (quarantine: ShardDriftQuarantine) => void;

export const SHARD_DRIFT_ALERT_CONTEXT = 'ShardDriftSentinel';

export function shardDriftAlertMessage({ tournament_id, detail }: ShardDriftQuarantine): string {
  return (
    `SHARD DRIFT in tournament ${tournament_id}: its rows disagree (${JSON.stringify(detail)}). ` +
    `Partial saves are stopped for it; mutations load and save the whole record until an operator clears it ` +
    `(POST /admin/shard-drift/${tournament_id}/clear, after repairing the rows).`
  );
}

const logAlert: ShardDriftAlert = (quarantine) =>
  new Logger(SHARD_DRIFT_ALERT_CONTEXT).error(shardDriftAlertMessage(quarantine));

@Injectable()
export class ShardDriftSentinel implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SHARD_DRIFT_ALERT_CONTEXT);
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<TickResult>;
  private alert: ShardDriftAlert = logAlert;
  private readonly stats = {
    ticks: 0,
    skippedLockHeld: 0,
    skippedRecent: 0,
    checked: 0,
    driftFound: 0,
    quarantined: 0,
    alerted: 0,
    failures: 0,
    lastTickAt: null as string | null,
    lastTickMs: null as number | null,
    lastError: null as string | null,
  };

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  onApplicationBootstrap() {
    const config = sentinelConfig();
    if (config.invalid?.length)
      this.logger.error(`shard drift sentinel OFF: ${config.invalid.join(', ')} is not a usable setting`);
    if (!config.intervalMs) return;
    this.logger.log(`shard drift sentinel on: every ${config.intervalMs} ms, ${config.batch} tournaments a tick`);
    this.timer = setInterval(() => void this.tick(), config.intervalMs);
    this.timer.unref();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.active;
  }

  /** Tests replace the transport at its boundary. */
  useAlert(alert: ShardDriftAlert) {
    this.alert = alert;
  }

  status() {
    const config = sentinelConfig();
    return {
      enabled: config.intervalMs > 0,
      intervalMs: config.intervalMs,
      batch: config.batch,
      ...(config.invalid && { invalid: config.invalid }),
      timerRunning: !!this.timer,
      ...this.stats,
    };
  }

  /**
   * One tick. `force` (an operator's tick) runs even if another tick ran less than an interval ago; it still waits its
   * turn behind the lock. One tick at a time in this process: a call while one runs returns that one.
   */
  tick({ force = false }: { force?: boolean } = {}): Promise<TickResult> {
    if (this.active) return this.active;
    this.active = this.run(force).finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async run(force: boolean): Promise<TickResult> {
    const started = performance.now();
    const { intervalMs, batch } = sentinelConfig();
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      const {
        rows: [lock],
      } = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS held', [SENTINEL_LOCK_KEY]);
      if (!lock?.held) {
        await client.query('ROLLBACK');
        this.stats.skippedLockHeld += 1;
        return { ran: false, skipped: 'lock-held' };
      }
      await client.query(`SET LOCAL statement_timeout = ${TICK_STATEMENT_TIMEOUT_MS}`);

      const {
        rows: [state],
      } = await client.query(
        `INSERT INTO shard_drift_sentinel_state (singleton) VALUES (true)
           ON CONFLICT (singleton) DO UPDATE SET singleton = true
         RETURNING cursor, last_tick_at, NOW() - last_tick_at < ($1::text || ' milliseconds')::interval AS recent`,
        [String(Math.max(0, Math.floor(intervalMs * 0.9)))],
      );
      if (!force && intervalMs > 0 && state?.recent) {
        await client.query('ROLLBACK');
        this.stats.skippedRecent += 1;
        return { ran: false, skipped: 'recent' };
      }

      // Sharded tournaments only, from where the walk stopped. The layout table's primary key is the order.
      const { rows: candidates } = await client.query(
        `SELECT tournament_id FROM tournament_storage_layout
          WHERE layout = 'sharded' AND tournament_id > $1
          ORDER BY tournament_id LIMIT $2`,
        [state?.cursor ?? '', batch],
      );
      const ids: string[] = candidates.map((row) => row.tournament_id);
      const wrapped = ids.length < batch;
      const cursor = wrapped ? '' : ids[ids.length - 1];

      // The drift view, narrowed to this batch: the predicate reaches the tournaments scan, so only these are compared.
      const drifted: string[] = ids.length
        ? (
            await client.query(
              'SELECT tournament_id FROM tournament_shard_drift WHERE tournament_id = ANY($1::text[]) ORDER BY 1',
              [ids],
            )
          ).rows.map((row) => row.tournament_id)
        : [];

      // An open quarantine is kept (one per tournament); a tournament still drifting is counted as seen again.
      const quarantined: string[] = drifted.length
        ? (
            await client.query(
              `INSERT INTO shard_drift_quarantine (tournament_id, detail, detected_by)
               SELECT id, tournament_shard_drift_detail(id), $2 FROM unnest($1::text[]) AS id
               ON CONFLICT (tournament_id) WHERE cleared_at IS NULL
               DO UPDATE SET last_seen_at = NOW(), seen_count = shard_drift_quarantine.seen_count + 1
               RETURNING tournament_id, (xmax = 0) AS inserted`,
              [drifted, `cfs:${CFS_PROCESS_ID}`],
            )
          ).rows
            .filter((row) => row.inserted)
            .map((row) => row.tournament_id)
        : [];

      await client.query(
        `UPDATE shard_drift_sentinel_state SET cursor = $1, last_tick_at = NOW(),
                pass_checked = CASE WHEN cursor = '' THEN 0 ELSE pass_checked END + $2,
                pass_drifted = CASE WHEN cursor = '' THEN 0 ELSE pass_drifted END + $3,
                last_pass_completed_at = CASE WHEN $4 THEN NOW() ELSE last_pass_completed_at END`,
        [cursor, ids.length, drifted.length, wrapped],
      );

      // Every open quarantine not yet alerted: those found now, one a failed tick left, one an operator wrote by hand.
      const { rows: pending } = await client.query(
        `UPDATE shard_drift_quarantine SET alerted_at = NOW()
          WHERE quarantine_id IN (SELECT quarantine_id FROM shard_drift_quarantine
                                   WHERE cleared_at IS NULL AND alerted_at IS NULL
                                   ORDER BY quarantine_id LIMIT 100 FOR UPDATE)
          RETURNING quarantine_id::text, tournament_id, detected_at, detail`,
      );
      for (const quarantine of pending) this.alert(quarantine);
      await client.query('COMMIT');

      this.stats.ticks += 1;
      this.stats.checked += ids.length;
      this.stats.driftFound += drifted.length;
      this.stats.quarantined += quarantined.length;
      this.stats.alerted += pending.length;
      this.stats.lastTickAt = new Date().toISOString();
      this.stats.lastTickMs = Math.round(performance.now() - started);
      this.stats.lastError = null;
      return {
        ran: true,
        checked: ids.length,
        drifted,
        quarantined,
        alerted: pending.map((row) => row.tournament_id),
        wrapped,
      };
    } catch (error: any) {
      await client?.query('ROLLBACK').catch(() => undefined);
      this.stats.failures += 1;
      this.stats.lastError = String(error?.message ?? error);
      const count = this.stats.failures;
      if (count === 1 || count === 10 || count % 100 === 0)
        this.logger.error(`shard drift sentinel tick failed (${count}x): ${this.stats.lastError}`);
      return { ran: false, error: this.stats.lastError };
    } finally {
      client?.release();
    }
  }

  /** The open quarantines, newest first, each with whether the drift view still finds it. */
  async quarantines(limit = 100) {
    const { rows } = await this.pool.query(
      `SELECT q.quarantine_id::text, q.tournament_id, q.detected_at, q.last_seen_at, q.seen_count, q.detail,
              q.detected_by, q.alerted_at,
              EXISTS (SELECT 1 FROM tournament_shard_drift d WHERE d.tournament_id = q.tournament_id) AS drifting
         FROM shard_drift_quarantine q
        WHERE q.cleared_at IS NULL
        ORDER BY q.detected_at DESC
        LIMIT $1`,
      [limit],
    );
    const {
      rows: [counts],
    } = await this.pool.query(
      `SELECT (SELECT count(*)::int FROM shard_drift_quarantine WHERE cleared_at IS NULL) AS open,
              (SELECT count(*)::int FROM shard_drift_quarantine WHERE cleared_at IS NOT NULL) AS cleared,
              (SELECT row_to_json(s) FROM shard_drift_sentinel_state s) AS walk`,
    );
    return { open: counts.open, cleared: counts.cleared, walk: counts.walk, quarantines: rows };
  }

  /** An operator's clear: refused while the tournament still drifts (clear_shard_drift_quarantine, 081). */
  async clear(tournamentId: string, clearedBy: string) {
    const {
      rows: [row],
    } = await this.pool.query('SELECT clear_shard_drift_quarantine($1, $2) AS outcome', [tournamentId, clearedBy]);
    const outcome: 'cleared' | 'still-drifting' | 'not-quarantined' = row.outcome;
    if (outcome === 'cleared') this.logger.warn(`shard drift quarantine of tournament ${tournamentId} cleared`);
    return outcome;
  }
}
