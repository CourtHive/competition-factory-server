import { outboxPersistenceSetting, reconcileOutboxPersistence, recoverFromCrash } from './outboxPersistence';
import { getPostgresConfig } from './postgres.config';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';

describe('READ_MODEL_TABLES setting', () => {
  it('defaults to unlogged and accepts unlogged or logged, any case', () => {
    expect(outboxPersistenceSetting({})).toBe('unlogged');
    expect(outboxPersistenceSetting({ READ_MODEL_TABLES: ' Logged ' })).toBe('logged');
    expect(outboxPersistenceSetting({ READ_MODEL_TABLES: 'unlogged' })).toBe('unlogged');
  });

  it('refuses anything else, so a typo cannot silently pick a mode', () => {
    expect(() => outboxPersistenceSetting({ READ_MODEL_TABLES: 'off' })).toThrow(/must be 'unlogged' or 'logged'/);
  });
});

// Against the migrated test database: persistence is a catalog property and recovery is SQL, which a mock cannot
// check. Each test leaves the outbox logged with its sentinel present, as migration 075 left it.
describe('outbox persistence (real Postgres)', () => {
  let pool: Pool;
  const persistence = async () =>
    Object.fromEntries(
      (
        await pool.query(
          `SELECT relname, relpersistence FROM pg_class
            WHERE relnamespace = current_schema()::regnamespace
              AND relname IN ('projection_queue', 'projection_outbox_sentinel', 'projection_queue_seq_seq')`,
        )
      ).rows.map((r) => [r.relname, r.relpersistence]),
    );
  const epoch = async () =>
    (await pool.query('SELECT epoch FROM projection_outbox_sentinel WHERE id = 1')).rows[0]?.epoch as
      string | undefined;

  beforeAll(() => {
    pool = new Pool({ ...getPostgresConfig(), application_name: 'outbox-persistence-spec' });
  });

  afterEach(async () => {
    await reconcileOutboxPersistence(pool, 'logged');
    await pool.query('INSERT INTO projection_outbox_sentinel DEFAULT VALUES ON CONFLICT (id) DO NOTHING');
    await pool.query(`DELETE FROM projection_snapshot_requests WHERE source = 'outbox-reset'`);
    await pool.query(`DELETE FROM projection_document_requests WHERE source = 'outbox-reset'`);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('switches the outbox and its sentinel (and the outbox sequence with them) only where they differ', async () => {
    await reconcileOutboxPersistence(pool, 'logged');
    expect(await reconcileOutboxPersistence(pool, 'unlogged')).toEqual([
      'projection_outbox_sentinel',
      'projection_queue',
    ]);
    expect(await persistence()).toEqual({
      projection_queue: 'u',
      projection_outbox_sentinel: 'u',
      projection_queue_seq_seq: 'u',
    });
    // a restart with the same setting changes nothing
    expect(await reconcileOutboxPersistence(pool, 'unlogged')).toEqual([]);
    // and back: a deployment that wants every table crash-safe
    expect(await reconcileOutboxPersistence(pool, 'logged')).toEqual([
      'projection_outbox_sentinel',
      'projection_queue',
    ]);
    expect(await persistence()).toEqual({
      projection_queue: 'p',
      projection_outbox_sentinel: 'p',
      projection_queue_seq_seq: 'p',
    });
  });

  it('refuses to switch, altering nothing, while a table outside the outbox references it', async () => {
    const referencing = `outbox_reference_${randomUUID().slice(0, 8)}`;
    await pool.query(`CREATE TABLE ${referencing} (seq BIGINT REFERENCES projection_queue (seq))`);
    try {
      await expect(reconcileOutboxPersistence(pool, 'unlogged')).rejects.toThrow(
        new RegExp(`refused: tables outside the outbox reference it \\(${referencing} → projection_queue\\)`),
      );
      expect((await persistence()).projection_queue).toBe('p');
    } finally {
      await pool.query(`DROP TABLE ${referencing}`);
    }
  });

  it('with the sentinel present there is nothing to recover', async () => {
    const before = await epoch();
    expect(before).toBeDefined();
    expect(await recoverFromCrash(pool)).toBeUndefined();
    expect(await epoch()).toBe(before);
  });

  it('after a crash (sentinel gone) requests every tournament once, under a new epoch', async () => {
    const before = await epoch();
    const tournamentId = `outbox-reset-${randomUUID()}`;
    await pool.query(`INSERT INTO tournaments (tournament_id, data) VALUES ($1, '{}'::jsonb)`, [tournamentId]);
    try {
      // what a crash leaves of an unlogged sentinel
      await pool.query('DELETE FROM projection_outbox_sentinel');

      const requested = await recoverFromCrash(pool);
      expect(requested).toBeGreaterThan(0);
      const after = await epoch();
      expect(after).toBeDefined();
      expect(after).not.toBe(before);

      // every tournament has a snapshot and a documents request
      for (const table of ['projection_snapshot_requests', 'projection_document_requests']) {
        const missing = await pool.query(
          `SELECT count(*)::int AS n FROM tournaments t
            WHERE NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.tournament_id = t.tournament_id)`,
        );
        expect({ table, missing: missing.rows[0].n }).toEqual({ table, missing: 0 });
      }

      // recovered once: the next start finds the new sentinel
      expect(await recoverFromCrash(pool)).toBeUndefined();
      expect(await epoch()).toBe(after);
    } finally {
      await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [tournamentId]);
    }
  });
});
