import 'core-js/actual/array/to-sorted';
import 'dotenv/config';

// Registers the factory's per-request state provider and global methods, exactly as CFS does at boot; the span is
// built by the same `buildSnapshotDeltas` CFS uses inline, so the two cannot diverge.
import './modules/factory/engines/getMutationEngine';

import { describeProducerLockHolder, tryAcquireProducerLock } from './modules/factory/projection/producerSingletonLock';
import { drainParticipantDocumentRequests } from './modules/factory/projection/participantDocumentProducer';
import { PostgresProjectionOutboxStorage } from './storage/postgres/postgres-projection-outbox.storage';
import { drainSnapshotRequests } from './modules/factory/projection/snapshotProducer';
import { drainDeltaRequests } from './modules/factory/projection/deltaProducer';
import { getPostgresConfig } from './storage/postgres/postgres.config';
import { attachPoolErrorHandler } from './storage/pool-error-handler';
import { Logger } from '@nestjs/common';
import { hostname } from 'node:os';
import { Pool } from 'pg';
import {
  outboxPersistenceSetting,
  reconcileOutboxPersistence,
  recoverFromCrash,
} from './storage/postgres/outboxPersistence';

/**
 * Projection-Producer: builds, in its own process so the build never runs on CFS's event loop,
 *   - the read-model deltas of mutations recorded as intents in deferred mode (`PROJECTION_DELTA_MODE=deferred`;
 *     Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md 2.7), so no delta is built inside a tournament lock,
 *   - the read-model snapshot spans wholesale saves request in deferred mode (`PROJECTION_SNAPSHOT_MODE=deferred`;
 *     Mentat/planning/CFS_LARGE_SAVES.md §10), and
 *   - the public participant document spans that participant changes request, in every mode
 *     (Mentat/planning/PUBLIC_VIEWS_PRIVACY_PLACEMENT.md, W3). Public participant details go stale while it is down,
 *     so courthive-notify alerts on the age of the oldest pending request.
 *
 * ONE instance: a session advisory lock is held for the life of the process; a second instance waits for it. Two
 * producers would only race the fence (which keeps the result correct), but would double the work.
 *
 * A producer whose outbox is disabled never takes the lock: it would hold it while producing nothing, and an enabled
 * producer on another host sharing the database would wait behind it indefinitely (prod, 2026-10-29).
 */
const logger = new Logger('ProjectionProducer');
const POLL_MS = Number(process.env.PROJECTION_PRODUCER_POLL_MS) || 1000;
const BATCH = Number(process.env.PROJECTION_PRODUCER_BATCH) || 25;

let stopping = false;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function holdSingletonLock(pool: Pool) {
  const client = await pool.connect();
  while (!stopping) {
    if (await tryAcquireProducerLock(client)) return client;
    const holder = await describeProducerLockHolder(client).catch(() => undefined);
    logger.warn(`another Projection-Producer holds the lock (${holder ?? 'holder not visible'}); waiting`);
    await sleep(10_000);
  }
  client.release();
  return undefined;
}

async function idleUntilStopped() {
  while (!stopping) await sleep(POLL_MS);
}

async function run() {
  // The application_name names the host in pg_stat_activity, so a holder on another machine is identifiable.
  const config = { ...getPostgresConfig(), application_name: `projection-producer@${hostname()}` };
  const pool = attachPoolErrorHandler(new Pool(config), 'projection-producer');
  const outbox = new PostgresProjectionOutboxStorage(pool);
  if (!outbox.isEnabled) {
    logger.warn('PROJECTION_OUTBOX_ENABLED is not true: nothing will be produced; not taking the producer lock');
    await idleUntilStopped();
    await pool.end();
    return;
  }

  const lockClient = await holdSingletonLock(pool);
  if (!lockClient) return;

  // Under the lock, so one producer sets the outbox's persistence and one recovers a crash. A bad setting or a refused
  // switch stops the producer: running with the outbox in a state the operator did not choose would be silent.
  const persistence = outboxPersistenceSetting();
  const switched = await reconcileOutboxPersistence(pool, persistence);
  if (switched.length) logger.warn(`READ_MODEL_TABLES=${persistence}: set ${switched.join(', ')} ${persistence}`);
  const recovered = await recoverFromCrash(pool);
  if (recovered !== undefined) {
    logger.warn(`the outbox was emptied by a crash: requested a rebuild of ${recovered} tournament(s), new epoch`);
  }
  logger.log(`started (poll ${POLL_MS} ms, batch ${BATCH}, outbox ${persistence})`);

  while (!stopping) {
    try {
      // Deltas first: they carry live results. Then snapshots, which matter more to readers than a participant's public
      // details; a documents span read after a snapshot sees the same stored record either way.
      const deltas = await drainDeltaRequests(outbox, { limit: BATCH });
      if (deltas.examined) logger.log(`drained deltas ${JSON.stringify(deltas)}`);
      if (deltas.failed) logger.error(`deltas: ${deltas.failed} build(s) failed; intents kept for retry`);
      const snapshots = await drainSnapshotRequests(outbox, { limit: BATCH });
      if (snapshots.examined) logger.log(`drained snapshots ${JSON.stringify(snapshots)}`);
      const documents = await drainParticipantDocumentRequests(outbox, { limit: BATCH });
      if (documents.examined) logger.log(`drained participant documents ${JSON.stringify(documents)}`);
      if (documents.failed)
        logger.error(`participant documents: ${documents.failed} build(s) failed; requests kept for retry`);
      if (!deltas.examined && !snapshots.examined && !documents.examined) await sleep(POLL_MS);
    } catch (err: any) {
      logger.error(`drain failed: ${err?.message ?? String(err)}`);
      await sleep(POLL_MS);
    }
  }
  lockClient.release();
  await pool.end();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopping = true;
  });
}

run().catch((err) => {
  logger.error(`fatal: ${err?.message ?? String(err)}`);
  process.exit(1);
});
