import { OPERATOR_ACCESS_CHANNEL, PROJECTION_APPLIED_CHANNEL } from 'src/storage/postgres/projectionSignals';
import { joinOperatorRoom, notifyAllOperators } from '../messaging/realtime/operatorChanges';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperatorWakeRelay } from './operatorWake';

// constants and types
import type { Pool } from 'pg';

// How a notification is turned into wake-ups. The connection itself is covered against a real Postgres in
// operatorWake.e2e.spec.ts.
describe('operator wake-ups heard through Postgres', () => {
  const leaving: Array<() => void> = [];
  const desk = (tournamentId: string) => {
    const wake = vi.fn();
    leaving.push(joinOperatorRoom(tournamentId, wake));
    return wake;
  };
  const relay = () => new OperatorWakeRelay({ options: {} } as unknown as Pool);

  afterEach(() => {
    leaving.splice(0).forEach((leave) => leave());
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('wakes the tournaments the read model has applied, each once, and no other', () => {
    const a = desk('a'),
      b = desk('b'),
      c = desk('c');
    const wakes = relay();
    wakes.receive(PROJECTION_APPLIED_CHANNEL, JSON.stringify(['a', 'b']));
    expect([a, b, c].map((wake) => wake.mock.calls.length)).toEqual([1, 1, 0]);
    expect(wakes.status()).toEqual({ listening: false, applied: 1, access: 0 });
  });

  it('ignores an applied payload it cannot read', () => {
    const a = desk('a');
    const wakes = relay();
    for (const payload of [undefined, '', 'a', '{"a":1}', '"a"', '[1, null, {"a": 1}]'])
      wakes.receive(PROJECTION_APPLIED_CHANNEL, payload);
    expect(a).not.toHaveBeenCalled();
  });

  it('wakes one tournament when its access changed, and every tournament for a membership change', () => {
    const a = desk('a'),
      second = desk('a'),
      b = desk('b');
    const wakes = relay();
    wakes.receive(OPERATOR_ACCESS_CHANNEL, 'a');
    expect([a, second, b].map((wake) => wake.mock.calls.length)).toEqual([1, 1, 0]);
    wakes.receive(OPERATOR_ACCESS_CHANNEL, '*');
    expect([a, second, b].map((wake) => wake.mock.calls.length)).toEqual([2, 2, 1]);
    wakes.receive(OPERATOR_ACCESS_CHANNEL, '');
    wakes.receive('some_other_channel', 'a');
    expect([a, second, b].map((wake) => wake.mock.calls.length)).toEqual([2, 2, 1]);
    expect(wakes.status()).toEqual({ listening: false, applied: 0, access: 3 });
  });

  it('wakes every desk of the process, and none that has left', () => {
    const a = desk('a'),
      b = desk('b');
    const gone = vi.fn();
    joinOperatorRoom('a', gone)();
    notifyAllOperators();
    expect([a, b, gone].map((wake) => wake.mock.calls.length)).toEqual([1, 1, 0]);
  });

  it('listens only where the operator routes are served', () => {
    const wakes = relay();
    const start = vi.spyOn(wakes, 'start').mockImplementation(() => undefined);
    for (const value of ['', 'false', 'TRUE', '1']) {
      vi.stubEnv('OPERATOR_MATCH_ENABLED', value);
      wakes.onApplicationBootstrap();
    }
    expect(start).not.toHaveBeenCalled();
    vi.stubEnv('OPERATOR_MATCH_ENABLED', 'true');
    wakes.onApplicationBootstrap();
    expect(start).toHaveBeenCalledTimes(1);
  });
});
