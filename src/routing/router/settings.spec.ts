import { DEFAULT_ROUTER_HOST, DEFAULT_ROUTER_PORT, parseRouterSettings, RouterSettingsError } from './settings';

import type { RouterEnv } from './settings';

function problemsOf(env: RouterEnv): string[] {
  try {
    parseRouterSettings(env);
  } catch (err) {
    if (err instanceof RouterSettingsError) return err.problems;
    throw err;
  }
  throw new Error('expected parseRouterSettings to refuse');
}

describe('parseRouterSettings', () => {
  it('reads one upstream and defaults the host and port', () => {
    const settings = parseRouterSettings({ CFS_ROUTER_UPSTREAMS: 'http://127.0.0.1:8383' });
    expect(settings.host).toBe(DEFAULT_ROUTER_HOST);
    expect(settings.port).toBe(DEFAULT_ROUTER_PORT);
    expect(settings.upstreams.map((u) => u.href)).toEqual(['http://127.0.0.1:8383/']);
  });

  it('reads several upstreams in order, ignoring blanks and spaces', () => {
    const settings = parseRouterSettings({
      CFS_ROUTER_UPSTREAMS: ' http://10.0.0.1:8383 ,, https://cfs.example.test/base ',
      CFS_ROUTER_PORT: '9000',
      CFS_ROUTER_HOST: '0.0.0.0',
    });
    expect(settings).toMatchObject({ host: '0.0.0.0', port: 9000 });
    expect(settings.upstreams.map((u) => u.href)).toEqual(['http://10.0.0.1:8383/', 'https://cfs.example.test/base']);
  });

  it('refuses to start without an upstream', () => {
    expect(problemsOf({})).toEqual([expect.stringContaining('CFS_ROUTER_UPSTREAMS is required')]);
    expect(problemsOf({ CFS_ROUTER_UPSTREAMS: ' , ' })).toEqual([
      expect.stringContaining('CFS_ROUTER_UPSTREAMS is required'),
    ]);
  });

  it.each([
    ['not a url', 'is not a URL'],
    ['ftp://127.0.0.1:8383', 'must be http: or https:'],
    ['http://127.0.0.1:8383/?x=1', 'must not carry a query'],
    ['http://user:pw@127.0.0.1:8383', 'must not carry credentials'],
  ])('refuses the upstream %s', (upstream, message) => {
    expect(problemsOf({ CFS_ROUTER_UPSTREAMS: upstream })).toEqual([expect.stringContaining(message)]);
  });

  it.each(['0', '65536', '80.5', 'abc', '-1'])('refuses the port %s', (port) => {
    expect(problemsOf({ CFS_ROUTER_UPSTREAMS: 'http://127.0.0.1:8383', CFS_ROUTER_PORT: port })).toEqual([
      expect.stringContaining('CFS_ROUTER_PORT'),
    ]);
  });

  it('refuses an upstream that is the router itself', () => {
    expect(problemsOf({ CFS_ROUTER_UPSTREAMS: 'http://localhost:8386', CFS_ROUTER_PORT: '8386' })).toEqual([
      expect.stringContaining("the router's own address"),
    ]);
  });

  it('reports every problem at once', () => {
    const problems = problemsOf({ CFS_ROUTER_UPSTREAMS: 'nope,ftp://x', CFS_ROUTER_PORT: 'abc' });
    expect(problems).toHaveLength(3);
    expect(() => parseRouterSettings({})).toThrow(/invalid router settings/);
  });
});

describe('parseRouterSettings: pools', () => {
  const POOLS =
    'present=http://10.0.0.1:8383, http://10.0.0.2:8383 ; past=http://10.0.0.3:8383;future=http://10.0.0.4:8383';

  it('reads each pool and its processes, with the defaults', () => {
    const settings = parseRouterSettings({ CFS_ROUTER_POOLS: POOLS });
    const pools = settings.pools!;
    expect([...pools.pools].map(([name, urls]) => [name, urls.map((u) => u.host)])).toEqual([
      ['present', ['10.0.0.1:8383', '10.0.0.2:8383']],
      ['past', ['10.0.0.3:8383']],
      ['future', ['10.0.0.4:8383']],
    ]);
    // Every process behind the router, for the health endpoint and the self-address check.
    expect(settings.upstreams.map((u) => u.host)).toEqual([
      '10.0.0.1:8383',
      '10.0.0.2:8383',
      '10.0.0.3:8383',
      '10.0.0.4:8383',
    ]);
    expect(pools).toMatchObject({
      activeHours: 48,
      refreshMs: 30_000,
      routeTtlMs: 60_000,
      healthMs: 5_000,
      epsilon: 0.25,
      keepEpsilon: 0.5,
      redisUrl: undefined,
    });
  });

  it('reads the latch, the timers, epsilon and Redis', () => {
    const pools = parseRouterSettings({
      CFS_ROUTER_POOLS: 'present=http://10.0.0.1:8383',
      ROUTE_ACTIVE_HOURS: '24',
      CFS_ROUTER_REFRESH_SECONDS: '0.5',
      CFS_ROUTER_ROUTE_TTL_SECONDS: '2',
      CFS_ROUTER_HEALTH_SECONDS: '1',
      CFS_ROUTER_EPSILON: '0',
      CFS_ROUTER_KEEP_EPSILON: '0.3',
      REDIS_URL: 'redis://127.0.0.1:6379/3',
    }).pools;
    expect(pools).toMatchObject({
      activeHours: 24,
      refreshMs: 500,
      routeTtlMs: 2_000,
      healthMs: 1_000,
      epsilon: 0,
      keepEpsilon: 0.3,
      redisUrl: 'redis://127.0.0.1:6379/3',
    });
  });

  it('the keep slack defaults to twice the slack, and may not be below it', () => {
    const pools = (extra: Record<string, string>) =>
      parseRouterSettings({ CFS_ROUTER_POOLS: 'present=http://10.0.0.1:8383', ...extra }).pools;
    expect(pools({ CFS_ROUTER_EPSILON: '0.1' })).toMatchObject({ epsilon: 0.1, keepEpsilon: 0.2 });
    expect(
      problemsOf({
        CFS_ROUTER_POOLS: 'present=http://10.0.0.1:8383',
        CFS_ROUTER_EPSILON: '0.5',
        CFS_ROUTER_KEEP_EPSILON: '0.2',
      }),
    ).toEqual([expect.stringContaining('CFS_ROUTER_KEEP_EPSILON=0.2 is below CFS_ROUTER_EPSILON=0.5')]);
  });

  it('without pools, pass-through settings carry no pools', () => {
    expect(parseRouterSettings({ CFS_ROUTER_UPSTREAMS: 'http://127.0.0.1:8383' }).pools).toBeUndefined();
  });

  it('refuses pools without present, a process in two pools, a pool named twice or empty, and a bad name', () => {
    expect(problemsOf({ CFS_ROUTER_POOLS: 'past=http://10.0.0.3:8383' })).toEqual([
      expect.stringContaining("configure the 'present' pool"),
    ]);
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=http://a:1;past=http://a:1' })).toEqual([
      expect.stringContaining("is in pool 'present' and 'past'"),
    ]);
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=http://a:1;present=http://b:1' })).toEqual([
      expect.stringContaining('named twice'),
    ]);
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=http://a:1;past=' })).toEqual([
      expect.stringContaining("'past' names no process"),
    ]);
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=http://a:1;Past=http://b:1' })).toEqual([
      expect.stringContaining('lower-case pool name'),
    ]);
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=ftp://a:1' })).toEqual([
      expect.stringContaining('CFS_ROUTER_POOLS'),
    ]);
  });

  it('refuses both modes at once, and bad numbers', () => {
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=http://a:1', CFS_ROUTER_UPSTREAMS: 'http://a:1' })).toEqual([
      expect.stringContaining('not both'),
    ]);
    const problems = problemsOf({
      CFS_ROUTER_POOLS: 'present=http://a:1',
      ROUTE_ACTIVE_HOURS: '0',
      CFS_ROUTER_REFRESH_SECONDS: 'soon',
      CFS_ROUTER_EPSILON: '-1',
    });
    expect(problems).toEqual([
      expect.stringContaining('ROUTE_ACTIVE_HOURS'),
      expect.stringContaining('CFS_ROUTER_REFRESH_SECONDS'),
      expect.stringContaining('CFS_ROUTER_EPSILON'),
    ]);
  });

  it("refuses a pool process that is the router's own address", () => {
    expect(problemsOf({ CFS_ROUTER_POOLS: 'present=http://localhost:8386' })).toEqual([
      expect.stringContaining("the router's own address"),
    ]);
  });
});
