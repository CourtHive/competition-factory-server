import type { Server } from 'node:http';

/**
 * Keep-alive between the CFS router and the CFS processes behind it, and between whatever fronts either of them.
 *
 * A kept-alive connection is closed by the server from a timer, `keepAliveTimeout` (plus Node's 1s
 * `keepAliveTimeoutBuffer`) after its last response. If the server's event loop is busy when that timer comes due, the
 * timer runs before the server reads a request that arrived on the connection meanwhile, so the connection is
 * destroyed with the request unread and the client sees ECONNRESET. The client cannot tell whether such a request was
 * applied, so the race has to be prevented, not retried: the client stops reusing a connection long before the server
 * would close it, by more than any stall of the server's event loop.
 */

/**
 * How long the router keeps an idle upstream connection for reuse. Node's agent lowers it further to one second short
 * of an upstream's advertised `Keep-Alive: timeout=` (but only when an agent timeout is set at all).
 */
export const UPSTREAM_IDLE_TIMEOUT_MS = 15_000;

/**
 * How long a CFS (or router) server keeps an idle connection open: far above the router's idle bound, and above the
 * 60s an nginx upstream keepalive holds by default.
 */
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;

export function applyServerKeepAlive(server: Pick<Server, 'keepAliveTimeout'>): void {
  server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
}
