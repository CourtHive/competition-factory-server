import { createAdapter } from '@socket.io/redis-streams-adapter';
import { INestApplication, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createClient } from 'redis';

import type { SocketIoRedisAdapterSettings } from 'src/config/app/realtime';
import type { Namespace, Server, ServerOptions } from 'socket.io';

const createRedisClient = (url: string) => createClient({ url });
type RedisClient = ReturnType<typeof createRedisClient>;

/** How often a continuing Redis outage is summarised in the log after the first report. */
export const REDIS_ADAPTER_ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * Pub/sub channels ignore the Redis database index, streams do not. Folding the index into the channel
 * prefix gives both halves of the adapter the same isolation, so two deployments that share a Redis
 * server on different indexes (as the cache already assumes they may) never answer each other's
 * cluster requests.
 */
export function streamsAdapterKeys(url: string): { streamName: string; channelPrefix: string } {
  let db = '0';
  try {
    db = new URL(url).pathname.replace(/^\//, '') || '0';
  } catch {
    // validated in config-validation.ts; an unparseable URL fails at connect and is logged there
  }
  return { streamName: `cfs:socket.io:${db}`, channelPrefix: `cfs:socket.io:${db}` };
}

/**
 * Nest's IoAdapter with a Redis streams adapter under the root Socket.IO server, so
 * `server.to(room).emit(...)` on any namespace (/tmx, /public, /hiveid) reaches sockets connected to
 * every CFS process that shares the Redis.
 *
 * Nest creates the root server once, through `createIOServer`, and every namespaced gateway gets
 * `server.of(namespace)` from it; a namespace takes its adapter from the root server, so setting it
 * here covers every gateway, present and future.
 *
 * Redis outages. The main client keeps node-redis's offline queue, so while Redis is unreachable a
 * broadcast is HELD (ClusterAdapter awaits the stream write before delivering, locally too) and
 * delivered in order once Redis is back, rather than dropped. Every connection error is logged
 * (throttled) with a matching recovery line; the server keeps running; a stream write that fails
 * outright is logged, since ClusterAdapter only reports it at debug level and skips local delivery.
 *
 * Shutdown. The streams adapter makes its own reader and subscriber connections with `duplicate()`,
 * swallows their errors, and closes them only after its blocking read returns (up to 5s). The
 * duplicates are tracked here so `dispose()` (which Nest runs on `app.close()`, after closing the
 * servers) closes every connection the adapter opened.
 */
export class RedisStreamsIoAdapter extends IoAdapter {
  private readonly redisLogger = new Logger('SocketIoRedisAdapter');
  private readonly clients: RedisClient[] = [];
  private adapterConstructor?: ReturnType<typeof createAdapter>;
  private client?: RedisClient;
  private closed = false;
  private degraded = false;
  private lastErrorLoggedAt = 0;
  private suppressedErrors = 0;

  constructor(
    app: INestApplication,
    private readonly settings: Pick<SocketIoRedisAdapterSettings, 'url'>,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions): any {
    const server: Server = super.createIOServer(port, options);
    // Lazily, so constructing the adapter (and a unit test of the wiring) opens no connection.
    this.adapterConstructor ??= this.createStreamsAdapter();
    server.adapter(this.adapterConstructor);
    return server;
  }

  override async dispose(): Promise<void> {
    this.closed = true;
    await super.dispose();
    await Promise.allSettled(this.clients.map((client) => this.closeRedisClient(client)));
  }

  private createStreamsAdapter(): ReturnType<typeof createAdapter> {
    const client = createRedisClient(this.settings.url);
    this.client = client;
    this.track(client);
    // The adapter calls `duplicate()` with no arguments; node-redis's generic signature is not worth restating.
    const duplicate: (...args: any[]) => RedisClient = client.duplicate.bind(client) as any;
    client.duplicate = ((...args: any[]) => this.trackDuplicate(duplicate(...args))) as RedisClient['duplicate'];

    // Not awaited: boot must not wait on Redis. Until it connects, broadcasts are held (see above).
    client.connect().catch((err) => {
      if (!this.closed) this.redisLogger.error(`Redis adapter gave up connecting: ${describe(err)}`);
    });

    const base = createAdapter(client, streamsAdapterKeys(this.settings.url));
    const logger = this.redisLogger;
    // A `function`, not an arrow: Socket.IO instantiates the adapter with `new`, and the object returned
    // from a constructor stands in for `this`.
    return function (nsp: Namespace) {
      const adapter: any = base(nsp);
      const doPublish = adapter.doPublish.bind(adapter);
      adapter.doPublish = (message: any) =>
        Promise.resolve(doPublish(message)).catch((err: unknown) => {
          logger.error(
            `Redis adapter could not publish to ${nsp.name} (${describe(err)}); that broadcast was not delivered`,
          );
          throw err;
        });
      return adapter;
    };
  }

  private trackDuplicate(dup: RedisClient): RedisClient {
    this.track(dup);
    const connect = dup.connect.bind(dup);
    // node-redis retries a refused connect forever and rejects only when the client is destroyed. The
    // adapter awaits these connects without a catch, so a rejection would be unhandled and end the
    // process. A connect that fails is logged and left pending; the destroyed client holds no handle.
    dup.connect = (() =>
      connect().catch((err) => {
        if (!this.closed) this.redisLogger.error(`Redis adapter connection gave up: ${describe(err)}`);
        return new Promise<never>(() => undefined);
      })) as RedisClient['connect'];
    return dup;
  }

  private track(client: RedisClient): void {
    this.clients.push(client);
    client.on('error', (err) => this.reportError(err));
    client.on('ready', () => this.reportReady(client));
  }

  // Throttled like KeyvStore: node-redis emits an error on every reconnect attempt, from every
  // connection, for as long as Redis is away.
  private reportError(err: unknown): void {
    if (this.closed) return;
    const now = Date.now();
    if (this.lastErrorLoggedAt && now - this.lastErrorLoggedAt < REDIS_ADAPTER_ERROR_LOG_INTERVAL_MS) {
      this.suppressedErrors += 1;
      return;
    }
    const suppressed = this.suppressedErrors ? ` (${this.suppressedErrors} more since the last report)` : '';
    this.redisLogger.error(
      `Redis adapter error: ${describe(err)}${suppressed}. Broadcasts are held until Redis is reachable; ` +
        'sockets on other processes receive nothing meanwhile.',
    );
    this.lastErrorLoggedAt = now;
    this.suppressedErrors = 0;
    this.degraded = true;
  }

  private reportReady(client: RedisClient): void {
    if (this.degraded) {
      this.redisLogger.log('Redis adapter reconnected; held broadcasts are being delivered.');
      this.degraded = false;
      this.lastErrorLoggedAt = 0;
      this.suppressedErrors = 0;
    } else if (client === this.client) {
      this.redisLogger.log('Redis adapter connected; broadcasts reach every CFS process sharing this Redis.');
    }
  }

  private async closeRedisClient(client: RedisClient): Promise<void> {
    try {
      // The main client may still hold writes; let them finish. A duplicate may sit in a blocking
      // XREAD, which close() would wait out, so it is destroyed.
      if (client === this.client && client.isReady) await client.close();
      else if (client.isOpen) client.destroy();
    } catch {
      try {
        client.destroy();
      } catch {
        // already closed
      }
    }
  }
}

function describe(err: unknown): string {
  // node-redis errors can carry an empty message; fall back to the class name.
  return err instanceof Error ? err.message || err.constructor.name : String(err);
}

/**
 * How CFS wires its Socket.IO transport; main.ts calls this, and so does the cross-process spec. Must run
 * before the app initialises its gateways (`app.init()` / `app.listen()`).
 *
 * Off (the default) installs nothing: Nest keeps its own IoAdapter and the in-memory Socket.IO adapter,
 * exactly as before the setting existed.
 */
export function configureSocketIoTransport(
  app: INestApplication,
  settings: SocketIoRedisAdapterSettings | undefined,
): RedisStreamsIoAdapter | undefined {
  if (!settings?.enabled) return undefined;
  const adapter = new RedisStreamsIoAdapter(app, settings);
  app.useWebSocketAdapter(adapter);
  new Logger('SocketIoRedisAdapter').log('Socket.IO Redis streams adapter enabled for every namespace');
  return adapter;
}
