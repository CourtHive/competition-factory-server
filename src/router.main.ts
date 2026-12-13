import 'dotenv/config';

import { createRouter, HEALTH_PATH, type RouterLogger } from './routing/router/proxyServer';
import { parseRouterSettings, RouterSettingsError } from './routing/router/settings';
import { passThroughUpstream } from './routing/router/upstream';

/**
 * CFS-Router: the routing proxy in front of the CFS processes (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §3).
 *
 * R0 runs it in pass-through mode: every request and socket goes to the first `CFS_ROUTER_UPSTREAMS` entry, so the
 * only thing it adds is the hop, which R0 measures before placement is built on it (§10, decision 4). Its counters
 * and timings are served on `GET /__router/health`.
 *
 * Deliberately free of NestJS: nothing but `node:http` sits between a request and its upstream.
 */

// Plain lines on stdout/stderr, which is what PM2 collects.
const logger: RouterLogger = {
  info: (message) => console.log(`${new Date().toISOString()} [CFS-Router] ${message}`),
  warn: (message) => console.warn(`${new Date().toISOString()} [CFS-Router] WARN ${message}`),
  error: (message) => console.error(`${new Date().toISOString()} [CFS-Router] ERROR ${message}`),
};

function start() {
  let settings;
  try {
    settings = parseRouterSettings();
  } catch (err) {
    logger.error(err instanceof RouterSettingsError ? err.message : `cannot read settings: ${err}`);
    process.exit(1);
  }

  const { host, port, upstreams } = settings;
  if (upstreams.length > 1) {
    logger.warn(`${upstreams.length} upstreams configured; pass-through mode forwards everything to the first`);
  }
  const router = createRouter({ upstreams, chooseUpstream: passThroughUpstream(upstreams), logger });

  router.server.on('error', (err) => {
    logger.error(`cannot listen on ${host}:${port}: ${err.message}`);
    process.exit(1);
  });
  router.server.listen(port, host, () => {
    logger.info(`listening on ${host}:${port}, pass-through to ${upstreams[0].href} (health: ${HEALTH_PATH})`);
  });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal}: closing`);
    router.close().then(() => process.exit(0));
    // In-flight long polls and tunnels are cut by close(); this is only a backstop.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

start();
