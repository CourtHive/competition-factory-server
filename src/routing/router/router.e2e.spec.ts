/**
 * E2E: the routing proxy in pass-through mode in front of a real CFS app (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md
 * §9, R0).
 *
 * One CFS app listens on a random port; the router listens on another and forwards to it, both in this process, with
 * the same code `router.main.ts` runs. Every case drives CFS THROUGH the router and, where a direct answer exists,
 * compares it with the answer CFS gives directly.
 */
import { createRouter, HEALTH_PATH, type Router } from './proxyServer';
import { AppModule } from 'src/modules/app/app.module';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { mocksEngine } from 'competition-factory';
import { passThroughUpstream } from './upstream';
import { io, Socket } from 'socket.io-client';
import type { AddressInfo } from 'node:net';
import request from 'supertest';

import { superAdminToken } from 'src/tests/helpers/sessionToken';
import { testTournamentId } from 'src/common/constants/test';
import { applyBodyParsers } from 'src/common/bodyParsers';
import { seededRng } from 'src/tests/helpers/seededRng';

// fetch's init with a streamed body: Node's `duplex: 'half'` is not in the DOM typing yet.
type StreamingInit = Parameters<typeof fetch>[1];

const DELIVERY_WINDOW_MS = 5_000;
const MB = 1024 * 1024;

const urlOf = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const listen = (server: Server, port = 0) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

function startRouter(upstream: string): Promise<{ router: Router; url: string }> {
  const upstreams = [new URL(upstream)];
  const router = createRouter({ upstreams, chooseUpstream: passThroughUpstream(upstreams) });
  return listen(router.server).then(() => ({ router, url: urlOf(router.server) }));
}

async function health(routerUrl: string): Promise<any> {
  const res = await fetch(`${routerUrl}${HEALTH_PATH}`);
  expect(res.status).toBe(200);
  return res.json();
}

/** Resolves with the first `event` payload, or null when none arrives within the window. */
function nextEvent(socket: Socket, event: string): Promise<any> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(null), DELIVERY_WINDOW_MS);
    socket.once(event, (data) => {
      clearTimeout(timeout);
      resolve(data);
    });
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

describe('CFS-Router pass-through in front of CFS (e2e)', () => {
  const tournamentId = testTournamentId(__filename);
  // An identical twin, so one mutation can be made directly and the same one through the router.
  const twinId = `${tournamentId}-twin`;
  let app: INestApplication;
  let appUrl: string;
  let router: Router;
  let routerUrl: string;
  let token: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    // the testing module does not run main.ts; mount the same body parsers it does
    applyBodyParsers(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    appUrl = urlOf(app.getHttpServer());
    ({ router, url: routerUrl } = await startRouter(appUrl));

    token = await superAdminToken(app);
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      drawProfiles: [{ drawSize: 4 }],
      tournamentAttributes: { tournamentId },
      random: seededRng(5005),
    });
    // Saved THROUGH the router, with the routing header a client sends.
    await request(routerUrl)
      .post('/factory/save')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tournament-Id', tournamentId)
      .send({ tournamentRecord })
      .expect(200);
    const twin = structuredClone(tournamentRecord);
    twin.tournamentId = twinId;
    await request(appUrl)
      .post('/factory/save')
      .set('Authorization', `Bearer ${token}`)
      .send({ tournamentRecord: twin });
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.disconnect();
  });

  afterAll(async () => {
    await router?.close();
    await app?.close();
  });

  const mutation = (startDate: string, id = tournamentId) => ({
    tournamentId: id,
    methods: [{ method: 'setTournamentDates', params: { tournamentId: id, startDate, endDate: '2025-06-07' } }],
  });

  describe('HTTP', () => {
    it('a POST /factory mutation through the router answers as CFS does directly', async () => {
      const direct = await request(appUrl)
        .post('/factory')
        .set('Authorization', `Bearer ${token}`)
        .send(mutation('2025-06-01', twinId))
        .expect(200);
      const routed = await request(routerUrl)
        .post('/factory')
        .set('Authorization', `Bearer ${token}`)
        .set('X-Tournament-Id', tournamentId)
        .send(mutation('2025-06-01'))
        .expect(200);

      expect(routed.body.success).toBe(true);
      expect(routed.body.results?.[0]?.datesAdded?.length).toBeGreaterThan(0);
      // The same keys and values, except the server timestamps each answer carries and the twin's id.
      const stable = (value: any): any => {
        if (Array.isArray(value)) return value.map(stable);
        if (value === twinId) return tournamentId;
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(
          Object.entries(value).map(([key, v]) => [key, /updatedAt/i.test(key) ? '<time>' : stable(v)]),
        );
      };
      expect(stable(routed.body)).toEqual(stable(direct.body));
      expect(routed.headers['content-type']).toBe(direct.headers['content-type']);
    });

    it('a GET read by route parameter returns the same bytes as direct', async () => {
      const path = `/factory/tournamentinfo/${tournamentId}`;
      const direct = await request(appUrl).get(path).set('Authorization', `Bearer ${token}`).expect(200);
      const routed = await request(routerUrl).get(path).set('Authorization', `Bearer ${token}`).expect(200);
      expect(routed.body.tournamentInfo?.tournamentId).toBe(tournamentId);
      // The second read is served from CFS's response cache and says so; everything else is identical.
      const { _cached: cachedRouted, ...routedBody } = routed.body;
      const { _cached: cachedDirect, ...directBody } = direct.body;
      expect([cachedDirect, cachedRouted]).toEqual([undefined, true]);
      expect(routedBody).toEqual(directBody);
    });

    it('a GET carrying a tournamentId query parameter passes its query through unchanged', async () => {
      const path = `/factory/version?tournamentId=${encodeURIComponent(tournamentId)}&x=1`;
      const direct = await request(appUrl).get(path).expect(200);
      const routed = await request(routerUrl).get(path).expect(200);
      expect(routed.text).toBe(direct.text);
    });

    it('streams a several-MB record save through the router and reads it back through the router', async () => {
      const padding = randomBytes(3 * MB).toString('base64'); // 4 MB of text
      const { tournamentRecord } = mocksEngine.generateTournamentRecord({
        tournamentAttributes: { tournamentId: `${tournamentId}-large` },
        tournamentExtensions: [{ name: 'routerPadding', value: { padding } }],
        random: seededRng(5006),
      });
      const body = Buffer.from(JSON.stringify({ tournamentRecord }));
      expect(body.length).toBeGreaterThan(4 * MB);

      // Sent in 64 KB chunks with no Content-Length, so it can only arrive whole if the router streams it.
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= body.length) return controller.close();
          controller.enqueue(body.subarray(offset, offset + 64 * 1024));
          offset += 64 * 1024;
        },
      });
      const saved = await fetch(`${routerUrl}/factory/save`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: stream,
        duplex: 'half',
      } as StreamingInit);
      expect(saved.status).toBe(200);

      const fetched = await request(routerUrl)
        .post('/factory/fetch')
        .set('Authorization', `Bearer ${token}`)
        .send({ tournamentId: `${tournamentId}-large` })
        .expect(200);
      expect(fetched.text.length).toBeGreaterThan(4 * MB);
      const record = fetched.body.tournamentRecords?.[`${tournamentId}-large`];
      const extension = record?.extensions?.find((x: any) => x.name === 'routerPadding');
      expect(extension?.value?.padding).toBe(padding);
    });
  });

  describe('Socket.IO /tmx through the router', () => {
    it.each(['websocket', 'polling'])(
      'a %s client joined through the router receives the broadcast of a mutation made through the router',
      async (transport) => {
        const socket = await new Promise<Socket>((resolve, reject) => {
          const s = io(`${routerUrl}/tmx`, {
            auth: { token },
            extraHeaders: { authorization: `Bearer ${token}` },
            transports: [transport],
            upgrade: false,
            reconnection: false,
          });
          const timeout = setTimeout(() => reject(new Error('/tmx connection timeout')), 10_000);
          s.on('connect', () => {
            clearTimeout(timeout);
            resolve(s);
          });
          s.on('connect_error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
        });
        sockets.push(socket);
        expect(socket.io.engine.transport.name).toBe(transport);
        socket.emit('joinTournament', { tournamentId });
        await settle();

        const received = nextEvent(socket, 'tournamentMutation');
        await request(routerUrl)
          .post('/factory')
          .set('Authorization', `Bearer ${token}`)
          .set('X-Tournament-Id', tournamentId)
          .send(mutation(transport === 'websocket' ? '2025-06-02' : '2025-06-03'))
          .expect(200);

        const payload = await received;
        expect(payload?.tournamentIds).toContain(tournamentId);
        expect(payload?.methods?.[0]?.method).toBe('setTournamentDates');
      },
    );
  });

  describe('failure', () => {
    it('answers 502 while its upstream is down and serves again once it returns', async () => {
      // A port nothing listens on: bind it, then release it.
      const probe = createServer();
      await listen(probe);
      const port = (probe.address() as AddressInfo).port;
      await closeServer(probe);

      const { router: lonely, url: lonelyUrl } = await startRouter(`http://127.0.0.1:${port}`);
      try {
        const down = await fetch(`${lonelyUrl}/factory/version`);
        expect(down.status).toBe(502);
        expect(await down.json()).toMatchObject({ error: 'Bad Gateway', reason: 'ECONNREFUSED' });
        const downWithBody = await fetch(`${lonelyUrl}/factory`, { method: 'POST', body: 'x'.repeat(MB) });
        expect(downWithBody.status).toBe(502);
        expect((await health(lonelyUrl)).upstreamErrors).toBe(2);

        const upstream = createServer((_req, res) => res.end('back'));
        await listen(upstream, port);
        try {
          const up = await fetch(`${lonelyUrl}/factory/version`);
          expect(up.status).toBe(200);
          expect(await up.text()).toBe('back');
        } finally {
          await closeServer(upstream);
        }
      } finally {
        await lonely.close();
      }
    });

    it('survives an upstream reset mid-response and a client that abandons an upload', async () => {
      let firstChunkSeen!: () => void;
      const seen = new Promise<void>((resolve) => (firstChunkSeen = resolve));
      const upstream = createServer((req, res) => {
        if (req.url === '/reset') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.write('partial');
          setTimeout(() => res.socket?.destroy(), 20);
          return;
        }
        if (req.url === '/upload') {
          req.once('data', () => firstChunkSeen());
          req.on('error', () => undefined);
          return; // never answers: the client gives up
        }
        res.end('ok');
      });
      await listen(upstream);
      const { router: edge, url: edgeUrl } = await startRouter(urlOf(upstream));
      try {
        await expect(fetch(`${edgeUrl}/reset`).then((r) => r.text())).rejects.toThrow();

        const abort = new AbortController();
        // One chunk, then the client gives up once the upstream has it. The stream never ends: an aborted fetch is not
        // guaranteed to cancel its body, and a source that kept producing would spin.
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent) {
              await seen;
              abort.abort();
              return new Promise<void>(() => undefined);
            }
            sent = true;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        });
        await expect(
          fetch(`${edgeUrl}/upload`, { method: 'POST', body, duplex: 'half', signal: abort.signal } as StreamingInit),
        ).rejects.toThrow();

        // The first chunk reached the upstream while the client was still sending: the body was streamed, not held.
        await seen;
        const after = await fetch(`${edgeUrl}/ok`);
        expect(await after.text()).toBe('ok');
      } finally {
        await edge.close();
        await closeServer(upstream);
      }
    });
  });

  it('streams both ways without holding the body (byte-exact, with an upstream that answers mid-upload)', async () => {
    const payload = randomBytes(8 * MB);
    const expected = createHash('sha256').update(payload).digest('hex');
    let firstChunkSeen!: () => void;
    const seen = new Promise<void>((resolve) => (firstChunkSeen = resolve));
    const upstream = createServer((req, res) => {
      const hash = createHash('sha256');
      req.once('data', () => firstChunkSeen());
      req.on('data', (chunk) => hash.update(chunk));
      // Echo the body back as it arrives, then the digest in a trailer-free final line.
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-upstream': 'echo' });
      req.pipe(res, { end: false });
      req.on('end', () => res.end(Buffer.from(`\n${hash.digest('hex')}`)));
    });
    await listen(upstream);
    const { router: edge, url: edgeUrl } = await startRouter(urlOf(upstream));
    try {
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset >= payload.length) return controller.close();
          controller.enqueue(payload.subarray(offset, offset + 256 * 1024));
          offset += 256 * 1024;
          // Hold the rest until the upstream has seen the first chunk: a router that buffered the whole body before
          // forwarding would never let it, and this request would time out.
          if (offset === 256 * 1024) await seen;
        },
      });
      const res = await fetch(`${edgeUrl}/echo`, { method: 'POST', body, duplex: 'half' } as StreamingInit);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-upstream')).toBe('echo');
      const echoed = Buffer.from(await res.arrayBuffer());
      expect(echoed.subarray(0, payload.length).equals(payload)).toBe(true);
      expect(echoed.subarray(payload.length).toString()).toBe(`\n${expected}`);
    } finally {
      await edge.close();
      await closeServer(upstream);
    }
  });

  it('counts each request by how its tournament was resolved, and forwards the X-Forwarded headers', async () => {
    const before = await health(routerUrl);
    expect(before).toMatchObject({ status: 'ok', mode: 'pass-through', upstreams: [`${appUrl}/`] });

    const auth = { Authorization: `Bearer ${token}` };
    await request(routerUrl).post('/factory/updated-at').set(auth).set('X-Tournament-Id', tournamentId).send({
      tournamentId,
    });
    await request(routerUrl).get(`/factory/tournamentinfo/${tournamentId}`).set(auth);
    await request(routerUrl).get(`/factory/version?tournamentId=${tournamentId}`);
    await request(routerUrl).get('/factory/version');
    await request(routerUrl).get('/factory/version');

    const after = await health(routerUrl);
    const delta = (kind: string) => after.requests.byResolution[kind] - before.requests.byResolution[kind];
    expect({ header: delta('header'), route: delta('route'), query: delta('query'), none: delta('none') }).toEqual({
      header: 1,
      route: 1,
      query: 1,
      none: 2,
    });
    // The health endpoint answers itself and is not counted as traffic.
    expect(after.requests.total - before.requests.total).toBe(5);
    // Earlier cases opened a websocket through this router; polling is plain HTTP and counted as requests.
    expect(after.upgrades.total).toBeGreaterThanOrEqual(1);
    expect(after.latencyMs.upstreamHeaders.samples).toBeGreaterThan(0);
    expect(after.latencyMs.upstreamHeaders.p99).toBeGreaterThanOrEqual(after.latencyMs.upstreamHeaders.p50);
    expect(after.latencyMs.routing.p50).toBeLessThanOrEqual(after.latencyMs.upstreamHeaders.p50);

    // What the upstream sees: the client's address appended, and the edge's host and proto.
    let seenHeaders: any;
    const upstream = createServer((req, res) => {
      seenHeaders = req.headers;
      res.end();
    });
    await listen(upstream);
    const { router: edge, url: edgeUrl } = await startRouter(urlOf(upstream));
    try {
      await fetch(`${edgeUrl}/probe`, { headers: { 'x-forwarded-for': '203.0.113.9', 'x-tournament-id': 'T-1' } });
      expect(seenHeaders['x-forwarded-for']).toBe('203.0.113.9, 127.0.0.1');
      expect(seenHeaders['x-forwarded-proto']).toBe('http');
      expect(seenHeaders['x-forwarded-host']).toBe(new URL(edgeUrl).host);
      expect(seenHeaders['x-tournament-id']).toBe('T-1');
    } finally {
      await edge.close();
      await closeServer(upstream);
    }
  });
});
