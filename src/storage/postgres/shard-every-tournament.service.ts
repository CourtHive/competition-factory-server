import { applyTestSharding } from './testShardEveryTournament';
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PG_POOL } from './postgres.config';
import { Pool } from 'pg';

/**
 * Applies CFS_TEST_SHARD_EVERY_TOURNAMENT or CFS_TEST_SHARD_NEW_TOURNAMENTS (testShardEveryTournament.ts) at boot. OnApplicationBootstrap runs after every
 * module's onModuleInit, so the migration runner has completed the schema. Refused, failing the boot, under
 * NODE_ENV=production; a no-op when the setting is absent or Postgres is not configured.
 */
@Injectable()
export class ShardEveryTournamentService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ShardEveryTournamentService.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool | null) {}

  async onApplicationBootstrap() {
    if (!this.pool) return;
    await applyTestSharding(this.pool, this.logger);
  }
}
