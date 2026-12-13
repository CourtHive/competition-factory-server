import { passThroughUpstream } from './upstream';
import { RouterStats } from './routerStats';

import type { IncomingMessage } from 'node:http';

const request = {} as IncomingMessage;

describe('passThroughUpstream', () => {
  it('returns the single configured upstream, with or without a tournament', () => {
    const only = new URL('http://127.0.0.1:8383');
    const choose = passThroughUpstream([only]);
    expect(choose({ tournamentId: 'T-1', request })).toBe(only);
    expect(choose({ request })).toBe(only);
  });

  it('returns the first of several, whatever the tournament', () => {
    const [first, second] = [new URL('http://10.0.0.1:8383'), new URL('http://10.0.0.2:8383')];
    const choose = passThroughUpstream([first, second]);
    for (const tournamentId of ['a', 'b', 'c', undefined]) expect(choose({ tournamentId, request })).toBe(first);
  });

  it('refuses to be built with no upstream', () => {
    expect(() => passThroughUpstream([])).toThrow(/no upstream/);
  });
});

describe('RouterStats', () => {
  it('counts by resolution kind and summarises timings', () => {
    const stats = new RouterStats();
    stats.countRequest('header');
    stats.countRequest('header');
    stats.countRequest('none');
    stats.countUpgrade('none');
    for (let ms = 1; ms <= 100; ms += 1) stats.recordUpstreamHeaders(ms);

    const snapshot = stats.snapshot();
    expect(snapshot.requests).toEqual({ total: 3, byResolution: { header: 2, route: 0, query: 0, none: 1 } });
    expect(snapshot.upgrades.total).toBe(1);
    expect(snapshot.latencyMs.upstreamHeaders).toEqual({ samples: 100, p50: 50, p99: 99 });
    expect(snapshot.latencyMs.routing).toEqual({ samples: 0, p50: null, p99: null });
  });
});
