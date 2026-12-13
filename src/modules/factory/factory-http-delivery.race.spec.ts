import { createCache } from 'cache-manager';
import { FactoryHttpDelivery } from './factory-http-delivery.service';

it.each(['gti|tid|msps', 'ged|tid|event|s'])(
  'keeps an overlapping fill out of the next revision of %s',
  async (key) => {
    const cache = createCache();
    const reader = new FactoryHttpDelivery({} as any, {} as any, cache as any);
    const writer = new FactoryHttpDelivery(
      {
        executionQueue: async () => ({
          success: true,
          evictedEventKeys: ['ged|tid|event|s'],
        }),
      } as any,
      { broadcastMutation() {}, broadcastPublicNotices() {} } as any,
      cache as any,
    );
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const completed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = reader.cacheFx(
      key,
      async () => {
        start();
        await completed;
        return { revision: 1 };
      },
      {},
    );
    await started;
    await writer.commit({ tournamentIds: ['tid'] });
    const latest = vi.fn(async () => ({ revision: 2 }));
    expect(await reader.cacheFx(key, latest, {})).toEqual({ revision: 2 });
    finish();
    expect(await first).toEqual({ revision: 1 });
    expect(await reader.cacheFx(key, latest, {})).toMatchObject({ revision: 2, _cached: true });
    expect(latest).toHaveBeenCalledTimes(1);
  },
);

it('keeps unaffected events cached across instances and expires them on a whole-tournament sweep', async () => {
  const cache = createCache();
  const reader = new FactoryHttpDelivery({} as any, {} as any, cache as any);
  const writer = new FactoryHttpDelivery({} as any, {} as any, cache as any);
  const load = vi.fn(async () => ({ value: true }));
  await reader.cacheFx('ged|tid|other', load, {});
  await writer.invalidateTournamentCache(['tid'], ['ged|tid|changed']);
  await reader.cacheFx('ged|tid|other', load, {});
  expect(load).toHaveBeenCalledTimes(1);
  await writer.invalidateTournamentCache(['tid']);
  await reader.cacheFx('ged|tid|other', load, {});
  expect(load).toHaveBeenCalledTimes(2);
});
