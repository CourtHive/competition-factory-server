import { SocketIoRealtimeAdapter } from './socket-io-realtime.adapter';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { joinOperatorRoom } from './operatorChanges';
import { EventEmitter } from 'node:events';

describe('operator change delivery between workers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('sends only the tournament id, receives once and never echoes a remote change', () => {
    vi.stubEnv('SOCKET_IO_REDIS_ADAPTER', 'true');
    const outbound = vi.fn();
    const server = Object.assign(new EventEmitter(), { serverSideEmit: outbound });
    const transport = new SocketIoRealtimeAdapter();
    const wake = vi.fn();
    const leave = joinOperatorRoom('here', wake);
    try {
      transport.bind('tmx', server as never);
      transport.bind('tmx', server as never);
      transport.wakeOperatorPeers('here');
      expect(outbound.mock.calls).toEqual([['operator:tournament-changed', 'here']]);
      expect(wake).not.toHaveBeenCalled();
      server.emit('operator:tournament-changed', 'elsewhere');
      server.emit('operator:tournament-changed', 'here');
      expect(wake.mock.calls).toEqual([[]]);
      expect(outbound).toHaveBeenCalledTimes(1);
    } finally {
      leave();
    }
  });
  it('never tries a server broadcast with the default transport', () => {
    vi.stubEnv('SOCKET_IO_REDIS_ADAPTER', 'false');
    const outbound = vi.fn();
    const transport = new SocketIoRealtimeAdapter();
    transport.bind('tmx', { serverSideEmit: outbound } as never);
    transport.wakeOperatorPeers('here');
    expect(outbound).not.toHaveBeenCalled();
  });
});
