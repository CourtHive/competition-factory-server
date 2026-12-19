import { Logger } from '@nestjs/common';
import {
  shardCacheWritePathEnabled,
  configuredShardBodyCache,
  DEFAULT_SHARD_CACHE_BYTES,
  drawBodyKey,
  ShardBodyCache,
  type ShardBodyLocation,
} from './shardBodyCache';

const shell = { kind: 'shell' } as const;
const roster: ShardBodyLocation = { kind: 'roster' };
const draw = (eventOrd: number, ord: number, eventId = 'event', drawId = 'draw'): ShardBodyLocation => ({
  kind: 'draw',
  eventOrd,
  ord,
  eventId,
  drawId,
});
const fresh = (cache: ShardBodyCache, id = 't') => cache.snapshot(id, ['draw'], undefined, true);
const doc = '{"value":{"names":["日本","é","😀"]}}';
type Document = { value: { names: string[] } };

function weight(id: string, where: ShardBodyLocation, text = doc) {
  const cache = new ShardBodyCache(1_000_000);
  cache.put(id, where, '1', text);
  return cache.retainedBytes;
}
function version(cache: ShardBodyCache, id: string) {
  const snapshot = fresh(cache, id);
  try {
    return snapshot.shell?.token;
  } finally {
    snapshot.release();
  }
}

it('defaults on at the default budget, turns off at zero and refuses anything but a byte count', () => {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  try {
    for (const unset of [undefined, '', '  ']) {
      vi.stubEnv('CFS_SHARD_CACHE_BYTES', unset);
      const cache = configuredShardBodyCache();
      expect(cache).toBeInstanceOf(ShardBodyCache);
      expect(cache?.gauges().budgetBytes).toBe(DEFAULT_SHARD_CACHE_BYTES);
    }
    expect(DEFAULT_SHARD_CACHE_BYTES).toBe(64 * 1024 * 1024);
    for (const off of ['0', ' 0 ', '000']) expect(configuredShardBodyCache(off)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    for (const text of ['-1', '1.5', 'NaN', 'Infinity', '9007199254740992', 'one', '64MiB']) {
      expect(configuredShardBodyCache(text)).toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(7);
    vi.stubEnv('CFS_SHARD_CACHE_BYTES', ' 1024 ');
    expect(configuredShardBodyCache()?.gauges().budgetBytes).toBe(1024);
    expect(new ShardBodyCache(0).enabled).toBe(false);
    expect(new ShardBodyCache(512).enabled).toBe(true);
    expect(() => new ShardBodyCache(-1)).toThrow(RangeError);
  } finally {
    vi.unstubAllEnvs();
    warn.mockRestore();
  }
});

it('selects by stored draw labels and event siblings but keys every body by its physical row within a tournament', () => {
  const cache = new ShardBodyCache(100_000);
  cache.put('t', shell, 'shell', doc);
  cache.put('t', draw(0, 0), 'first', doc);
  cache.put('t', draw(0, 1, 'event', 'other'), 'sibling', doc);
  cache.put('t', draw(1, 0, 'otherEvent', 'draw'), 'duplicate logical id', doc);
  cache.put('t', draw(1, 1, 'otherEvent', 'other'), 'unselected', doc);
  cache.put('t', roster, 'old roster', doc);
  cache.put('t', roster, 'roster', doc);
  cache.put('other', draw(0, 0), 'other-tournament', doc);
  const scoped = cache.snapshot('t', ['draw'], 'event', true);
  expect(scoped.shell?.token).toBe('shell');
  expect([...scoped.draws].map(([key, h]) => [key, h.token])).toEqual([
    [drawBodyKey(0, 0), 'first'],
    [drawBodyKey(0, 1), 'sibling'],
    [drawBodyKey(1, 0), 'duplicate logical id'],
  ]);
  expect(scoped.roster?.token).toBe('roster');
  scoped.release();
  const narrow = cache.snapshot('t', ['other'], undefined, false);
  expect([...narrow.draws.keys()]).toEqual(['0/1', '1/1']);
  expect(narrow.roster).toBeUndefined();
  narrow.release();
  const foreign = fresh(cache, 'other');
  expect(foreign.draws.get('0/0')?.token).toBe('other-tournament');
  foreign.release();
});

it('parses privately for each use and isolates the stored locator from caller mutation', () => {
  const cache = new ShardBodyCache(100_000);
  const at = { kind: 'draw' as const, eventId: 'event', eventOrd: 0, ord: 0, drawId: 'draw' };
  cache.put('t', at, '1', doc);
  at.drawId = 'wrong';
  for (const where of [shell, roster]) cache.put('t', where, '1', doc);
  const a = fresh(cache);
  const b = fresh(cache);
  for (const get of [(x: typeof a) => x.shell!, (x: typeof a) => x.draws.get('0/0')!, (x: typeof a) => x.roster!]) {
    const changed = get(a).parse<Document>();
    changed.value.names.splice(0);
    expect(get(a).parse<Document>()).toEqual(JSON.parse(doc));
    expect(get(b).parse<Document>()).toEqual(JSON.parse(doc));
  }
  a.release();
  b.release();
});

it('uses one byte LRU across all parts and tournaments; only consumed hits promote', () => {
  const weights = [weight('a', shell), weight('b', draw(0, 0)), weight('c', roster)];
  const budget = weights.reduce((sum, n) => sum + n, 0);
  const cache = new ShardBodyCache(budget);
  cache.put('a', shell, '1', doc);
  cache.put('b', draw(0, 0), '1', doc);
  cache.put('c', roster, '1', doc);
  expect(cache.retainedBytes).toBe(budget);
  const touch = fresh(cache, 'a');
  touch.shell!.parse();
  touch.release();
  fresh(cache, 'b').release(); // an unused hint cannot turn b into the MRU
  cache.put('d', shell, '1', doc);
  expect(cache.retainedBytes).toBeLessThanOrEqual(budget);
  expect(cache.tournamentCount).toBe(3);
  const b = fresh(cache, 'b');
  expect(b.draws.size).toBe(0);
  b.release();
  expect(version(cache, 'a')).toBe('1');
  expect(version(cache, 'd')).toBe('1');
  const c = fresh(cache, 'c');
  expect(c.roster?.token).toBe('1');
  c.release();
});

it('charges exact UTF-8 body bytes and retained key/token material before admission', () => {
  const small = '"aa"';
  const unicode = '"😀"'; // same JS string length, two more bytes on the wire
  const bytes = weight('t', shell, small);
  expect(weight('t', shell, unicode)).toBe(bytes + 2);
  expect(weight('tt', shell, small)).toBeGreaterThan(bytes);
  const exact = new ShardBodyCache(bytes);
  exact.put('t', shell, '1', small);
  exact.put('u', shell, '1', unicode);
  exact.put('u', shell, '2'.repeat(3_000), small);
  exact.put('x'.repeat(3_000), draw(10, 3), '1', small);
  expect(exact.retainedBytes).toBe(bytes);
  expect(exact.tournamentCount).toBe(1);
  expect(version(exact, 't')).toBe('1');
  expect(version(exact, 'u')).toBeUndefined();
  exact.put('t', shell, '2', unicode);
  expect(exact.retainedBytes).toBe(0);
  expect(exact.tournamentCount).toBe(0);
});

it('pins the exact validated body across a SELECT even while its live slot moves twice', async () => {
  const cache = new ShardBodyCache(15_000);
  cache.put('t', shell, '1', doc);
  const snap = fresh(cache);
  const handle = snap.shell!;
  let resume!: () => void;
  const select = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const waiting = (async () => {
    const offered = handle.token;
    await select;
    expect(offered).toBe('1');
    return handle.parse<Document>();
  })();
  cache.put('t', shell, '2', '{"generation":2}');
  const second = fresh(cache);
  cache.put('t', shell, '3', '{"generation":3}');
  expect(second.shell!.parse()).toEqual({ generation: 2 });
  expect(version(cache, 't')).toBe('3');
  resume();
  expect(await waiting).toEqual(JSON.parse(doc));
  snap.release();
  second.release();
  snap.release();
  expect(() => handle.parse()).toThrow('released');
  expect(cache.retainedBytes).toBe(weight('t', shell, '{"generation":3}'));
});

it('counts outstanding leases under pressure and retires a pinned evicted version until its last reader releases', () => {
  const base = weight('t', shell);
  const cache = new ShardBodyCache(base + 500);
  cache.put('t', shell, '1', doc);
  const pinned = fresh(cache);
  const overlap = fresh(cache);
  expect(overlap.shell?.token).toBe('1');
  const peak = cache.retainedBytes;
  expect(peak).toBeGreaterThan(base);
  const excess = fresh(cache);
  expect(excess.shell).toBeUndefined();
  excess.release();
  cache.put('t', shell, '2', doc);
  expect(cache.tournamentCount).toBe(0);
  expect(cache.retainedBytes).toBe(peak);
  cache.put('u', shell, '1', doc);
  expect(cache.retainedBytes).toBe(peak);
  expect(overlap.shell!.parse()).toEqual(JSON.parse(doc));
  pinned.release();
  expect(cache.retainedBytes).toBe(base);
  overlap.release();
  expect(cache.retainedBytes).toBe(0);
  cache.put('u', shell, '1', doc);
  expect(version(cache, 'u')).toBe('1');
});

it('does not retroactively supply hints to concurrent misses or retain duplicate fills of the same version', async () => {
  const cache = new ShardBodyCache(weight('t', shell));
  const fills = Array.from({ length: 40 }, async () => {
    const miss = fresh(cache);
    await Promise.resolve();
    expect(miss.shell).toBeUndefined();
    cache.put('t', shell, '1', doc);
    miss.release();
  });
  await Promise.all(fills);
  expect(cache.retainedBytes).toBe(weight('t', shell));
  for (let i = 0; i < 30; i++) {
    const id = String.fromCharCode(65 + i);
    cache.put(id, shell, '1', doc);
    expect(cache.tournamentCount).toBe(1);
    expect(cache.retainedBytes).toBe(weight('t', shell));
  }
});

describe('counters and gauges', () => {
  const counted = (cache: ShardBodyCache, lifecycle: string) => cache.counters().get(lifecycle as never);

  it('evicts under budget pressure least-recently-used first and counts it against the evicted class', () => {
    const one = weight('a', shell);
    const cache = new ShardBodyCache(2 * one);
    cache.put('a', shell, '1', doc, 'archive');
    cache.put('b', shell, '1', doc, 'live');
    expect(cache.gauges()).toMatchObject({ entries: 2, tournaments: 2, retainedBytes: 2 * one, pinnedBytes: 0 });
    cache.put('c', shell, '1', doc, 'live');
    expect(version(cache, 'a')).toBeUndefined();
    expect(version(cache, 'b')).toBe('1');
    expect(counted(cache, 'archive')).toMatchObject({
      fills: 1,
      fillBytes: one,
      evictions: { budget: 1, revision: 0, explicit: 0 },
      evictedBytes: { budget: one, revision: 0, explicit: 0 },
    });
    expect(counted(cache, 'live')).toMatchObject({ fills: 2, fillBytes: 2 * one, evictions: { budget: 0 } });
    expect(cache.gauges()).toEqual({
      budgetBytes: 2 * one,
      retainedBytes: 2 * one,
      pinnedBytes: 0,
      entries: 2,
      tournaments: 2,
      byClass: { live: { entries: 2, bytes: 2 * one } },
    });
  });

  it('counts a newer revision of the same row as a revision eviction and an identical fill as nothing', () => {
    const cache = new ShardBodyCache(100_000);
    cache.put('t', draw(0, 0), '1', doc, 'live');
    const bytes = cache.retainedBytes;
    cache.put('t', draw(0, 0), '1', doc, 'live');
    expect(counted(cache, 'live')).toMatchObject({ fills: 1, evictions: { revision: 0 } });
    cache.put('t', draw(0, 0), '2', doc, 'live');
    expect(counted(cache, 'live')).toMatchObject({
      fills: 2,
      evictions: { budget: 0, revision: 1, explicit: 0 },
      evictedBytes: { revision: bytes },
    });
    expect(cache.gauges().entries).toBe(1);
  });

  it('drops a deleted tournament explicitly, keeping a pinned body for its reader until release', () => {
    const cache = new ShardBodyCache(100_000);
    for (const where of [shell, draw(0, 0), roster]) cache.put('t', where, '1', doc, 'construction');
    cache.put('other', shell, '1', doc, 'live');
    const held = fresh(cache, 't');
    cache.evictTournament('t');
    cache.evictTournament('absent');
    expect(counted(cache, 'construction')?.evictions).toEqual({ budget: 0, revision: 0, explicit: 3 });
    expect(cache.gauges()).toMatchObject({ entries: 1, tournaments: 1, byClass: { live: { entries: 1 } } });
    expect(held.shell?.parse<Document>()).toEqual(JSON.parse(doc));
    expect(cache.gauges().pinnedBytes).toBeGreaterThan(0);
    held.release();
    expect(cache.gauges().pinnedBytes).toBe(0);
    expect(cache.retainedBytes).toBe(weight('other', shell));
  });

  it('counts refused fills, defaults the class to unknown and reports each hit body size on its handle', () => {
    const cache = new ShardBodyCache(1200);
    cache.put('t', shell, '1', 'x'.repeat(2000), 'live');
    expect(counted(cache, 'live')).toMatchObject({ fills: 0, rejected: 1 });
    cache.put('t', shell, '1', doc);
    expect(counted(cache, 'unknown')).toMatchObject({ fills: 1 });
    const snapshot = fresh(cache);
    expect(snapshot.shell?.bytes).toBe(Buffer.byteLength(doc, 'utf8'));
    snapshot.release();
    expect(cache.counters().get('live')).not.toBe(cache.counters().get('live'));
  });
});

describe('CFS_SHARD_CACHE_WRITE_PATH', () => {
  it('is on only for exactly `true`; unset or blank is off, and anything else warns and is off', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(shardCacheWritePathEnabled('true')).toBe(true);
    expect(shardCacheWritePathEnabled(' true ')).toBe(true);
    for (const off of [undefined, '', '  ']) expect(shardCacheWritePathEnabled(off)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    for (const refused of ['TRUE', '1', 'yes', 'on']) expect(shardCacheWritePathEnabled(refused)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('starts every write-path counter at zero and hands out copies', () => {
    const cache = new ShardBodyCache(1024);
    const counters = cache.writePathCounters();
    expect(counters).toEqual({
      reads: 0,
      hits: 0,
      misses: 0,
      reusedBytes: 0,
      transferredBytes: 0,
      retained: 0,
      skippedChanged: 0,
    });
    counters.hits = 5;
    expect(cache.writePathCounters().hits).toBe(0);
  });
});
