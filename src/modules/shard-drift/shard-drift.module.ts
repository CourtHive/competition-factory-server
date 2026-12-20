import { AdminShardDriftController } from './admin-shard-drift.controller';
import { ShardDriftSentinel } from './shard-drift.sentinel';
import { Module } from '@nestjs/common';

/**
 * The drift sentinel (Mentat planning/CFS_HIVE_SCALE_PROGRAM.md, item 1.4): scheduled drift checks over sharded
 * tournaments, the quarantine that stops their partial saves, and the operator surface. Off unless
 * CFS_SHARD_DRIFT_SENTINEL_MS is set (shardDriftConfig.ts).
 */
@Module({
  controllers: [AdminShardDriftController],
  providers: [ShardDriftSentinel],
  exports: [ShardDriftSentinel],
})
export class ShardDriftModule {}
