import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * shard-tournament.mjs refuses a command it does not understand before it loads anything or connects anywhere: an
 * operator's typo must never reach the database. The database behaviour of the commands is covered by
 * src/storage/postgres/shardingOperator.e2e.spec.ts against the module the script drives.
 */
const SCRIPT = join(__dirname, 'shard-tournament.mjs');
// No PG_* settings: a usage error must not need them.
const run = (...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: '/nonexistent/.env' },
  });

it.each([
  [[]],
  [['check']],
  [['shard', 'some-tournament']],
  [['opt-in']],
  [['opt-in', 'a', 'b']],
  [['revert', 'some-tournament', '--force']],
  [['check', 'some-tournament', '--dry-run']],
])('exits 2 with usage for %j', (args) => {
  const result = run(...args);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/usage: shard-tournament\.mjs|--dry-run applies to opt-in and revert/);
});
