import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { readPhysicalFootprint } from './physicalFootprintReader';
import { ShardBodyCache } from './shardBodyCache';
import { tools } from 'competition-factory';
import { Logger } from '@nestjs/common';

vi.mock('./physicalFootprintReader', () => ({
  readPhysicalFootprint: vi.fn(async () => ({ kind: 'fallback', reason: 'unsupported-footprint' })),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('binds one positive cache to every authorized reader on an adapter and isolates distinct adapters', async () => {
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', ' a,b ');
  vi.stubEnv('CFS_SHARD_CACHE_BYTES', '4096');
  const pool = {} as never;
  const request = {
    footprint: tools.getMutationFootprint({ methods: [{ method: 'setMatchUpFormat', params: { drawId: 'd' } }] }),
  };
  const make = () => new PostgresTournamentStorage(pool);
  const storage = make();
  expect(storage.readerForTournament('outside')).toBeUndefined();
  await storage.readerForTournament('a')!(request);
  await storage.readerForTournament('b')!(request);
  await make().readerForTournament('a')!(request);
  const calls: readonly (readonly unknown[])[] = vi.mocked(readPhysicalFootprint).mock.calls;
  expect(calls[0]).toEqual([pool, { ...request, tournamentId: 'a' }, expect.any(ShardBodyCache)]);
  expect(calls[1]).toEqual([pool, { ...request, tournamentId: 'b' }, calls[0][2]]);
  expect(calls[1][2]).toBe(calls[0][2]);
  expect(calls[2][2]).toBeInstanceOf(ShardBodyCache);
  expect(calls[2][2]).not.toBe(calls[0][2]);
  vi.stubEnv('CFS_SHARD_CACHE_BYTES', '0');
  await make().readerForTournament('a')!(request);
  expect(calls[3]).toEqual([pool, { ...request, tournamentId: 'a' }]);
  vi.stubEnv('CFS_SHARD_CACHE_BYTES', '4096');
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'false');
  expect(make().readerForTournament('a')).toBeUndefined();
});

it('drops a deleted tournament from its adapter cache as an explicit eviction', async () => {
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', 'a');
  vi.stubEnv('CFS_SHARD_CACHE_BYTES', '100000');
  const query = vi.fn(async () => ({ rowCount: 1, rows: [] }));
  const storage = new PostgresTournamentStorage({ query } as never);
  await storage.readerForTournament('a')!({ footprint: {} } as never);
  const cache = vi.mocked(readPhysicalFootprint).mock.calls[0][2] as ShardBodyCache;
  cache.put('a', { kind: 'shell' }, '1', '{}', 'live');
  cache.put('b', { kind: 'shell' }, '1', '{}', 'live');
  await storage.removeTournamentRecords({ tournamentId: 'a' });
  expect(query).toHaveBeenCalledTimes(1);
  expect(cache.gauges()).toMatchObject({ entries: 1, tournaments: 1 });
  expect(cache.counters().get('live')?.evictions).toEqual({ budget: 0, revision: 0, explicit: 1 });
});

describe('`*` in the tournament list', () => {
  const REFUSED = 'CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=* is refused in production: name the tournaments';
  const adapter = (ids: string, env: Record<string, string>) => {
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', ids);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    return { storage: new PostgresTournamentStorage({} as never), error, log };
  };

  it('gives every tournament a reader outside a production build, and says nothing', async () => {
    const { storage, error, log } = adapter('*', { NODE_ENV: 'test', APP_MODE: 'production' });
    const request = { footprint: {} } as never;
    await storage.readerForTournament('anything')!(request);
    expect(vi.mocked(readPhysicalFootprint).mock.calls[0][1]).toEqual({ footprint: {}, tournamentId: 'anything' });
    expect(storage.readerForTournament('')).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('gives every tournament a reader in a production build on a development host, and says so once', async () => {
    const { storage, error, log } = adapter('*', { NODE_ENV: 'production', APP_MODE: 'development' });
    await storage.readerForTournament('anything')!({ footprint: {} } as never);
    await storage.readerForTournament('another')!({ footprint: {} } as never);
    const bound = vi.mocked(readPhysicalFootprint).mock.calls.map(([, request]) => request.tournamentId);
    expect(bound).toEqual(['anything', 'another']);
    expect(error).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('every tournament is read partly');
  });

  it.each(['production', '', 'Development'])(
    'refuses it in a production build where APP_MODE is %j: only the ids named get a reader',
    (mode) => {
      const { storage, error, log } = adapter('named,*', { NODE_ENV: 'production', APP_MODE: mode });
      expect(storage.readerForTournament('anything')).toBeUndefined();
      expect(storage.readerForTournament('named')).toEqual(expect.any(Function));
      expect(error).toHaveBeenCalledExactlyOnceWith(REFUSED);
      expect(log).not.toHaveBeenCalled();
    },
  );
});
