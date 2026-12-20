/**
 * IDEMPOTENT UPSTREAM (SITE_SERVER_LAN_RESILIENCE §2.1 D3, §4.1), end to end on real Postgres.
 *
 * The cloud is the real AppModule (INSTANCE_ROLE cloud), listening on a port. The venue is the real local mutation
 * path (storage, receipts, FactoryService, MutationMirrorService) in a scratch schema of the same database, its mirror
 * posting over HTTP to the cloud with a provider API key that the cloud trusts to forward identity
 * (MUTATION_MIRROR_KEY_IDS). Each test uses a mutation that a replay would REFUSE (addEvent with a fixed eventId), so
 * "applied once" is visible both in the record (one event) and in the queue (a replay would hold it forever).
 *
 * - Retry: the drain's first post is applied upstream and its answer lost; the retry is answered from the receipt.
 * - Dual path: a scorer sends the same command upstream directly and to the venue; whichever arrives second is
 *   answered from the receipt, in both orders.
 * - A key the cloud does not trust to forward identity is refused, and the queue holds.
 */
import { USER_STORAGE, type IUserStorage } from 'src/storage/interfaces/user-storage.interface';
import { TOURNAMENT_STORAGE, type ITournamentStorage } from 'src/storage/interfaces';
import { commandFingerprint } from 'src/storage/postgres/commandReceipts';
import { startVenueStack, type VenueStack } from './testing/venueStack';
import { superAdminToken } from 'src/tests/helpers/sessionToken';
import { saveAndCommit } from 'src/tests/helpers/saveAndCommit';
import { PG_POOL } from 'src/storage/postgres/postgres.config';
import { TEST_EMAIL } from 'src/common/constants/test';
import { AppModule } from 'src/modules/app/app.module';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { mocksEngine } from 'competition-factory';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Pool } from 'pg';

const e2eEnabled = process.env.STORAGE_PROVIDER === 'postgres';
const d = e2eEnabled ? describe : describe.skip;

const SUFFIX = Date.now();
const TOURNAMENT_ID = `mirror-upstream-${SUFFIX}`;

d('mutation mirror: upstream applies each command once', () => {
  const ENV = { ...process.env };
  let app: INestApplication;
  let server: any;
  let token: string;
  let actor: string;
  let providerId: string;
  let keyId: string;
  let venue: VenueStack;
  let cloudPool: Pool;
  const realFetch = global.fetch;

  const addEvent = (eventId: string) => ({
    tournamentIds: [TOURNAMENT_ID],
    methods: [{ method: 'addEvent', params: { event: { eventId, eventName: `Event ${eventId.slice(0, 8)}` } } }],
  });
  // What the venue's controller hands FactoryService for a scorer's command: the verified actor, the intent hash.
  const atVenue = (sent: any, commandId: string) => ({
    ...sent,
    commandId,
    commandUser: TEST_EMAIL,
    commandActor: actor,
    commandFingerprint: commandFingerprint(sent),
  });
  const direct = (sent: any, commandId: string) =>
    request(server)
      .post('/factory')
      .set('Authorization', `Bearer ${token}`)
      .send({ ...sent, commandId, commandUser: TEST_EMAIL });
  const cloudEvents = async (eventId: string) => {
    const result: any = await app.get<ITournamentStorage>(TOURNAMENT_STORAGE).fetchTournamentRecords({
      tournamentIds: [TOURNAMENT_ID],
    });
    return (result.tournamentRecords?.[TOURNAMENT_ID]?.events ?? []).filter((e: any) => e.eventId === eventId);
  };
  const cloudReceipts = async (commandId: string) =>
    (await cloudPool.query('SELECT actor FROM command_receipts WHERE command_id = $1', [commandId])).rows;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    cloudPool = app.get(PG_POOL);

    token = await superAdminToken(app);
    actor = (await app.get<IUserStorage>(USER_STORAGE).findOne(TEST_EMAIL))!.userId;
    expect(actor).toBeTruthy();

    const provider = await request(server)
      .post('/provider/add')
      .set('Authorization', `Bearer ${token}`)
      .send({ organisationAbbreviation: `MIRROR${SUFFIX}`, organisationName: 'Mirror Upstream' })
      .expect(200);
    providerId = provider.body.providerId;
    const key = await request(server)
      .post(`/admin/providers/${providerId}/keys`)
      .set('Authorization', `Bearer ${token}`)
      .send({ label: 'venue-mirror' })
      .expect(201);
    keyId = key.body.keyId;

    process.env.UPSTREAM_SERVER_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.UPSTREAM_API_KEY = key.body.apiKey;
    process.env.MUTATION_MIRROR_KEY_IDS = keyId;

    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      tournamentAttributes: {
        tournamentId: TOURNAMENT_ID,
        parentOrganisation: {
          organisationId: providerId,
          organisationName: 'Mirror Upstream',
          organisationAbbreviation: `MIRROR${SUFFIX}`,
        },
      },
      participantsProfile: { participantsCount: 8 },
    });
    await saveAndCommit(server, token, tournamentRecord);
    venue = await startVenueStack(providerId);
    let saved: any = await venue.facade.saveTournamentRecord({ tournamentRecord });
    expect(saved.success).toBe(true);
    expect(venue.mirror.isEnabled).toBe(true);
  });

  afterEach(() => {
    global.fetch = realFetch;
    process.env.MUTATION_MIRROR_KEY_IDS = keyId;
  });

  afterAll(async () => {
    process.env = { ...ENV };
    global.fetch = realFetch;
    await venue?.close();
    try {
      await app.get<ITournamentStorage>(TOURNAMENT_STORAGE).removeTournamentRecords({ tournamentIds: [TOURNAMENT_ID] });
      const { PROVIDER_STORAGE } = await import('src/storage/interfaces/index.js');
      if (providerId)
        await app
          .get(PROVIDER_STORAGE)
          .removeProvider(providerId)
          .catch(() => undefined);
    } finally {
      await app?.close();
    }
  });

  it('a post whose answer is lost is answered from the receipt on retry, and applied once', async () => {
    const eventId = randomUUID();
    const commandId = randomUUID();
    let result: any = await venue.factory.executionQueue(atVenue(addEvent(eventId), commandId), {});
    expect(result.success).toBe(true);

    // The first post reaches the cloud and is applied; its answer never reaches the venue.
    const answers: any[] = [];
    let lose = true;
    global.fetch = (async (url: any, init: any) => {
      const response = await realFetch(url, init);
      const body = await response.json();
      answers.push(body);
      if (lose) {
        lose = false;
        throw new Error('socket hang up');
      }
      return Response.json(body, { status: response.status });
    }) as typeof fetch;

    expect(await venue.mirror.drainOnce()).toEqual({ sent: 0, failed: 1 });
    expect(await cloudEvents(eventId)).toHaveLength(1);
    const [held] = await venue.mirrorRows();
    expect(held.attempts).toBe(1);
    expect(held.command_id).toBe(commandId);

    expect(await venue.mirror.drainOnce()).toEqual({ sent: 1, failed: 0 });
    expect(answers[1]).toMatchObject({ success: true, deduplicated: true, commandId });
    expect(await cloudEvents(eventId)).toHaveLength(1);
    expect(await venue.mirrorRows()).toHaveLength(0);
    expect(await cloudReceipts(commandId)).toEqual([{ actor }]);

    // What the receipt saved the venue from: the same methods replayed without it are refused, and a queue that
    // received that refusal would hold at this entry for good.
    const replay = await request(server)
      .post('/factory')
      .set('Authorization', `Bearer ${process.env.UPSTREAM_API_KEY}`)
      .send(addEvent(eventId));
    expect(replay.body?.success).not.toBe(true);
  });

  it('a command a mirror row has no client key for is minted one, and a retry reuses it', async () => {
    const eventId = randomUUID();
    let result: any = await venue.factory.executionQueue(addEvent(eventId), {});
    expect(result.success).toBe(true);
    const [row] = await venue.mirrorRows();

    let lose = true;
    global.fetch = (async (url: any, init: any) => {
      const response = await realFetch(url, init);
      const body = await response.json();
      if (lose) {
        lose = false;
        throw new Error('socket hang up');
      }
      return Response.json(body, { status: response.status });
    }) as typeof fetch;

    expect(await venue.mirror.drainOnce()).toEqual({ sent: 0, failed: 1 });
    expect(await venue.mirror.drainOnce()).toEqual({ sent: 1, failed: 0 });
    expect(await cloudEvents(eventId)).toHaveLength(1);
    expect(await cloudReceipts(row.command_id)).toHaveLength(1);
  });

  it('the same command sent directly first, then through the mirror, applies once', async () => {
    const eventId = randomUUID();
    const commandId = randomUUID();
    const sent = addEvent(eventId);

    const first = await direct(sent, commandId).expect(200);
    expect(first.body.success).toBe(true);
    expect(first.body.deduplicated).toBeUndefined();

    await venue.factory.executionQueue(atVenue(sent, commandId), {});
    const answers: any[] = [];
    global.fetch = (async (url: any, init: any) => {
      const response = await realFetch(url, init);
      const body = await response.json();
      answers.push(body);
      return Response.json(body, { status: response.status });
    }) as typeof fetch;
    expect(await venue.mirror.drainOnce()).toEqual({ sent: 1, failed: 0 });

    expect(answers[0]).toMatchObject({ success: true, deduplicated: true });
    expect(await cloudEvents(eventId)).toHaveLength(1);
    expect(await cloudReceipts(commandId)).toEqual([{ actor }]);
  });

  it('the same command through the mirror first, then sent directly, applies once', async () => {
    const eventId = randomUUID();
    const commandId = randomUUID();
    const sent = addEvent(eventId);

    await venue.factory.executionQueue(atVenue(sent, commandId), {});
    expect(await venue.mirror.drainOnce()).toEqual({ sent: 1, failed: 0 });

    const second = await direct(sent, commandId).expect(200);
    expect(second.body).toMatchObject({ success: true, deduplicated: true });
    expect(await cloudEvents(eventId)).toHaveLength(1);
    expect(await cloudReceipts(commandId)).toEqual([{ actor }]);
  });

  it('a key the cloud does not trust to forward identity is refused, and the queue holds', async () => {
    process.env.MUTATION_MIRROR_KEY_IDS = '';
    const eventId = randomUUID();
    await venue.factory.executionQueue(atVenue(addEvent(eventId), randomUUID()), {});

    expect(await venue.mirror.drainOnce()).toEqual({ sent: 0, failed: 1 });
    const [held] = await venue.mirrorRows();
    expect(held.last_error).toBe('HTTP 403');
    expect(await cloudEvents(eventId)).toHaveLength(0);

    process.env.MUTATION_MIRROR_KEY_IDS = keyId;
    expect(await venue.mirror.drainOnce()).toEqual({ sent: 1, failed: 0 });
    expect(await cloudEvents(eventId)).toHaveLength(1);
  });
});
