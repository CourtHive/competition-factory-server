/**
 * Per-tournament profile (CFS hive scale program 3.1, Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md): what a tournament
 * is (size, events, draws, matchUps, courts, schedule), what it has done (the `tournament_load_profile` rollup,
 * migration 043) and what it is predicted to do at its peak, with a placement RECOMMENDATION.
 *
 * RECOMMENDS, NEVER PLACES. Automatic promotion is off (CA, 2026-12-12). An administrator approves a recommendation by
 * writing the placement override row (migration 074, src/scripts/routing/placement.mjs); nothing here writes one.
 *
 * TWO DIFFERENT LIMITS, AND ONLY ONE OF THEM IS A PLACEMENT PROBLEM. Every mutation of a tournament runs under that
 * tournament's lock (tournamentMutex.ts), so a tournament's own work is serial:
 *
 *   - CPU share: the fraction of one process the tournament's work takes. A large share crowds the other tournaments
 *     on a shared process; a premium (or dedicated) placement gives it room and shields them.
 *   - Lock queue: concurrent scorers × the time each score holds the lock. When scorers arrive faster than the lock
 *     drains, they wait on EACH OTHER, and no placement changes that: Hecaton measured a hot tournament at p99
 *     ≈1.5 s on a shared process and on a dedicated one alike. The remedy is less time under the lock per score
 *     (sharded and partial saves, a smaller record) or fewer concurrent writers, and the recommendation says so.
 *
 * Pure: a function of the record, the rollup, `now` and the calibration. No storage, no clock of its own.
 */
import { classifyTournament, LifecycleClass } from './lifecycleClass';

export const PROFILE_VERSION = 1;

export const RECOMMENDATION = {
  NONE: 'none',
  PREMIUM: 'premium',
  LOCK_BOUND: 'lock-bound',
} as const;

export type RecommendationKind = (typeof RECOMMENDATION)[keyof typeof RECOMMENDATION];

/**
 * Calibration, from Hecaton (Mentat TASKS "CFS hive scale program"):
 *   - stringify+save p50 70 / 386 / 571 ms at 200 KB / 1 MB / 2 MB, whole-record saves: the per-score lock hold curve
 *     below, with a small floor for the engine's own work on a tiny record. Sharding cuts this, which is why an
 *     observed mean (the rollup measures the work inside the lock, not the wait for it) replaces the curve once there
 *     are enough samples.
 *   - 11 courts scored at once on one tournament: ack p50 ≈1.7–1.8 s, p99 2.0–2.5 s, against 0.25–0.35 s spread over
 *     tournaments. The closed-queue model below reproduces that order (11 scorers × ≈0.16 s each).
 *
 * `scoresPerCourtPerMinute` is the rate one court's scorer sends: 2/min is point-by-point tennis (a point every
 * 25–40 s); game-level scoring is a fraction of it. The Hecaton rig sends far faster (a closed loop with no think
 * time); compare with it by raising the rate (the profile script's --scores-per-court-per-minute).
 */
export const PROFILE_CALIBRATION = {
  /** [record bytes, lock hold ms per score] — linear between points, extended on the last segment's slope */
  lockHoldCurve: [
    [0, 25],
    [200_000, 70],
    [1_000_000, 386],
    [2_000_000, 571],
  ] as ReadonlyArray<readonly [number, number]>,
  scoresPerCourtPerMinute: 2,
  /** observed mean lock time replaces the size curve from this many mutations in the rollup window */
  observedMinMutations: 20,
  rollupHours: 24 * 7,
  /** premium from this fraction of one process */
  premiumCpuShare: 0.25,
  /**
   * lock-bound from this predicted ack, or from this lock utilisation when a score also waits at least as long as it
   * holds the lock (a busy lock whose scores barely wait is a CPU share, not a queue)
   */
  lockBoundUtilisation: 0.7,
  lockBoundAckMs: 1000,
  /** scheduledByDay keeps at most this many days (a league can span months) */
  maxScheduleDays: 90,
};

export type ProfileCalibration = typeof PROFILE_CALIBRATION;

/** The 043 rollup for one tournament over a trailing window (see TournamentProfileService.readRollup). */
export interface LoadRollup {
  windowHours: number;
  mutations: number;
  /** the busiest hour bucket's mutation count */
  peakHourMutations: number;
  totalElapsedMs: number;
  maxElapsedMs: number;
  maxRecordBytes: number;
}

export interface ScheduledDay {
  date: string;
  matchUps: number;
  remaining: number;
  /** distinct courts assigned that day, plus scheduled matchUps without a court (capped at the courts available) */
  courtsInUse: number;
}

export type ScorerBasis = 'schedule' | 'courts' | 'desk' | 'none';

export interface TournamentProfile {
  profileVersion: number;
  tournamentId: string;
  generatedAt: string;
  triggers: string[];
  lifecycleClass: LifecycleClass;
  startDate: string | null;
  endDate: string | null;
  recordBytes: number;
  events: number;
  draws: number;
  venues: number;
  courts: number;
  matchUps: { total: number; completed: number; remaining: number; scheduled: number };
  scheduledByDay: ScheduledDay[];
  peakDay: string | null;
  expectedConcurrentScorers: number;
  scorerBasis: ScorerBasis;
  observed: (LoadRollup & { meanElapsedMs: number | null; peakMutationsPerSecond: number }) | null;
  prediction: {
    lockHoldMs: number;
    lockHoldBasis: 'observed' | 'record-size';
    scoresPerCourtPerMinute: number;
    /** throughput at peak; the lock caps it at 1000 / lockHoldMs */
    scoresPerSecond: number;
    /** fraction of the time the tournament's lock is held at peak (predicted, or observed when higher) */
    lockUtilisation: number;
    /**
     * fraction of one process at peak; an upper bound, because the lock hold includes the save's wait on Postgres,
     * which is not CPU. Also the tournament's weight for bounded-load placement (routing design §4.3).
     */
    cpuShare: number;
    /** time a score waits for the lock at peak, and wait + hold */
    queueWaitMs: number;
    predictedAckMs: number;
  };
  recommendation: { kind: RecommendationKind; pool: 'premium' | null; reasons: string[] };
}

// statuses after which a matchUp takes no more scores
const FINISHED_STATUSES = new Set([
  'ABANDONED',
  'BYE',
  'CANCELLED',
  'COMPLETED',
  'DEAD_RUBBER',
  'DEFAULTED',
  'DOUBLE_DEFAULT',
  'DOUBLE_WALKOVER',
  'NOT_PLAYED',
  'RETIRED',
  'WALKOVER',
]);

const SCHEDULED_DATE = 'SCHEDULE.DATE';
const ASSIGN_COURT = 'SCHEDULE.ASSIGNMENT.COURT';

/** Latest value of a time item, for records written before schedules moved onto `matchUp.schedule`. */
function latestTimeItem(matchUp: any, itemType: string): string | undefined {
  const items = Array.isArray(matchUp?.timeItems) ? matchUp.timeItems : [];
  let value: string | undefined;
  for (const item of items) if (item?.itemType === itemType && item.itemValue) value = String(item.itemValue);
  return value;
}

function scheduleOf(matchUp: any): { date?: string; courtId?: string } {
  const schedule = matchUp?.schedule;
  const date = schedule?.scheduledDate ?? latestTimeItem(matchUp, SCHEDULED_DATE);
  const courtId = schedule?.courtId ?? latestTimeItem(matchUp, ASSIGN_COURT);
  return { date: typeof date === 'string' ? date.slice(0, 10) : undefined, courtId };
}

/** Every matchUp a scorer can score: structure matchUps (round robin groups included) and team ties' line matchUps. */
function* matchUpsOf(record: any): Generator<any> {
  for (const event of record?.events ?? []) {
    for (const drawDefinition of event?.drawDefinitions ?? []) {
      const structures: any[] = [...(drawDefinition?.structures ?? [])];
      while (structures.length) {
        const structure = structures.pop();
        if (Array.isArray(structure?.structures)) structures.push(...structure.structures);
        for (const matchUp of structure?.matchUps ?? []) {
          yield matchUp;
          for (const tieMatchUp of matchUp?.tieMatchUps ?? []) yield tieMatchUp;
        }
      }
    }
  }
}

const isFinished = (matchUp: any) => FINISHED_STATUSES.has(matchUp?.matchUpStatus) || !!matchUp?.winningSide;

/** Lock hold per score from record bytes: linear between calibration points, the last slope beyond them. */
export function lockHoldFromBytes(bytes: number, curve = PROFILE_CALIBRATION.lockHoldCurve): number {
  const size = Math.max(0, bytes || 0);
  for (let i = 1; i < curve.length; i += 1) {
    const [x0, y0] = curve[i - 1];
    const [x1, y1] = curve[i];
    if (size <= x1 || i === curve.length - 1) return y0 + ((size - x0) * (y1 - y0)) / (x1 - x0);
  }
  return curve[0][1];
}

/**
 * The tournament's lock as a closed queue: `scorers` clients, each sending a score `thinkMs` after its last ack, one
 * server (the lock) holding each score for `holdMs`. Exact mean value analysis; at saturation the response tends to
 * scorers × hold − think, the Hecaton shape (11 scorers serialised on one tournament).
 */
export function closedLockQueue({ scorers, holdMs, thinkMs }: { scorers: number; holdMs: number; thinkMs: number }) {
  let queue = 0;
  let responseMs = 0;
  let throughputPerMs = 0;
  for (let k = 1; k <= scorers; k += 1) {
    responseMs = holdMs * (1 + queue);
    throughputPerMs = k / (responseMs + thinkMs);
    queue = throughputPerMs * responseMs;
  }
  return {
    responseMs: scorers ? responseMs : 0,
    scoresPerSecond: throughputPerMs * 1000,
    utilisation: Math.min(1, throughputPerMs * holdMs),
  };
}

function scheduleShape(record: any, courts: number, maxDays: number) {
  const byDay = new Map<string, { matchUps: number; remaining: number; courtIds: Set<string>; unassigned: number }>();
  let total = 0;
  let completed = 0;
  let scheduled = 0;
  for (const matchUp of matchUpsOf(record)) {
    // a BYE is never played: not a matchUp anyone scores
    if (matchUp?.matchUpStatus === 'BYE') continue;
    total += 1;
    const finished = isFinished(matchUp);
    if (finished) completed += 1;
    const { date, courtId } = scheduleOf(matchUp);
    if (!date) continue;
    scheduled += 1;
    const day = byDay.get(date) ?? { matchUps: 0, remaining: 0, courtIds: new Set<string>(), unassigned: 0 };
    day.matchUps += 1;
    if (!finished) day.remaining += 1;
    if (courtId) day.courtIds.add(courtId);
    else day.unassigned += 1;
    byDay.set(date, day);
  }

  const days: ScheduledDay[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, day]) => {
      const inUse = day.courtIds.size + day.unassigned;
      return {
        date,
        matchUps: day.matchUps,
        remaining: day.remaining,
        courtsInUse: courts ? Math.min(inUse, courts) : inUse,
      };
    });
  const peak = days.reduce<ScheduledDay | null>(
    (best, day) => (!best || day.courtsInUse > best.courtsInUse ? day : best),
    null,
  );
  return {
    matchUps: { total, completed, remaining: total - completed, scheduled },
    days: days.length > maxDays ? days.filter((day) => day.date >= (peak?.date ?? '')).slice(0, maxDays) : days,
    peak,
  };
}

function countCourts(record: any): { venues: number; courts: number } {
  const venues: any[] = Array.isArray(record?.venues) ? record.venues : [];
  return { venues: venues.length, courts: venues.reduce((sum, venue) => sum + (venue?.courts?.length ?? 0), 0) };
}

const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

export function buildTournamentProfile({
  tournamentRecord,
  rollup,
  recordBytes,
  triggers = [],
  now = Date.now(),
  calibration = PROFILE_CALIBRATION,
}: {
  tournamentRecord: any;
  rollup?: LoadRollup | null;
  /** serialised size of the record; computed here when not given */
  recordBytes?: number;
  triggers?: string[];
  now?: number;
  calibration?: ProfileCalibration;
}): TournamentProfile {
  const record = tournamentRecord ?? {};
  const bytes = recordBytes ?? Buffer.byteLength(JSON.stringify(record));
  const events: any[] = Array.isArray(record.events) ? record.events : [];
  const draws = events.reduce((sum, event) => sum + (event?.drawDefinitions?.length ?? 0), 0);
  const { venues, courts } = countCourts(record);
  const shape = scheduleShape(record, courts, calibration.maxScheduleDays);

  // Expected concurrent scorers: courts in use on the busiest scheduled day; without a schedule every court can
  // carry a scorer; without courts the desk enters results alone.
  let scorerBasis: ScorerBasis = 'none';
  let scorers = 0;
  if (shape.matchUps.remaining > 0) {
    if (shape.peak?.courtsInUse) {
      scorerBasis = 'schedule';
      scorers = shape.peak.courtsInUse;
    } else if (courts) {
      scorerBasis = 'courts';
      scorers = Math.min(courts, shape.matchUps.remaining);
    } else {
      scorerBasis = 'desk';
      scorers = 1;
    }
  }

  const observedMean = rollup?.mutations ? rollup.totalElapsedMs / rollup.mutations : null;
  const useObserved = !!rollup && observedMean !== null && rollup.mutations >= calibration.observedMinMutations;
  const lockHoldMs = useObserved ? (observedMean as number) : lockHoldFromBytes(bytes, calibration.lockHoldCurve);
  const thinkMs = 60_000 / calibration.scoresPerCourtPerMinute;
  const queue = closedLockQueue({ scorers, holdMs: lockHoldMs, thinkMs });
  const peakMutationsPerSecond = rollup ? rollup.peakHourMutations / 3600 : 0;
  const observedUtilisation = Math.min(1, (peakMutationsPerSecond * lockHoldMs) / 1000);
  const lockUtilisation = Math.max(queue.utilisation, observedUtilisation);

  const lifecycleClass = classifyTournament(record, now);
  const prediction = {
    lockHoldMs: round(lockHoldMs, 1),
    lockHoldBasis: (useObserved ? 'observed' : 'record-size') as 'observed' | 'record-size',
    scoresPerCourtPerMinute: calibration.scoresPerCourtPerMinute,
    scoresPerSecond: round(queue.scoresPerSecond),
    lockUtilisation: round(lockUtilisation),
    cpuShare: round(lockUtilisation),
    queueWaitMs: round(Math.max(0, queue.responseMs - lockHoldMs), 1),
    predictedAckMs: round(queue.responseMs, 1),
  };

  const profile: TournamentProfile = {
    profileVersion: PROFILE_VERSION,
    tournamentId: record.tournamentId,
    generatedAt: new Date(now).toISOString(),
    triggers: [...triggers].sort(),
    lifecycleClass,
    startDate: record.startDate ?? null,
    endDate: record.endDate ?? null,
    recordBytes: bytes,
    events: events.length,
    draws,
    venues,
    courts,
    matchUps: shape.matchUps,
    scheduledByDay: shape.days,
    peakDay: shape.peak?.date ?? null,
    expectedConcurrentScorers: scorers,
    scorerBasis,
    observed: rollup
      ? {
          ...rollup,
          meanElapsedMs: observedMean === null ? null : round(observedMean, 1),
          peakMutationsPerSecond: round(peakMutationsPerSecond, 4),
        }
      : null,
    prediction,
    recommendation: { kind: RECOMMENDATION.NONE, pool: null, reasons: [] },
  };
  profile.recommendation = recommend(profile, calibration, observedUtilisation > queue.utilisation);
  return profile;
}

/**
 * The rule:
 *   1. Nothing left to score (or no scorers expected) → none.
 *   2. Lock-bound — predicted ack ≥ lockBoundAckMs, or lock utilisation ≥ lockBoundUtilisation with the wait for the
 *      lock at least the hold itself (queueing at least doubles each ack) → `lock-bound`, pool
 *      null: the scorers queue on the tournament's own lock and a dedicated process does not shorten that queue.
 *   3. CPU share ≥ premiumCpuShare → `premium`: it takes enough of a shared process to crowd its neighbours.
 *   4. Otherwise none.
 * Archive tournaments are profiled like any other: the class is reported, and a recommendation on an archive
 * tournament that is still taking scores is the date contradiction the lifecycle classifier exists to surface.
 */
export function recommend(
  profile: Pick<TournamentProfile, 'matchUps' | 'expectedConcurrentScorers' | 'prediction' | 'lifecycleClass'>,
  calibration: ProfileCalibration = PROFILE_CALIBRATION,
  observedDrives = false,
): TournamentProfile['recommendation'] {
  const { prediction, expectedConcurrentScorers: scorers } = profile;
  if (!profile.matchUps.remaining || !scorers)
    return { kind: RECOMMENDATION.NONE, pool: null, reasons: ['no matchUps remain to be scored'] };

  const load =
    `${scorers} concurrent scorer(s) at ${prediction.scoresPerCourtPerMinute}/min, ` +
    `${prediction.lockHoldMs} ms under the lock per score (${prediction.lockHoldBasis})` +
    (observedDrives ? '; the observed peak hour exceeds the prediction and is used' : '');

  const lockBound =
    prediction.predictedAckMs >= calibration.lockBoundAckMs ||
    (prediction.lockUtilisation >= calibration.lockBoundUtilisation && prediction.queueWaitMs >= prediction.lockHoldMs);
  if (lockBound)
    return {
      kind: RECOMMENDATION.LOCK_BOUND,
      pool: null,
      reasons: [
        `${load}: lock ${Math.round(prediction.lockUtilisation * 100)}% busy, predicted ack ` +
          `${Math.round(prediction.predictedAckMs)} ms (${Math.round(prediction.queueWaitMs)} ms waiting on its own lock)`,
        'lock-bound: the scorers queue on this tournament\u2019s lock, and a dedicated process will not shorten that ' +
          'queue (Hecaton: p99 \u22481.5 s shared or dedicated)',
        'remedy: less time under the lock per score (sharded and partial saves, a smaller record) or fewer ' +
          'concurrent writers; a premium placement only shields the other tournaments on its process',
      ],
    };

  if (prediction.cpuShare >= calibration.premiumCpuShare)
    return {
      kind: RECOMMENDATION.PREMIUM,
      pool: 'premium',
      reasons: [
        `${load}: \u2248${Math.round(prediction.cpuShare * 100)}% of one process at peak, enough to crowd a shared ` +
          `process (threshold ${Math.round(calibration.premiumCpuShare * 100)}%)`,
        'approve by writing a placement override row (src/scripts/routing/placement.mjs); nothing is applied ' +
          'automatically',
      ],
    };

  return {
    kind: RECOMMENDATION.NONE,
    pool: null,
    reasons: [`${load}: \u2248${Math.round(prediction.cpuShare * 100)}% of one process at peak`],
  };
}

/**
 * Regeneration triggers by factory method: a mutation whose methods change dates, draws, entries or the courts and
 * schedule that the expected-scorer count is read from. Scores (setMatchUpStatus and friends) are never triggers;
 * the size trigger (TournamentProfileService) covers what these miss.
 */
export const TRIGGER_METHODS: Record<string, string[]> = {
  dates: [
    'setTournamentDates',
    'setTournamentStartDate',
    'setTournamentEndDate',
    'setEventDates',
    'setEventStartDate',
    'setEventEndDate',
  ],
  draws: [
    'addDrawDefinition',
    'deleteDrawDefinitions',
    'resetDrawDefinition',
    'pruneDrawDefinition',
    'addEvent',
    'deleteEvents',
    'addGeneratedEvents',
    'deleteFlightAndFlightDraw',
    'deleteFlightProfileAndFlightDraws',
  ],
  entries: [
    'addEventEntries',
    'removeEventEntries',
    'addEventEntryPairs',
    'destroyPairEntry',
    'destroyPairEntries',
    'addDrawEntries',
    'removeDrawEntries',
    'modifyEntriesStatus',
    'addParticipant',
    'addParticipants',
    'deleteParticipants',
    'mergeParticipants',
  ],
  schedule: [
    'addVenue',
    'deleteVenue',
    'deleteVenues',
    'addCourt',
    'addCourts',
    'deleteCourt',
    'deleteCourts',
    'disableCourts',
    'enableCourts',
    'disableVenues',
    'enableVenues',
    'modifyCourtAvailability',
    'scheduleMatchUps',
    'scheduleProfileRounds',
    'bulkScheduleMatchUps',
    'bulkScheduleTournamentMatchUps',
    'bulkRescheduleMatchUps',
    'proAutoSchedule',
    'clearScheduledMatchUps',
    'applyScheduleScenario',
    'addMatchUpScheduleItems',
    'addMatchUpScheduledDate',
    'assignMatchUpCourt',
  ],
};

const TRIGGER_BY_METHOD = new Map<string, string>(
  Object.entries(TRIGGER_METHODS).flatMap(([trigger, methods]) => methods.map((method) => [method, trigger])),
);

/** The trigger kinds a mutation's methods fire: one map lookup per method. */
export function methodTriggers(methods: any[]): string[] {
  const fired = new Set<string>();
  for (const entry of methods ?? []) {
    const trigger = TRIGGER_BY_METHOD.get(entry?.method);
    if (trigger) fired.add(trigger);
  }
  return [...fired];
}
