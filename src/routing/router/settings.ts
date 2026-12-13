/**
 * The router's settings, read once at startup.
 *
 * - `CFS_ROUTER_UPSTREAMS` (required): comma-separated base URLs of the CFS processes behind the router. R0 forwards
 *   everything to the first one (`upstream.ts`).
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

export const DEFAULT_ROUTER_PORT = 8386;
export const DEFAULT_ROUTER_HOST = '127.0.0.1';

export type RouterEnv = Record<string, string | undefined>;

export interface RouterSettings {
  host: string;
  port: number;
  upstreams: URL[];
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

function parseUpstream(entry: string, problems: string[]): URL | undefined {
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    problems.push(`${ROUTER_UPSTREAMS_ENV}: '${entry}' is not a URL (expected e.g. http://127.0.0.1:8383)`);
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    problems.push(`${ROUTER_UPSTREAMS_ENV}: '${entry}' must be http: or https:, not ${url.protocol}`);
    return undefined;
  }
  // A query or fragment on a base URL would be silently dropped or glued onto every forwarded path.
  if (url.search || url.hash) {
    problems.push(`${ROUTER_UPSTREAMS_ENV}: '${entry}' must not carry a query or fragment`);
    return undefined;
  }
  if (url.username || url.password) {
    problems.push(`${ROUTER_UPSTREAMS_ENV}: '${entry}' must not carry credentials`);
    return undefined;
  }
  return url;
}

const defaultPortOf = (url: URL) => Number(url.port || (url.protocol === 'https:' ? 443 : 80));
const isLoopback = (hostname: string) => ['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(hostname);

export function parseRouterSettings(env: RouterEnv = process.env): RouterSettings {
  const problems: string[] = [];
  const host = (env[ROUTER_HOST_ENV] ?? '').trim() || DEFAULT_ROUTER_HOST;
  const port = parsePort(env[ROUTER_PORT_ENV], problems);

  const entries = (env[ROUTER_UPSTREAMS_ENV] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.length) {
    problems.push(`${ROUTER_UPSTREAMS_ENV} is required: name at least one CFS base URL (e.g. http://127.0.0.1:8383)`);
  }
  const upstreams = entries.map((entry) => parseUpstream(entry, problems)).filter((url): url is URL => !!url);

  // An upstream that is the router's own address would forward every request back to itself until sockets run out.
  for (const url of upstreams) {
    const sameHost = url.hostname === host || (isLoopback(url.hostname) && isLoopback(host));
    if (sameHost && defaultPortOf(url) === port) {
      problems.push(`${ROUTER_UPSTREAMS_ENV}: '${url.href}' is the router's own address (${host}:${port})`);
    }
  }

  if (problems.length) throw new RouterSettingsError(problems);
  return { host, port, upstreams };
}
