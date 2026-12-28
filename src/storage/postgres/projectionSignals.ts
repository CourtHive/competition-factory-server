import { Logger } from '@nestjs/common';

// constants and types
import type { Pool } from 'pg';

/**
 * Postgres notification channels. All three carry hints only: a lost notification costs time, never correctness,
 * because the read side still polls its outbox and every desk still asks for its own data.
 *
 *  - `projection_queue_written`, this server to the read-model service: outbox rows were committed. No payload.
 *  - `projection_applied`, the read-model service to this server: the read model now holds the changes for these
 *    tournaments. Payload: a JSON array of tournament ids.
 *  - `operator_access_changed`, raised by triggers (migration 084): a grant or assignment of this tournament changed,
 *    or, with '*', a provider membership did.
 *
 * The first two are a contract with the read-model service. Change them in both services or not at all.
 */
export const OUTBOX_WRITTEN_CHANNEL = 'projection_queue_written';
export const PROJECTION_APPLIED_CHANNEL = 'projection_applied';
export const OPERATOR_ACCESS_CHANNEL = 'operator_access_changed';

/**
 * Tells the read-model service that outbox rows were committed, so it applies them now instead of at its next poll.
 *
 * ALWAYS AFTER THE COMMIT, in a statement of its own, and never awaited by the command. A transaction that notifies
 * holds a cluster-wide lock from before its commit until the commit is flushed, so a NOTIFY inside the transaction
 * that wrote the rows (or a trigger on the outbox) would make every scoring commit wait for the one before it. Sent
 * from here it is a transaction that writes nothing else.
 *
 * One at a time: a write committed while a notification is in flight asks for one more when it returns, so any number
 * of commits in that window cost one statement. A notification that fails is dropped; the poll still drains.
 */
export class OutboxWrittenSignal {
  private readonly logger = new Logger(OutboxWrittenSignal.name);
  private inFlight = false;
  private again = false;
  private failed = false;

  constructor(private readonly pool: Pool) {}

  send(): void {
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.inFlight = true;
    // Inside the chain, so that a pool that throws at once is a failed notification and not a failed caller.
    Promise.resolve()
      .then(() => this.pool.query('SELECT pg_notify($1, $2)', [OUTBOX_WRITTEN_CHANNEL, '']))
      .then(
        () => {
          if (this.failed) this.logger.log('outbox-written notifications are sent again');
          this.failed = false;
        },
        (err: Error) => {
          // Once per outage: the read side falls back to its poll, which is slower and still correct.
          if (!this.failed) this.logger.warn(`outbox-written notification not sent: ${err?.message ?? String(err)}`);
          this.failed = true;
        },
      )
      .finally(() => {
        this.inFlight = false;
        if (!this.again) return;
        this.again = false;
        this.send();
      });
  }
}
