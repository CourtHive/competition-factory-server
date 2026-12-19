/**
 * DRIFT SENTINEL settings (Mentat planning/CFS_HIVE_SCALE_PROGRAM.md, item 1.4; docs/storage-configuration.md).
 *
 *   CFS_SHARD_DRIFT_SENTINEL_MS     the scan interval in milliseconds. Unset, empty or 0: OFF (the default), as every
 *                                   sharding switch in CFS is. A value below the floor is raised to it.
 *   CFS_SHARD_DRIFT_SENTINEL_BATCH  sharded tournaments checked per tick (default 25, at most 500).
 *
 * Off means no timer: nothing is scanned and nothing new is quarantined. The fence is not a setting: a quarantine row
 * that exists stops partial saves for its tournament whether the scan runs or not, and an operator can still run one
 * tick by hand (POST /admin/shard-drift/tick).
 */
export const SENTINEL_INTERVAL_ENV = 'CFS_SHARD_DRIFT_SENTINEL_MS';
export const SENTINEL_BATCH_ENV = 'CFS_SHARD_DRIFT_SENTINEL_BATCH';

export const MIN_INTERVAL_MS = 10_000;
export const DEFAULT_BATCH = 25;
export const MAX_BATCH = 500;
/** One tick's statement budget: a batch that cannot be checked in this long is abandoned and retried next tick. */
export const TICK_STATEMENT_TIMEOUT_MS = 30_000;

export interface SentinelConfig {
  /** 0 when off. */
  intervalMs: number;
  batch: number;
  /** What the operator wrote, when it was not a number we could use. */
  invalid?: string[];
}

export function sentinelConfig(env: Record<string, string | undefined> = process.env): SentinelConfig {
  const invalid: string[] = [];
  const rawInterval = env[SENTINEL_INTERVAL_ENV]?.trim();
  let intervalMs = 0;
  if (rawInterval) {
    const value = Number(rawInterval);
    if (Number.isFinite(value) && value >= 0) intervalMs = value === 0 ? 0 : Math.max(MIN_INTERVAL_MS, value);
    else invalid.push(`${SENTINEL_INTERVAL_ENV}=${rawInterval}`);
  }
  const rawBatch = env[SENTINEL_BATCH_ENV]?.trim();
  let batch = DEFAULT_BATCH;
  if (rawBatch) {
    const value = Number(rawBatch);
    if (Number.isInteger(value) && value >= 1) batch = Math.min(MAX_BATCH, value);
    else invalid.push(`${SENTINEL_BATCH_ENV}=${rawBatch}`);
  }
  return { intervalMs, batch, ...(invalid.length && { invalid }) };
}
