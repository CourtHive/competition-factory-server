import { mocksEngine, syncEngine, tournamentEngine } from 'competition-factory';

import {
  buildTournamentProfile,
  closedLockQueue,
  lockHoldFromBytes,
  methodTriggers,
  PROFILE_CALIBRATION,
  RECOMMENDATION,
  TRIGGER_METHODS,
} from './tournamentProfile';

/**
 * Profiles for generated tournaments (mocksEngine; never a real record) at several sizes, the recommendation rule, and
 * the trigger table. The figures below are what the calibration predicts for these shapes; a change to the model or
 * the calibration that moves them should be deliberate.
 */

const NOW = Date.UTC(2027, 0, 4, 12);

function generate({
  drawSize,
  draws,
  courts,
  schedule = 'auto',
  complete = false,
  participantsCount,
}: {
  drawSize: number;
  draws: number;
  courts: number;
  /** auto: the factory's scheduler (dates and times, no courts); courts: first rounds placed on courts, in turn */
  schedule?: 'auto' | 'courts' | false;
  complete?: boolean;
  participantsCount?: number;
}) {
  const drawProfiles = Array.from({ length: draws }, (_, i) => ({ drawSize, drawId: `d${i}`, participantsCount }));
  const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
    startDate: '2027-01-04',
    endDate: '2027-01-08',
    drawProfiles,
    completeAllMatchUps: complete,
    venueProfiles: courts ? [{ courtsCount: courts, venueId: 'v1', startTime: '08:00', endTime: '20:00' }] : undefined,
    schedulingProfile:
      schedule === 'auto' && courts
        ? [
            {
              scheduleDate: '2027-01-04',
              venues: [{ venueId: 'v1', rounds: drawProfiles.map(({ drawId }) => ({ drawId, roundNumber: 1 })) }],
            },
          ]
        : undefined,
    autoSchedule: schedule === 'auto' && !!courts,
  });
  if (schedule === 'courts') {
    // what an operator's court assignments leave on the record (matchUp.schedule), without the scheduler's seconds
    const courtIds = tournamentRecord.venues[0].courts.map((court: any) => court.courtId);
    let next = 0;
    for (const event of tournamentRecord.events)
      for (const drawDefinition of event.drawDefinitions)
        for (const matchUp of drawDefinition.structures[0].matchUps)
          if (matchUp.roundNumber === 1)
            matchUp.schedule = { scheduledDate: '2027-01-04', courtId: courtIds[next++ % courtIds.length] };
  }
  return tournamentRecord;
}

// The large shapes take seconds to generate and schedule: each shape is generated once for the file.
const generated = new Map<string, any>();
function generateOnce(shape: { drawSize: number; draws: number; courts: number; schedule?: 'auto' | 'courts' }) {
  const key = `${shape.drawSize}|${shape.draws}|${shape.courts}|${shape.schedule}`;
  if (!generated.has(key)) generated.set(key, generate(shape));
  return generated.get(key);
}

/** The factory's own count of scorable matchUps, to falsify the profile's record walk. */
function factoryMatchUpCount(record: any) {
  tournamentEngine.setState(record);
  const { matchUps } = tournamentEngine.allTournamentMatchUps();
  return (matchUps ?? []).filter((matchUp: any) => matchUp.matchUpStatus !== 'BYE').length;
}

describe('profiles of generated tournaments', () => {
  const cases = [
    // drawSize, draws, courts, schedule → matchUps, scorers, basis, bytes range, recommendation
    {
      name: 'club: one 8-draw, no venue',
      drawSize: 8,
      draws: 1,
      courts: 0,
      schedule: 'auto',
      matchUps: 7,
      scorers: 1,
      basis: 'desk',
      bytes: [5e3, 3e4],
      kind: 'none',
    },
    {
      name: 'regional: 2 × 32 on 6 courts',
      drawSize: 32,
      draws: 2,
      courts: 6,
      schedule: 'auto',
      matchUps: 62,
      scorers: 6,
      basis: 'schedule',
      bytes: [4e4, 1.5e5],
      kind: 'none',
    },
    {
      name: 'national: 4 × 64 on 16 courts',
      drawSize: 64,
      draws: 4,
      courts: 16,
      schedule: 'auto',
      matchUps: 252,
      scorers: 16,
      basis: 'schedule',
      bytes: [1.5e5, 4e5],
      kind: 'none',
    },
    {
      name: 'large: 8 × 128 on 40 courts',
      drawSize: 128,
      draws: 8,
      courts: 40,
      schedule: 'courts',
      matchUps: 1016,
      scorers: 40,
      basis: 'schedule',
      bytes: [6e5, 1.3e6],
      kind: 'premium',
    },
    {
      name: 'slam: 16 × 128 on 60 courts',
      drawSize: 128,
      draws: 16,
      courts: 60,
      schedule: 'courts',
      matchUps: 2032,
      scorers: 60,
      basis: 'schedule',
      bytes: [1.3e6, 2.4e6],
      kind: 'lock-bound',
    },
  ] as const;

  it.each(cases)(
    '$name',
    { timeout: 120_000 },
    ({ drawSize, draws, courts, schedule, matchUps, scorers, basis, bytes, kind }) => {
      const record = generateOnce({ drawSize, draws, courts, schedule });
      const profile = buildTournamentProfile({ tournamentRecord: record, now: NOW, triggers: ['draws', 'dates'] });

      expect(profile.tournamentId).toBe(record.tournamentId);
      expect(profile.triggers).toEqual(['dates', 'draws']);
      expect(profile.lifecycleClass).toBe('live');
      expect(profile.events).toBe(draws);
      expect(profile.draws).toBe(draws);
      expect(profile.venues).toBe(courts ? 1 : 0);
      expect(profile.courts).toBe(courts);
      expect(profile.matchUps).toMatchObject({ total: matchUps, completed: 0, remaining: matchUps });
      expect(profile.matchUps.total).toBe(factoryMatchUpCount(record));
      expect(profile.expectedConcurrentScorers).toBe(scorers);
      expect(profile.scorerBasis).toBe(basis);
      expect(profile.recordBytes).toBe(Buffer.byteLength(JSON.stringify(record)));
      expect(profile.recordBytes).toBeGreaterThan(bytes[0]);
      expect(profile.recordBytes).toBeLessThan(bytes[1]);
      expect(profile.prediction.lockHoldBasis).toBe('record-size');
      expect(profile.prediction.lockHoldMs).toBeCloseTo(lockHoldFromBytes(profile.recordBytes), 0);
      expect(profile.recommendation.kind).toBe(kind);
      expect(profile.observed).toBeNull();
      if (courts) expect(profile.peakDay).toBe('2027-01-04');
    },
  );

  it('a larger tournament never predicts less load', { timeout: 120_000 }, () => {
    const profiles = cases.map(({ drawSize, draws, courts, schedule }) =>
      buildTournamentProfile({ tournamentRecord: generateOnce({ drawSize, draws, courts, schedule }), now: NOW }),
    );
    for (let i = 1; i < profiles.length; i += 1) {
      expect(profiles[i].prediction.cpuShare).toBeGreaterThanOrEqual(profiles[i - 1].prediction.cpuShare);
      expect(profiles[i].prediction.predictedAckMs).toBeGreaterThanOrEqual(profiles[i - 1].prediction.predictedAckMs);
    }
  });

  it('BYEs are not counted as matchUps anyone scores', () => {
    const record = generate({ drawSize: 32, draws: 1, courts: 4, participantsCount: 28, schedule: false as const });
    const profile = buildTournamentProfile({ tournamentRecord: record, now: NOW });
    expect(profile.matchUps.total).toBe(factoryMatchUpCount(record));
    expect(profile.matchUps.total).toBeLessThan(31);
    // no schedule: every court can carry a scorer
    expect(profile.scorerBasis).toBe('courts');
    expect(profile.expectedConcurrentScorers).toBe(4);
  });

  it('a finished tournament expects no scorers and recommends nothing', () => {
    const record = generate({ drawSize: 32, draws: 2, courts: 6, complete: true, schedule: false as const });
    const profile = buildTournamentProfile({ tournamentRecord: record, now: Date.UTC(2027, 1, 1) });
    expect(profile.lifecycleClass).toBe('archive');
    expect(profile.matchUps.remaining).toBe(0);
    expect(profile.matchUps.completed).toBe(62);
    expect(profile.expectedConcurrentScorers).toBe(0);
    expect(profile.scorerBasis).toBe('none');
    expect(profile.recommendation).toEqual({ kind: 'none', pool: null, reasons: ['no matchUps remain to be scored'] });
  });

  it('counts team ties\u2019 line matchUps', () => {
    const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
      drawProfiles: [{ drawSize: 4, eventType: 'TEAM' }],
    });
    const profile = buildTournamentProfile({ tournamentRecord, now: NOW });
    expect(profile.matchUps.total).toBe(factoryMatchUpCount(tournamentRecord));
    expect(profile.matchUps.total).toBeGreaterThan(3);
  });

  it('counts round robin groups\u2019 matchUps (structures nested in a structure)', () => {
    const { tournamentRecord }: any = mocksEngine.generateTournamentRecord({
      drawProfiles: [{ drawSize: 8, drawType: 'ROUND_ROBIN' }],
    });
    const profile = buildTournamentProfile({ tournamentRecord, now: NOW });
    expect(profile.matchUps.total).toBe(factoryMatchUpCount(tournamentRecord));
    expect(profile.matchUps.total).toBe(12);
  });

  it('reads a schedule written as time items (records from before matchUp.schedule)', () => {
    const matchUp = (id: string, courtId?: string) => ({
      matchUpId: id,
      matchUpStatus: 'TO_BE_PLAYED',
      timeItems: [
        { itemType: 'SCHEDULE.DATE', itemValue: '2027-01-03' },
        { itemType: 'SCHEDULE.DATE', itemValue: '2027-01-05' },
        ...(courtId ? [{ itemType: 'SCHEDULE.ASSIGNMENT.COURT', itemValue: courtId }] : []),
      ],
    });
    const record = {
      tournamentId: 't-legacy',
      startDate: '2027-01-04',
      endDate: '2027-01-08',
      venues: [{ venueId: 'v', courts: [{ courtId: 'c1' }, { courtId: 'c2' }, { courtId: 'c3' }] }],
      events: [
        {
          eventId: 'e',
          drawDefinitions: [
            {
              drawId: 'd',
              structures: [{ matchUps: [matchUp('m1', 'c1'), matchUp('m2', 'c1'), matchUp('m3', 'c2')] }],
            },
          ],
        },
      ],
    };
    const profile = buildTournamentProfile({ tournamentRecord: record, now: NOW });
    expect(profile.scheduledByDay).toEqual([{ date: '2027-01-05', matchUps: 3, remaining: 3, courtsInUse: 2 }]);
    expect(profile.expectedConcurrentScorers).toBe(2);
  });
});

describe('the lock model', () => {
  it('interpolates the Hecaton stringify+save curve', () => {
    expect(lockHoldFromBytes(0)).toBe(25);
    expect(lockHoldFromBytes(200_000)).toBe(70);
    expect(lockHoldFromBytes(1_000_000)).toBe(386);
    expect(lockHoldFromBytes(2_000_000)).toBe(571);
    expect(lockHoldFromBytes(600_000)).toBe(228);
    expect(lockHoldFromBytes(3_000_000)).toBe(756); // beyond the last point, on its slope
  });

  it('one scorer never waits; scorers with no think time serialise', () => {
    expect(closedLockQueue({ scorers: 1, holdMs: 100, thinkMs: 30_000 }).responseMs).toBe(100);
    const saturated = closedLockQueue({ scorers: 11, holdMs: 160, thinkMs: 0 });
    expect(saturated.responseMs).toBeCloseTo(11 * 160, 6);
    expect(saturated.utilisation).toBe(1);
    expect(saturated.scoresPerSecond).toBeCloseTo(1000 / 160, 6);
    expect(closedLockQueue({ scorers: 0, holdMs: 100, thinkMs: 0 })).toEqual({
      responseMs: 0,
      scoresPerSecond: 0,
      utilisation: 0,
    });
  });

  it('reproduces the Hecaton hot tournament: 11 courts on one record are lock-bound at ≈1.7 s', () => {
    const record = generate({ drawSize: 32, draws: 1, courts: 11, schedule: false as const });
    // the rig scores in a closed loop; 160 ms under the lock per score, observed
    const rollup = {
      windowHours: 168,
      mutations: 5000,
      peakHourMutations: 4000,
      totalElapsedMs: 5000 * 160,
      maxElapsedMs: 900,
      maxRecordBytes: 1_000_000,
    };
    const profile = buildTournamentProfile({
      tournamentRecord: record,
      rollup,
      now: NOW,
      calibration: { ...PROFILE_CALIBRATION, scoresPerCourtPerMinute: 60_000 },
    });
    expect(profile.expectedConcurrentScorers).toBe(11);
    expect(profile.prediction.lockHoldBasis).toBe('observed');
    expect(profile.prediction.lockHoldMs).toBe(160);
    expect(profile.prediction.predictedAckMs).toBeGreaterThan(1600);
    expect(profile.prediction.predictedAckMs).toBeLessThan(1800);
    expect(profile.recommendation.kind).toBe(RECOMMENDATION.LOCK_BOUND);
    expect(profile.recommendation.pool).toBeNull();
    expect(profile.recommendation.reasons.join(' ')).toMatch(/dedicated process will not shorten/);
  });
});

describe('the recommendation rule', () => {
  const base = generate({ drawSize: 32, draws: 1, courts: 8, schedule: false as const });

  it('premium: a large share of a process, the lock not yet a queue', () => {
    const profile = buildTournamentProfile({ tournamentRecord: base, recordBytes: 1_000_000, now: NOW });
    // 8 scorers at 2/min, 386 ms each: ≈10% — under the premium threshold
    expect(profile.recommendation.kind).toBe('none');
    expect(profile.prediction.cpuShare).toBeLessThan(PROFILE_CALIBRATION.premiumCpuShare);

    const busier = buildTournamentProfile({
      tournamentRecord: base,
      recordBytes: 1_000_000,
      now: NOW,
      calibration: { ...PROFILE_CALIBRATION, scoresPerCourtPerMinute: 6 },
    });
    expect(busier.prediction.cpuShare).toBeGreaterThanOrEqual(PROFILE_CALIBRATION.premiumCpuShare);
    expect(busier.prediction.lockUtilisation).toBeLessThan(PROFILE_CALIBRATION.lockBoundUtilisation);
    expect(busier.prediction.predictedAckMs).toBeLessThan(PROFILE_CALIBRATION.lockBoundAckMs);
    expect(busier.recommendation.kind).toBe('premium');
    expect(busier.recommendation.pool).toBe('premium');
    expect(busier.recommendation.reasons.join(' ')).toMatch(/placement override row/);
  });

  it('lock-bound on the predicted ack alone, even with the lock under the utilisation threshold', () => {
    // two scorers, a 1.2 s hold: the lock is rarely busy, but every score takes over a second
    const sparse = { ...base, venues: [{ venueId: 'v', courts: [{ courtId: 'a' }, { courtId: 'b' }] }] };
    const profile = buildTournamentProfile({ tournamentRecord: sparse, recordBytes: 5_000_000, now: NOW });
    expect(profile.prediction.lockUtilisation).toBeLessThan(PROFILE_CALIBRATION.lockBoundUtilisation);
    expect(profile.prediction.predictedAckMs).toBeGreaterThanOrEqual(PROFILE_CALIBRATION.lockBoundAckMs);
    expect(profile.recommendation.kind).toBe('lock-bound');
  });

  it('a busy lock whose scores barely wait is a CPU share (premium), not lock-bound', () => {
    // four scorers in a closed loop on a small record: the lock is busy, but a score waits less than it holds
    const small = { ...base, venues: [{ venueId: 'v', courts: [1, 2, 3, 4].map((n) => ({ courtId: `c${n}` })) }] };
    const profile = buildTournamentProfile({
      tournamentRecord: small,
      recordBytes: 20_000,
      now: NOW,
      calibration: { ...PROFILE_CALIBRATION, scoresPerCourtPerMinute: 600 },
    });
    expect(profile.prediction.lockUtilisation).toBeGreaterThanOrEqual(PROFILE_CALIBRATION.lockBoundUtilisation);
    expect(profile.prediction.queueWaitMs).toBeLessThan(profile.prediction.lockHoldMs);
    expect(profile.recommendation.kind).toBe('premium');

    // the same lock with twice the scorers: now they wait on each other
    const crowded = {
      ...base,
      venues: [{ venueId: 'v', courts: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ courtId: `c${n}` })) }],
    };
    const queued = buildTournamentProfile({
      tournamentRecord: crowded,
      recordBytes: 20_000,
      now: NOW,
      calibration: { ...PROFILE_CALIBRATION, scoresPerCourtPerMinute: 600 },
    });
    expect(queued.prediction.queueWaitMs).toBeGreaterThanOrEqual(queued.prediction.lockHoldMs);
    expect(queued.prediction.predictedAckMs).toBeLessThan(PROFILE_CALIBRATION.lockBoundAckMs);
    expect(queued.recommendation.kind).toBe('lock-bound');
  });

  it('the observed peak hour outranks a quieter prediction', () => {
    const rollup = {
      windowHours: 168,
      mutations: 20_000,
      peakHourMutations: 18_000, // 5/s
      totalElapsedMs: 20_000 * 120,
      maxElapsedMs: 600,
      maxRecordBytes: 400_000,
    };
    const profile = buildTournamentProfile({ tournamentRecord: base, rollup, now: NOW });
    expect(profile.observed).toMatchObject({ mutations: 20_000, meanElapsedMs: 120, peakMutationsPerSecond: 5 });
    expect(profile.prediction.lockUtilisation).toBeCloseTo(0.6, 3);
    expect(profile.recommendation.kind).toBe('premium');
    expect(profile.recommendation.reasons[0]).toMatch(/observed peak hour exceeds the prediction/);
  });

  it('too few observed mutations keep the size curve', () => {
    const rollup = {
      windowHours: 168,
      mutations: 5,
      peakHourMutations: 5,
      totalElapsedMs: 5000,
      maxElapsedMs: 1000,
      maxRecordBytes: 0,
    };
    const profile = buildTournamentProfile({ tournamentRecord: base, rollup, now: NOW });
    expect(profile.prediction.lockHoldBasis).toBe('record-size');
  });
});

describe('regeneration triggers', () => {
  it('every trigger method is a factory method (a renamed method would silently stop triggering)', () => {
    const methods = new Set(Object.keys(syncEngine as any));
    const all = Object.values(TRIGGER_METHODS).flat();
    expect(all.length).toBeGreaterThan(40);
    expect(all.filter((method) => !methods.has(method))).toEqual([]);
  });

  it('fires by kind, once per kind', () => {
    expect(
      methodTriggers([
        { method: 'setTournamentDates' },
        { method: 'addDrawDefinition' },
        { method: 'deleteDrawDefinitions' },
        { method: 'addEventEntries' },
        { method: 'assignMatchUpCourt' },
      ]).sort(),
    ).toEqual(['dates', 'draws', 'entries', 'schedule']);
  });

  it('scores never fire', () => {
    expect(
      methodTriggers([
        { method: 'setMatchUpStatus' },
        { method: 'setMatchUpState' },
        { method: 'addMatchUpEndTime' },
        { method: 'setMatchUpFormat' },
      ]),
    ).toEqual([]);
    expect(methodTriggers(undefined as any)).toEqual([]);
    expect(methodTriggers([null, {}, { method: 42 }])).toEqual([]);
  });
});
