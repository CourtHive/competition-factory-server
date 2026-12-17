import { STORAGE_LAYOUTS, storedLayout, useStorageLayout } from 'src/tests/helpers/storageLayouts';
import { PostgresTournamentStorage } from './postgres-tournament.storage';
import { getPostgresConfig } from './postgres.config';
import * as tournamentRows from './tournamentRows';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { join } from 'node:path';
import ts from 'typescript';

// `tournamentRows.js` is read from OUTSIDE this codebase, from a deployed build:
//   - Mentat `scripts/lib/tournament-records.mjs` loads `<release>/build/src/storage/postgres/tournamentRows.js`,
//     checks the exports it names in TOURNAMENT_ROWS_EXPORTS, and pages records with `readTournamentRows`. Its
//     operator tools (census, draw recovery, audit replay, venue sweep) read records only this way.
//   - `scripts/lib/storedRecord.mjs` here loads the same built file for the calendar backfills.
// A rename, a move or a change to the row shape breaks those tools without failing anything else in this repo, so the
// contract is pinned here. Changing it means changing the readers in the same release.

const BUILT_PATH = 'build/src/storage/postgres/tournamentRows.js';
const ROW_KEYS = ['data', 'record_revision', 'tournament_id', 'updated_at'];

describe('the tournamentRows contract external readers depend on', () => {
  it('exports readTournamentRows and placeShardedRecords as functions', () => {
    expect(typeof tournamentRows.readTournamentRows).toBe('function');
    expect(typeof tournamentRows.placeShardedRecords).toBe('function');
  });

  it(`is emitted by the production build at ${BUILT_PATH}`, () => {
    // `src/` in the output path comes from the root TypeScript infers, not from a setting: ask the compiler.
    const root = join(__dirname, '../../..');
    const config = ts.getParsedCommandLineOfConfigFile(
      join(root, 'tsconfig.build.json'),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
      },
    );
    const source = join(root, 'src/storage/postgres/tournamentRows.ts');
    expect(config?.fileNames).toContain(source);
    const outputs = ts.getOutputFileNames(config!, source, false);
    expect(outputs).toContain(join(root, BUILT_PATH));
  });
});

describe.each(STORAGE_LAYOUTS)('readTournamentRows row shape (%s layout)', (layout) => {
  const schema = `rows_contract_${layout}_${randomUUID().replace(/-/g, '')}`;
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

  beforeAll(async () => {
    admin = new Pool(getPostgresConfig());
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ ...getPostgresConfig(), options: `-c search_path=${schema}`, max: 1 });
    for (const file of migrations) await pool.query(await readFile(join(__dirname, 'migrations', file), 'utf8'));
    await useStorageLayout(pool, layout);
    const storage = new PostgresTournamentStorage(pool);
    for (const tournamentId of ['t-a', 't-b']) {
      const tournamentRecord = {
        tournamentId,
        tournamentName: `Name ${tournamentId}`,
        venues: [{ venueId: `v-${tournamentId}` }],
        participants: [{ participantId: `p-${tournamentId}`, participantType: 'INDIVIDUAL' }],
        events: [{ eventId: `e-${tournamentId}`, drawDefinitions: [{ drawId: `d-${tournamentId}` }] }],
      };
      expect(((await storage.saveTournamentRecord({ tournamentRecord })) as any).success).toBe(true);
    }
  });
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('returns one row per stored tournament, with the whole record and nothing for an unknown id', async () => {
    expect(await storedLayout(pool, 't-a')).toBe(layout);
    const rows = await tournamentRows.readTournamentRows(pool, ['t-a', 'absent', 't-b']);
    expect(rows.map((row) => row.tournament_id).sort()).toEqual(['t-a', 't-b']);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
      const id = row.tournament_id;
      expect(row.data).toMatchObject({
        tournamentId: id,
        venues: [{ venueId: `v-${id}` }],
        participants: [{ participantId: `p-${id}` }],
        events: [{ eventId: `e-${id}`, drawDefinitions: [{ drawId: `d-${id}` }] }],
      });
      expect(new Date(row.updated_at).getTime()).not.toBeNaN();
    }
  });

  it('reads through a single pg Client, as a script holding one connection does', async () => {
    const client = new Client({ ...getPostgresConfig(), options: `-c search_path=${schema}` });
    await client.connect();
    try {
      const [row] = await tournamentRows.readTournamentRows(client as any, ['t-b']);
      expect(row.data.participants.map((p: any) => p.participantId)).toEqual(['p-t-b']);
    } finally {
      await client.end();
    }
  });
});
