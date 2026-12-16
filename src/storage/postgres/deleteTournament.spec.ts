import { STORAGE_LAYOUTS, storedLayout, useStorageLayout } from 'src/tests/helpers/storageLayouts';
import { PostgresProjectionOutboxStorage } from './postgres-projection-outbox.storage';
import { PostgresParticipationStorage } from './postgres-participation.storage';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { TournamentStorageService } from '../tournament-storage.service';
import { withTournamentLock } from 'src/services/tournamentMutex';
import { PostgresCalendarStorage } from './postgres-calendar.storage';
import { PostgresProviderStorage } from './postgres-provider.storage';
import { getPostgresConfig } from './postgres.config';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

const SUPER = { userId: 'u-1', email: 'sa@test.com', isSuperAdmin: true } as any;
const PAST = '2020-01-02';

// Deleting a tournament through the storage facade, in both storage layouts: the archive holds the whole record, the
// read-archive-delete runs under the tournament lock, and a row whose record cannot be read (data NULL, no shell) is
// still deletable rather than silently left behind.
describe.each(STORAGE_LAYOUTS)('deleting a tournament (%s layout)', (layout) => {
  const schema = `delete_tournament_${layout}_${randomUUID().replace(/-/g, '')}`;
  const migrations = [
    '001-initial-schema.sql',
    '030-add-deleted-tournaments.sql',
    '039-add-projection-outbox.sql',
    '042-add-tournament-owner-epoch.sql',
    '045-add-participation-index.sql',
    '046-participation-issuing-organisation.sql',
    '047-add-calendar-tournaments.sql',
    '055-projection-snapshot-id-and-requests.sql',
    '061-tournament-storage-layout.sql',
    '062-tournament-shards.sql',
    '067-shard-cache-revisions.sql',
    '068-shards-are-the-record.sql',
    '071-shard-participants-row.sql',
    '079-tournament-updated-at-advances.sql',
    '080-shard-by-default-never-refuses-a-tournament.sql',
  ];
  let admin: Pool;
  let pool: Pool;
  let facade: TournamentStorageService;

  const record = (tournamentId: string) => ({
    tournamentId,
    tournamentName: 'To delete',
    startDate: '2020-01-01',
    endDate: PAST,
    parentOrganisation: { organisationId: 'p-1' },
    participants: [{ participantId: 'pa-1', participantType: 'INDIVIDUAL', participantName: 'Ana' }],
    events: [{ eventId: 'e-1', eventName: 'Singles', drawDefinitions: [{ drawId: 'd-1', drawName: 'Main' }] }],
  });
  const remove = (tournamentId: string) =>
    facade.removeTournamentRecords({ tournamentIds: [tournamentId] }, SUPER, undefined, SUPER);
  const archived = async (tournamentId: string) =>
    (await pool.query('SELECT data FROM deleted_tournaments WHERE tournament_id = $1', [tournamentId])).rows[0]?.data;
  const rows = async (table: string, tournamentId: string) =>
    Number((await pool.query(`SELECT count(*) FROM ${table} WHERE tournament_id = $1`, [tournamentId])).rows[0].count);

  beforeAll(async () => {
    admin = new Pool(getPostgresConfig());
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      ...getPostgresConfig(),
      options: `-c search_path=${schema}`,
      max: 2,
      connectionTimeoutMillis: 2000,
    });
    for (const file of migrations) await pool.query(await readFile(join(__dirname, 'migrations', file), 'utf8'));
    await useStorageLayout(pool, layout);
    await pool.query(
      `INSERT INTO providers (provider_id, organisation_abbreviation, organisation_name, data) VALUES ('p-1', 'P1', 'P', '{}')`,
    );
    facade = new TournamentStorageService(
      new PostgresTournamentStorage(pool),
      new PostgresProviderStorage(pool),
      new PostgresCalendarStorage(pool),
      new PostgresProjectionOutboxStorage(pool),
      new PostgresParticipationStorage(pool),
    );
  });
  beforeEach(async () => {
    await pool.query(
      'TRUNCATE tournaments, tournament_shells, tournament_rosters, draw_definitions, tournament_storage_layout, deleted_tournaments',
    );
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('archives the whole record and removes the tournament', async () => {
    expect(((await facade.saveTournamentRecord({ tournamentRecord: record('t-1') })) as any).success).toBe(true);
    expect(await storedLayout(pool, 't-1')).toBe(layout);

    const result: any = await remove('t-1');
    expect(result).toMatchObject({ success: true, removed: 1 });
    const kept = await archived('t-1');
    expect(kept.participants.map((p: any) => p.participantId)).toEqual(['pa-1']);
    expect(kept.events[0].drawDefinitions.map((d: any) => d.drawId)).toEqual(['d-1']);
    expect(await rows('tournaments', 't-1')).toBe(0);
    expect(await rows('tournament_shells', 't-1')).toBe(0);
    expect(await rows('draw_definitions', 't-1')).toBe(0);
  });

  it('waits for the tournament lock before reading what it archives', async () => {
    expect(((await facade.saveTournamentRecord({ tournamentRecord: record('t-2') })) as any).success).toBe(true);
    let release: () => void = () => undefined;
    const held = withTournamentLock(['t-2'], () => new Promise<void>((resolve) => (release = resolve)));
    let settled = false;
    const pending = remove('t-2').then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    expect(await rows('tournaments', 't-2')).toBe(1);
    release();
    await held;
    expect(await pending).toMatchObject({ removed: 1 });
  });

  it.runIf(layout === 'sharded')('deletes a row whose record cannot be read, archiving its identity', async () => {
    // data NULL and no shell: what the drift view reports, and what findTournamentRecord cannot read
    await pool.query(
      `INSERT INTO tournaments (tournament_id, provider_id, start_date, end_date, data) VALUES ('t-3', 'p-1', $1, $1, NULL)`,
      [PAST],
    );
    expect(
      (await facade['tournamentStorage'].findTournamentRecord({ tournamentId: 't-3' })).tournamentRecord,
    ).toBeFalsy();

    const result: any = await remove('t-3');
    expect(result).toMatchObject({ success: true, removed: 1 });
    expect(await rows('tournaments', 't-3')).toBe(0);
    const kept = await archived('t-3');
    expect(kept.parentOrganisation.organisationId).toBe('p-1');
    expect(kept.extensions.map((x: any) => x.name)).toEqual(['unreadableRecord']);
  });
});
