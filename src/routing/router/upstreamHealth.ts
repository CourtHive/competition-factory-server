import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';

/**
 * Is a CFS process answering? Used by pool routing to keep each pool's live set (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md
 * §5.3): a process that stops answering leaves its pool, its tournaments rehash to the others, and each is claimed on
 * its first write there. If it was only paused, its writes on waking are fenced.
 *
 * Any HTTP answer counts as alive: the probe asks whether the process is there, not whether one route works.
 * `GET /factory/version` is public and does no storage work.
 */
export const PROBE_PATH = '/factory/version';
export const PROBE_TIMEOUT_MS = 2_000;

export type ProbeUpstream = (upstream: URL) => Promise<boolean>;

export const probeUpstream: ProbeUpstream = (upstream) =>
  new Promise((resolve) => {
    const https = upstream.protocol === 'https:';
    const base = upstream.pathname === '/' ? '' : upstream.pathname.replace(/\/+$/, '');
    const req = (https ? httpsRequest : httpRequest)({
      hostname: upstream.hostname.replace(/^\[|\]$/g, ''),
      port: upstream.port || (https ? 443 : 80),
      path: `${base}${PROBE_PATH}`,
      method: 'GET',
      timeout: PROBE_TIMEOUT_MS,
      agent: false,
    });
    req.on('response', (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => req.destroy(new Error('probe timeout')));
    req.on('error', () => resolve(false));
    req.end();
  });
