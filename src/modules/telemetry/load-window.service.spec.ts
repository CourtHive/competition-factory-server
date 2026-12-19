import { readPhysicalFootprint } from '../../storage/postgres/physicalFootprintReader';
import { ShardBodyCache } from '../../storage/postgres/shardBodyCache';
import { registerShardBodyCache, shardCacheReadObserver } from '../../storage/postgres/shardCacheObservation';
import { LoadWindowService } from './load-window.service';
import { withTournamentLock } from '../../services/tournamentMutex';
import { setTimeout as pause } from 'node:timers/promises';
import type { Pool } from 'pg';

it('measures callback and promise checkouts and contended acquisitions only inside the selected window', async () => {
  const connect = vi.fn((cb?) => (cb ? setTimeout(() => cb(null, {}, () => {}), 15) : pause(15, {})));
  const pool = { connect } as unknown as Pool;
  const service = new LoadWindowService(pool);
  const { windowId } = service.start();
  try {
    expect(() => service.start()).toThrow();
    expect(() => service.read('stale', true)).toThrow();
    await Promise.all([
      pool.connect(),
      new Promise<void>((done) => pool.connect(() => done())),
      withTournamentLock(['test'], () => pause(35)),
      withTournamentLock(['test'], () => pause(1)),
    ]);
    const result = service.read(windowId, false);
    expect(result.postgresPool.count).toBe(2);
    expect(result.postgresPool.p50).toBeGreaterThan(5);
    expect(result.tournamentLock.count).toBe(2);
    expect(result.tournamentLock.max).toBeGreaterThan(15);
    expect(result.eventLoop.count).toBeGreaterThan(0);
    const reset = service.reset(windowId);
    expect(service.read(reset.windowId, true).postgresPool).toEqual({ count: 0, p50: null, p99: null, max: null });
    expect(pool.connect).toBe(connect);
  } finally {
    service.onModuleDestroy();
  }
});

it('reports validated part reuse and transfers for the selected pool and window', () => {
  const pool = { connect: vi.fn() } as unknown as Pool;
  const other = { connect: vi.fn() } as unknown as Pool;
  const service = new LoadWindowService(pool);
  const reused = { shell: 1, draw: 2, roster: 3 };
  const transferred = { shell: 0, draw: 1, roster: 4 };
  const empty = { shell: 0, draw: 0, roster: 0 };
  shardCacheReadObserver(pool)?.(reused, transferred);
  const first = service.start();
  try {
    shardCacheReadObserver(other)?.(reused, transferred);
    shardCacheReadObserver(pool)?.(reused, transferred);
    const snapshot = service.read(first.windowId, false).shardCache;
    expect(snapshot).toEqual({ reads: 1, reused, transferred });
    shardCacheReadObserver(pool)?.(transferred, reused);
    expect(snapshot).toEqual({ reads: 1, reused, transferred });
    const second = service.reset(first.windowId);
    expect(service.read(second.windowId, true).shardCache).toEqual({ reads: 0, reused: empty, transferred: empty });
    shardCacheReadObserver(pool)?.(reused, transferred);
  } finally {
    service.onModuleDestroy();
  }
});

it.each(['reset', 'open'] as const)(
  'excludes an in-flight SELECT crossing window %s, then counts a same-window read',
  async (boundary) => {
    const row = () => ({
      shell_token: null,
      shell_body: JSON.stringify({ tournamentId: 't', events: [{ eventId: 'e', drawDefinitions: [] }] }),
      draws: [{ event_ord: 0, event_id: 'e', ord: 0, draw_id: 'd', token: null }],
      draw_bodies: JSON.stringify({ drawId: 'd' }),
      roster_token: null,
      roster_body: null,
      has_roster: false,
      parent_revision: 'revision',
      updated_at: '2026-11-23',
    });
    let finish!: () => void;
    const query = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ rows: [row()] });
          }),
      )
      .mockImplementationOnce(async () => ({ rows: [row()] }));
    const pool = { query, connect: vi.fn() } as unknown as Pool;
    const service = new LoadWindowService(pool);
    const cache = new ShardBodyCache(5000);
    const read = () =>
      readPhysicalFootprint(
        pool,
        {
          tournamentId: 't',
          footprint: {
            tournament: false,
            drawIds: ['d'],
            eventIds: [],
            shards: ['shell', 'draw'],
            wholeRecordMethods: [],
          },
        },
        cache,
      );
    try {
      const first = boundary === 'reset' ? service.start() : undefined;
      const pending = read();
      expect(query).toHaveBeenCalledTimes(1);
      const { windowId } = first ? service.reset(first.windowId) : service.start();
      finish();
      expect((await pending).kind).toBe('partial');
      const zero = { shell: 0, draw: 0, roster: 0 };
      expect(service.read(windowId, false).shardCache).toEqual({ reads: 0, reused: zero, transferred: zero });
      expect((await read()).kind).toBe('partial');
      expect(service.read(windowId, true).shardCache).toEqual({
        reads: 1,
        reused: zero,
        transferred: { shell: 1, draw: 1, roster: 0 },
      });
    } finally {
      service.onModuleDestroy();
    }
  },
);

it('reports hit ratio, bytes, cold penalty, evictions and holdings by lifecycle class for the window', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const shellBody = JSON.stringify({
    tournamentId: 't',
    startDate: today,
    endDate: today,
    events: [{ eventId: 'e', drawDefinitions: [] }],
  });
  const drawBody = JSON.stringify({ drawId: 'd' });
  const draws = (body: string | null) => [{ event_ord: 0, event_id: 'e', ord: 0, draw_id: 'd', token: 'd1', body }];
  const common = { roster_token: null, roster_body: null, has_roster: false, parent_revision: 'r', updated_at: 'u' };
  const cold = { ...common, shell_token: 's1', shell_body: shellBody, draws: draws(null), draw_bodies: drawBody };
  const warm = { ...common, shell_token: 's1', shell_body: null, draws: draws(null) };
  const query = vi
    .fn()
    .mockImplementationOnce(async () => ({ rows: [structuredClone(cold)] }))
    .mockImplementationOnce(async () => ({ rows: [structuredClone(warm)] }));
  const pool = { query, connect: vi.fn() } as unknown as Pool;
  const cache = new ShardBodyCache(100_000);
  registerShardBodyCache(pool, cache);
  // Before the window: one archive fill and its explicit eviction, which the window must not report.
  cache.put('old', { kind: 'shell' }, 'x', '{}', 'archive');
  cache.evictTournament('old');
  const service = new LoadWindowService(pool);
  const request = {
    tournamentId: 't',
    footprint: { tournament: false, drawIds: ['d'], eventIds: [], shards: ['shell', 'draw'], wholeRecordMethods: [] },
  } as never;
  const { windowId } = service.start();
  try {
    expect((await readPhysicalFootprint(pool, request, cache)).kind).toBe('partial');
    expect((await readPhysicalFootprint(pool, request, cache)).kind).toBe('partial');
    const { shardCache, shardCacheStats: stats } = service.read(windowId, true);
    expect(shardCache).toEqual({
      reads: 2,
      reused: { shell: 1, draw: 1, roster: 0 },
      transferred: { shell: 1, draw: 1, roster: 0 },
    });
    const bodyBytes = Buffer.byteLength(shellBody) + Buffer.byteLength(drawBody);
    const live = {
      reads: 2,
      warmReads: 1,
      coldReads: 1,
      hits: 2,
      misses: 2,
      hitRatio: 0.5,
      reusedBytes: bodyBytes,
      transferredBytes: bodyBytes,
      byteHitRatio: 0.5,
      coldBytesPerRead: bodyBytes,
      fills: 2,
      rejected: 0,
      evictions: { budget: 0, revision: 0, explicit: 0 },
      heldEntries: 2,
    };
    expect(stats).toMatchObject({
      caches: 1,
      budgetBytes: 100_000,
      entries: 2,
      tournaments: 1,
      pinnedBytes: 0,
      ...live,
    });
    expect(stats.retainedBytes).toBe(cache.retainedBytes);
    expect(stats.byClass.live).toMatchObject({ ...live, heldBytes: stats.retainedBytes });
    expect(stats.byClass.live.warmReadMs.count).toBe(1);
    expect(stats.byClass.live.coldReadMs.count).toBe(1);
    expect(stats.byClass.live.coldPenaltyMs).toBeTypeOf('number');
    // The archive fill and eviction happened before the window opened.
    expect(stats.byClass.archive).toMatchObject({ reads: 0, fills: 0, evictions: { explicit: 0 }, heldEntries: 0 });
    expect(Object.keys(stats.byClass)).toEqual(['archive', 'live']);
  } finally {
    service.onModuleDestroy();
  }
});

it('reports the write path apart: locked mutation fetches move writePath, never the read figures', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const shellBody = JSON.stringify({
    tournamentId: 't',
    startDate: today,
    endDate: today,
    events: [{ eventId: 'e', drawDefinitions: [] }],
  });
  const drawBody = JSON.stringify({ drawId: 'd' });
  const draws = [{ event_ord: 0, event_id: 'e', ord: 0, draw_id: 'd', token: 'd1', body: null }];
  const common = { roster_token: null, roster_body: null, has_roster: false, parent_revision: 'r', updated_at: 'u' };
  const cold = { ...common, shell_token: 's1', shell_body: shellBody, draws, draw_bodies: drawBody };
  const hinted = {
    ...common,
    shell_token: 's1',
    shell_body: null,
    draws: [{ ...draws[0], token: 'd2', body: drawBody }],
  };
  const query = vi
    .fn()
    .mockImplementationOnce(async () => ({ rows: [structuredClone(cold)] }))
    .mockImplementationOnce(async () => ({ rows: [structuredClone(hinted)] }));
  const pool = { query, connect: vi.fn() } as unknown as Pool;
  const cache = new ShardBodyCache(100_000);
  registerShardBodyCache(pool, cache);
  const service = new LoadWindowService(pool);
  const request = {
    tournamentId: 't',
    authoritative: true,
    footprint: { tournament: false, drawIds: ['d'], eventIds: [], shards: ['shell', 'draw'], wholeRecordMethods: [] },
  } as never;
  const { windowId } = service.start();
  try {
    // an ordinary read fills the cache; the locked read reuses the shell and is sent the changed draw
    expect((await readPhysicalFootprint(pool, { ...(request as any), authoritative: false }, cache)).kind).toBe(
      'partial',
    );
    const locked: any = await readPhysicalFootprint(pool, request, cache, { writePath: true });
    expect(locked.kind).toBe('partial');
    expect(query.mock.calls[1][0]).toContain('t.data IS NULL');
    const { shardCache, shardCacheStats: stats } = service.read(windowId, false);
    expect(shardCache.reads).toBe(1);
    expect(stats).toMatchObject({ reads: 1, hits: 0, misses: 2, fills: 2 });
    expect(stats.writePath).toEqual({
      reads: 1,
      hits: 1,
      misses: 1,
      reusedBytes: Buffer.byteLength(shellBody),
      transferredBytes: Buffer.byteLength(drawBody),
      retained: 0,
      skippedChanged: 0,
      hitRatio: 0.5,
    });
    // kept only when its save hands over what it changed
    locked.retainAfterSave.retain({ shell: false, drawIds: ['d'], participants: false });
    expect(service.read(windowId, true).shardCacheStats.writePath).toMatchObject({ retained: 0, skippedChanged: 1 });
  } finally {
    service.onModuleDestroy();
  }
});

it('reports an empty, cache-less pool with null ratios rather than zeros', () => {
  const pool = { connect: vi.fn() } as unknown as Pool;
  const service = new LoadWindowService(pool);
  const { windowId } = service.start();
  try {
    expect(service.read(windowId, true).shardCacheStats).toMatchObject({
      caches: 0,
      budgetBytes: 0,
      reads: 0,
      hitRatio: null,
      byteHitRatio: null,
      coldPenaltyMs: null,
      coldBytesPerRead: null,
      byClass: {},
    });
  } finally {
    service.onModuleDestroy();
  }
});
