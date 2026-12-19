import { jsonbRoundTrip } from '../../../tests/helpers/jsonbRoundTrip';
import { readModel, timeItemConstants } from 'competition-factory';
import { resultFieldsOf } from './deltaBuffer';
import { describe, expect, it } from 'vitest';

const ctx = { tournamentId: 't', providerId: 'p', published: false, embargo: null };
const matchUp = { matchUpId: 'm', matchUpStatus: 'TO_BE_PLAYED' };

function afterNotice(source: object) {
  const intent = jsonbRoundTrip(resultFieldsOf({ ...matchUp, ...source }));
  return readModel.matchUpResultRow(intent, ctx.tournamentId, ctx.providerId);
}

describe('operator schedule through deferred result notices', () => {
  it('preserves a court move, then clears the old placement on removal', () => {
    const scheduledDate = '2026-12-19';
    let row = {};
    for (const courtId of ['one', 'two', null]) {
      const schedule = courtId
        ? { courtId, courtOrder: 2, scheduledDate, scheduledTime: '11:15', venueId: 'v' }
        : { scheduledDate };
      const [full] = readModel.matchUpRowSet({ ...matchUp, schedule }, ctx).matchUpRows;
      row = { ...row, ...afterNotice({ schedule }) };
      expect(row).toMatchObject({
        court_id: courtId,
        scheduled_date: scheduledDate,
        court_order: courtId ? 2 : null,
        scheduled_time: courtId ? '11:15' : null,
        schedule_projected: true,
      });
      expect(full).toMatchObject(row);
    }
  });

  it('passes only placement history to Factory for legacy records', () => {
    const timeItems = [
      { itemType: timeItemConstants.ASSIGN_COURT, itemValue: 'new', createdAt: '2026-12-19T11:00Z' },
      { itemType: timeItemConstants.ASSIGN_COURT, itemValue: 'old', createdAt: '2026-12-19T10:00Z' },
      { itemType: timeItemConstants.CHECK_IN, itemValue: 'private' },
    ];
    expect(JSON.stringify(resultFieldsOf({ ...matchUp, timeItems }))).not.toContain('private');
    expect(afterNotice({ timeItems })).toMatchObject({ court_id: 'new' });
  });
});
