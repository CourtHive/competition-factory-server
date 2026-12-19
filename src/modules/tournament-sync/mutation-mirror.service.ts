import { Inject, Injectable, Logger, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { commandFingerprint } from 'src/storage/postgres/commandReceipts';
import { commandClient } from 'src/storage/postgres/commandTransaction';
import { PG_POOL } from 'src/storage/postgres/postgres.config';
import { upstreamCredentialProblem } from './upstreamCredential';
import { RelayConfig } from '../relay/relay.config';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';

const MAX_BACKOFF_MS = 60_000;
const DRAIN_INTERVAL_MS = 3_000;
const MAX_BATCH = 20;

/** Who an unattributed command is receipted as upstream: its minted commandId is unique on its own. */
export const UNATTRIBUTED_MIRROR_ACTOR = 'mirror:unattributed';

export interface MirrorQueueEntry {
  sequence: number;
  tournamentIds: string[];
  methods: any[];
  createdAt: string;
  attempts: number;
  lastError?: string;
  /** The original command's identity, which upstream receipts key on. Absent only on a row queued before 083. */
  commandId?: string;
  commandActor?: string;
  commandFingerprint?: string;
}

/** What one mirrored command carries: the canonical methods, and the identity of the command that wrote them. */
export interface MirrorRecord {
  tournamentIds: string[];
  methods: any[];
  /** The client's key, when it sent one; otherwise one is minted here and stored, so every resend reuses it. */
  commandId?: string;
  /** The verified local actor (`userId ?? sub ?? email`), the same derivation the upstream controller applies. */
  commandActor?: string;
  /** The hash of the client intent as sent, before server stamping (`commandFingerprint`). */
  commandFingerprint?: string;
}

/**
 * Local-only service that durably mirrors mutation payloads to the
 * upstream cloud factory-server.
 *
 * DURABLE WITH THE COMMIT: the queue row is written inside the command's own transaction (executionQueue, through
 * the services bag), so a mutation the venue acknowledged always has its row and a rolled-back one never does.
 * Before, the row was inserted fire-and-forget after COMMIT, and a crash or a DB error in between lost a mutation
 * the venue had already acknowledged.
 *
 * IDEMPOTENT UPSTREAM: each row stores the original command's `commandId`, verified actor and intent fingerprint,
 * and the drain sends them as `mirroredCommand`. The upstream controller, for a caller it trusts to forward identity
 * (`MUTATION_MIRROR_KEY_IDS`, see factory/helpers/mirroredCommand.ts), receipts the command under that
 * `(actor, commandId)` instead of under the mirror's own credential. So a post whose response is lost applies once
 * on retry, and the same command sent upstream directly (a scorer on 4G) and through the mirror applies once.
 *
 * The queue survives process restarts. The schema is migration 083.
 */
@Injectable()
export class MutationMirrorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MutationMirrorService.name);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private currentBackoff = 0;
  private draining = false;

  constructor(
    private readonly config: RelayConfig,
    @Optional() @Inject(PG_POOL) private readonly pool?: Pool,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.pool) {
      this.logger.log('MutationMirrorService disabled (no Postgres pool — STORAGE_PROVIDER != postgres)');
      return;
    }

    if (!this.config.upstreamServerUrl) {
      this.logger.log('MutationMirrorService disabled (UPSTREAM_SERVER_URL unset)');
      return;
    }
    // Reported, not enforced: a deployment that works today keeps working, and one that cannot work says
    // so once at boot instead of a WARN per drain that never names the cause.
    const credentialProblem = upstreamCredentialProblem(this.config.upstreamApiKey);
    if (credentialProblem) {
      this.logger.error(
        `MutationMirrorService cannot authenticate upstream: ${credentialProblem}. Every mirrored mutation ` +
          'will be refused and the queue will hold from its first entry.',
      );
    }
    this.scheduleNext(DRAIN_INTERVAL_MS);
    this.logger.log(`MutationMirrorService started — target=${this.config.upstreamServerUrl}`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Whether this deployment mirrors at all. False without Postgres or without UPSTREAM_SERVER_URL, and then
   * FactoryService hands no mirror to the command: no row, and no transaction a mirror would need.
   */
  get isEnabled(): boolean {
    return !!this.pool && !!this.config.upstreamServerUrl;
  }

  /**
   * Record a committed-to-be mutation for upstream mirroring. Called by executionQueue INSIDE the command's
   * transaction, on its connection: the row commits or rolls back with the record. Not fail-soft on purpose: an
   * insert that fails here fails the command, because a venue that acknowledged a mutation it could not queue would
   * lose it upstream. Outside a command transaction (an admin call, a test) it writes on the pool.
   */
  async enqueue(record: MirrorRecord): Promise<void> {
    if (!this.pool) return;
    const identity = mirrorIdentity(record);
    await (commandClient(this.pool) ?? this.pool).query(
      `INSERT INTO mutation_mirror_queue (tournament_ids, methods, command_id, command_actor, command_fingerprint)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        record.tournamentIds,
        JSON.stringify(record.methods),
        identity.commandId,
        identity.commandActor,
        identity.commandFingerprint,
      ],
    );
  }

  /** Current queue depth — exposed for monitoring / admin UI. */
  async depth(): Promise<number> {
    if (!this.pool) return 0;
    const result = await this.pool.query('SELECT COUNT(*)::int AS count FROM mutation_mirror_queue');
    return result.rows[0].count;
  }

  /** Exposed for tests so we don't need to wait for the timer. */
  async drainOnce(): Promise<{ sent: number; failed: number }> {
    if (this.draining) return { sent: 0, failed: 0 };
    this.draining = true;
    try {
      const batch = await this.peek(MAX_BATCH);
      if (batch.length === 0) {
        this.currentBackoff = 0;
        return { sent: 0, failed: 0 };
      }

      let sent = 0;
      let failed = 0;

      // Mirror entries one at a time in sequence order — each is an
      // independent executionQueue call on the upstream server.
      for (const entry of batch) {
        try {
          await this.postMutation(await this.withIdentity(entry));
          await this.ack(entry.sequence);
          sent++;
        } catch (err) {
          const message = (err as Error)?.message ?? String(err);
          await this.nack(entry.sequence, message);
          failed++;
          // Stop on first failure — preserve ordering
          this.bumpBackoff();
          this.logger.warn(`mirror failed: ${message} — backoff ${this.currentBackoff}ms`);
          break;
        }
      }

      if (failed === 0) this.currentBackoff = 0;
      return { sent, failed };
    } finally {
      this.draining = false;
    }
  }

  private scheduleNext(delayMs: number): void {
    this.timer = setTimeout(async () => {
      try {
        await this.drainOnce();
      } catch (error) {
        this.bumpBackoff();
        this.logger.warn(
          `Queue drain failed: ${error instanceof Error ? error.message : String(error)} — retry in ${this.currentBackoff}ms`,
        );
      }
      const next = this.currentBackoff > 0 ? this.currentBackoff : DRAIN_INTERVAL_MS;
      if (this.timer !== null) this.scheduleNext(next);
    }, delayMs);
    if (this.timer.unref) this.timer.unref();
  }

  private async postMutation(entry: MirrorQueueEntry): Promise<void> {
    const url = `${this.config.upstreamServerUrl?.replace(/\/$/, '')}/factory`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.upstreamApiKey) {
      headers.Authorization = `Bearer ${this.config.upstreamApiKey}`;
    }
    const body = JSON.stringify({
      tournamentIds: entry.tournamentIds,
      methods: entry.methods,
      mirroredCommand: {
        commandId: entry.commandId,
        actor: entry.commandActor,
        fingerprint: entry.commandFingerprint,
      },
    });
    const response = await fetch(url, { method: 'POST', headers, body });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = (await response.json()) as {
      success?: boolean;
      error?: string | { message?: string; code?: string };
    } | null;
    if (result?.success !== true || result.error) {
      const reason = result?.error;
      throw new Error(
        typeof reason === 'string' ? reason : (reason?.message ?? reason?.code ?? 'Upstream did not confirm mutation'),
      );
    }
  }

  // --- Postgres queue primitives (only called when pool is confirmed non-null) ---

  private async peek(limit: number): Promise<MirrorQueueEntry[]> {
    const result = await this.pool!.query(
      `SELECT sequence, tournament_ids, methods, created_at, attempts, last_error,
              command_id, command_actor, command_fingerprint
       FROM mutation_mirror_queue ORDER BY sequence LIMIT $1`,
      [limit],
    );
    return result.rows.map(rowToEntry);
  }

  /**
   * A row queued before migration 083 has no identity. Mint one and STORE it before the first post, so a resend
   * after a lost answer reuses it. The conditional UPDATE keeps a concurrent drain from minting a second one.
   */
  private async withIdentity(entry: MirrorQueueEntry): Promise<MirrorQueueEntry> {
    if (entry.commandId && entry.commandActor && entry.commandFingerprint) return entry;
    const identity = mirrorIdentity(entry);
    const result = await this.pool!.query(
      `UPDATE mutation_mirror_queue
          SET command_id = COALESCE(command_id, $2),
              command_actor = COALESCE(command_actor, $3),
              command_fingerprint = COALESCE(command_fingerprint, $4)
        WHERE sequence = $1
        RETURNING sequence, tournament_ids, methods, created_at, attempts, last_error,
                  command_id, command_actor, command_fingerprint`,
      [entry.sequence, identity.commandId, identity.commandActor, identity.commandFingerprint],
    );
    return result.rows[0] ? rowToEntry(result.rows[0]) : { ...entry, ...identity };
  }

  private async ack(sequence: number): Promise<void> {
    await this.pool!.query('DELETE FROM mutation_mirror_queue WHERE sequence = $1', [sequence]);
  }

  private async nack(sequence: number, error: string): Promise<void> {
    await this.pool!.query(
      `UPDATE mutation_mirror_queue SET attempts = attempts + 1, last_error = $2 WHERE sequence = $1`,
      [sequence, error],
    );
  }

  private bumpBackoff(): void {
    if (this.currentBackoff === 0) {
      this.currentBackoff = DRAIN_INTERVAL_MS;
    } else {
      this.currentBackoff = Math.min(this.currentBackoff * 2, MAX_BACKOFF_MS);
    }
  }
}

function rowToEntry(row: any): MirrorQueueEntry {
  return {
    sequence: Number(row.sequence),
    tournamentIds: row.tournament_ids,
    methods: row.methods,
    createdAt: row.created_at?.toISOString?.() ?? row.created_at,
    attempts: row.attempts,
    lastError: row.last_error ?? undefined,
    commandId: row.command_id ?? undefined,
    commandActor: row.command_actor ?? undefined,
    commandFingerprint: row.command_fingerprint ?? undefined,
  };
}

/**
 * The identity a row is mirrored under. A client key is kept as sent. A command without one gets a key minted once,
 * here, and stored with the row: every resend of that row reuses it, so upstream receipts it once. The fingerprint is
 * the client's, as the controller hashed it before stamping; a row without one hashes what it carries.
 */
function mirrorIdentity(
  record: MirrorRecord,
): Required<Pick<MirrorRecord, 'commandId' | 'commandActor' | 'commandFingerprint'>> {
  return {
    commandId: record.commandId ?? `mirror-${randomUUID()}`,
    commandActor: record.commandActor || UNATTRIBUTED_MIRROR_ACTOR,
    commandFingerprint:
      record.commandFingerprint ?? commandFingerprint({ tournamentIds: record.tournamentIds, methods: record.methods }),
  };
}
