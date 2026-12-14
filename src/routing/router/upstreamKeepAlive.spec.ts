/**
 * The router's kept-alive upstream connections against a real Node http upstream, timed around the upstream's
 * keep-alive deadline.
 *
 * Node's http server closes an idle kept-alive connection `keepAliveTimeout + keepAliveTimeoutBuffer` after its last
 * response, and it does so from a timer. When its event loop is busy across that deadline, the timer runs before the
 * bytes of a request that arrived meanwhile are read: the connection is destroyed with the request unread, the kernel
 * answers with a reset, and the router's request fails with ECONNRESET. The router's only defence is never to send a
 * request down a connection that has been idle that long.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { request, type IncomingMessage, type RequestOptions } from 'node:http';
import { createRouter, type Router, type RouterLogger } from './proxyServer';
import { passThroughUpstream } from './upstream';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { applyServerKeepAlive, SERVER_KEEP_ALIVE_TIMEOUT_MS, UPSTREAM_IDLE_TIMEOUT_MS } from 'src/common/httpKeepAlive';

// Advertised as `Keep-Alive: timeout=2`; Node's server closes the connection at 2s + its 1s buffer, 3s after the last
// response. The router must stop reusing it 1s before the advertised timeout: 1s after the last response.
const UPSTREAM_KEEP_ALIVE_MS = 2_000;
const UPSTREAM_CLOSES_AFTER_MS = 3_000;
const ROUTER_IDLE_BOUND_MS = 1_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Answer {
  status: number;
  body: string;
}

function send(port: number, options: RequestOptions, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, agent: false, ...options }, (res: IncomingMessage) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function startUpstream(keepAliveTimeout: number): Promise<{ child: ChildProcessWithoutNullStreams; port: number }> {
  const child = spawn(process.execPath, [join(__dirname, 'testing/keepAliveUpstream.mjs'), String(keepAliveTimeout)]);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', (data) => resolve({ child, port: Number(String(data).trim()) }));
  });
}

describe('router upstream keep-alive', () => {
  let child: ChildProcessWithoutNullStreams;
  let upstreamPort: number;
  let router: Router;
  let routerPort: number;
  let warnings: string[];

  const query = () =>
    send(routerPort, { method: 'POST', path: '/factory/query', headers: { 'content-type': 'application/json' } }, '{}');
  const upstreamConnections = async () =>
    JSON.parse((await send(upstreamPort, { path: '/__connections' })).body).connections;

  beforeEach(async () => {
    ({ child, port: upstreamPort } = await startUpstream(UPSTREAM_KEEP_ALIVE_MS));
    warnings = [];
    const logger: RouterLogger = {
      info: () => undefined,
      warn: (m) => warnings.push(m),
      error: (m) => warnings.push(m),
    };
    const upstreams = [new URL(`http://127.0.0.1:${upstreamPort}`)];
    router = createRouter({ upstreams, chooseUpstream: passThroughUpstream(upstreams), logger });
    await new Promise<void>((resolve) => router.server.listen(0, '127.0.0.1', resolve));
    routerPort = (router.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await router.close();
    child.kill();
  });

  it('does not send a request down a connection the busy upstream closes before reading it', async () => {
    expect((await query()).status).toBe(200);
    // Past the router's idle bound, well short of the upstream's deadline.
    await pause(ROUTER_IDLE_BOUND_MS + 500);
    // The upstream's event loop is held from now until past its deadline for the first connection.
    await send(upstreamPort, { path: `/__stall?ms=${UPSTREAM_CLOSES_AFTER_MS}` });
    await pause(200);

    const answer = await query();
    expect(warnings).toEqual([]);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ received: 2 });
  });

  it('opens a new connection once a pooled one has been idle for the advertised timeout less a second', async () => {
    expect((await query()).status).toBe(200);
    await pause(ROUTER_IDLE_BOUND_MS + 300);
    expect((await query()).status).toBe(200);
    expect(await upstreamConnections()).toBe(2);
  });

  it('still reuses a connection inside that window', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await query()).status).toBe(200);
      await pause(200);
    }
    expect(await upstreamConnections()).toBe(1);
  });

  it('lets a response take longer than the idle bound', async () => {
    const answer = await send(routerPort, { path: `/__slow?ms=${ROUTER_IDLE_BOUND_MS + 500}` });
    expect(answer.status).toBe(200);
    expect(warnings).toEqual([]);
  });
});

describe('server keep-alive', () => {
  it('outlasts the router idle bound by far more than any event-loop stall', () => {
    // The router may send on a connection idle for up to UPSTREAM_IDLE_TIMEOUT_MS; CFS closes it no sooner than
    // SERVER_KEEP_ALIVE_TIMEOUT_MS. A reset needs CFS's event loop held for the whole difference.
    expect(SERVER_KEEP_ALIVE_TIMEOUT_MS - UPSTREAM_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  it('is applied to a server', () => {
    const server = { keepAliveTimeout: 0 } as Parameters<typeof applyServerKeepAlive>[0];
    applyServerKeepAlive(server);
    expect(server.keepAliveTimeout).toBe(SERVER_KEEP_ALIVE_TIMEOUT_MS);
  });

  it("is the router's own, as the upstream of whatever fronts it", async () => {
    const upstreams = [new URL('http://127.0.0.1:9')];
    const router = createRouter({ upstreams, chooseUpstream: passThroughUpstream(upstreams) });
    expect(router.server.keepAliveTimeout).toBe(SERVER_KEEP_ALIVE_TIMEOUT_MS);
    await router.close();
  });
});
