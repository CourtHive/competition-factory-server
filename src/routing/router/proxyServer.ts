import { isRefusal, type ChooseUpstream, type UpstreamChoice, type UpstreamRefusal } from './upstream';
import { applyServerKeepAlive, UPSTREAM_IDLE_TIMEOUT_MS } from '../../common/httpKeepAlive';
import { resolveTournament, type TournamentResolution } from './resolveTournament';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import { RouterStats } from './routerStats';
import type { Duplex } from 'node:stream';
import {
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
  type RequestOptions,
  type ClientRequest,
  request as httpRequest,
  Agent as HttpAgent,
  createServer,
  type Server,
} from 'node:http';

/**
 * The CFS routing proxy (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §3, §9): in pass-through mode (R0) or routing by
 * pool (R4, `poolRouter.ts`), depending on the `chooseUpstream` it is given.
 *
 * Plain `node:http`: no framework in the path of a request, and no proxy library. Each request is
 * resolved to a tournament (`resolveTournament.ts`), handed to `chooseUpstream`, and streamed to the upstream with its
 * method, path, query and headers; the upstream's status, headers and body are streamed back. Bodies are never
 * buffered, in either direction: a multi-megabyte save passes through as it arrives. WebSocket upgrades (Socket.IO's
 * `websocket` transport) are tunnelled byte for byte once the upstream accepts them; its `polling` transport is
 * ordinary HTTP.
 *
 * Failures stay local to the request they belong to: an upstream that refuses or resets answers that request 502 (or
 * cuts a response already under way), a client that goes away cancels its upstream request, and neither takes the
 * router down.
 */

export const HEALTH_PATH = '/__router/health';

export interface RouterLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RouterOptions {
  upstreams: readonly URL[];
  chooseUpstream: ChooseUpstream;
  logger?: RouterLogger;
  /** Named on the health endpoint. */
  mode?: string;
  /** More of the health endpoint's body: the pool router's placement and its per-pool and per-process counters. */
  describe?: () => Record<string, unknown>;
}

export interface Router {
  server: Server;
  stats: RouterStats;
  /** Stops listening, ends kept-alive and tunnelled connections, and frees the upstream agents. */
  close(): Promise<void>;
}

const silentLogger: RouterLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

// Hop-by-hop headers (RFC 9110 §7.6.1) describe one connection, not the message, so they never cross the proxy.
// `upgrade` is re-added for upgrade requests only.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

/** Headers named by `Connection` are hop-by-hop for this message too. */
function connectionTokens(value: string | string[] | undefined): Set<string> {
  const joined = Array.isArray(value) ? value.join(',') : (value ?? '');
  return new Set(
    joined
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
}

function endToEnd(headers: IncomingHttpHeaders, drop: readonly string[] = []): OutgoingHttpHeaders {
  const listed = connectionTokens(headers.connection);
  const kept: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || listed.has(name) || drop.includes(name)) continue;
    kept[name] = value;
  }
  return kept;
}

const firstValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

function requestHeaders(req: IncomingMessage, upgrade: boolean): OutgoingHttpHeaders {
  // `transfer-encoding` is kept: a chunked request body is re-chunked by Node on the way out, which keeps the body
  // streaming when the client sent no length.
  const headers = endToEnd(req.headers);
  if (upgrade) {
    headers.connection = 'Upgrade';
    headers.upgrade = req.headers.upgrade;
  }
  // Behind nginx these already exist; the router appends its peer and keeps the edge's view of proto and host.
  const clientIp = req.socket.remoteAddress ?? '';
  const priorFor = req.headers['x-forwarded-for'];
  const prior = Array.isArray(priorFor) ? priorFor.join(', ') : priorFor;
  headers['x-forwarded-for'] = prior ? `${prior}, ${clientIp}` : clientIp;
  const encrypted = !!(req.socket as { encrypted?: boolean }).encrypted;
  headers['x-forwarded-proto'] = firstValue(req.headers['x-forwarded-proto']) ?? (encrypted ? 'https' : 'http');
  const forwardedHost = firstValue(req.headers['x-forwarded-host']) ?? req.headers.host;
  if (forwardedHost) headers['x-forwarded-host'] = forwardedHost;
  return headers;
}

// The response body is re-framed by Node on the way back (chunked, or delimited by a length CFS already sent), so the
// upstream's own framing header must not be copied.
const responseHeaders = (headers: IncomingHttpHeaders) => endToEnd(headers, ['transfer-encoding']);

function upstreamPath(target: URL, url: string | undefined): string {
  const base = target.pathname === '/' ? '' : target.pathname.replace(/\/+$/, '');
  return `${base}${url || '/'}`;
}

// Logged without the query string, which can carry tokens.
const pathOnly = (url: string | undefined) => (url ?? '/').split('?')[0];

const msSince = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e6;

const errorText = (err: any) => err?.code ?? err?.message ?? String(err);

/** Status line and headers for a raw socket, from the upstream's raw header list (keeps repeats and order). */
function rawHead(res: IncomingMessage, rawHeaders: string[] = res.rawHeaders): string {
  const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage ?? ''}`];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/**
 * Answers 502 once the client has finished sending. Answering mid-upload and closing would reset a client that is
 * still writing its body, and it would report a broken pipe instead of ever reading the 502; so the rest of the body
 * is read and discarded first (bounded by the server's request timeout, as any upload is).
 */
function writeBadGateway(req: IncomingMessage, res: ServerResponse, reason: string) {
  const body = JSON.stringify({ error: 'Bad Gateway', reason });
  const answer = () => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };
  if (req.complete) return answer();
  req.once('end', answer);
  req.resume();
}

const BAD_GATEWAY_RAW = 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

const refusalBody = (refusal: UpstreamRefusal) =>
  JSON.stringify({ error: refusal.error, retryable: refusal.retryable, message: refusal.message });

/** A refusal is answered by the router itself, once the client has finished sending (as {@link writeBadGateway}). */
function writeRefusal(req: IncomingMessage, res: ServerResponse, refusal: UpstreamRefusal) {
  const body = refusalBody(refusal);
  const answer = () => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(refusal.status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      ...(refusal.retryable ? { 'retry-after': '1' } : {}),
    });
    res.end(body);
  };
  if (req.complete) return answer();
  req.once('end', answer);
  req.resume();
}

function rawRefusal(refusal: UpstreamRefusal): string {
  const body = refusalBody(refusal);
  return (
    `HTTP/1.1 ${refusal.status} Refused\r\nConnection: close\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
}

const isPromise = <T>(value: T | Promise<T>): value is Promise<T> => typeof (value as any)?.then === 'function';

export function createRouter({
  upstreams,
  chooseUpstream,
  logger = silentLogger,
  mode = 'pass-through',
  describe,
}: RouterOptions): Router {
  const stats = new RouterStats();
  // Kept-alive upstream connections: without them every request would pay a TCP connect to CFS, which is cost the
  // router adds and R0 exists to measure, not to inflate. A pooled connection must be dropped well before the upstream
  // closes it, or a request sent down it as the upstream's keep-alive timer fires is reset unread (httpKeepAlive.ts).
  // The idle `timeout` is what bounds it: Node's agent honours an upstream's `Keep-Alive: timeout=` hint (less 1s) only
  // by lowering an agent timeout, so with none set it keeps an idle socket forever, whatever the upstream advertises.
  // On a request it is a socket timeout the agent ignores, so it never cuts a slow response.
  const httpAgent = new HttpAgent({ keepAlive: true, timeout: UPSTREAM_IDLE_TIMEOUT_MS });
  const httpsAgent = new HttpsAgent({ keepAlive: true, timeout: UPSTREAM_IDLE_TIMEOUT_MS });
  const tunnels = new Set<Duplex>();

  function openUpstream(target: URL, options: RequestOptions): ClientRequest {
    const https = target.protocol === 'https:';
    const base = { hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || (https ? 443 : 80) };
    return https ? httpsRequest({ ...base, ...options }) : httpRequest({ ...base, ...options });
  }

  const chooseFailed = (req: IncomingMessage, err: unknown) => {
    stats.countUpstreamError();
    logger.error(`chooseUpstream failed for ${req.method} ${pathOnly(req.url)}: ${errorText(err)}`);
    return undefined;
  };

  /**
   * The upstream (or a refusal) for a request: synchronous when the chooser answers from its cache, a promise when it
   * must read first. A chooser that throws or rejects answers 502 for that request only.
   */
  function choose(
    resolution: TournamentResolution,
    req: IncomingMessage,
  ): UpstreamChoice | undefined | Promise<UpstreamChoice | undefined> {
    try {
      const choice = chooseUpstream({
        tournamentId: resolution.tournamentId,
        tournamentIds: resolution.tournamentIds,
        request: req,
      });
      return isPromise(choice) ? choice.catch((err) => chooseFailed(req, err)) : choice;
    } catch (err) {
      return chooseFailed(req, err);
    }
  }

  /** Runs `then` with the choice, now or once it is known; the request is left unread (unbuffered) meanwhile. */
  function withChoice(choice: ReturnType<typeof choose>, then: (choice: UpstreamChoice | undefined) => void) {
    if (isPromise(choice)) void choice.then(then);
    else then(choice);
  }

  function writeHealth(req: IncomingMessage, res: ServerResponse) {
    req.resume();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-length': 0 });
      res.end();
      return;
    }
    const body = JSON.stringify({
      status: 'ok',
      mode,
      upstreams: upstreams.map((url) => url.href),
      ...stats.snapshot(),
      ...describe?.(),
      measures: {
        routing: 'request headers received -> upstream request issued: resolution, upstream choice, header copy',
        upstreamHeaders:
          'request headers received -> upstream response headers: includes the network hop AND the upstream handling ' +
          'the request, so an upper bound on the hop, not the hop',
      },
    });
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function handleRequest(req: IncomingMessage, res: ServerResponse) {
    const startedAt = process.hrtime.bigint();
    if (pathOnly(req.url) === HEALTH_PATH) return writeHealth(req, res);

    const resolution = resolveTournament(req);
    stats.countRequest(resolution.kind);
    // A client that resets while the chooser reads must not take the router down; forwardRequest takes over after.
    req.on('error', () => undefined);
    withChoice(choose(resolution, req), (choice) => {
      // The client may have gone while the chooser read: nothing to forward, and nobody to answer.
      if (req.destroyed || res.destroyed) return void stats.countClientError();
      if (!choice) return writeBadGateway(req, res, 'no upstream');
      if (isRefusal(choice)) return writeRefusal(req, res, choice);
      forwardRequest(req, res, choice, startedAt);
    });
  }

  function forwardRequest(req: IncomingMessage, res: ServerResponse, target: URL, startedAt: bigint) {
    const upstreamReq = openUpstream(target, {
      method: req.method,
      path: upstreamPath(target, req.url),
      headers: requestHeaders(req, false),
      agent: target.protocol === 'https:' ? httpsAgent : httpAgent,
    });
    stats.recordRouting(msSince(startedAt));

    // Set when the client leaves first, so the upstream error its cancellation causes is not counted as the upstream's.
    let clientGone = false;

    upstreamReq.on('response', (upstreamRes) => {
      stats.recordUpstreamHeaders(msSince(startedAt));
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, responseHeaders(upstreamRes.headers));
      // Headers already sent: a reset mid-body can only be passed on as a cut connection.
      upstreamRes.on('error', (err) => {
        if (!clientGone) logger.warn(`upstream response cut ${req.method} ${pathOnly(req.url)}: ${errorText(err)}`);
        res.destroy();
      });
      upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
      if (clientGone) return;
      stats.countUpstreamError();
      // A reused connection tells a keep-alive race (the upstream closed it as the request went out) from a fresh one
      // the upstream refused or reset.
      const connection = upstreamReq.reusedSocket ? ' (reused connection)' : '';
      logger.warn(`upstream ${target.host} ${req.method} ${pathOnly(req.url)}: ${errorText(err)}${connection}`);
      if (res.headersSent) return void res.destroy();
      // The upstream will not read the rest of the body; the 502 waits for the client to finish sending it.
      req.unpipe(upstreamReq);
      writeBadGateway(req, res, errorText(err));
    });

    const abandon = () => {
      if (res.writableFinished) return;
      clientGone = true;
      stats.countClientError();
      upstreamReq.destroy();
    };
    req.on('error', abandon);
    res.on('close', abandon);

    req.pipe(upstreamReq);
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const startedAt = process.hrtime.bigint();
    let upstreamReq: ClientRequest | undefined;
    socket.on('error', (err) => {
      logger.warn(`client socket ${pathOnly(req.url)}: ${errorText(err)}`);
      upstreamReq?.destroy();
    });

    const resolution = resolveTournament(req);
    stats.countUpgrade(resolution.kind);
    withChoice(choose(resolution, req), (choice) => {
      if (socket.destroyed) return;
      if (!choice) return void socket.end(BAD_GATEWAY_RAW);
      if (isRefusal(choice)) return void socket.end(rawRefusal(choice));
      upstreamReq = tunnel(req, socket, head, choice, startedAt);
    });
  }

  function tunnel(req: IncomingMessage, socket: Duplex, head: Buffer, target: URL, startedAt: bigint) {
    const upstreamReq = openUpstream(target, {
      method: req.method,
      path: upstreamPath(target, req.url),
      headers: requestHeaders(req, true),
      // A tunnelled socket leaves the pool for good, so it never comes from the kept-alive agent.
      agent: false,
    });
    stats.recordRouting(msSince(startedAt));

    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      stats.recordUpstreamHeaders(msSince(startedAt));
      if (socket.destroyed) return void upstreamSocket.destroy();
      upstreamSocket.on('error', (err) => {
        logger.warn(`upstream socket ${pathOnly(req.url)}: ${errorText(err)}`);
        socket.destroy();
      });
      // Either side closing closes the tunnel.
      upstreamSocket.on('close', () => socket.destroy());
      socket.on('close', () => upstreamSocket.destroy());
      tunnels.add(socket);
      socket.on('close', () => tunnels.delete(socket));

      upstreamSocket.setNoDelay(true);
      upstreamSocket.setTimeout(0);
      socket.write(rawHead(upstreamRes));
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });

    // The upstream answered without upgrading (a refused handshake): pass its answer on, then close.
    upstreamReq.on('response', (upstreamRes) => {
      stats.recordUpstreamHeaders(msSince(startedAt));
      if (socket.destroyed) return void upstreamRes.resume();
      const kept: string[] = [];
      for (let i = 0; i + 1 < upstreamRes.rawHeaders.length; i += 2) {
        const name = upstreamRes.rawHeaders[i].toLowerCase();
        if (name === 'transfer-encoding' || name === 'content-length' || HOP_BY_HOP.has(name)) continue;
        kept.push(upstreamRes.rawHeaders[i], upstreamRes.rawHeaders[i + 1]);
      }
      // The body is written decoded, so it is delimited by closing the connection rather than by its original framing.
      kept.push('Connection', 'close');
      socket.write(rawHead(upstreamRes, kept));
      upstreamRes.on('error', () => socket.destroy());
      upstreamRes.pipe(socket);
    });

    upstreamReq.on('error', (err) => {
      if (socket.destroyed) return;
      stats.countUpstreamError();
      logger.warn(`upstream ${target.host} upgrade ${pathOnly(req.url)}: ${errorText(err)}`);
      socket.end(BAD_GATEWAY_RAW);
    });

    upstreamReq.end();
    return upstreamReq;
  }

  const server = createServer(handleRequest);
  // The router is the upstream of whatever fronts it, so it holds an idle connection as long as CFS does.
  applyServerKeepAlive(server);
  server.on('upgrade', handleUpgrade);
  // A malformed request or a client reset before a request was parsed: answer what can be answered, drop the rest.
  server.on('clientError', (err: any, socket: Duplex) => {
    stats.countClientError();
    if (err?.code !== 'ECONNRESET' && socket.writable) {
      return void socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    socket.destroy();
  });

  async function close() {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
      for (const socket of tunnels) socket.destroy();
    });
    httpAgent.destroy();
    httpsAgent.destroy();
  }

  return { server, stats, close };
}
