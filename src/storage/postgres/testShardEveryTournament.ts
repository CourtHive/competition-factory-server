import type { Logger } from '@nestjs/common';
import { readFile } from 'fs/promises';
import type { Pool } from 'pg';
import { join } from 'path';

/**
 * CFS_TEST_SHARD_EVERY_TOURNAMENT=true: a TEST ENVIRONMENT setting that puts every tournament in the `sharded` layout,
 * so its shards are its record, and shards every tournament created afterwards (migration 068's
 * tournaments_shard_by_default). It lets the existing suites (this repo's, a whole-stack run) exercise every read and
 * write with the shards as the record, without changing a test.
 *
 * Applied at boot, after the migrations, by ShardEveryTournamentService; the test suite's global setup applies it after
 * migrating.
 * It runs the two operator scripts, which take locks on `tournaments` with a short timeout and retries, so it is
 * refused outright when NODE_ENV=production: a deployment is sharded one tournament at a time by an operator.
 */
export const SHARD_EVERY_TOURNAMENT_ENV = 'CFS_TEST_SHARD_EVERY_TOURNAMENT';

/**
 * CFS_TEST_SHARD_NEW_TOURNAMENTS=true: a TEST ENVIRONMENT setting that applies production's own steps for sharding by
 * default, enable-record-sharding.sql then shard-new-tournaments.sql, and nothing else: every tournament created
 * afterwards is sharded, and nothing existing is converted. It is how a suite runs against a database set up exactly as
 * an operator sets up production. Refused when NODE_ENV=production, where an operator runs the scripts.
 */
export const SHARD_NEW_TOURNAMENTS_ENV = 'CFS_TEST_SHARD_NEW_TOURNAMENTS';

// The scripts sit at the same place relative to this file in the source tree and in the build (nest-cli copies them).
const SCRIPTS_DIR = join(__dirname, '..', '..', 'scripts', 'sharding');

function testSettingRequested(name: string, env: Record<string, string | undefined>): boolean {
  if (env[name] !== 'true') return false;
  if (env.NODE_ENV === 'production') {
    throw new Error(`${name}=true is a test environment setting and is refused when NODE_ENV=production`);
  }
  return true;
}

export function shardEveryTournamentRequested(env: Record<string, string | undefined> = process.env): boolean {
  return testSettingRequested(SHARD_EVERY_TOURNAMENT_ENV, env);
}

export function shardNewTournamentsRequested(env: Record<string, string | undefined> = process.env): boolean {
  return testSettingRequested(SHARD_NEW_TOURNAMENTS_ENV, env);
}

/** The production steps, in order: record sharding enabled, then every new tournament sharded as it is created. */
export async function shardNewTournaments(pool: Pool, logger?: Pick<Logger, 'log'>): Promise<void> {
  for (const script of ['enable-record-sharding.sql', 'shard-new-tournaments.sql']) {
    await pool.query(await readFile(join(SCRIPTS_DIR, script), 'utf8'));
  }
  logger?.log(`${SHARD_NEW_TOURNAMENTS_ENV}: every tournament created from now on is sharded`);
}

/** Apply the test sharding setting, if one is set. With both, every tournament (which includes the new ones). */
export async function applyTestSharding(pool: Pool, logger?: Pick<Logger, 'log'>): Promise<void> {
  if (shardEveryTournamentRequested()) await shardEveryTournament(pool, logger);
  else if (shardNewTournamentsRequested()) await shardNewTournaments(pool, logger);
}

export async function shardEveryTournament(pool: Pool, logger?: Pick<Logger, 'log'>): Promise<number> {
  for (const script of ['enable-record-sharding.sql', 'shard-new-tournaments.sql', 'shard-every-tournament.sql']) {
    await pool.query(await readFile(join(SCRIPTS_DIR, script), 'utf8'));
  }
  const {
    rows: [counts],
  } = await pool.query(
    `SELECT count(*) FILTER (WHERE data IS NULL)::int AS sharded, count(*)::int AS total FROM tournaments`,
  );
  logger?.log(
    `${SHARD_EVERY_TOURNAMENT_ENV}: every tournament is sharded (${counts.sharded} of ${counts.total} now; new ones as they are created)`,
  );
  if (counts.sharded !== counts.total) {
    throw new Error(
      `${SHARD_EVERY_TOURNAMENT_ENV}: ${counts.total - counts.sharded} tournament(s) were left unsharded`,
    );
  }
  return counts.sharded;
}
