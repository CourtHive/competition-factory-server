/**
 * E2E: pool routing (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4, §5, §8; R4) on real Postgres and Redis, with three
 * real CFS processes behind the router: one per pool (`present`, `past`, `future`). Each is a separate Node process
 * booting the whole AppModule (testing/cfsProcess.mjs), so each has its own tournament locks, ownership grants and
 * caches, as deployed processes do. CFS_OWNER_EPOCH_GRANTS is on in all of them, as pools are meant to run.
 *
 * The router is the code router.main.ts runs (createRouter + PoolRouter over postgresPlacementSource), in this process.
 * Its timers are left long, and each case refreshes or waits for an invalidation explicitly, so every step is ordered.
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PG_DATABASE=courthive_test pnpm exec vitest run src/routing/router/poolRouting
 */
import { createServer as createTcpServer, connect, type Server as TcpServer, type Socket } from 'node:net';
import { setTournamentPlacement, postgresPlacementSource } from '../pools/placementSource';
import { publishPlacementInvalidation } from '../pools/placementInvalidation';
import { getPostgresConfig } from 'src/storage/postgres/postgres.config';
import { testTournamentId, TEST_EMAIL } from 'src/common/constants/test';
import { createRouter, HEALTH_PATH, type Router } from './proxyServer';
import { mocksEngine, tournamentEngine } from 'competition-factory';
import { fork, type ChildProcess } from 'node:child_process';
import { probeUpstream } from './upstreamHealth';
import type { PoolSettings } from './settings';
import type { AddressInfo } from 'node:net';
import { PoolRouter } from './poolRouter';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

const e2eEnabled = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
// Grants on, as pools must run. Set ROUTING_E2E_GRANTS=false locally to run the hand-off with the fence off (control).
const GRANTS = process.env.ROUTING_E2E_GRANTS !== 'false';

const HOUR = 60 * 60 * 1000;
const day = (offset: number) => new Date(Date.now() + offset * 24 * HOUR).toISOString().slice(0, 10);
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface CfsProcess {
  href: string;
  token(): Promise<string>;
  stop(): Promise<void>;
}

/** A separate Node process running a whole CFS app on an ephemeral port. */
async function startCfs(): Promise<CfsProcess> {
  const child: ChildProcess = fork(join(__dirname, 'testing/cfsProcess.mjs'), [], {
    env: {
      ...process.env,
      CFS_OWNER_EPOCH_GRANTS: String(GRANTS),
      LOAD_PROFILE_ENABLED: 'true',
      LOAD_PROFILE_FLUSH_MS: '200',
    },
    execArgv: [],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let next = 0;
  let exited: Error | undefined;
  const port = await new Promise<number>((resolve, reject) => {
    child.on('message', (message: any) => {
      if (message?.ready) return resolve(message.port);
      const waiting = pending.get(message?.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error));
      else waiting.resolve(message.result);
    });
    child.once('exit', (code, signal) => {
      exited = new Error(`CFS process exited (${code ?? signal})`);
      reject(exited);
      for (const waiting of pending.values()) waiting.reject(exited);
      pending.clear();
    });
  });
  const send = (command: 'token' | 'stop') =>
    new Promise<any>((resolve, reject) => {
      if (exited) return reject(exited);
      const id = next++;
      pending.set(id, { resolve, reject });
      child.send({ id, command });
    });
  return {
    href: `http://127.0.0.1:${port}/`,
    token: () => send('token'),
    stop: async () => {
      if (exited) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      await send('stop').catch(() => child.kill());
      await gone;
    },
  };
}

/** A TCP relay to Redis that the test can cut and restore: Redis "down" for one router, and only for it. */
async function redisRelay(target: URL) {
  const sockets = new Set<Socket>();
  let server: TcpServer | undefined;
  let port = 0;
  const open = () =>
    new Promise<void>((resolve) => {
      server = createTcpServer((client) => {
        const upstream = connect(Number(target.port || 6379), target.hostname);
        for (const s of [client, upstream]) {
          sockets.add(s);
          s.on('close', () => sockets.delete(s));
          s.on('error', () => s.destroy());
        }
        client.pipe(upstream).pipe(client);
      });
      server.listen(port, '127.0.0.1', () => {
        port = (server!.address() as AddressInfo).port;
        resolve();
      });
    });
  const cut = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server?.close(() => resolve());
    });
  await open();
  return { url: () => `redis://127.0.0.1:${port}${target.pathname}`, cut, restore: open };
}

describe.skipIf(!e2eEnabled)('pool routing in front of three CFS processes (real Postgres + Redis)', () => {
  let db: Pool;
  let present: CfsProcess, past: CfsProcess, future: CfsProcess;
  let poolRouter: PoolRouter;
  let router: Router;
  let routerUrl: string;
  let token: string;
  const created: string[] = [];
  const extraRouters: Array<{ router: Router; poolRouter: PoolRouter }> = [];

  function settings(redisUrl = REDIS_URL): PoolSettings {
    return {
      pools: new Map([
        ['present', [new URL(present.href)]],
        ['past', [new URL(past.href)]],
        ['future', [new URL(future.href)]],
      ]),
      activeHours: 48,
      refreshMs: HOUR,
      routeTtlMs: HOUR,
      healthMs: HOUR,
      epsilon: 0.25,
      keepEpsilon: 0.5,
      redisUrl,
    };
  }

  async function startRouter(redisUrl?: string) {
    const routing = new PoolRouter({
      settings: settings(redisUrl),
      source: postgresPlacementSource(db),
      probe: probeUpstream,
      logger: silent,
    });
    await routing.start();
    const edge = createRouter({
      upstreams: [new URL(present.href), new URL(past.href), new URL(future.href)],
      chooseUpstream: routing.choose,
      mode: 'pools',
      describe: () => routing.snapshot(),
    });
    await new Promise<void>((resolve) => edge.server.listen(0, '127.0.0.1', () => resolve()));
    return {
      router: edge,
      poolRouter: routing,
      url: `http://127.0.0.1:${(edge.server.address() as AddressInfo).port}`,
    };
  }

  async function health(url = routerUrl): Promise<any> {
    return (await fetch(`${url}${HEALTH_PATH}`)).json();
  }

  async function post(path: string, body: any, tournamentIds: string[], url = routerUrl) {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-tournament-id': tournamentIds.join(','),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = { text };
    }
    return { status: res.status, body: json };
  }

  /**
   * Saves a generated tournament straight to a CFS process, as an import would; returns its id and its first-round
   * matchUps. Not through the router: a router that sees a request for a tournament before its row exists routes it to
   * present and reads it again a few seconds later, which these cases would otherwise have to wait out.
   */
  async function saveTournament(
    label: string,
    dates: { startDate: string; endDate: string },
    { drawSize = 4, drawProfiles = [{ drawSize }] as any[], extra = {} as any, id = '' } = {},
  ) {
    const tournamentId = id || `${testTournamentId(__filename)}-${label}`;
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      tournamentAttributes: { tournamentId, ...dates, ...extra },
      drawProfiles,
    });
    created.push(tournamentId);
    const saved = await post('/factory/save', { tournamentRecord }, [tournamentId], present.href.replace(/\/$/, ''));
    expect(saved.status).toBe(200);
    tournamentEngine.setState(tournamentRecord);
    const { matchUps } = tournamentEngine.allTournamentMatchUps({ matchUpFilters: { roundNumbers: [1] } });
    return { tournamentId, matchUps: matchUps as any[] };
  }

  const datesMutation = (tournamentId: string, startDate: string, endDate: string) => ({
    tournamentId,
    methods: [{ method: 'setTournamentDates', params: { tournamentId, startDate, endDate } }],
  });

  async function delta(action: () => Promise<unknown>, url = routerUrl) {
    const before = (await health(url)).routed.byProcess;
    await action();
    const after = (await health(url)).routed.byProcess;
    return Object.fromEntries(
      Object.entries(after)
        .map(([href, n]) => [href, (n as number) - ((before[href] as number) ?? 0)])
        .filter(([, n]) => (n as number) > 0),
    );
  }

  const ownerEpoch = async (tournamentId: string) =>
    Number(
      (await db.query('SELECT owner_epoch FROM tournaments WHERE tournament_id = $1', [tournamentId])).rows[0]
        ?.owner_epoch,
    );

  async function untilInvalidated(previous: number, routing = poolRouter) {
    for (let i = 0; i < 100 && routing.snapshot().placement.invalidations <= previous; i++) await sleep(20);
    expect(routing.snapshot().placement.invalidations).toBeGreaterThan(previous);
  }

  /** Pins a tournament's group to a pool, as the operator script does: the row, then the announcement. */
  async function pin(tournamentId: string, pool: string, routing = poolRouter) {
    const previous = routing.snapshot().placement.invalidations;
    const { members } = await setTournamentPlacement(db, tournamentId, { pool, setBy: 'routing-e2e' });
    expect(await publishPlacementInvalidation(REDIS_URL, { tournamentIds: members })).toBeGreaterThanOrEqual(1);
    await untilInvalidated(previous, routing);
  }

  beforeAll(async () => {
    db = new Pool(getPostgresConfig());
    // One at a time: the first applies any pending migration (074 among them) before the others boot.
    present = await startCfs();
    past = await startCfs();
    future = await startCfs();
    token = await present.token();
    ({ router, poolRouter, url: routerUrl } = await startRouter());
  }, 120_000);

  afterAll(async () => {
    for (const extra of extraRouters) {
      await extra.router.close();
      await extra.poolRouter.stop();
    }
    await router?.close();
    await poolRouter?.stop();
    await Promise.all([present?.stop(), past?.stop(), future?.stop()]);
    if (db) {
      await db.query('DELETE FROM tournament_placement WHERE tournament_id = ANY($1::text[])', [created]);
      await db.query('DELETE FROM tournament_load_profile WHERE tournament_id = ANY($1::text[])', [created]);
      await db.query('DELETE FROM tournaments WHERE tournament_id = ANY($1::text[])', [created]);
      await db.end();
    }
  }, 60_000);

  it('(a) an archive-dated tournament reaches past, and stays there once it has recent activity (dates outrank activity)', async () => {
    const { tournamentId } = await saveTournament('archive', { startDate: day(-30), endDate: day(-25) });
    const live = await saveTournament('live', { startDate: day(-1), endDate: day(1) });

    const activeTournaments = async () =>
      ((await fetch(`${routerUrl}${HEALTH_PATH}`).then((r) => r.json())) as any).placement.activeTournaments as number;
    const activeBefore = await activeTournaments();

    // No override, no activity: the dates decide.
    expect((await poolRouter.routeOf(tournamentId)).pool).toBe('past');
    const first = await delta(async () => {
      const res = await post('/factory', datesMutation(tournamentId, day(-31), day(-25)), [tournamentId]);
      expect(res.body.success).toBe(true);
    });
    expect(first).toEqual({ [past.href]: 1 });

    // That mutation is recorded by the load profile; once the router has read it, the dates still decide: a tournament
    // corrected after it ended is served from past.
    for (let i = 0; i < 50 && (await activeTournaments()) <= activeBefore; i++) {
      await sleep(100);
      await poolRouter.refresh();
    }
    expect(await activeTournaments()).toBeGreaterThan(activeBefore);
    expect(await poolRouter.routeOf(tournamentId)).toMatchObject({ pool: 'past', rule: 'date' });
    const second = await delta(async () => {
      const res = await post('/factory', datesMutation(tournamentId, day(-32), day(-25)), [tournamentId]);
      expect(res.body.success).toBe(true);
    });
    expect(second).toEqual({ [past.href]: 1 });

    expect(await poolRouter.routeOf(live.tournamentId)).toMatchObject({ pool: 'present', rule: 'date' });
    const health = (await fetch(`${routerUrl}${HEALTH_PATH}`).then((r) => r.json())) as any;
    expect(health).toMatchObject({ mode: 'pools', pools: { present: { live: [present.href] } } });
    expect(health.routed.byPool.past).toBeGreaterThanOrEqual(1);
  });

  it('(f) the claim records the owning process, which its probe names and the router reads with the activity', async () => {
    const live = await saveTournament('owned', { startDate: day(-1), endDate: day(1) });
    const res = await post('/factory', datesMutation(live.tournamentId, day(-2), day(1)), [live.tournamentId]);
    expect(res.body.success).toBe(true);

    const probed = await probeUpstream(new URL(present.href));
    expect(probed.alive).toBe(true);
    expect(probed.processId).toMatch(/^[0-9a-f-]{36}$/);
    // Each CFS process has its own id.
    expect((await probeUpstream(new URL(past.href))).processId).not.toBe(probed.processId);

    const source = postgresPlacementSource(db);
    let activity = await source.readActivity(48);
    for (let i = 0; i < 50 && !activity.get(live.tournamentId); i++) {
      await sleep(100);
      activity = await source.readActivity(48);
    }
    expect(activity.get(live.tournamentId)?.ownerProcess).toBe(GRANTS ? probed.processId : undefined);

    // The router reads the same row and knows the owner from its probe: the tournament is kept where it was claimed.
    await poolRouter.refresh();
    const { decisions } = (await health()).placement;
    if (GRANTS) expect(decisions.kept).toBeGreaterThanOrEqual(1);
    expect((await poolRouter.routeOf(live.tournamentId)).process.href).toBe(present.href);
  });

  it('(b) an override moves a tournament to another pool, and after the invalidation its next mutation lands there', async () => {
    const { tournamentId } = await saveTournament('moved', { startDate: day(-1), endDate: day(1) });
    const before = await delta(async () => {
      expect((await post('/factory', datesMutation(tournamentId, day(-2), day(1)), [tournamentId])).body.success).toBe(
        true,
      );
    });
    expect(before).toEqual({ [present.href]: 1 });
    const claimedByPresent = await ownerEpoch(tournamentId);

    await pin(tournamentId, 'past');
    expect(await poolRouter.routeOf(tournamentId)).toMatchObject({ pool: 'past', rule: 'override' });
    const after = await delta(async () => {
      expect((await post('/factory', datesMutation(tournamentId, day(-3), day(1)), [tournamentId])).body.success).toBe(
        true,
      );
    });
    expect(after).toEqual({ [past.href]: 1 });
    // The past process claimed the tournament on its first write: the present process is fenced from now on.
    if (GRANTS) expect(await ownerEpoch(tournamentId)).toBe(claimedByPresent + 1);
    const { rows } = await db.query('SELECT start_date::text AS start FROM tournaments WHERE tournament_id = $1', [
      tournamentId,
    ]);
    expect(rows[0].start).toBe(day(-3));
  });

  it('(c) a hand-off under a stream of score mutations: every acknowledged mutation is in the final record', async () => {
    const { tournamentId, matchUps } = await saveTournament(
      'handoff',
      { startDate: day(-1), endDate: day(1) },
      { drawProfiles: [{ drawSize: 32 }, { drawSize: 32 }] },
    );
    expect(matchUps).toHaveLength(32);
    const { outcome } = mocksEngine.generateOutcomeFromScoreString({ scoreString: '6-1 6-2', winningSide: 1 });

    const acknowledged = new Set<string>();
    const answers = {
      fenced: 0,
      retried: 0,
      reasons: {} as Record<string, number>,
      byProcess: {} as Record<string, number>,
    };
    async function score(matchUp: any) {
      const commandId = `handoff-${randomUUID()}`;
      const body = {
        tournamentId,
        commandId,
        commandUser: TEST_EMAIL,
        methods: [
          {
            method: 'setMatchUpStatus',
            params: { tournamentId, drawId: matchUp.drawId, matchUpId: matchUp.matchUpId, outcome },
          },
        ],
      };
      // A client resends a refused command under the same id; its durable receipt makes the resend exactly-once.
      for (let attempt = 0; attempt < 20; attempt++) {
        const res = await post('/factory', body, [tournamentId]);
        if (res.body?.success) return void acknowledged.add(matchUp.matchUpId);
        // CFS answers a fenced command 400 with the fence's message (FENCED_BY_NEWER_OWNER).
        if (res.body?.fenced || /Fenced/.test(JSON.stringify(res.body))) answers.fenced += 1;
        answers.retried += 1;
        const reason = `${res.status} ${JSON.stringify(res.body?.error ?? res.body).slice(0, 80)}`;
        answers.reasons[reason] = (answers.reasons[reason] ?? 0) + 1;
        await sleep(25);
      }
      throw new Error(`matchUp ${matchUp.matchUpId} never acknowledged`);
    }

    const counts = (await health()).routed.byProcess;
    // A first wave queues on the present process (its tournament lock serialises them)...
    const firstWave = matchUps.slice(0, 16).map(score);
    await sleep(50);
    // ...and while it drains, the tournament is handed to past, and a second wave goes there.
    await pin(tournamentId, 'past');
    const secondWave = matchUps.slice(16).map(score);
    await Promise.all([...firstWave, ...secondWave]);
    const after = (await health()).routed.byProcess;
    for (const href of [present.href, past.href]) answers.byProcess[href] = after[href] - (counts[href] ?? 0);

    // Read back from Postgres, through no cache.
    const fetched = await post('/factory/fetch', { tournamentId }, [tournamentId], past.href.replace(/\/$/, ''));
    const record = fetched.body.tournamentRecords?.[tournamentId];
    tournamentEngine.setState(record);
    const stored = new Map(
      (tournamentEngine.allTournamentMatchUps().matchUps as any[]).map((m) => [m.matchUpId, m] as const),
    );
    const lost = [...acknowledged].filter((id) => {
      const m = stored.get(id);
      return m?.winningSide !== 1 || m?.score?.scoreStringSide1 !== '6-1 6-2';
    });
    console.log(
      `hand-off (grants ${GRANTS ? 'on' : 'off'}): acknowledged ${acknowledged.size}, lost ${lost.length}, ` +
        `fenced answers ${answers.fenced}, resends ${answers.retried} ${JSON.stringify(answers.reasons)}, ` +
        `routed ${JSON.stringify(answers.byProcess)}`,
    );

    expect(acknowledged.size).toBe(32);
    expect(lost).toEqual([]);
    // Both processes served the tournament: the hand-off happened mid-stream.
    expect(answers.byProcess[present.href]).toBeGreaterThan(0);
    expect(answers.byProcess[past.href]).toBeGreaterThan(0);
  }, 120_000);

  it('(d) linked tournaments land together, and a request across pools is refused', async () => {
    const a = `${testTournamentId(__filename)}-linked-a`;
    const b = `${testTournamentId(__filename)}-linked-b`;
    const linked = { linkedTournamentIds: [a, b].sort() };
    // One archive-dated, one upcoming: alone they would be past and future; linked, the more live one decides.
    await saveTournament('linked-a', { startDate: day(-30), endDate: day(-25) }, { extra: linked, id: a });
    await saveTournament('linked-b', { startDate: day(20), endDate: day(22) }, { extra: linked, id: b });

    const [routeA, routeB] = [await poolRouter.routeOf(a), await poolRouter.routeOf(b)];
    expect(routeA).toMatchObject({ pool: 'future', groupKey: [a, b].sort()[0] });
    expect(routeB.process.href).toBe(routeA.process.href);

    const together = await delta(async () => {
      const res = await post('/factory/fetch', { tournamentId: a }, [b, a]);
      expect(res.status).toBe(200);
      expect(res.body.tournamentRecords?.[a]?.linkedTournamentIds).toEqual([a, b].sort());
    });
    expect(together).toEqual({ [future.href]: 1 });

    // A pin on either member moves the group: the row is written under the group key.
    await pin(b, 'past');
    expect((await poolRouter.routeOf(a)).pool).toBe('past');
    expect((await poolRouter.routeOf(b)).pool).toBe('past');
    const { rows } = await db.query('SELECT tournament_id FROM tournament_placement WHERE tournament_id = ANY($1)', [
      [a, b],
    ]);
    expect(rows.map((r) => r.tournament_id)).toEqual([[a, b].sort()[0]]);

    // Not linked, and in different pools: refused, retryable, and nothing reaches a CFS process.
    const elsewhere = await saveTournament('elsewhere', { startDate: day(-1), endDate: day(1) });
    const refused = await delta(async () => {
      const res = await post('/factory/fetch', { tournamentId: a }, [a, elsewhere.tournamentId]);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'TOURNAMENTS_SPLIT_ACROSS_POOLS', retryable: true });
    });
    expect(refused).toEqual({});
  });

  it('(e) Redis down: cached routes keep serving; a placement change waits for Redis, then arrives', async () => {
    const relay = await redisRelay(new URL(REDIS_URL));
    const edge = await startRouter(relay.url());
    extraRouters.push(edge);
    for (let i = 0; i < 50 && edge.poolRouter.snapshot().placement.redis !== 'ready'; i++) await sleep(20);
    expect(edge.poolRouter.snapshot().placement.redis).toBe('ready');

    const { tournamentId } = await saveTournament('redis', { startDate: day(-1), endDate: day(1) });
    const mutate = (startDate: string) =>
      post('/factory', datesMutation(tournamentId, startDate, day(1)), [tournamentId], edge.url);
    expect((await mutate(day(-2))).body.success).toBe(true);

    await relay.cut();
    for (let i = 0; i < 100 && edge.poolRouter.snapshot().placement.redis !== 'down'; i++) await sleep(20);
    expect(edge.poolRouter.snapshot().placement.redis).toBe('down');

    // Redis is down for this router: its cached route still serves.
    const served = await delta(async () => expect((await mutate(day(-3))).body.success).toBe(true), edge.url);
    expect(served).toEqual({ [present.href]: 1 });

    // A pin made meanwhile is announced on the real Redis; the main router hears it, this one cannot, and keeps the
    // route it had (§8: route changes pause while Redis is down).
    const before = edge.poolRouter.snapshot().placement.invalidations;
    await pin(tournamentId, 'past');
    await sleep(200);
    expect(edge.poolRouter.snapshot().placement.invalidations).toBe(before);
    expect((await edge.poolRouter.routeOf(tournamentId)).pool).toBe('present');

    // Redis returns: the router reconnects and reloads, since what was published meanwhile was lost.
    await relay.restore();
    for (let i = 0; i < 300 && (await edge.poolRouter.routeOf(tournamentId)).pool !== 'past'; i++) await sleep(20);
    expect((await edge.poolRouter.routeOf(tournamentId)).pool).toBe('past');
    expect(edge.poolRouter.snapshot().placement.redis).toBe('ready');
    const moved = await delta(async () => expect((await mutate(day(-4))).body.success).toBe(true), edge.url);
    expect(moved).toEqual({ [past.href]: 1 });
    await relay.cut();
  }, 60_000);
});
