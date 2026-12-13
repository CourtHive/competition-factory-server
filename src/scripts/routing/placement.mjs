#!/usr/bin/env node
/**
 * placement.mjs — set, clear or list placement override rows (migration 074), and tell every router at once.
 *
 * A tournament's override covers its whole linked group: the row is written under the group key (the smallest member
 * id) and any other member's row is removed, so linked tournaments always land in one pool and on one process. A
 * provider's override applies to its tournaments that have no row of their own. After each change the script
 * publishes a placement invalidation on REDIS_URL; routers that miss it (Redis down) pick the change up at their next
 * refresh (CFS_ROUTER_REFRESH_SECONDS).
 *
 * A change of pool is a hand-off (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §5.2): the tournament's next request goes
 * to the new pool, whose first write claims it and fences the old process. It is safe only with
 * CFS_OWNER_EPOCH_GRANTS=true on every CFS process behind the router.
 *
 * Uses the compiled server (`pnpm build` first) and the PG_* and REDIS_URL settings of `.env`.
 *
 *   node src/scripts/routing/placement.mjs set tournament <tournamentId> <pool> --by <operator> [--reason <text>]
 *   node src/scripts/routing/placement.mjs set provider <providerId> <pool> --by <operator> [--reason <text>]
 *   node src/scripts/routing/placement.mjs clear tournament <tournamentId>
 *   node src/scripts/routing/placement.mjs clear provider <providerId>
 *   node src/scripts/routing/placement.mjs list
 */
import 'dotenv/config';
import { createRequire } from 'module';
import { parseArgs } from 'util';
import { existsSync } from 'fs';
import path from 'path';
import pg from 'pg';

const require = createRequire(import.meta.url);
const compiled = (file) => path.resolve(import.meta.dirname, '../../../build/src/routing/pools', file);
for (const file of ['placementSource.js', 'placementInvalidation.js']) {
  if (!existsSync(compiled(file))) {
    console.error(`not built: ${compiled(file)} is missing; run pnpm build first`);
    process.exit(1);
  }
}
const store = require(compiled('placementSource.js'));
const { publishPlacementInvalidation } = require(compiled('placementInvalidation.js'));

const USAGE = `usage:
  placement.mjs set tournament|provider <id> <pool> --by <operator> [--reason <text>]
  placement.mjs clear tournament|provider <id>
  placement.mjs list`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { by: { type: 'string' }, reason: { type: 'string' } },
});
const [action, kind, id, poolName] = positionals;

function refuse(message) {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

if (action !== 'list') {
  if (!['set', 'clear'].includes(action)) refuse(`unknown action '${action ?? ''}'`);
  if (!['tournament', 'provider'].includes(kind)) refuse(`name 'tournament' or 'provider', not '${kind ?? ''}'`);
  if (!id) refuse(`name the ${kind}`);
  if (action === 'set') {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(poolName ?? '')) refuse(`'${poolName ?? ''}' is not a pool name`);
    if (!values.by) refuse('--by names who set the placement');
  }
}

async function announce(invalidation) {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    console.warn('REDIS_URL is not set: routers pick this change up at their next refresh');
    return;
  }
  try {
    const heard = await publishPlacementInvalidation(redisUrl, invalidation);
    console.log(`announced to ${heard} router(s)`);
  } catch (error) {
    console.warn(`could not announce on Redis (${error.message}): routers pick this change up at their next refresh`);
  }
}

const pool = new pg.Pool({
  host: process.env.PG_HOST,
  port: process.env.PG_PORT ? Number(process.env.PG_PORT) : undefined,
  user: process.env.PG_USER,
  password: process.env.PG_PASSWORD,
  database: process.env.PG_DATABASE,
});
try {
  if (action === 'list') {
    const { rows: tournaments } = await pool.query('SELECT * FROM tournament_placement ORDER BY set_at');
    const { rows: providers } = await pool.query('SELECT * FROM provider_placement ORDER BY set_at');
    for (const row of tournaments)
      console.log(`tournament ${row.tournament_id} -> ${row.pool} (${row.set_by}: ${row.reason ?? ''})`);
    for (const row of providers)
      console.log(`provider ${row.provider_id} -> ${row.pool} (${row.set_by}: ${row.reason ?? ''})`);
    console.log(`${tournaments.length} tournament row(s), ${providers.length} provider row(s)`);
  } else if (kind === 'tournament') {
    if (action === 'set') {
      const { groupKey, members } = await store.setTournamentPlacement(pool, id, {
        pool: poolName,
        setBy: values.by,
        reason: values.reason,
      });
      console.log(`${members.join(', ')} -> ${poolName} (row under ${groupKey})`);
      await announce({ tournamentIds: members });
    } else {
      const { members, removed } = await store.clearTournamentPlacement(pool, id);
      console.log(`${removed} row(s) removed for ${members.join(', ')}`);
      await announce({ tournamentIds: members });
    }
  } else if (action === 'set') {
    await store.setProviderPlacement(pool, id, { pool: poolName, setBy: values.by, reason: values.reason });
    console.log(`provider ${id} -> ${poolName}`);
    await announce({ providerIds: [id] });
  } else {
    const { removed } = await store.clearProviderPlacement(pool, id);
    console.log(`${removed} row(s) removed for provider ${id}`);
    await announce({ providerIds: [id] });
  }
} catch (error) {
  console.error(`stopped: ${error.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
