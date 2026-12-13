/**
 * Structural sanity test for ecosystem.config.js.
 *
 * PM2 silently ignores typos in app names or missing fields, and a bad
 * ecosystem file only surfaces at deploy time in prod. This test catches
 * regressions up front — e.g. a misspelled script path, a removed app,
 * or a missing env var needed by the Score-Relay bundle.
 */

interface EcosystemApp {
  name: string;
  script: string;
  watch: boolean;
  args?: string;
  env?: Record<string, string>;
}

interface EcosystemConfig {
  apps: EcosystemApp[];
}

describe('ecosystem.config.js', () => {
  let config: EcosystemConfig;

  beforeAll(() => {
    // dotenv.config() runs at require time; clear the cache so the test
    // sees a fresh load with whatever env is in place.
    delete require.cache[require.resolve('./ecosystem.config.js')];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    config = require('./ecosystem.config.js') as EcosystemConfig;
  });

  it('exports a non-empty apps array', () => {
    expect(Array.isArray(config.apps)).toBe(true);
    expect(config.apps.length).toBeGreaterThan(0);
  });

  it('includes the core apps (Factory-Server, Score-Relay)', () => {
    const names = config.apps.map((a) => a.name);
    expect(names).toEqual(expect.arrayContaining(['Factory-Server', 'Score-Relay']));
  });

  it('does not include hive-db (LevelDB removed)', () => {
    const names = config.apps.map((a) => a.name);
    expect(names).not.toContain('hive-db');
  });

  it('does not start the routing proxy (R0 ships it as a commented-out example only)', () => {
    const scripts = config.apps.map((a) => a.script);
    expect(scripts).not.toContain('build/src/router.main.js');
  });

  describe('Factory-Server', () => {
    it('runs build/src/main.js', () => {
      const app = config.apps.find((a) => a.name === 'Factory-Server');
      expect(app).toBeDefined();
      expect(app?.script).toBe('build/src/main.js');
      expect(app?.watch).toBe(false);
    });
  });

  describe('Score-Relay', () => {
    let app: EcosystemApp | undefined;

    beforeAll(() => {
      app = config.apps.find((a) => a.name === 'Score-Relay');
    });

    it('runs score-relay/dist/server.js from the release root', () => {
      expect(app).toBeDefined();
      expect(app?.script).toBe('score-relay/dist/server.js');
      expect(app?.watch).toBe(false);
    });

    it('exposes the env vars the score-relay server reads', () => {
      // These are the env keys that epixodic/score-relay/src/server.ts
      // reads at startup. If this list drifts, the relay will silently
      // use defaults in production — catch it here instead.
      const requiredKeys = [
        'RELAY_PORT',
        'CORS_ORIGIN',
        'STALE_MATCH_HOURS',
        'PRUNE_INTERVAL_MINUTES',
        'FACTORY_SERVER_URL',
        'PERSIST_SCORES',
        'PROJECTION_API_KEY',
        'VIDEO_BOARD_UDP_TARGET',
      ];
      for (const key of requiredKeys) {
        expect(app?.env).toHaveProperty(key);
      }
    });

    it('defaults RELAY_PORT to 8384 when unset', () => {
      expect(app?.env?.RELAY_PORT).toBe('8384');
    });

    it('defaults FACTORY_SERVER_URL to the local factory server', () => {
      expect(app?.env?.FACTORY_SERVER_URL).toBe('http://localhost:8383');
    });
  });
});
