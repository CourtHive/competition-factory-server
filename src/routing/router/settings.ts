/**
 * The router's settings, read once at startup.
 *
 * - `CFS_ROUTER_UPSTREAMS`: comma-separated base URLs of the CFS processes behind the router, for pass-through mode
 *   (R0): everything goes to the first one (`upstream.ts`).
 * - `CFS_ROUTER_POOLS`: the pools, for pool routing (R4, `poolRouter.ts`): `name=url,url;name=url`, e.g.
 *   `present=http://10.0.0.1:8383,http://10.0.0.2:8383;past=http://10.0.0.3:8383`. `present` is required: it is where
 *   every request without a tournament goes and where every unconfigured or empty pool falls back. A process belongs to
 *   one pool. Exactly one of `CFS_ROUTER_POOLS` and `CFS_ROUTER_UPSTREAMS` is set.
 * - With pools only: `ROUTE_ACTIVE_HOURS` (default 48: how recent a mutation counts as activity), `CFS_ROUTER_REFRESH_SECONDS` (default 30:
 *   how often the override rows, the activity and the in-pool placement are reloaded), `CFS_ROUTER_ROUTE_TTL_SECONDS`
 *   (default 60: how long a tournament's dates, provider and links are trusted before they are read again),
 *   `CFS_ROUTER_HEALTH_SECONDS` (default 5: how often each process is probed), `CFS_ROUTER_EPSILON` (default 0.25: the
 *   bounded-load slack), `CFS_ROUTER_KEEP_EPSILON` (default twice the slack: an active tournament stays on the process
 *   that owns it until that process holds more than `1 +` this times the pool's average load, and never less than the
 *   average plus one tournament; at least the slack), and
 *   `REDIS_URL`, CFS's own Redis, on which placement changes are announced. Without
 *   `REDIS_URL` an override change reaches the router at its next refresh.
 * - `CFS_ROUTER_PORT` (default 8386): the port the router listens on. 8383 to 8385 are CFS, the relay and the audit
 *   worker.
 * - `CFS_ROUTER_HOST` (default 127.0.0.1): the router sits behind nginx, so it listens on loopback unless told
 *   otherwise.
 *
 * Every problem is collected and reported together, so one restart shows all of them. A router that cannot name an
 * upstream refuses to start rather than answering 502 to everything.
 */

export const ROUTER_UPSTREAMS_ENV = 'CFS_ROUTER_UPSTREAMS';
export const ROUTER_PORT_ENV = 'CFS_ROUTER_PORT';
export const ROUTER_HOST_ENV = 'CFS_ROUTER_HOST';
export const ROUTER_POOLS_ENV = 'CFS_ROUTER_POOLS';
export const ROUTE_ACTIVE_HOURS_ENV = 'ROUTE_ACTIVE_HOURS';
export const ROUTER_REFRESH_ENV = 'CFS_ROUTER_REFRESH_SECONDS';
export const ROUTER_ROUTE_TTL_ENV = 'CFS_ROUTER_ROUTE_TTL_SECONDS';
export const ROUTER_HEALTH_ENV = 'CFS_ROUTER_HEALTH_SECONDS';
export const ROUTER_EPSILON_ENV = 'CFS_ROUTER_EPSILON';
export const ROUTER_KEEP_EPSILON_ENV = 'CFS_ROUTER_KEEP_EPSILON';
export const ROUTER_REDIS_URL_ENV = 'REDIS_URL';

/** The pool every request without a tournament goes to, and every unconfigured or empty pool falls back to. */
export const PRESENT_POOL = 'present';

export const DEFAULT_ROUTE_ACTIVE_HOURS = 48;
export const DEFAULT_ROUTER_REFRESH_SECONDS = 30;
export const DEFAULT_ROUTER_ROUTE_TTL_SECONDS = 60;
export const DEFAULT_ROUTER_HEALTH_SECONDS = 5;
export const DEFAULT_ROUTER_EPSILON = 0.25;

export const DEFAULT_ROUTER_PORT = 8386;
export const DEFAULT_ROUTER_HOST = '127.0.0.1';

export type RouterEnv = Record<string, string | undefined>;

export interface PoolSettings {
  /** Pool name -> its processes, in configured order. Always holds `present`. */
  pools: Map<string, URL[]>;
  activeHours: number;
  refreshMs: number;
  routeTtlMs: number;
  healthMs: number;
  epsilon: number;
  /** How far over the pool's average a process may hold before a tournament it owns is moved off it (`placement.ts`). */
  keepEpsilon: number;
  redisUrl?: string;
}

export interface RouterSettings {
  host: string;
  port: number;
  /** Every process behind the router: the pass-through list, or every pool's processes. */
  upstreams: URL[];
  /** Set when the router routes by pool; absent in pass-through mode. */
  pools?: PoolSettings;
}

export class RouterSettingsError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid router settings:\n  - ${problems.join('\n  - ')}`);
    this.name = 'RouterSettingsError';
  }
}

function parsePort(raw: string | undefined, problems: string[]): number {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return DEFAULT_ROUTER_PORT;
  const port = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || port < 1 || port > 65535) {
    problems.push(`${ROUTER_PORT_ENV}='${trimmed}' is not a port (an integer from 1 to 65535)`);
  }
  return port;
}

function parseUpstream(entry: string, problems: string[], source = ROUTER_UPSTREAMS_ENV): URL | undefined {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    problems.push(`${source}: '${entry}' is not a URL (expected e.g. http://127.0.0.1:8383)`);
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    problems.push(`${source}: '${entry}' must be http: or https:, not ${url.protocol}`);
    return undefined;
  }
  // A query or fragment on a base URL would be silently dropped or glued onto every forwarded path.
  if (url.search || url.hash) {
    problems.push(`${source}: '${entry}' must not carry a query or fragment`);
    return undefined;
  }
  if (url.username || url.password) {
    problems.push(`${source}: '${entry}' must not carry credentials`);
    return undefined;
  }
  return url;
}

const POOL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

function parsePools(raw: string, problems: string[]): Map<string, URL[]> {
  const pools = new Map<string, URL[]>();
  // A process is the ownership unit (design §3): one in two pools would be handed tournaments by both.
  const poolOf = new Map<string, string>();
  for (const part of raw.split(';').map((p) => p.trim())) {
    if (!part) continue;
    const at = part.indexOf('=');
    const name = (at < 0 ? '' : part.slice(0, at)).trim();
    if (!POOL_NAME.test(name)) {
      problems.push(`${ROUTER_POOLS_ENV}: '${part}' is not name=url[,url] with a lower-case pool name`);
      continue;
    }
    if (pools.has(name)) {
      problems.push(`${ROUTER_POOLS_ENV}: pool '${name}' is named twice`);
      continue;
    }
    const entries = part
      .slice(at + 1)
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (!entries.length) problems.push(`${ROUTER_POOLS_ENV}: pool '${name}' names no process`);
    const urls = entries.map((entry) => parseUpstream(entry, problems, ROUTER_POOLS_ENV)).filter((u): u is URL => !!u);
    for (const url of urls) {
      const other = poolOf.get(url.href);
      if (other !== undefined) problems.push(`${ROUTER_POOLS_ENV}: '${url.href}' is in pool '${other}' and '${name}'`);
      poolOf.set(url.href, name);
    }
    pools.set(name, urls);
  }
  if (!pools.has(PRESENT_POOL)) {
    problems.push(
      `${ROUTER_POOLS_ENV} must configure the '${PRESENT_POOL}' pool: unplaced requests and fallbacks go there`,
    );
  }
  return pools;
}

function parsePositive(
  env: RouterEnv,
  name: string,
  fallback: number,
  problems: string[],
  { allowZero = false } = {},
): number {
  const trimmed = (env[name] ?? '').trim();
  if (!trimmed) return fallback;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    problems.push(`${name}='${trimmed}' is not a ${allowZero ? 'non-negative' : 'positive'} number`);
    return fallback;
  }
  return value;
}

function parsePoolSettings(env: RouterEnv, raw: string, problems: string[]): PoolSettings {
  const seconds = (name: string, fallback: number) => parsePositive(env, name, fallback, problems) * 1000;
  const redisUrl = (env[ROUTER_REDIS_URL_ENV] ?? '').trim() || undefined;
  // Parsed in the order the settings are documented, so the problems are reported in that order.
  const pools = parsePools(raw, problems);
  const activeHours = parsePositive(env, ROUTE_ACTIVE_HOURS_ENV, DEFAULT_ROUTE_ACTIVE_HOURS, problems);
  const refreshMs = seconds(ROUTER_REFRESH_ENV, DEFAULT_ROUTER_REFRESH_SECONDS);
  const routeTtlMs = seconds(ROUTER_ROUTE_TTL_ENV, DEFAULT_ROUTER_ROUTE_TTL_SECONDS);
  const healthMs = seconds(ROUTER_HEALTH_ENV, DEFAULT_ROUTER_HEALTH_SECONDS);
  const epsilon = parsePositive(env, ROUTER_EPSILON_ENV, DEFAULT_ROUTER_EPSILON, problems, { allowZero: true });
  const keepEpsilon = parsePositive(env, ROUTER_KEEP_EPSILON_ENV, 2 * epsilon, problems, { allowZero: true });
  if (keepEpsilon < epsilon) {
    problems.push(`${ROUTER_KEEP_EPSILON_ENV}=${keepEpsilon} is below ${ROUTER_EPSILON_ENV}=${epsilon}`);
  }
  return { pools, activeHours, refreshMs, routeTtlMs, healthMs, epsilon, keepEpsilon, redisUrl };
}

const defaultPortOf = (url: URL) => Number(url.port || (url.protocol === 'https:' ? 443 : 80));
const isLoopback = (hostname: string) => ['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(hostname);

export function parseRouterSettings(env: RouterEnv = process.env): RouterSettings {
  const problems: string[] = [];
  const host = (env[ROUTER_HOST_ENV] ?? '').trim() || DEFAULT_ROUTER_HOST;
  const port = parsePort(env[ROUTER_PORT_ENV], problems);

  const poolsRaw = (env[ROUTER_POOLS_ENV] ?? '').trim();
  const entries = (env[ROUTER_UPSTREAMS_ENV] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  let upstreams: URL[];
  let pools: PoolSettings | undefined;
  if (poolsRaw) {
    // Both set would leave one silently ignored; which one is the operator's intent is not the router's guess.
    if (entries.length) problems.push(`set ${ROUTER_POOLS_ENV} or ${ROUTER_UPSTREAMS_ENV}, not both`);
    pools = parsePoolSettings(env, poolsRaw, problems);
    upstreams = [...pools.pools.values()].flat();
  } else {
    if (!entries.length) {
      problems.push(
        `${ROUTER_UPSTREAMS_ENV} is required: name at least one CFS base URL (e.g. http://127.0.0.1:8383)` +
          ` (or configure ${ROUTER_POOLS_ENV})`,
      );
    }
    upstreams = entries.map((entry) => parseUpstream(entry, problems)).filter((url): url is URL => !!url);
  }

  // An upstream that is the router's own address would forward every request back to itself until sockets run out.
  for (const url of upstreams) {
    const sameHost = url.hostname === host || (isLoopback(url.hostname) && isLoopback(host));
    if (sameHost && defaultPortOf(url) === port) {
      problems.push(
        `${pools ? ROUTER_POOLS_ENV : ROUTER_UPSTREAMS_ENV}: '${url.href}' is the router's own address (${host}:${port})`,
      );
    }
  }

  if (problems.length) throw new RouterSettingsError(problems);
  return pools ? { host, port, upstreams, pools } : { host, port, upstreams };
}
