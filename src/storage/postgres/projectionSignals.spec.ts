import { PostgresProjectionOutboxStorage } from './postgres-projection-outbox.storage';
import { commandTransaction, runCommittedEffects } from './commandTransaction';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  OPERATOR_ACCESS_CHANNEL,
  OUTBOX_WRITTEN_CHANNEL,
  OutboxWrittenSignal,
  PROJECTION_APPLIED_CHANNEL,
} from './projectionSignals';

// constants and types
import type { ProjectionDelta } from '../interfaces/projection-outbox-storage.interface';
import type { Pool, PoolClient } from 'pg';

const NOTIFY = 'SELECT pg_notify($1, $2)';
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred() {
  let settle: { resolve: () => void; reject: (err: Error) => void } | undefined;
  const promise = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  return { promise, resolve: () => settle?.resolve(), reject: (err: Error) => settle?.reject(err) };
}

describe('channel names', () => {
  // The first two are read by the read-model service: a rename here alone silently returns it to its poll.
  it('are the ones the read-model service and migration 084 use', () => {
    expect(OUTBOX_WRITTEN_CHANNEL).toBe('projection_queue_written');
    expect(PROJECTION_APPLIED_CHANNEL).toBe('projection_applied');
    expect(OPERATOR_ACCESS_CHANNEL).toBe('operator_access_changed');
  });
});

describe('the outbox-written notification', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends one statement, and one more for any number of commits while it is in flight', async () => {
    const flights = [deferred(), deferred(), deferred()];
    const query = vi.fn<(...statement: unknown[]) => Promise<void>>(() => flights[query.mock.calls.length - 1].promise);
    const signal = new OutboxWrittenSignal({ query } as unknown as Pool);

    signal.send();
    await tick();
    expect(query.mock.calls).toEqual([[NOTIFY, [OUTBOX_WRITTEN_CHANNEL, '']]]);

    signal.send();
    signal.send();
    signal.send();
    await tick();
    expect(query).toHaveBeenCalledTimes(1);

    flights[0].resolve();
    await tick();
    expect(query).toHaveBeenCalledTimes(2);

    flights[1].resolve();
    await tick();
    expect(query).toHaveBeenCalledTimes(2);

    signal.send();
    await tick();
    expect(query).toHaveBeenCalledTimes(3);
    flights[2].resolve();
  });

  it('never fails its caller, logs an outage once and its end once', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const query = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('pool ended');
      })
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValue({ rows: [] });
    const signal = new OutboxWrittenSignal({ query } as unknown as Pool);

    expect(() => signal.send()).not.toThrow();
    await tick();
    signal.send();
    await tick();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();

    signal.send();
    await tick();
    signal.send();
    await tick();
    expect(query).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

/**
 * WHEN the outbox storage notifies. A transaction that notifies holds a cluster-wide lock until its commit is
 * flushed, so the notification must never be a statement of the transaction that writes the rows: it goes through
 * the pool, after that transaction's COMMIT. These cases read the order of statements, which a real database hides.
 */
describe('the outbox storage notifies after its rows are committed', () => {
  const delta = (n: number): ProjectionDelta => ({
    tournamentId: 't-1',
    op: 'upsert',
    table: 'match_ups',
    key: { match_up_id: `m-${n}` },
    row: { match_up_id: `m-${n}`, tournament_id: 't-1' },
    topic: 'test',
  });

  function harness(options: { failOn?: string; fence?: boolean } = {}) {
    const log: string[] = [];
    const label = (sql: string) => {
      if (sql.startsWith('INSERT INTO projection_queue')) return 'INSERT';
      if (sql.includes('pg_notify')) return 'NOTIFY';
      return sql.split(' ').slice(0, 4).join(' ');
    };
    const client = {
      query: vi.fn(async (sql: string) => {
        log.push(`client:${label(sql)}`);
        if (options.failOn && label(sql) === options.failOn) throw new Error(`${options.failOn} failed`);
        // The fence of a build made outside the lock: is the stored record still the one that was read?
        if (sql.includes('FOR SHARE') && options.fence !== undefined) return { rows: [{ unchanged: options.fence }] };
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => client),
      query: vi.fn(async (sql: string) => {
        log.push(`pool:${label(sql)}`);
        return { rows: [], rowCount: 0 };
      }),
    };
    const outbox = new PostgresProjectionOutboxStorage(pool as unknown as Pool);
    return { outbox, pool: pool as unknown as Pool, client: client as unknown as PoolClient, log };
  }

  it('in its own transaction: once, through the pool, after COMMIT', async () => {
    const { outbox, log } = harness();
    await outbox.enqueue([delta(1), delta(2)]);
    await tick();
    expect(log).toEqual(['client:BEGIN', 'client:INSERT', 'client:COMMIT', 'pool:NOTIFY']);
  });

  it('sends nothing when the transaction rolls back, and nothing when there was nothing to write', async () => {
    const failing = harness({ failOn: 'INSERT' });
    await expect(failing.outbox.enqueue([delta(1)])).rejects.toThrow('INSERT failed');
    await tick();
    expect(failing.log).toEqual(['client:BEGIN', 'client:INSERT', 'client:ROLLBACK']);
    // The connection goes back to the pool: a later transaction on it that writes no rows must not notify.
    const request = { tournamentId: 't-1', requestedAt: '2099-01-01', updatedAt: '2099-01-01', deltas: [delta(2)] };
    expect(await failing.outbox.completeSnapshot(request)).toBe('missing');
    await tick();
    expect(failing.log.filter((entry) => entry.endsWith('NOTIFY'))).toEqual([]);

    const empty = harness();
    await empty.outbox.enqueue([]);
    await tick();
    expect(empty.log).toEqual([]);

    const uncommitted = harness({ failOn: 'COMMIT' });
    await expect(uncommitted.outbox.enqueue([delta(1)])).rejects.toThrow('COMMIT failed');
    await tick();
    expect(uncommitted.log.filter((entry) => entry.endsWith('NOTIFY'))).toEqual([]);
  });

  it('a build made outside the lock notifies when its rows were written, not when the record had changed', async () => {
    const build = { tournamentId: 't-1', updatedAt: '2099-01-01', deltas: [delta(1)] };
    const written = harness({ fence: true });
    expect(await written.outbox.enqueueIfUnchanged(build)).toBe('enqueued');
    await tick();
    expect(written.log.slice(-3)).toEqual(['client:INSERT', 'client:COMMIT', 'pool:NOTIFY']);

    const changed = harness({ fence: false });
    expect(await changed.outbox.enqueueIfUnchanged(build)).toBe('changed');
    await tick();
    expect(changed.log.filter((entry) => entry.endsWith('NOTIFY') || entry.endsWith('INSERT'))).toEqual([]);
  });

  it("inside a command: not on the command's connection, and only once the command has committed", async () => {
    const { outbox, pool, client, log } = harness();
    const afterCommit: Array<() => Promise<void>> = [];
    await commandTransaction.run({ pool, client, afterCommit }, async () => {
      await outbox.enqueue([delta(1)]);
      await outbox.enqueue([delta(2)]);
    });
    await tick();
    expect(log).toEqual([
      'client:SAVEPOINT projection_enqueue',
      'client:INSERT',
      'client:RELEASE SAVEPOINT projection_enqueue',
      'client:SAVEPOINT projection_enqueue',
      'client:INSERT',
      'client:RELEASE SAVEPOINT projection_enqueue',
    ]);
    expect(afterCommit).toHaveLength(2);

    // The command commits and runs its effects: two writes, one notification in flight and at most one more.
    await runCommittedEffects(afterCommit);
    await tick();
    await tick();
    const notified = log.filter((entry) => entry.endsWith('NOTIFY'));
    expect(notified.length).toBeGreaterThanOrEqual(1);
    expect(notified.length).toBeLessThanOrEqual(2);
    expect(new Set(notified)).toEqual(new Set(['pool:NOTIFY']));
  });

  it('inside a command that rolls back: its effects are dropped, so nothing is sent', async () => {
    const { outbox, pool, client, log } = harness();
    const afterCommit: Array<() => Promise<void>> = [];
    await commandTransaction.run({ pool, client, afterCommit }, () => outbox.enqueue([delta(1)]));
    await tick();
    expect(log.filter((entry) => entry.endsWith('NOTIFY'))).toEqual([]);

    const failing = harness({ failOn: 'INSERT' });
    const dropped: Array<() => Promise<void>> = [];
    await expect(
      commandTransaction.run({ pool: failing.pool, client: failing.client, afterCommit: dropped }, () =>
        failing.outbox.enqueue([delta(1)]),
      ),
    ).rejects.toThrow('INSERT failed');
    expect(dropped).toEqual([]);
  });
});
