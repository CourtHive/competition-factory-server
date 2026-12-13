/**
 * Settings for the Socket.IO transport.
 *
 * `SOCKET_IO_REDIS_ADAPTER=true` puts a Redis adapter under every Socket.IO namespace, so a broadcast
 * issued by one CFS process reaches sockets connected to any other process sharing the same Redis.
 * Unset (or `false`) keeps Nest's default in-memory adapter: a broadcast reaches only the sockets of the
 * process that issued it, which is all a single-process deployment needs.
 *
 * `SOCKET_IO_REDIS_URL` picks the Redis it uses; unset, it shares the cache's `REDIS_URL`. Both values
 * are checked in config-validation.ts, so a typo refuses to boot instead of quietly running local-only.
 */
export const SOCKET_IO_REDIS_ADAPTER_ENV = 'SOCKET_IO_REDIS_ADAPTER';
export const SOCKET_IO_REDIS_URL_ENV = 'SOCKET_IO_REDIS_URL';

/** The same fallback the cache uses when no REDIS_URL is set (src/modules/cache/cache.module.ts). */
export const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';

export interface SocketIoRedisAdapterSettings {
  enabled: boolean;
  url: string;
}

export function resolveSocketIoRedisAdapterSettings(
  env: Record<string, string | undefined> = process.env,
): SocketIoRedisAdapterSettings {
  return {
    enabled: env[SOCKET_IO_REDIS_ADAPTER_ENV] === 'true',
    url: env[SOCKET_IO_REDIS_URL_ENV] || env.REDIS_URL || DEFAULT_REDIS_URL,
  };
}

export default () => ({ realtime: { socketIoRedisAdapter: resolveSocketIoRedisAdapterSettings() } });
