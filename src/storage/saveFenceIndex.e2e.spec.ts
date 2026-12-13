import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { getPostgresConfig } from './postgres/postgres.config';
import { PostgresParticipationStorage } from './postgres/postgres-participation.storage';
import { PostgresTournamentStorage } from './postgres/postgres-tournament.storage';
import { TournamentStorageService } from './tournament-storage.service';

it.skipIf(process.env.STORAGE_PROVIDER !== 'postgres')('preserves participation rows after a fenced save', async () => {
  const pool = new Pool(getPostgresConfig());
  const id = randomUUID();
  try {
    const records = new PostgresTournamentStorage(pool);
    const index = new PostgresParticipationStorage(pool);
    const facade = new TournamentStorageService(records, {} as any, {} as any, {} as any, index, pool);
    const record = {
      tournamentId: id,
      tournamentName: 'Fixture',
      parentOrganisation: { organisationId: 'review' },
      extensions: [{ name: 'calendarListed', value: false }],
      participants: [
        {
          participantId: 'local-a',
          participantType: 'TEAM',
          participantName: 'Team A',
          participantOtherIds: [{ organisationId: 'org-1', participantId: 'A' }],
        },
      ],
    };
    const rows = async () =>
      (await pool.query('SELECT subject_id FROM participation_index WHERE tournament_id=$1', [id])).rows;
    expect(await facade.saveTournamentRecord({ tournamentRecord: record, ownerEpoch: 2 })).toMatchObject({
      success: true,
    });
    expect(await rows()).toEqual([{ subject_id: 'A' }]);
    const staleRecord = { ...record, participants: [] };
    expect(await facade.saveTournamentRecord({ tournamentRecord: staleRecord, ownerEpoch: 1 })).toMatchObject({
      fenced: true,
    });
    expect((await records.findTournamentRecord({ tournamentId: id })).tournamentRecord.participants).toHaveLength(1);
    expect(await rows()).toEqual([{ subject_id: 'A' }]);
  } finally {
    try {
      await new PostgresParticipationStorage(pool).deleteTournamentRows(id);
      await pool.query('DELETE FROM tournaments WHERE tournament_id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});
