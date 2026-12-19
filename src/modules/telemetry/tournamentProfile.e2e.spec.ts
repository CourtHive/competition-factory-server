import { PostgresTournamentStorage } from 'src/storage/postgres/postgres-tournament.storage';
import { TournamentProfileService } from './tournament-profile.service';
import { buildTournamentProfile } from './tournamentProfile';
import { mocksEngine } from 'competition-factory';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

/**
 * The profile builder against a REAL Postgres: migration 082, the rollup query over 043, the stored profile, the
 * recommendation list with its placement join (074), and a sharded tournament read the way every reader reads it (its
 * rows, placed in the server; nothing combined in Postgres) giving the same profile as the document it came from.
 *
 * Opt-in: skipped unless STORAGE_LAYOUT_DB_TESTS=true (CI's full-suite step sets it). Built from the migration files in a
 * scratch schema, so no real row is in reach:
 *
 *   STORAGE_LAYOUT_DB_TESTS=true PGGSSENCMODE=disable pnpm test -- tournamentProfile.e2e
 */

const RUN = process.env.STORAGE_LAYOUT_DB_TESTS === 'true';
const d = RUN ? describe : describe.skip;
const SCHEMA = 'tournament_profile_082_test';
const migrations = join(__dirname, '../../storage/postgres/migrations');
const migration = (file: string) => readFileSync(join(migrations, file), 'utf8');
const script = (file: string) => readFileSync(join(__dirname, '../../scripts/sharding', file), 'utf8');

const generate = (drawSize: number, draws: number, courts: number): any => {
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
    startDate: '2027-01-04',
    endDate: '2027-01-08',
    drawProfiles: Array.from({ length: draws }, () => ({ drawSize })),
    venueProfiles: [{ courtsCount: courts }],
  });
  tournamentRecord.parentOrganisation = { organisationId: 'owner' };
  return tournamentRecord;
};

d('tournament profiles (real Postgres)', () => {
  let pool: Pool;
  let storage: PostgresTournamentStorage;
  let service: TournamentProfileService;

  beforeAll(async () => {
    vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'false');
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'false');
    pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: Number(process.env.PG_PORT) || 5432,
      user: process.env.PG_USER || process.env.USER,
      password: process.env.PG_PASSWORD || '',
      database: process.env.PG_DATABASE || 'courthive',
      options: `-c search_path=${SCHEMA}`,
    });
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    for (const file of [
      '001-initial-schema.sql',
      '039-add-projection-outbox.sql',
      '042-add-tournament-owner-epoch.sql',
      '043-add-tournament-load-profile.sql',
      '061-tournament-storage-layout.sql',
      '062-tournament-shards.sql',
      '067-shard-cache-revisions.sql',
      '068-shards-are-the-record.sql',
      '071-shard-participants-row.sql',
      '074-placement-overrides.sql',
      '082-add-tournament-profile.sql',
    ]) {
      await pool.query(migration(file));
    }
    await pool.query(script('enable-record-sharding.sql'));
    storage = new PostgresTournamentStorage(pool as any);
    vi.stubEnv('LOAD_PROFILE_BUILDER_ENABLED', 'true');
    service = new TournamentProfileService(pool, storage as any);
  });

  afterAll(async () => {
    service?.onModuleDestroy();
    vi.unstubAllEnvs();
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  it('082 is idempotent', async () => {
    await pool.query(migration('082-add-tournament-profile.sql'));
  });

  it('stores, replaces and reads a profile', async () => {
    const record = generate(32, 2, 6);
    expect(((await storage.saveTournamentRecord({ tournamentRecord: record })) as any).success).toBe(true);

    const first = await service.regenerate(record.tournamentId, ['draws']);
    expect(first.error).toBeUndefined();
    let row: any = await service.read(record.tournamentId);
    expect(row).toMatchObject({ tournament_id: record.tournamentId, recommendation: 'none' });
    expect(Number(row.record_bytes)).toBe(first.profile?.recordBytes);
    expect(row.profile).toMatchObject({ tournamentId: record.tournamentId, matchUps: { total: 62 }, courts: 6 });

    await service.regenerate(record.tournamentId, ['size']);
    row = await service.read(record.tournamentId);
    expect(row.profile.triggers).toEqual(['size']);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM tournament_profile WHERE tournament_id = $1', [
      record.tournamentId,
    ]);
    expect(rows[0].n).toBe(1);
  });

  it('reads the 043 rollup: a peak hour summed across classes, and the observed lock time', async () => {
    const record = generate(16, 1, 4);
    await storage.saveTournamentRecord({ tournamentRecord: record });
    const id = record.tournamentId;
    await pool.query(
      `INSERT INTO tournament_load_profile
         (tournament_id, bucket_start, lifecycle_class, mutation_count, total_elapsed_ms, max_elapsed_ms, max_record_bytes)
       VALUES ($1, date_trunc('hour', NOW()) - interval '1 hour', 'live', 300, 300 * 90, 400, 70000),
              ($1, date_trunc('hour', NOW()) - interval '1 hour', 'construction', 100, 100 * 90, 300, 60000),
              ($1, date_trunc('hour', NOW()) - interval '2 hours', 'live', 50, 50 * 90, 200, 50000),
              ($1, NOW() - interval '30 days', 'live', 99999, 1, 1, 1)`,
      [id],
    );
    const { profile } = await service.regenerate(id, ['manual']);
    expect(profile?.observed).toMatchObject({
      mutations: 450,
      peakHourMutations: 400,
      maxElapsedMs: 400,
      maxRecordBytes: 70000,
      meanElapsedMs: 90,
    });
    expect(profile?.prediction).toMatchObject({ lockHoldBasis: 'observed', lockHoldMs: 90 });
  });

  it('a sharded tournament profiles exactly as the document it came from', async () => {
    const record = generate(32, 3, 8);
    await storage.saveTournamentRecord({ tournamentRecord: record });
    const id = record.tournamentId;
    const asDocument = (await service.regenerate(id, ['manual'], { save: false })).profile;

    const { rows } = await pool.query('SELECT set_tournament_storage_layout($1, $2) AS l', [id, 'sharded']);
    expect(rows[0].l).toBe('sharded');
    const data = await pool.query('SELECT data FROM tournaments WHERE tournament_id = $1', [id]);
    expect(data.rows[0].data).toBeNull(); // the shards are the record

    const asShards = (await service.regenerate(id, ['manual'], { save: false })).profile;
    // the same profile but for when it was built
    const timeless = (profile: any) => ({ ...profile, generatedAt: undefined });
    expect(timeless(asShards)).toEqual(timeless(asDocument));
    expect(timeless(asShards)).toEqual(
      timeless(buildTournamentProfile({ tournamentRecord: record, triggers: ['manual'] })),
    );
  });

  it('lists recommendations heaviest first with any placement override, and never writes one', async () => {
    const insert = (id: string, kind: string, share: number) =>
      pool.query(
        `INSERT INTO tournament_profile
           (tournament_id, lifecycle_class, recommendation, predicted_cpu_share, profile)
         VALUES ($1, 'live', $2, $3, $4)`,
        [
          id,
          kind,
          share,
          JSON.stringify({ recommendation: { reasons: [`${kind} reason`] }, expectedConcurrentScorers: 9 }),
        ],
      );
    await insert('rec-premium', 'premium', 0.4);
    await insert('rec-lock', 'lock-bound', 0.95);
    await insert('rec-none', 'none', 0.01);
    await pool.query(
      `INSERT INTO tournament_placement (tournament_id, pool, reason, set_by) VALUES ('rec-premium', 'premium', 'approved', 'admin')`,
    );
    const placementsBefore = (await pool.query('SELECT COUNT(*)::int AS n FROM tournament_placement')).rows[0].n;

    const all = await service.recommendations();
    expect(all.map((row: any) => [row.tournament_id, row.recommendation, row.placement_pool])).toEqual([
      ['rec-lock', 'lock-bound', null],
      ['rec-premium', 'premium', 'premium'],
    ]);
    expect(all[0].reasons).toEqual(['lock-bound reason']);
    expect(all[0].expected_concurrent_scorers).toBe(9);

    const premium = await service.recommendations({ kind: 'premium' });
    expect(premium.map((row: any) => row.tournament_id)).toEqual(['rec-premium']);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM tournament_placement')).rows[0].n).toBe(placementsBefore);
  });

  it('refuses a recommendation that is not none, premium or lock-bound', async () => {
    await expect(
      pool.query(
        `INSERT INTO tournament_profile (tournament_id, lifecycle_class, recommendation, profile) VALUES ('x', 'live', 'dedicated', '{}')`,
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
