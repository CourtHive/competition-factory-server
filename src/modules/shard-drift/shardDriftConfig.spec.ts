import { DEFAULT_BATCH, MAX_BATCH, MIN_INTERVAL_MS, sentinelConfig } from './shardDriftConfig';

describe('shard drift sentinel settings', () => {
  it('is off by default', () => {
    expect(sentinelConfig({})).toEqual({ intervalMs: 0, batch: DEFAULT_BATCH });
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_MS: '' })).toEqual({ intervalMs: 0, batch: DEFAULT_BATCH });
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_MS: '0' })).toEqual({ intervalMs: 0, batch: DEFAULT_BATCH });
  });

  it('takes an interval, raised to the floor', () => {
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_MS: '300000' }).intervalMs).toBe(300_000);
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_MS: '5' }).intervalMs).toBe(MIN_INTERVAL_MS);
  });

  it('bounds the batch', () => {
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_BATCH: '10' }).batch).toBe(10);
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_BATCH: '100000' }).batch).toBe(MAX_BATCH);
  });

  it('stays off, and says why, for a setting that is not a number', () => {
    expect(sentinelConfig({ CFS_SHARD_DRIFT_SENTINEL_MS: 'hourly', CFS_SHARD_DRIFT_SENTINEL_BATCH: '0' })).toEqual({
      intervalMs: 0,
      batch: DEFAULT_BATCH,
      invalid: ['CFS_SHARD_DRIFT_SENTINEL_MS=hourly', 'CFS_SHARD_DRIFT_SENTINEL_BATCH=0'],
    });
  });
});
