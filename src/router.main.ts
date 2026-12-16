import 'dotenv/config';

import { parseRouterSettings, RouterSettingsError, type PoolSettings } from './routing/router/settings';
import { createRouter, HEALTH_PATH, type RouterLogger } from './routing/router/proxyServer';
import { postgresPlacementSource } from './routing/pools/placementSource';
import { getPostgresConfig } from './storage/postgres/postgres.config';
import { probeUpstream } from './routing/router/upstreamHealth';
import { passThroughUpstream } from './routing/router/upstream';
import { PoolRouter } from './routing/router/poolRouter';
import { Pool } from 'pg';

/**
 * CFS-Router: the routing proxy in front of the CFS processes (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §3).
 *
 * Two modes, by setting:
 *
 * - pass-through (`CFS_ROUTER_UPSTREAMS`, R0): every request and socket goes to the first entry, so the only thing it
 *   adds is the hop, which R0 measures (§10, decision 4).
 * - pools (`CFS_ROUTER_POOLS`, R4): each request goes to its tournament's pool (the placement table in Postgres, the
 *   dates, and activity for a tournament without usable dates) and to the process placed for it within the pool (`poolRouter.ts`). Placement changes
 *   are announced on Redis (`REDIS_URL`). Run pools with CFS_OWNER_EPOCH_GRANTS=true on every CFS process: a hand-off
 *   is safe because the new owner's first write fences the old one.
 *
 * Its counters and timings are served on `GET /__router/health`.
 *
 * Deliberately free of NestJS: nothing but `node:http` sits between a request and its upstream.
 */

// Plain lines on stdout/stderr, which is what PM2 collects.
const logger: RouterLogger = {
  info: (message) => console.log(`${new Date().toISOString()} [CFS-Router] ${message}`),
  warn: (message) => console.warn(`${new Date().toISOString()} [CFS-Router] WARN ${message}`),
  error: (message) => console.error(`${new Date().toISOString()} [CFS-Router] ERROR ${message}`),
};

// The router's own small pool: it reads placement, never a record. A short connect timeout, because a tournament the
// router has not seen waits on this read, and with Postgres down it should fall back to `present` in seconds (§8).
function placementPool() {
  const pool = new Pool({ ...getPostgresConfig(), max: 4, connectionTimeoutMillis: 2_000, query_timeout: 5_000 });
  pool.on('error', (err) => logger.warn(`placement database: ${err.message}`));
  return pool;
}

function poolSummary(pools: PoolSettings) {
  return [...pools.pools].map(([name, urls]) => `${name}=${urls.length}`).join(' ');
}

async function start() {
  let settings;
  try {
    settings = parseRouterSettings();
  } catch (err) {
    logger.error(err instanceof RouterSettingsError ? err.message : `cannot read settings: ${err}`);
    process.exit(1);
  }

  const { host, port, upstreams, pools } = settings;
  let poolRouter: PoolRouter | undefined;
  let database: Pool | undefined;
  let router;
  if (pools) {
    database = placementPool();
    poolRouter = new PoolRouter({
      settings: pools,
      source: postgresPlacementSource(database),
      probe: probeUpstream,
      logger,
    });
    // Never fails: unreadable placement leaves the router routing by what it can (§8).
    await poolRouter.start();
    const routing = poolRouter;
    router = createRouter({
      upstreams,
      chooseUpstream: routing.choose,
      logger,
      mode: 'pools',
      describe: () => routing.snapshot(),
    });
    if (!pools.redisUrl) logger.warn('REDIS_URL is not set: placement changes reach this router at its next refresh');
  } else {
    if (upstreams.length > 1) {
      logger.warn(`${upstreams.length} upstreams configured; pass-through mode forwards everything to the first`);
    }
    router = createRouter({ upstreams, chooseUpstream: passThroughUpstream(upstreams), logger });
  }

  router.server.on('error', (err) => {
    logger.error(`cannot listen on ${host}:${port}: ${err.message}`);
    process.exit(1);
  });
  router.server.listen(port, host, () => {
    const target = pools ? `routing by pool (${poolSummary(pools)})` : `pass-through to ${upstreams[0].href}`;
    logger.info(`listening on ${host}:${port}, ${target} (health: ${HEALTH_PATH})`);
  });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal}: closing`);
    router
      .close()
      .then(() => poolRouter?.stop())
      .then(() => database?.end())
      .then(() => process.exit(0));
    // In-flight long polls and tunnels are cut by close(); this is only a backstop.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

void start();
