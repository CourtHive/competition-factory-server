import { OPERATOR_ACCESS_CHANNEL, PROJECTION_APPLIED_CHANNEL } from 'src/storage/postgres/projectionSignals';
import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { notifyAllOperators, notifyOperators } from '../messaging/realtime/operatorChanges';
import { PG_POOL } from 'src/storage/postgres/postgres.config';
import { Client } from 'pg';

// constants and types
import type { Pool } from 'pg';

const RETRY_MS = [1000, 2000, 5000, 15000, 30000];
export const LISTENER_NAME = 'cfs-operator-wake';

export interface OperatorWakeStatus {
  /** Whether this process hears the two channels. False means desks get only this process's own wake-ups and their poll. */
  listening: boolean;
  /** `projection_applied` notifications heard since start. */
  applied: number;
  /** `operator_access_changed` notifications heard since start. */
  access: number;
}

/**
 * Wake-ups for operator desks that reach this process through Postgres.
 *
 * A desk's event stream wakes when this process commits a mutation of its tournament. Two more things must wake it,
 * and neither starts in this process:
 *
 *  - `projection_applied`: the read-model service has applied changes for a tournament. A desk reads its day from
 *    that service, and the wake-up sent at commit can arrive before the change is there to read. This one arrives
 *    when it is. The two usually fall inside the stream's 150 ms coalescing window and leave as one frame.
 *  - `operator_access_changed`: a grant or assignment of a tournament changed, or with '*' a provider membership
 *    did (migration 084). The stream rechecks access when woken, so a desk that lost access is closed at once
 *    instead of at its next poll.
 *
 * Every CFS process listens for itself, so these wake-ups need no relay between processes.
 *
 * LISTEN belongs to one session, so it has a connection of its own, kept out of the pool. When that connection ends
 * it is opened again with a growing delay, and every desk of this process is woken once it is back: notifications are
 * not kept for a session that was not there. While it is down a desk still has this process's own wake-ups and its
 * poll.
 *
 * Started only where the operator routes are served (`OPERATOR_MATCH_ENABLED`): without them there is no desk to wake.
 */
@Injectable()
export class OperatorWakeRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OperatorWakeRelay.name);
  private client: Client | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private listening = false;
  private stopped = false;
  private attempts = 0;
  private applied = 0;
  private access = 0;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  onApplicationBootstrap(): void {
    if (process.env.OPERATOR_MATCH_ENABLED === 'true') this.start();
  }

  start(): void {
    void this.connect();
  }

  status(): OperatorWakeStatus {
    return { listening: this.listening, applied: this.applied, access: this.access };
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    const client = this.client;
    this.client = null;
    this.listening = false;
    await client?.end().catch(() => undefined);
  }

  /** One notification. Exported through the class so the routing is tested without a database. */
  receive(channel: string, payload: string | undefined): void {
    if (channel === OPERATOR_ACCESS_CHANNEL) {
      this.access += 1;
      if (payload === '*') notifyAllOperators();
      else if (payload) notifyOperators(payload);
      return;
    }
    if (channel !== PROJECTION_APPLIED_CHANNEL) return;
    this.applied += 1;
    let ids: unknown;
    try {
      ids = JSON.parse(payload ?? '');
    } catch {
      return;
    }
    if (!Array.isArray(ids)) return;
    for (const id of ids) if (typeof id === 'string') notifyOperators(id);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const options = this.pool.options;
    // The pool keeps its password out of enumeration, so a spread alone would drop it. The name is how this session
    // is told apart in pg_stat_activity: it sits idle on purpose.
    const client = new Client({
      ...options,
      password: options.password,
      keepAlive: true,
      application_name: LISTENER_NAME,
    });
    this.client = client;
    client.on('error', (err) => this.lost(client, err));
    client.on('end', () => this.lost(client));
    client.on('notification', (message) => this.receive(message.channel, message.payload));
    try {
      await client.connect();
      await client.query(`LISTEN ${PROJECTION_APPLIED_CHANNEL}`);
      await client.query(`LISTEN ${OPERATOR_ACCESS_CHANNEL}`);
    } catch (err) {
      this.lost(client, err as Error);
      return;
    }
    if (this.client !== client) return;
    const again = this.attempts > 0;
    this.attempts = 0;
    this.listening = true;
    if (!again) return;
    this.logger.log('hearing read-model and access changes again; every open desk is asked to reread');
    notifyAllOperators();
  }

  private lost(client: Client, err?: Error): void {
    if (this.client !== client) return;
    this.client = null;
    const wasListening = this.listening;
    this.listening = false;
    // A second 'error' on a connection already given up must not find the process without a listener.
    client.removeAllListeners();
    client.on('error', () => undefined);
    client.end().catch(() => undefined);
    if (this.stopped) return;
    const delay = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)];
    if (wasListening || this.attempts === 0) {
      this.logger.warn(
        `not hearing read-model and access changes (${err?.message ?? 'connection ended'}): desks keep this ` +
          `process's own wake-ups and their poll. Retrying in ${delay} ms`,
      );
    }
    this.attempts += 1;
    this.retry = setTimeout(() => void this.connect(), delay);
    this.retry.unref?.();
  }
}
