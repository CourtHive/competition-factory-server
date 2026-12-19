import { mocksEngine } from 'competition-factory';
import { executionQueue } from './executionQueue';

import type { TournamentStorageService } from 'src/storage/tournament-storage.service';

/**
 * The tournament profile builder (program item 3.1) hears about every committed mutation and only those: one
 * `noteMutation` per tournament with the methods as sent and the saved bytes, after the save. A refused queue or a
 * failed save stored nothing, so it changes nothing a profile describes and is never noted.
 */

const { tournamentRecord: template } = mocksEngine.generateTournamentRecord({
  startDate: '2027-01-04',
  endDate: '2027-01-08',
});
const tournamentId = template.tournamentId;

function storage(saved: any = { success: true, bytes: { [tournamentId]: 1234 } }) {
  return {
    fetchTournamentRecords: vi.fn(async () => ({
      success: true,
      tournamentRecords: { [tournamentId]: structuredClone(template) },
    })),
    saveTournamentRecords: vi.fn(async () => saved),
    modifyProviderCalendar: vi.fn(async () => ({ success: true })),
  } as unknown as TournamentStorageService;
}

const services = () => ({ tournamentProfiles: { noteMutation: vi.fn() } });

describe('executionQueue: profile triggers', () => {
  it('notes a committed mutation once per tournament, with its methods and saved bytes', async () => {
    const bag = services();
    const methods = [{ method: 'setTournamentDates', params: { startDate: '2027-01-05', endDate: '2027-01-09' } }];
    const result: any = await executionQueue({ tournamentIds: [tournamentId], methods }, bag, storage());
    expect(result.success).toBe(true);
    expect(bag.tournamentProfiles.noteMutation).toHaveBeenCalledTimes(1);
    expect(bag.tournamentProfiles.noteMutation).toHaveBeenCalledWith({
      tournamentId,
      methods,
      recordBytes: 1234,
      partial: false,
    });
  });

  it('notes nothing for a refused queue', async () => {
    const bag = services();
    const methods = [{ method: 'setTournamentDates', params: { startDate: 'not a date' } }];
    const result: any = await executionQueue({ tournamentIds: [tournamentId], methods }, bag, storage());
    expect(result.success).not.toBe(true);
    expect(bag.tournamentProfiles.noteMutation).not.toHaveBeenCalled();
  });

  it('notes nothing when the save failed', async () => {
    const bag = services();
    const methods = [{ method: 'setTournamentDates', params: { startDate: '2027-01-05', endDate: '2027-01-09' } }];
    await executionQueue({ tournamentIds: [tournamentId], methods }, bag, storage({ success: false }));
    expect(bag.tournamentProfiles.noteMutation).not.toHaveBeenCalled();
  });

  it('runs without the builder in the bag', async () => {
    const methods = [{ method: 'setTournamentDates', params: { startDate: '2027-01-05', endDate: '2027-01-09' } }];
    const result: any = await executionQueue({ tournamentIds: [tournamentId], methods }, {}, storage());
    expect(result.success).toBe(true);
  });
});
