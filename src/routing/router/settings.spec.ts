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
