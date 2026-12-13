import realtime, { DEFAULT_REDIS_URL, resolveSocketIoRedisAdapterSettings } from './realtime';
import { validateConfig } from '../config-validation';
import { ConfigService } from '@nestjs/config';

const REQUIRED = { APP_NAME: 'x', JWT_SECRET: 'test-only', NODE_ENV: 'test' };

describe('SOCKET_IO_REDIS_ADAPTER settings', () => {
  it('is off when unset', () => {
    expect(resolveSocketIoRedisAdapterSettings({}).enabled).toBe(false);
  });

  it('is on only for exactly "true"', () => {
    expect(resolveSocketIoRedisAdapterSettings({ SOCKET_IO_REDIS_ADAPTER: 'true' }).enabled).toBe(true);
    expect(resolveSocketIoRedisAdapterSettings({ SOCKET_IO_REDIS_ADAPTER: 'false' }).enabled).toBe(false);
  });

  it('uses SOCKET_IO_REDIS_URL, then the cache REDIS_URL, then the local default', () => {
    expect(
      resolveSocketIoRedisAdapterSettings({ SOCKET_IO_REDIS_URL: 'redis://a:6379/3', REDIS_URL: 'redis://b:6379/1' })
        .url,
    ).toBe('redis://a:6379/3');
    expect(resolveSocketIoRedisAdapterSettings({ REDIS_URL: 'redis://b:6379/1' }).url).toBe('redis://b:6379/1');
    expect(resolveSocketIoRedisAdapterSettings({}).url).toBe(DEFAULT_REDIS_URL);
  });

  // main.ts reads this exact path; a renamed key would silently leave every process on the in-memory adapter.
  it('is what main.ts reads from ConfigService at realtime.socketIoRedisAdapter', () => {
    vi.stubEnv('SOCKET_IO_REDIS_ADAPTER', 'true');
    vi.stubEnv('SOCKET_IO_REDIS_URL', 'redis://127.0.0.1:6379/14');
    try {
      const config = new ConfigService(realtime());
      expect(config.get('realtime.socketIoRedisAdapter')).toEqual({ enabled: true, url: 'redis://127.0.0.1:6379/14' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('validation', () => {
    let log: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => log.mockRestore());

    it('accepts the setting unset, empty, "true" or "false"', () => {
      expect(() => validateConfig({ ...REQUIRED })).not.toThrow();
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_ADAPTER: '' })).not.toThrow();
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_ADAPTER: 'true' })).not.toThrow();
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_ADAPTER: 'false' })).not.toThrow();
    });

    // A loosely read flag would leave a multi-process deployment on the in-memory adapter without a word.
    it.each(['1', 'yes', 'True', 'on'])('refuses to boot on SOCKET_IO_REDIS_ADAPTER=%j', (value) => {
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_ADAPTER: value })).toThrow('missing valid ENV');
    });

    it('accepts redis:// and rediss:// URLs and refuses anything else', () => {
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_URL: 'redis://127.0.0.1:6379/2' })).not.toThrow();
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_URL: 'rediss://host:6380' })).not.toThrow();
      expect(() => validateConfig({ ...REQUIRED, SOCKET_IO_REDIS_URL: '127.0.0.1:6379' })).toThrow('missing valid ENV');
    });
  });
});
