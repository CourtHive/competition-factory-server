import { shardEveryTournament, shardEveryTournamentRequested } from './testShardEveryTournament';
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { PG_POOL } from './postgres.config';
import { Pool } from 'pg';

/**
 * Applies CFS_TEST_SHARD_EVERY_TOURNAMENT (testShardEveryTournament.ts) at boot. OnApplicationBootstrap runs after every
 * module's onModuleInit, so the migration runner has completed the schema. Refused, failing the boot, under
 * NODE_ENV=production; a no-op when the setting is absent or Postgres is not configured.
 */
@Injectable()
export class ShardEveryTournamentService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ShardEveryTournamentService.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool | null) {}

  async onApplicationBootstrap() {
    if (!this.pool || !shardEveryTournamentRequested()) return;
    await shardEveryTournament(this.pool, this.logger);
  }
}
