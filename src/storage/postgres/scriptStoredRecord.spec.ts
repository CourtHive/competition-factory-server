import { STORAGE_LAYOUTS, storedLayout, useStorageLayout } from 'src/tests/helpers/storageLayouts';
import { loadRecordReader, readStoredRecord } from '../../../scripts/lib/storedRecord.mjs';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { readTournamentRows } from './tournamentRows';
import { getPostgresConfig } from './postgres.config';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Pool } from 'pg';

// The operator scripts (scripts/backfill-calendar-*.mjs) read a stored record through scripts/lib/storedRecord.mjs,
// which uses CFS's own readTournamentRows: a sharded tournament (data NULL) reads whole, not as NULL.
describe.each(STORAGE_LAYOUTS)('scripts read a stored record (%s layout)', (layout) => {
  const schema = `script_record_${layout}_${randomUUID().replace(/-/g, '')}`;
  const migrations = [
    '001-initial-schema.sql',
    '042-add-tournament-owner-epoch.sql',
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
  let storage: PostgresTournamentStorage;

  beforeAll(async () => {
    admin = new Pool(getPostgresConfig());
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ ...getPostgresConfig(), options: `-c search_path=${schema}`, max: 1 });
    for (const file of migrations) await pool.query(await readFile(join(__dirname, 'migrations', file), 'utf8'));
    await useStorageLayout(pool, layout);
    storage = new PostgresTournamentStorage(pool);
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('reads the whole record, and says when there is none', async () => {
    const tournamentRecord = {
      tournamentId: 't-1',
      tournamentName: 'Read me',
      parentOrganisation: { organisationId: 'p-1' },
      participants: [{ participantId: 'pa-1', participantType: 'INDIVIDUAL' }],
      events: [{ eventId: 'e-1', drawDefinitions: [{ drawId: 'd-1' }] }],
    };
    expect(((await storage.saveTournamentRecord({ tournamentRecord })) as any).success).toBe(true);
    expect(await storedLayout(pool, 't-1')).toBe(layout);

    const stored = await readStoredRecord(pool, readTournamentRows, 't-1');
    expect(stored.exists).toBe(true);
    expect(stored.record.parentOrganisation.organisationId).toBe('p-1');
    expect(stored.record.participants.map((p: any) => p.participantId)).toEqual(['pa-1']);
    expect(stored.record.events[0].drawDefinitions.map((d: any) => d.drawId)).toEqual(['d-1']);

    expect(await readStoredRecord(pool, readTournamentRows, 'absent')).toEqual({ exists: false });
  });

  it.runIf(layout === 'sharded')('reports a row whose record cannot be read as existing with no record', async () => {
    await pool.query(`INSERT INTO tournaments (tournament_id, data) VALUES ('t-broken', NULL)`);
    expect(await readStoredRecord(pool, readTournamentRows, 't-broken')).toEqual({ exists: true, record: null });
  });
});

describe('loadRecordReader', () => {
  it('refuses when CFS has not been built', () => {
    expect(() => loadRecordReader('/nonexistent/build/tournamentRows.js')).toThrow(/run `pnpm build`/);
  });
});
