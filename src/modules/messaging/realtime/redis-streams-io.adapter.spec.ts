import { configureSocketIoTransport, RedisStreamsIoAdapter, streamsAdapterKeys } from './redis-streams-io.adapter';
import { Logger } from '@nestjs/common';

import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** An app double: records the adapter installed through `useWebSocketAdapter`. */
function makeApp() {
  const installed: any[] = [];
  return { installed, useWebSocketAdapter: (adapter: any) => installed.push(adapter) };
}

describe('configureSocketIoTransport', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('installs nothing when the setting is off, leaving Nest on its default in-memory adapter', () => {
    const app = makeApp();
    expect(configureSocketIoTransport(app as any, { enabled: false, url: 'redis://127.0.0.1:6379/14' })).toBe(
      undefined,
    );
    expect(app.installed).toEqual([]);
  });

  it('installs nothing when the setting is absent', () => {
    const app = makeApp();
    expect(configureSocketIoTransport(app as any, undefined)).toBe(undefined);
    expect(app.installed).toEqual([]);
  });

  it('installs the Redis streams adapter when on, without connecting until a server is created', () => {
    const app = makeApp();
    const adapter = configureSocketIoTransport(app as any, { enabled: true, url: 'redis://127.0.0.1:6379/14' });
    expect(adapter).toBeInstanceOf(RedisStreamsIoAdapter);
    expect(app.installed).toEqual([adapter]);
    expect((adapter as any).clients).toEqual([]);
  });
});

describe('streamsAdapterKeys', () => {
  it('folds the database index into the stream name and pub/sub prefix', () => {
    expect(streamsAdapterKeys('redis://127.0.0.1:6379/14')).toEqual({
      streamName: 'cfs:socket.io:14',
      channelPrefix: 'cfs:socket.io:14',
    });
    expect(streamsAdapterKeys('redis://127.0.0.1:6379').streamName).toBe('cfs:socket.io:0');
  });
});

/**
 * Redis unreachable: a port nothing listens on. The server must come up, keep serving local sockets'
 * namespaces, log the outage, and shut down without an unhandled rejection or a lingering connection.
 */
describe('RedisStreamsIoAdapter with Redis unreachable', () => {
  let httpServer: HttpServer;
  let unhandled: unknown[];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(async () => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
    httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
    if (httpServer.listening) await new Promise((resolve) => httpServer.close(resolve));
  });

  it('logs the outage, does not crash, and closes every connection on dispose', async () => {
    const errors: string[] = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: any) => {
      errors.push(String(message));
    });
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    // A port that was listening a moment ago and is now closed: refused, not filtered.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));

    const adapter = new RedisStreamsIoAdapter(httpServer as any, { url: `redis://127.0.0.1:${deadPort}/14` });
    const io = adapter.createIOServer(0);
    const tmx = io.of('/tmx');
    expect(tmx.adapter.constructor.name).toBe('RedisStreamsAdapter');

    // A broadcast while Redis is away is held, not thrown.
    expect(() => tmx.to('tournament:t1').emit('tournamentMutation', {})).not.toThrow();

    await vi.waitFor(() => expect(errors.some((e) => e.startsWith('Redis adapter error:'))).toBe(true), {
      timeout: 5_000,
    });
    // Throttled: one report for an outage, however many reconnect attempts it spans.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(errors.filter((e) => e.startsWith('Redis adapter error:'))).toHaveLength(1);

    await adapter.close(io);
    await adapter.dispose();
    const clients: any[] = (adapter as any).clients;
    expect(clients.length).toBeGreaterThanOrEqual(3); // the publisher, its subscriber and its stream reader
    expect(clients.every((c) => !c.isOpen)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(unhandled).toEqual([]);
  });
});
