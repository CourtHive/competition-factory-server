import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Pool } from 'pg';

import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { PG_POOL } from 'src/storage/postgres/postgres.config';
import {
  buildTournamentProfile,
  LoadRollup,
  methodTriggers,
  PROFILE_CALIBRATION,
  RECOMMENDATION,
  RecommendationKind,
  TournamentProfile,
} from './tournamentProfile';

/** Quiet period after the last trigger before a profile is rebuilt; further triggers push it back... */
const DEFAULT_DEBOUNCE_MS = 60_000;
/** ...but never past this long after the first, so a tournament edited without pause is still rebuilt. */
const DEFAULT_MAX_WAIT_MS = 10 * 60_000;
/** How often the drain looks for due rebuilds. */
const TICK_MS = 5_000;
/** Rebuilds per tick, one at a time: each reads a whole record, so they never run side by side. */
const MAX_PER_TICK = 4;
/** Pending rebuilds held at once; more are dropped and counted. */
const MAX_PENDING = 1000;
/** Last-seen record sizes kept for the size trigger; the oldest is forgotten first. */
const MAX_SIZE_BASELINES = 10_000;
/** Size trigger: a change of at least this fraction AND this many bytes since the last profile or first sight. */
const SIZE_CHANGE_FRACTION = 0.25;
const SIZE_CHANGE_MIN_BYTES = 50_000;

export const SIZE_TRIGGER = 'size';

interface Pending {
  triggers: Set<string>;
  firstAt: number;
  dueAt: number;
}

export interface ProfileMutationNote {
  tournamentId: string;
  methods: any[];
  /** bytes the save wrote; 0 or absent when unknown */
  recordBytes?: number;
  /** a partial shard save wrote part of the record, so its bytes say nothing about the record's size */
  partial?: boolean;
}

export interface StoredProfileRow {
  tournament_id: string;
  generated_at: string;
  lifecycle_class: string;
  record_bytes: number;
  recommendation: RecommendationKind;
  predicted_cpu_share: number;
  predicted_ack_ms: number;
  profile?: TournamentProfile;
  placement_pool?: string | null;
}

/**
 * Builds and stores per-tournament profiles (tournamentProfile.ts, migration 082), regenerated on triggers.
 *
 * OFF BY DEFAULT: inert unless `LOAD_PROFILE_BUILDER_ENABLED=true`. Disabled, `noteMutation()` returns at once, no timer
 * runs and nothing is written; the admin surface still reads (an empty table says the builder never ran).
 *
 * NEVER ON THE SCORE PATH'S BUDGET. `noteMutation()` runs after a committed save, inside the tournament lock, and does
 * one map lookup per method and one size comparison: no I/O, no record walk, never throws. A trigger only marks the
 * tournament pending. The rebuild happens later on this service's own timer, OFF the lock (it reads the record the
 * way any reader does, via the storage facade, which places a sharded tournament's rows in the server; nothing is
 * combined in Postgres), debounced per tournament, at most MAX_PER_TICK per tick and one at a time, with the pending
 * set capped at MAX_PENDING.
 *
 * The timer is started in the constructor, outside any request, on purpose: a timer created inside a request would
 * carry that request's async context (its command transaction's client, its engine state) into the rebuild.
 */
@Injectable()
export class TournamentProfileService implements OnModuleDestroy {
  private readonly logger = new Logger(TournamentProfileService.name);
  private readonly pending = new Map<string, Pending>();
  private readonly sizeBaselines = new Map<string, number>();
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private draining = false;

  readonly isEnabled: boolean;

  private generated = 0;
  private failures = 0;
  private droppedTriggers = 0;
  private lastError: string | null = null;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Optional() private readonly storage?: TournamentStorageService,
  ) {
    this.isEnabled = !!pool && !!storage && process.env.LOAD_PROFILE_BUILDER_ENABLED === 'true';
    this.debounceMs = Number(process.env.LOAD_PROFILE_BUILDER_DEBOUNCE_MS) || DEFAULT_DEBOUNCE_MS;
    this.maxWaitMs = Math.max(
      this.debounceMs,
      Number(process.env.LOAD_PROFILE_BUILDER_MAX_WAIT_MS) || DEFAULT_MAX_WAIT_MS,
    );

    if (this.isEnabled) {
      this.timer = setInterval(() => void this.drain(), TICK_MS);
      this.timer.unref?.();
      this.logger.log(
        `Tournament profile builder enabled — debounce ${this.debounceMs}ms, max wait ${this.maxWaitMs}ms`,
      );
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * A committed mutation. Synchronous, non-throwing and cheap: decides whether the tournament's profile is stale and,
   * if so, marks it pending. Never rebuilds here.
   */
  noteMutation(note: ProfileMutationNote): void {
    if (!this.isEnabled || !note?.tournamentId) return;
    try {
      const triggers = methodTriggers(note.methods);
      if (this.sizeChanged(note)) triggers.push(SIZE_TRIGGER);
      if (triggers.length) this.markPending(note.tournamentId, triggers);
    } catch (err: any) {
      // a profile can never fail a mutation
      this.logger.debug(`noteMutation ignored: ${err?.message}`);
    }
  }

  private sizeChanged({ tournamentId, recordBytes, partial }: ProfileMutationNote): boolean {
    if (partial || !recordBytes || recordBytes <= 0) return false;
    const baseline = this.sizeBaselines.get(tournamentId);
    if (baseline === undefined) {
      // First sight in this process is a baseline, not a change: a restart must not rebuild every scored tournament.
      this.setBaseline(tournamentId, recordBytes);
      return false;
    }
    const delta = Math.abs(recordBytes - baseline);
    return delta >= SIZE_CHANGE_MIN_BYTES && delta >= baseline * SIZE_CHANGE_FRACTION;
  }

  private setBaseline(tournamentId: string, bytes: number) {
    this.sizeBaselines.delete(tournamentId);
    if (this.sizeBaselines.size >= MAX_SIZE_BASELINES) {
      const oldest = this.sizeBaselines.keys().next().value;
      if (oldest !== undefined) this.sizeBaselines.delete(oldest);
    }
    this.sizeBaselines.set(tournamentId, bytes);
  }

  private markPending(tournamentId: string, triggers: string[]) {
    const now = Date.now();
    let entry = this.pending.get(tournamentId);
    if (!entry) {
      if (this.pending.size >= MAX_PENDING) {
        this.droppedTriggers += 1;
        if (this.droppedTriggers === 1 || this.droppedTriggers % 100 === 0)
          this.logger.warn(`Profile rebuild queue full at ${MAX_PENDING} — dropped ${this.droppedTriggers} trigger(s)`);
        return;
      }
      entry = { triggers: new Set(), firstAt: now, dueAt: now };
      this.pending.set(tournamentId, entry);
    }
    for (const trigger of triggers) entry.triggers.add(trigger);
    entry.dueAt = Math.min(now + this.debounceMs, entry.firstAt + this.maxWaitMs);
  }

  /** Rebuild what is due, one at a time. Exposed for specs; the timer calls it. */
  async drain(): Promise<number> {
    if (!this.isEnabled || this.draining) return 0;
    this.draining = true;
    let built = 0;
    try {
      const now = Date.now();
      const due = [...this.pending.entries()]
        .filter(([, entry]) => entry.dueAt <= now)
        .sort(([, a], [, b]) => a.dueAt - b.dueAt)
        .slice(0, MAX_PER_TICK);
      for (const [tournamentId, entry] of due) {
        this.pending.delete(tournamentId);
        const result = await this.regenerate(tournamentId, [...entry.triggers]);
        if (result.profile) built += 1;
      }
    } finally {
      this.draining = false;
    }
    return built;
  }

  /**
   * Compute a tournament's profile now. `save` writes it (and needs the builder enabled); otherwise it is only
   * returned. Never throws: a failure is counted and returned as `error`.
   */
  async regenerate(
    tournamentId: string,
    triggers: string[] = ['manual'],
    { save = true }: { save?: boolean } = {},
  ): Promise<{ profile?: TournamentProfile; error?: string }> {
    try {
      const profile = await this.compute(tournamentId, triggers);
      if (!profile) return { error: 'Tournament not found' };
      if (save) {
        if (!this.isEnabled) return { profile, error: 'LOAD_PROFILE_BUILDER_ENABLED is off: profile not stored' };
        await this.write(profile);
        this.setBaseline(tournamentId, profile.recordBytes);
        this.generated += 1;
      }
      return { profile };
    } catch (err: any) {
      this.failures += 1;
      this.lastError = err?.message ?? String(err);
      if (this.failures === 1 || this.failures % 50 === 0)
        this.logger.error(`Profile rebuild failed (${this.failures}x) for ${tournamentId}: ${this.lastError}`);
      return { error: this.lastError ?? 'profile failed' };
    }
  }

  private async compute(tournamentId: string, triggers: string[]): Promise<TournamentProfile | undefined> {
    if (!this.storage) return undefined;
    const fetched: any = await this.storage.fetchTournamentRecords({ tournamentIds: [tournamentId] });
    const tournamentRecord = fetched?.tournamentRecords?.[tournamentId];
    if (!tournamentRecord) return undefined;
    const rollup = await readRollup(this.pool, tournamentId, PROFILE_CALIBRATION.rollupHours);
    return buildTournamentProfile({ tournamentRecord, rollup, triggers });
  }

  private async write(profile: TournamentProfile): Promise<void> {
    await writeProfile(this.pool, profile);
  }

  /** The stored profile of one tournament, or undefined. */
  async read(tournamentId: string): Promise<StoredProfileRow | undefined> {
    if (!this.pool) return undefined;
    const { rows } = await this.pool.query(
      `SELECT tournament_id, generated_at, lifecycle_class, record_bytes, recommendation,
              predicted_cpu_share, predicted_ack_ms, profile
         FROM tournament_profile WHERE tournament_id = $1`,
      [tournamentId],
    );
    return rows[0];
  }

  /**
   * Tournaments whose profile recommends something, heaviest first, with any placement override already written
   * under the tournament's own id (`placement_pool`; a linked group's row is under its group key, 074). The override
   * is how a recommendation is approved; this list never writes one.
   */
  async recommendations({ kind, limit = 50 }: { kind?: RecommendationKind; limit?: number } = {}) {
    if (!this.pool) return [];
    const kinds = kind ? [kind] : [RECOMMENDATION.PREMIUM, RECOMMENDATION.LOCK_BOUND];
    const { rows } = await this.pool.query(
      `SELECT p.tournament_id, p.generated_at, p.lifecycle_class, p.record_bytes, p.recommendation,
              p.predicted_cpu_share, p.predicted_ack_ms,
              p.profile->'recommendation'->'reasons' AS reasons,
              p.profile->'expectedConcurrentScorers' AS expected_concurrent_scorers,
              tp.pool AS placement_pool
         FROM tournament_profile p
    LEFT JOIN tournament_placement tp ON tp.tournament_id = p.tournament_id
        WHERE p.recommendation = ANY($1::text[])
     ORDER BY p.predicted_cpu_share DESC, p.tournament_id
        LIMIT $2`,
      [kinds, limit],
    );
    return rows;
  }

  getStatus() {
    return {
      enabled: this.isEnabled,
      debounceMs: this.debounceMs,
      maxWaitMs: this.maxWaitMs,
      pending: this.pending.size,
      maxPending: MAX_PENDING,
      generated: this.generated,
      failures: this.failures,
      droppedTriggers: this.droppedTriggers,
      lastError: this.lastError,
    };
  }

  /** Pending tournaments and their triggers (specs and the status surface). */
  pendingTriggers(): Record<string, string[]> {
    return Object.fromEntries([...this.pending.entries()].map(([id, entry]) => [id, [...entry.triggers].sort()]));
  }
}

/** Store (or replace) a tournament's profile: one row per tournament (migration 082). */
export async function writeProfile(db: Pick<Pool, 'query'>, profile: TournamentProfile): Promise<void> {
  await db.query(
    `INSERT INTO tournament_profile
       (tournament_id, generated_at, lifecycle_class, record_bytes, recommendation,
        predicted_cpu_share, predicted_ack_ms, profile)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tournament_id) DO UPDATE SET
       generated_at        = EXCLUDED.generated_at,
       lifecycle_class     = EXCLUDED.lifecycle_class,
       record_bytes        = EXCLUDED.record_bytes,
       recommendation      = EXCLUDED.recommendation,
       predicted_cpu_share = EXCLUDED.predicted_cpu_share,
       predicted_ack_ms    = EXCLUDED.predicted_ack_ms,
       profile             = EXCLUDED.profile`,
    [
      profile.tournamentId,
      profile.generatedAt,
      profile.lifecycleClass,
      profile.recordBytes,
      profile.recommendation.kind,
      profile.prediction.cpuShare,
      profile.prediction.predictedAckMs,
      JSON.stringify(profile),
    ],
  );
}

/**
 * One tournament's 043 rollup over a trailing window. The peak hour sums the lifecycle classes of a bucket first:
 * rows are per (tournament, hour, class), and a class change inside an hour splits it.
 */
export async function readRollup(
  db: Pick<Pool, 'query'>,
  tournamentId: string,
  hours: number,
): Promise<LoadRollup | null> {
  const { rows } = await db.query(
    `WITH hourly AS (
       SELECT bucket_start,
              SUM(mutation_count)   AS mutations,
              SUM(total_elapsed_ms) AS total_elapsed_ms,
              MAX(max_elapsed_ms)   AS max_elapsed_ms,
              MAX(max_record_bytes) AS max_record_bytes
         FROM tournament_load_profile
        WHERE tournament_id = $1 AND bucket_start >= NOW() - ($2 || ' hours')::interval
     GROUP BY bucket_start)
     SELECT COALESCE(SUM(mutations), 0)        AS mutations,
            COALESCE(MAX(mutations), 0)        AS peak_hour_mutations,
            COALESCE(SUM(total_elapsed_ms), 0) AS total_elapsed_ms,
            COALESCE(MAX(max_elapsed_ms), 0)   AS max_elapsed_ms,
            COALESCE(MAX(max_record_bytes), 0) AS max_record_bytes
       FROM hourly`,
    [tournamentId, hours],
  );
  const row = rows[0];
  if (!row || !Number(row.mutations)) return null;
  return {
    windowHours: hours,
    mutations: Number(row.mutations),
    peakHourMutations: Number(row.peak_hour_mutations),
    totalElapsedMs: Number(row.total_elapsed_ms),
    maxElapsedMs: Number(row.max_elapsed_ms),
    maxRecordBytes: Number(row.max_record_bytes),
  };
}
