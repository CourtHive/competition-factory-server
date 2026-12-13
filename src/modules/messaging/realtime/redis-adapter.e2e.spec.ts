/**
 * E2E: a broadcast issued by one CFS process reaches a socket connected to ANOTHER, through the Socket.IO
 * Redis adapter (SOCKET_IO_REDIS_ADAPTER).
 *
 * Two full CFS app instances run side by side, each on its own HTTP port, both wired through
 * `configureSocketIoTransport` exactly as main.ts wires a deployed process. A client connects to
 * instance A and joins a room; the broadcast is issued on instance B.
 *
 * - Adapter ON: the client on A receives it.
 * - Adapter OFF (the control, and today's default): it does not. A second client, connected to B itself,
 *   does receive it, which proves the broadcast was issued and the silence on A is the missing fan-out.
 *
 * The adapter uses Redis database 14, never the cache's index (CI: 1, locally often 15), so the stream
 * cannot collide with the cache specs.
 */
import { configureSocketIoTransport } from './redis-streams-io.adapter';
import { personChannel, publicTournamentChannel } from './channels';
import { AppModule } from 'src/modules/app/app.module';
import { REALTIME_PUBLISHER } from './realtime.types';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { mocksEngine } from 'competition-factory';
import { io, Socket } from 'socket.io-client';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';

import { superAdminToken } from 'src/tests/helpers/sessionToken';
import { saveAndCommit } from 'src/tests/helpers/saveAndCommit';
import { testTournamentId } from 'src/common/constants/test';
import { seededRng } from 'src/tests/helpers/seededRng';
import { signJwt } from 'src/common/auth/signJwt';

import type { RealtimePublisher } from './realtime.types';

const ADAPTER_REDIS_URL = 'redis://127.0.0.1:6379/14';
// Long enough for a cross-process hop through Redis many times over; the negative control waits it out.
const DELIVERY_WINDOW_MS = 3_000;

interface Instance {
  app: INestApplication;
  baseUrl: string;
}

async function startInstance(redisAdapter: boolean): Promise<Instance> {
  const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  configureSocketIoTransport(app, { enabled: redisAdapter, url: ADAPTER_REDIS_URL });
  await app.init();
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: `http://127.0.0.1:${app.getHttpServer().address().port}` };
}

function connect(baseUrl: string, namespace: string, token?: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(`${baseUrl}/${namespace}`, {
      auth: token ? { token } : undefined,
      extraHeaders: token ? { authorization: `Bearer ${token}` } : undefined,
      transports: ['websocket'],
      reconnection: false,
    });
    const timeout = setTimeout(() => reject(new Error(`/${namespace} connection timeout`)), 10_000);
    socket.on('connect', () => {
      clearTimeout(timeout);
      resolve(socket);
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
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

describe.each([
  { redisAdapter: true, crossProcess: 'reaches' },
  { redisAdapter: false, crossProcess: 'does not reach' },
])('Socket.IO across two CFS processes, SOCKET_IO_REDIS_ADAPTER=$redisAdapter', ({ redisAdapter, crossProcess }) => {
  const tournamentId = testTournamentId(__filename);
  let a: Instance;
  let b: Instance;
  let token: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    a = await startInstance(redisAdapter);
    b = await startInstance(redisAdapter);
    token = await superAdminToken(a.app);
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      drawProfiles: [{ drawSize: 4 }],
      tournamentAttributes: { tournamentId },
      random: seededRng(4004),
    });
    await saveAndCommit(a.app.getHttpServer(), token, tournamentRecord);
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.disconnect();
  });

  // Closing the apps must close the adapter's Redis connections too; a leak would hold the worker open.
  afterAll(async () => {
    await a?.app.close();
    await b?.app.close();
  });

  async function tmxClientIn(instance: Instance): Promise<Socket> {
    const socket = await connect(instance.baseUrl, 'tmx', token);
    sockets.push(socket);
    socket.emit('joinTournament', { tournamentId });
    return socket;
  }

  it(`a REST mutation on B ${crossProcess} a /tmx client on A`, async () => {
    const onA = await tmxClientIn(a);
    const onB = await tmxClientIn(b);
    await settle();

    const receivedOnA = nextEvent(onA, 'tournamentMutation');
    const receivedOnB = nextEvent(onB, 'tournamentMutation');
    const result = await request(b.app.getHttpServer())
      .post('/factory')
      .set('Authorization', `Bearer ${token}`)
      .send({
        tournamentId,
        methods: [
          { method: 'setTournamentDates', params: { tournamentId, startDate: '2025-06-01', endDate: '2025-06-07' } },
        ],
      })
      .expect(200);
    expect(result.body.success).toBe(true);

    const [onAPayload, onBPayload] = await Promise.all([receivedOnA, receivedOnB]);
    expect(onBPayload?.tournamentIds).toContain(tournamentId);
    if (redisAdapter) {
      expect(onAPayload?.tournamentIds).toContain(tournamentId);
      expect(onAPayload.methods[0].method).toBe('setTournamentDates');
    } else {
      expect(onAPayload).toBeNull();
    }
  });

  it(`a /public publish on B ${crossProcess} a /public client on A`, async () => {
    const onA = await connect(a.baseUrl, 'public');
    const onB = await connect(b.baseUrl, 'public');
    sockets.push(onA, onB);
    onA.emit('joinTournament', { tournamentId });
    onB.emit('joinTournament', { tournamentId });
    await settle();

    const receivedOnA = nextEvent(onA, 'publicUpdate');
    const receivedOnB = nextEvent(onB, 'publicUpdate');
    const publisher = b.app.get<RealtimePublisher>(REALTIME_PUBLISHER);
    expect(publisher.publish(publicTournamentChannel(tournamentId), 'publicUpdate', { probe: 'public' })).toBe(true);

    expect(await receivedOnB).toEqual({ probe: 'public' });
    expect(await receivedOnA).toEqual(redisAdapter ? { probe: 'public' } : null);
  });

  it(`a /hiveid publish on B ${crossProcess} a /hiveid client on A`, async () => {
    const personId = `person-${tournamentId}`;
    // The gateway joins a connection to its person room on connect, from the token's personId.
    const hiveidToken = await signJwt(
      a.app.get(JwtService),
      { email: 'redis-adapter@test.com', personId, aud: 'hiveid' },
      { expiresIn: '1h' },
    );
    const onA = await connect(a.baseUrl, 'hiveid', hiveidToken);
    const onB = await connect(b.baseUrl, 'hiveid', hiveidToken);
    sockets.push(onA, onB);
    await settle();

    const receivedOnA = nextEvent(onA, 'personUpdate');
    const receivedOnB = nextEvent(onB, 'personUpdate');
    const publisher = b.app.get<RealtimePublisher>(REALTIME_PUBLISHER);
    expect(publisher.publish(personChannel(personId), 'personUpdate', { probe: 'hiveid' })).toBe(true);

    expect(await receivedOnB).toEqual({ probe: 'hiveid' });
    expect(await receivedOnA).toEqual(redisAdapter ? { probe: 'hiveid' } : null);
  });
});
