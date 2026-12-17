import type { PlacementOverrides, TournamentActivity, TournamentFacts } from '../pools/resolvePool';
import { PoolRouter, TOURNAMENTS_SPLIT_ACROSS_POOLS, FAILED_FACTS_RETRY_MS } from './poolRouter';
import { placeBoundedLoad, rendezvousProcess } from '../placement';
import type { PlacementSource } from '../pools/placementSource';
import { emptyOverrides } from '../pools/resolvePool';
import type { RouterLogger } from './proxyServer';
import type { UpstreamChoice } from './upstream';
import type { IncomingMessage } from 'node:http';
import type { PoolSettings } from './settings';
import { describe, expect, it } from 'vitest';

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 13, 12);
const day = (offset: number) => new Date(NOW + offset * 24 * HOUR).toISOString().slice(0, 10);
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const request = (address = '192.0.2.1') => ({ headers: {}, socket: { remoteAddress: address } }) as IncomingMessage;

const PRESENT = ['http://present-0:8383/', 'http://present-1:8383/', 'http://present-2:8383/'];
const PAST = ['http://past-0:8383/'];
const FUTURE = ['http://future-0:8383/'];

/** A placement source over in-memory tables, counting every read; `down` makes every read fail. */
class FakeSource implements PlacementSource {
  facts = new Map<string, TournamentFacts>();
  activity = new Map<string, TournamentActivity>();
  overrides: PlacementOverrides = emptyOverrides();
  down = false;
  reads = { facts: 0, factIds: [] as string[], overrides: 0, activity: 0 };

  add(facts: TournamentFacts) {
    this.facts.set(facts.tournamentId, facts);
    return facts.tournamentId;
  }
  async readOverrides() {
    this.reads.overrides += 1;
    if (this.down) throw new Error('ECONNREFUSED');
    return { tournaments: new Map(this.overrides.tournaments), providers: new Map(this.overrides.providers) };
  }
  async readActivity() {
    this.reads.activity += 1;
    if (this.down) throw new Error('ECONNREFUSED');
    return new Map(this.activity);
  }
  async readFacts(ids: readonly string[]) {
    this.reads.facts += 1;
    this.reads.factIds.push(...ids);
    if (this.down) throw new Error('ECONNREFUSED');
    return new Map(ids.filter((id) => this.facts.has(id)).map((id) => [id, this.facts.get(id)!]));
  }
  pin(tournamentId: string, pool: string, setAt = 1) {
    this.overrides.tournaments.set(tournamentId, { pool, setAt, setBy: 'test' });
  }
}

function setup({
  pools = { present: PRESENT, past: PAST, future: FUTURE } as Record<string, string[]>,
  routeTtlMs = 60_000,
  alive = (href: string) => !!href,
  processIdOf = (href: string): string | undefined => `pid:${href}`,
  logger = silent as RouterLogger,
} = {}) {
  const source = new FakeSource();
  const clock = { now: NOW };
  const settings: PoolSettings = {
    pools: new Map(Object.entries(pools).map(([name, urls]) => [name, urls.map((u) => new URL(u))])),
    activeHours: 48,
    refreshMs: 30_000,
    routeTtlMs,
    healthMs: 5_000,
    epsilon: 0.25,
    keepEpsilon: 0.5,
  };
  const router = new PoolRouter({
    settings,
    source,
    probe: async (url) => ({ alive: alive(url.href), processId: processIdOf(url.href) }),
    logger,
    now: () => clock.now,
  });
  return { router, source, clock };
}

const hrefOf = (choice: UpstreamChoice) => (choice instanceof URL ? choice.href : choice);
async function route(router: PoolRouter, ...tournamentIds: string[]) {
  return hrefOf(await router.choose({ tournamentId: tournamentIds[0], tournamentIds, request: request() }));
}
const poolOf = (href: unknown) => (typeof href === 'string' ? href.replace(/^http:\/\/([a-z]+)-\d.*$/, '$1') : href);

const live = (id: string): TournamentFacts => ({ tournamentId: id, startDate: day(-1), endDate: day(1) });
const archived = (id: string): TournamentFacts => ({ tournamentId: id, startDate: day(-30), endDate: day(-25) });
const upcoming = (id: string): TournamentFacts => ({ tournamentId: id, startDate: day(30), endDate: day(32) });

describe('PoolRouter: which pool', () => {
  it('routes by the date class, then activity for an undated tournament, and by the override rows', async () => {
    const { router, source } = setup();
    source.add(live('L'));
    source.add(archived('A'));
    source.add(upcoming('F'));
    source.add(archived('ACTIVE'));
    source.add(upcoming('BUILDING'));
    source.add({ tournamentId: 'UNDATED' });
    source.add(archived('PINNED'));
    source.activity.set('ACTIVE', { lastMutationAt: NOW - HOUR });
    source.activity.set('BUILDING', { lastMutationAt: NOW - HOUR });
    source.activity.set('UNDATED', { lastMutationAt: NOW - HOUR });
    source.pin('PINNED', 'future');
    await router.start();
    await router.stop();

    expect(poolOf(await route(router, 'L'))).toBe('present');
    expect(poolOf(await route(router, 'A'))).toBe('past');
    expect(poolOf(await route(router, 'F'))).toBe('future');
    // Dates outrank activity: a completed tournament being corrected stays in past, one being built in future.
    expect(poolOf(await route(router, 'ACTIVE'))).toBe('past');
    expect(poolOf(await route(router, 'BUILDING'))).toBe('future');
    expect(poolOf(await route(router, 'UNDATED'))).toBe('present');
    expect(poolOf(await route(router, 'PINNED'))).toBe('future');
    // A tournament with no row at all: unknown dates, present (fail toward live).
    expect(poolOf(await route(router, 'NOWHERE'))).toBe('present');
    expect(router.snapshot().routed.byRule).toMatchObject({ date: 6, activity: 1, override: 1 });
  });

  it('a pool that is not configured, or has no live process, falls back to present', async () => {
    const { router, source } = setup({ alive: (href) => !href.includes('past') });
    source.add(archived('A'));
    source.add(archived('P'));
    source.pin('P', 'premium');
    await router.start();
    await router.stop();
    expect(poolOf(await route(router, 'P'))).toBe('present');
    expect(poolOf(await route(router, 'A'))).toBe('present');
    expect(router.snapshot().routed.fallbacksToPresent).toBe(2);
    expect((await router.routeOf('A')).resolvedPool).toBe('past');
  });

  it('a request with no tournament goes to present, the same process for the same client', async () => {
    const { router } = setup();
    await router.start();
    await router.stop();
    const first = hrefOf(router.choose({ request: request('198.51.100.7') }) as UpstreamChoice);
    expect(poolOf(first)).toBe('present');
    for (let i = 0; i < 5; i++) expect(hrefOf(router.choose({ request: request('198.51.100.7') }) as any)).toBe(first);
    const clients = new Set(
      Array.from({ length: 40 }, (_, i) => hrefOf(router.choose({ request: request(`198.51.100.${i}`) }) as any)),
    );
    expect(clients.size).toBeGreaterThan(1);
  });
});

describe('PoolRouter: linked tournaments', () => {
  it('land together: one pool and one process, and a request naming both is served', async () => {
    const { router, source } = setup();
    source.add({ ...archived('B'), linkedTournamentIds: ['A', 'B'] });
    source.add({ ...upcoming('A'), linkedTournamentIds: ['A', 'B'] });
    await router.start();
    await router.stop();
    const [a, b] = [await route(router, 'A'), await route(router, 'B')];
    expect(a).toBe(b);
    // The most live member decides: one is upcoming, so the group is future.
    expect(poolOf(a)).toBe('future');
    expect(await route(router, 'B', 'A')).toBe(a);
    expect((await router.routeOf('B')).groupKey).toBe('A');
  });

  it('an override on any member moves the whole group', async () => {
    const { router, source } = setup();
    source.add({ ...live('B'), linkedTournamentIds: ['A', 'B'] });
    source.add({ ...live('A'), linkedTournamentIds: ['A', 'B'] });
    source.pin('B', 'past');
    await router.start();
    await router.stop();
    expect(poolOf(await route(router, 'A'))).toBe('past');
    expect(poolOf(await route(router, 'B'))).toBe('past');
  });

  it('within present, the members of a group share a process across many groups', async () => {
    const { router, source } = setup();
    for (let i = 0; i < 30; i++) {
      const group = [`g${i}-a`, `g${i}-b`, `g${i}-c`];
      for (const id of group) source.add({ ...live(id), linkedTournamentIds: group });
      source.activity.set(`g${i}-b`, { lastMutationAt: NOW - HOUR, recordBytes: (i % 5) * 1024 * 1024 });
    }
    await router.start();
    await router.stop();
    const used = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const hrefs = new Set([
        await route(router, `g${i}-a`),
        await route(router, `g${i}-b`),
        await route(router, `g${i}-c`),
      ]);
      expect(hrefs.size).toBe(1);
      used.add([...hrefs][0] as string);
    }
    expect(used.size).toBe(3);
  });

  it(`refuses a request whose tournaments are in different pools with ${TOURNAMENTS_SPLIT_ACROSS_POOLS}`, async () => {
    const { router, source } = setup();
    source.add(live('L'));
    source.add(archived('A'));
    await router.start();
    await router.stop();
    expect(await route(router, 'L', 'A')).toEqual({
      status: 409,
      error: TOURNAMENTS_SPLIT_ACROSS_POOLS,
      retryable: true,
      message: expect.stringContaining('present, past'),
    });
    expect(router.snapshot().refused).toEqual({ [TOURNAMENTS_SPLIT_ACROSS_POOLS]: 1 });
  });
});

describe('PoolRouter: the route cache', () => {
  it('reads a tournament once, then answers synchronously, never reading per request', async () => {
    const { router, source } = setup();
    source.add(live('L'));
    await router.start();
    await router.stop();
    const before = source.reads.facts;
    const first = router.choose({ tournamentId: 'L', request: request() });
    expect(first).toBeInstanceOf(Promise);
    await first;
    expect(source.reads.facts).toBe(before + 1);
    for (let i = 0; i < 100; i++) expect(router.choose({ tournamentId: 'L', request: request() })).toBeInstanceOf(URL);
    expect(source.reads.facts).toBe(before + 1);
    expect(source.reads.overrides).toBe(1);
  });

  it('concurrent first requests for one tournament share one read', async () => {
    const { router, source } = setup();
    source.add(live('L'));
    await router.start();
    await router.stop();
    const before = source.reads.facts;
    await Promise.all(Array.from({ length: 10 }, () => route(router, 'L')));
    expect(source.reads.facts).toBe(before + 1);
  });

  it('serves an expired entry while it is read again, then serves the new answer', async () => {
    const { router, source, clock } = setup({ routeTtlMs: 1_000 });
    source.add(live('T'));
    await router.start();
    await router.stop();
    expect(poolOf(await route(router, 'T'))).toBe('present');
    source.add(archived('T'));
    clock.now += 2_000;
    const stale = router.choose({ tournamentId: 'T', request: request() });
    expect(poolOf(hrefOf(stale as UpstreamChoice))).toBe('present');
    await new Promise((resolve) => setImmediate(resolve));
    expect(poolOf(await route(router, 'T'))).toBe('past');
  });

  it('a tournament not stored yet (a request that creates it) is read again soon, not after the whole TTL', async () => {
    const { router, source, clock } = setup();
    await router.start();
    await router.stop();
    expect(poolOf(await route(router, 'NEW'))).toBe('present');
    source.add(archived('NEW'));
    clock.now += FAILED_FACTS_RETRY_MS + 1;
    await route(router, 'NEW'); // served from the cache, and starts the re-read
    await new Promise((resolve) => setImmediate(resolve));
    expect(poolOf(await route(router, 'NEW'))).toBe('past');
  });

  it('an invalidation reloads the override rows at once and moves the tournament', async () => {
    const { router, source } = setup();
    source.add(live('T'));
    await router.start();
    await router.stop();
    expect(poolOf(await route(router, 'T'))).toBe('present');
    source.pin('T', 'past');
    // Without the invalidation, the cached route stands until the next refresh.
    expect(poolOf(await route(router, 'T'))).toBe('present');
    await router.invalidate({ tournamentIds: ['T'] });
    expect(poolOf(await route(router, 'T'))).toBe('past');
    expect(router.snapshot().placement.invalidations).toBe(1);
    source.overrides.tournaments.delete('T');
    await router.invalidate(undefined);
    expect(poolOf(await route(router, 'T'))).toBe('present');
  });

  it('Postgres down: cached routes keep serving, a new tournament goes to present and is read again later', async () => {
    const { router, source, clock } = setup();
    source.add(archived('A'));
    source.add(archived('NEW'));
    source.pin('PINNED', 'future');
    source.add(archived('PINNED'));
    await router.start();
    await router.stop();
    expect(poolOf(await route(router, 'A'))).toBe('past');

    source.down = true;
    clock.now += 120_000; // A's facts are past their TTL: re-read, which fails
    await router.refresh();
    expect(poolOf(await route(router, 'A'))).toBe('past');
    // Never seen: its dates are unknown, so present; the cached override rows still apply.
    expect(poolOf(await route(router, 'NEW'))).toBe('present');
    expect(poolOf(await route(router, 'PINNED'))).toBe('future');
    expect(router.snapshot().placement.factsFailures).toBeGreaterThan(0);

    source.down = false;
    clock.now += FAILED_FACTS_RETRY_MS + 1;
    await route(router, 'NEW'); // starts the re-read
    await new Promise((resolve) => setImmediate(resolve));
    expect(poolOf(await route(router, 'NEW'))).toBe('past');
  });

  it('bounded load spreads the active tournaments of a pool over its processes', async () => {
    const { router, source } = setup();
    for (let i = 0; i < 60; i++) {
      source.add(live(`t${i}`));
      source.activity.set(`t${i}`, { lastMutationAt: NOW - HOUR, recordBytes: (1 + (i % 3)) * 1024 * 1024 });
    }
    await router.start();
    await router.stop();
    const loads = new Map<string, number>();
    for (let i = 0; i < 60; i++) {
      const href = (await route(router, `t${i}`)) as string;
      loads.set(href, (loads.get(href) ?? 0) + 1 + (i % 3));
    }
    const total = [...loads.values()].reduce((a, b) => a + b, 0);
    expect(loads.size).toBe(3);
    for (const load of loads.values()) expect(load).toBeLessThanOrEqual(1.25 * (total / 3) + 3);
    expect(router.snapshot().pools.present.placedGroups).toBe(60);
  });

  it('a process that stops answering leaves its pool, and its tournaments move to the others', async () => {
    let down = '';
    const { router, source } = setup({ alive: (href) => href !== down });
    for (let i = 0; i < 20; i++) source.add(live(`t${i}`));
    await router.start();
    await router.stop();
    const before = new Map<string, string>();
    for (let i = 0; i < 20; i++) before.set(`t${i}`, (await route(router, `t${i}`)) as string);
    down = before.get('t0')!;
    await router.probe();
    for (let i = 0; i < 20; i++) {
      const after = (await route(router, `t${i}`)) as string;
      expect(after).not.toBe(down);
      // Rendezvous: only the tournaments of the lost process move.
      if (before.get(`t${i}`) !== down) expect(after).toBe(before.get(`t${i}`));
    }
    expect(router.snapshot().pools.present.live).toHaveLength(2);
  });

  describe('first route: placed once against the current loads', () => {
    const MIB = 1024 * 1024;
    // Thirty ids, eighteen of which rank PRESENT[0] first: plain rendezvous would put eighteen there.
    const ids = (() => {
      const onFirst: string[] = [];
      const others: string[] = [];
      for (let i = 0; onFirst.length < 18 || others.length < 12; i++) {
        const id = `new-${i}`;
        const list = rendezvousProcess(id, PRESENT) === PRESENT[0] ? onFirst : others;
        if (list.length < (list === onFirst ? 18 : 12)) list.push(id);
      }
      return [...onFirst, ...others].sort();
    })();
    const spread = (hrefs: string[]) => {
      const counts = new Map<string, number>();
      for (const href of hrefs) counts.set(href, (counts.get(href) ?? 0) + 1);
      return counts;
    };

    it('tournaments routed together for the first time spread evenly, where plain rendezvous bunches them', async () => {
      const { router, source } = setup();
      for (const id of ids) source.add(live(id));
      await router.start();
      await router.stop();
      const hrefs: string[] = [];
      for (const id of ids) hrefs.push((await route(router, id)) as string);
      const counts = spread(hrefs);
      expect(counts.size).toBe(3);
      // Each within (1 + epsilon) of its share, counted as it is placed: at most 1.25 x 30 / 3.
      for (const n of counts.values()) expect(n).toBeLessThanOrEqual(12.5);
      // The fixture shows the case: plain rendezvous puts more than that on some process.
      const blind = spread(ids.map((id) => rendezvousProcess(id, PRESENT)));
      expect(Math.max(...blind.values())).toBeGreaterThan(12.5);
      expect(router.snapshot().placement.firstRoutes).toBe(30);
    });

    it('once active and claimed where they were first routed, none is displaced and nothing moves', async () => {
      const { router, source } = setup();
      for (const id of ids) source.add(live(id));
      await router.start();
      await router.stop();
      const first = new Map<string, string>();
      for (const id of ids) first.set(id, (await route(router, id)) as string);

      for (const id of ids)
        source.activity.set(id, { lastMutationAt: NOW, recordBytes: MIB, ownerProcess: `pid:${first.get(id)}` });
      await router.refresh();
      const { decisions, moves } = router.snapshot().placement;
      expect(decisions.kept).toBe(30);
      expect(decisions.displaced).toBe(0);
      expect(Object.values(moves).every((n) => n === 0)).toBe(true);
      for (const id of ids) expect(await route(router, id)).toBe(first.get(id));
      expect(router.snapshot().pools.present.firstRouteGroups).toBe(0);
    });

    it('counts the placed population: a new tournament avoids a process that already holds its share', async () => {
      const { router, source } = setup();
      // One process holds the only active record, a large one (kept there: the first kept on a process stays).
      source.add(live('busy'));
      source.activity.set('busy', {
        lastMutationAt: NOW - 1000,
        recordBytes: 6 * MIB,
        ownerProcess: `pid:${PRESENT[0]}`,
      });
      for (const id of ids) source.add(live(id));
      await router.start();
      await router.stop();
      expect(router.snapshot().placement.decisions.kept).toBe(1);
      const hrefs: string[] = [];
      for (const id of ids.slice(0, 9)) hrefs.push((await route(router, id)) as string);
      // At most 15 MiB over three processes: PRESENT[0], holding 6, never fits another under 1.25 x the average.
      expect(hrefs).not.toContain(PRESENT[0]);
      expect(spread(hrefs).size).toBe(2);
    });

    it('is stable: the same process on every request and across refreshes until it is active', async () => {
      const { router, source } = setup();
      for (const id of ids) source.add(live(id));
      await router.start();
      await router.stop();
      const first = new Map<string, string>();
      for (const id of ids) first.set(id, (await route(router, id)) as string);
      source.add(live('busy'));
      source.activity.set('busy', { lastMutationAt: NOW, recordBytes: 40 * MIB });
      await router.refresh();
      await router.probe();
      for (const id of ids) expect(await route(router, id)).toBe(first.get(id));
      expect(router.snapshot().placement.firstRoutes).toBe(30);
    });
  });

  describe('kept on its owner', () => {
    const MIB = 1024 * 1024;
    // Four 3 MiB records on three processes: one process must hold two (6 MiB), over the cap (1.25 x 4 = 5 MiB).
    const HEAVY = ['H0', 'H1', 'H2', 'H3'];

    /** A small tournament that bounded load alone would place away from its plain rendezvous first choice. */
    function displacedByLoad() {
      const heavy = HEAVY.map((tournamentId) => ({ tournamentId, load: 3 }));
      for (let i = 0; i < 1000; i++) {
        const id = `small-${i}`;
        const first = rendezvousProcess(id, PRESENT);
        const placed = placeBoundedLoad([...heavy, { tournamentId: id, load: 0.05 }], PRESENT).byTournament.get(id);
        if (placed !== first) return { id, first, placed: placed! };
      }
      throw new Error('no small tournament is displaced by load: the fixture no longer shows the case');
    }

    function busyPool(processIdOf?: (href: string) => string | undefined, logger?: RouterLogger) {
      const harness = setup({ ...(processIdOf ? { processIdOf } : {}), ...(logger ? { logger } : {}) });
      for (const id of HEAVY) {
        harness.source.add(live(id));
        harness.source.activity.set(id, { lastMutationAt: NOW - HOUR, recordBytes: 3 * MIB });
      }
      return harness;
    }

    it('a new tournament is placed against the current loads on its first route, and stays there once active', async () => {
      const { id, first, placed } = displacedByLoad();
      const { router, source } = busyPool();
      source.add(live(id));
      await router.start();
      await router.stop();
      // Not active yet: placed by load, off its plain rendezvous first choice, which holds two heavy records.
      expect(await route(router, id)).toBe(placed);
      expect(placed).not.toBe(first);
      expect(router.snapshot().placement.firstRoutes).toBe(1);
      expect(router.snapshot().pools.present.firstRouteGroups).toBe(1);

      // Active, owner not recorded yet: bounded load places it where it already is. No move.
      source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB });
      await router.refresh();
      expect(await route(router, id)).toBe(placed);
      expect(Object.values(router.snapshot().placement.moves).every((n) => n === 0)).toBe(true);
      expect(router.snapshot().pools.present.firstRouteGroups).toBe(0);

      // Active, and its claim recorded the process it is on: kept there.
      source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB, ownerProcess: `pid:${placed}` });
      await router.refresh();
      expect(await route(router, id)).toBe(placed);
      expect(router.snapshot().placement.decisions.kept).toBe(1);
    });

    it('a tournament claimed where it was first routed stays there once active, even off its load placement', async () => {
      const { id, first } = displacedByLoad();
      const { router, source } = busyPool();
      source.add(live(id));
      source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB, ownerProcess: `pid:${first}` });
      await router.start();
      await router.stop();
      expect(await route(router, id)).toBe(first);
    });

    it('a restarted process (a new id) no longer holds its tournaments: they are placed by load', async () => {
      const { id, first, placed } = displacedByLoad();
      const ids = new Map(PRESENT.map((href) => [href, `pid:${href}`]));
      const { router, source } = busyPool((href) => ids.get(href));
      source.add(live(id));
      source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB, ownerProcess: `pid:${first}` });
      await router.start();
      await router.stop();
      expect(await route(router, id)).toBe(first);

      ids.set(first, `pid:${first}:restarted`);
      await router.probe();
      expect(await route(router, id)).toBe(placed);
    });

    it('an owner that sends no id on its probe is not known: its tournaments are placed by load', async () => {
      const { id, placed } = displacedByLoad();
      const { router, source } = busyPool(() => undefined);
      source.add(live(id));
      source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB, ownerProcess: 'pid:unknown' });
      await router.start();
      await router.stop();
      expect(await route(router, id)).toBe(placed);
    });

    describe('placement decisions and moves', () => {
      const logged = () => {
        const lines: string[] = [];
        const logger: RouterLogger = {
          info: (line) => lines.push(line),
          warn: () => undefined,
          error: () => undefined,
        };
        return { lines, logger };
      };
      const placement = (router: PoolRouter) => router.snapshot().placement;

      it('the first refresh moves nothing: before it, the router had routed nothing by activity', async () => {
        const { lines, logger } = logged();
        const { router } = busyPool(undefined, logger);
        await router.start();
        await router.stop();
        expect(placement(router).decisions).toEqual({
          kept: 0,
          displaced: 0,
          ownerNotInPool: 0,
          noOwnerRecorded: 4,
          ownerUnknown: 0,
        });
        expect(placement(router).moves).toEqual({
          displaced: 0,
          ownerNotInPool: 0,
          noOwnerRecorded: 0,
          ownerUnknown: 0,
        });
        expect(placement(router).lastMoveAt).toBeNull();
        expect(lines.filter((line) => line.includes('moved'))).toEqual([]);
      });

      it('a tournament that becomes active with no owner recorded, placed off its route, is a noOwnerRecorded move', async () => {
        const { id, first } = displacedByLoad();
        const { lines, logger } = logged();
        const { router, source } = busyPool(undefined, logger);
        source.add(live(id));
        // Routed before the first refresh, when no load is known: its first route is its rendezvous first choice.
        expect(await route(router, id)).toBe(first);
        await router.start();
        await router.stop();
        expect(await route(router, id)).toBe(first);

        source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB });
        await router.refresh();
        expect(placement(router).moves.noOwnerRecorded).toBe(1);
        expect(placement(router).lastMoveAt).toBe(new Date(NOW).toISOString());
        expect(lines).toContain(
          'placement: present: moved 1 of 5 placed tournament(s) within the pool (noOwnerRecorded 1)',
        );

        // Its claim recorded the process it was on: kept there. Going back to its owner is never counted as a move.
        source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB, ownerProcess: `pid:${first}` });
        await router.refresh();
        expect(await route(router, id)).toBe(first);
        expect(placement(router).decisions.kept).toBe(1);
        expect(placement(router).moves).not.toHaveProperty('kept');
        expect(lines.filter((line) => line.includes('kept'))).toEqual([]);
        // Every move logged is counted under its cause: none was counted for the kept tournament.
        const loggedMoves = lines.reduce((sum, line) => sum + Number(/moved (\d+) of/.exec(line)?.[1] ?? 0), 0);
        const counted = Object.values(placement(router).moves).reduce((sum, n) => sum + n, 0);
        expect(loggedMoves).toBe(counted);
      });

      it('an owner whose id no probe reported is an ownerUnknown move', async () => {
        const { id } = displacedByLoad();
        const { router, source } = busyPool();
        source.add(live(id));
        await router.start();
        await router.stop();
        source.activity.set(id, { lastMutationAt: NOW, recordBytes: 0.05 * MIB, ownerProcess: 'pid:not-probed' });
        await router.refresh();
        expect(placement(router).decisions.ownerUnknown).toBe(1);
        expect(placement(router).moves).toEqual({
          displaced: 0,
          ownerNotInPool: 0,
          noOwnerRecorded: 0,
          ownerUnknown: 1,
        });
      });

      it('owners over the keep cap are displaced, and an owner in another pool is not in the pool', async () => {
        const { router, source } = busyPool();
        // Three 3 MiB records owned by one process: 9 MiB is over the keep cap, 1.5 x (12 / 3) = 6 MiB.
        for (const id of ['H0', 'H1', 'H2'])
          source.activity.set(id, {
            lastMutationAt: NOW - HOUR,
            recordBytes: 3 * MIB,
            ownerProcess: `pid:${PRESENT[0]}`,
          });
        source.activity.set('H3', { lastMutationAt: NOW - HOUR, recordBytes: 3 * MIB, ownerProcess: `pid:${PAST[0]}` });
        await router.start();
        await router.stop();
        expect(placement(router).decisions).toEqual({
          kept: 2,
          displaced: 1,
          ownerNotInPool: 1,
          noOwnerRecorded: 0,
          ownerUnknown: 0,
        });
      });
    });
  });
});
