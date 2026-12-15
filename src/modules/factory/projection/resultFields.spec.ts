import { mocksEngine, readModel, tournamentEngine } from 'competition-factory';
import { describe, expect, it } from 'vitest';

import { jsonbRoundTrip } from '../../../tests/helpers/jsonbRoundTrip';
import { resultFieldsOf } from './deltaBuffer';

/**
 * A result intent stores only the fields its row reads (`resultFieldsOf`). The row built from those fields, after the
 * JSONB round trip a deferred intent takes, must equal the row built from the whole stored matchUp the notice carried.
 */
function storedMatchUps(drawProfiles: any[], extra: any = {}) {
  const { tournamentRecord } = mocksEngine.generateTournamentRecord({
    completeAllMatchUps: true,
    nonRandom: 1,
    drawProfiles,
    ...extra,
  });
  tournamentEngine.setState(tournamentRecord);
  return (tournamentEngine.allTournamentMatchUps({ inContext: false }) as any).matchUps as any[];
}

describe('resultFieldsOf: the result row reads nothing it drops', () => {
  const cases: [string, () => any[]][] = [
    ['singles, scored', () => storedMatchUps([{ drawSize: 8 }])],
    ['a TEAM dual and its rubbers', () => storedMatchUps([{ drawSize: 4, eventType: 'TEAM' }])],
    [
      'scheduled',
      () => {
        const matchUps = storedMatchUps([{ drawSize: 4 }]);
        return matchUps.map((matchUp, i) => ({
          ...matchUp,
          schedule: { scheduledDate: '2026-12-15', scheduledTime: `2026-12-15T1${i}:00`, venueId: 'v-1' },
          venueId: 'v-1',
        }));
      },
    ],
  ];

  for (const [name, matchUpsOf] of cases) {
    it(name, () => {
      const matchUps = matchUpsOf();
      expect(matchUps.length).toBeGreaterThan(0);
      let full = 0;
      let slim = 0;
      for (const matchUp of matchUps) {
        const stored = jsonbRoundTrip(resultFieldsOf(matchUp));
        expect(readModel.matchUpResultRow(stored, 't-1', 'p-1')).toEqual(
          readModel.matchUpResultRow(matchUp, 't-1', 'p-1'),
        );
        full += JSON.stringify(matchUp).length;
        slim += JSON.stringify(stored).length;
      }
      expect(slim).toBeLessThan(full);
    });
  }
});
