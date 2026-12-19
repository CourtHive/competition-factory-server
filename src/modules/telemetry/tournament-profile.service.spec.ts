import { mocksEngine } from 'competition-factory';

import { readRollup, SIZE_TRIGGER, TournamentProfileService } from './tournament-profile.service';

/**
 * Regeneration triggers: which mutations mark a profile stale, the debounce and its ceiling, the size trigger, and
 * that nothing here can fail or slow a mutation. Pool and storage are mocks; the SQL runs for real in
 * tournamentProfile.e2e.spec.ts.
 */

const { tournamentRecord: record }: any = mocksEngine.generateTournamentRecord({
  startDate: '2027-01-04',
  endDate: '2027-01-08',
  drawProfiles: [{ drawSize: 16 }],
  venueProfiles: [{ courtsCount: 4 }],
});
const ID = record.tournamentId;

function makePool() {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM tournament_load_profile')) return { rows: [{ mutations: '0' }] };
      return { rows: [], rowCount: 1 };
    }),
  };
}

function makeStorage(found = true) {
  return {
    fetchTournamentRecords: vi.fn(async () => (found ? { success: true, tournamentRecords: { [ID]: record } } : {})),
  };
}

function makeService(pool: any, storage: any, env: Record<string, string> = {}) {
  vi.stubEnv('LOAD_PROFILE_BUILDER_ENABLED', env.LOAD_PROFILE_BUILDER_ENABLED ?? 'true');
  vi.stubEnv('LOAD_PROFILE_BUILDER_DEBOUNCE_MS', env.LOAD_PROFILE_BUILDER_DEBOUNCE_MS ?? '60000');
  vi.stubEnv('LOAD_PROFILE_BUILDER_MAX_WAIT_MS', env.LOAD_PROFILE_BUILDER_MAX_WAIT_MS ?? '600000');
  const service = new TournamentProfileService(pool, storage);
  vi.unstubAllEnvs();
  return service;
}

const inserts = (pool: any) =>
  pool.query.mock.calls.filter(([sql]: [string]) => sql.includes('INSERT INTO tournament_profile'));

describe('TournamentProfileService', () => {
  let pool: ReturnType<typeof makePool>;
  let storage: ReturnType<typeof makeStorage>;
  let service: TournamentProfileService;

  beforeEach(() => {
    vi.useFakeTimers().setSystemTime(new Date('2027-01-04T10:00:00Z'));
    pool = makePool();
    storage = makeStorage();
  });

  afterEach(() => {
    service?.onModuleDestroy();
    vi.useRealTimers();
  });

  describe('off by default', () => {
    it('is disabled unless LOAD_PROFILE_BUILDER_ENABLED=true, and then notes, builds and stores nothing', async () => {
      service = makeService(pool, storage, { LOAD_PROFILE_BUILDER_ENABLED: '' });
      expect(service.isEnabled).toBe(false);
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'addDrawDefinition' }] });
      expect(service.pendingTriggers()).toEqual({});
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(await service.drain()).toBe(0);
      expect(pool.query).not.toHaveBeenCalled();
      expect(storage.fetchTournamentRecords).not.toHaveBeenCalled();
    });

    it('refuses to store a manual rebuild while off, but still computes one to return', async () => {
      service = makeService(pool, storage, { LOAD_PROFILE_BUILDER_ENABLED: 'false' });
      const stored = await service.regenerate(ID);
      expect(stored.error).toMatch(/LOAD_PROFILE_BUILDER_ENABLED is off/);
      expect(inserts(pool)).toHaveLength(0);
      const computed = await service.regenerate(ID, ['manual'], { save: false });
      expect(computed.profile?.tournamentId).toBe(ID);
      expect(computed.error).toBeUndefined();
    });
  });

  describe('triggers', () => {
    beforeEach(() => {
      service = makeService(pool, storage);
    });

    it('scores never mark a profile stale', () => {
      for (let i = 0; i < 100; i += 1)
        service.noteMutation({ tournamentId: ID, methods: [{ method: 'setMatchUpStatus' }], recordBytes: 200_000 });
      expect(service.pendingTriggers()).toEqual({});
    });

    it('dates, draws, entries and schedule changes do, accumulated per tournament', () => {
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'setTournamentDates' }] });
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'deleteDrawDefinitions' }] });
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'addEventEntries' }, { method: 'addCourts' }] });
      service.noteMutation({ tournamentId: 'other', methods: [{ method: 'addDrawDefinition' }] });
      expect(service.pendingTriggers()).toEqual({
        [ID]: ['dates', 'draws', 'entries', 'schedule'],
        other: ['draws'],
      });
      // marking is all a trigger does: no read, no write
      expect(pool.query).not.toHaveBeenCalled();
      expect(storage.fetchTournamentRecords).not.toHaveBeenCalled();
    });

    it('size: first sight is a baseline; a large change fires; a small or partial one does not', () => {
      const note = (recordBytes: number, partial = false) =>
        service.noteMutation({ tournamentId: ID, methods: [{ method: 'setMatchUpStatus' }], recordBytes, partial });
      note(400_000);
      expect(service.pendingTriggers()).toEqual({});
      note(480_000); // +20%
      note(5_000_000, true); // a partial save's bytes are not the record's
      note(0);
      expect(service.pendingTriggers()).toEqual({});
      note(520_000); // +30%, +120 KB
      expect(service.pendingTriggers()).toEqual({ [ID]: [SIZE_TRIGGER] });
    });

    it('size: a small record\u2019s relative jump under 50 KB does not fire', () => {
      const note = (recordBytes: number) =>
        service.noteMutation({ tournamentId: ID, methods: [{ method: 'setMatchUpStatus' }], recordBytes });
      note(20_000);
      note(60_000); // +200%, but +40 KB
      expect(service.pendingTriggers()).toEqual({});
    });

    it('never throws, whatever it is handed', () => {
      expect(() => service.noteMutation(undefined as any)).not.toThrow();
      expect(() => service.noteMutation({ tournamentId: ID, methods: null as any })).not.toThrow();
      expect(() => service.noteMutation({ tournamentId: ID, methods: [null, 7] as any })).not.toThrow();
      expect(service.pendingTriggers()).toEqual({});
    });
  });

  describe('debounced rebuilds, off the mutation path', () => {
    beforeEach(() => {
      service = makeService(pool, storage);
    });

    it('rebuilds once after the quiet period, from the stored record and the rollup, and stores it', async () => {
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'addDrawDefinition' }] });
      await vi.advanceTimersByTimeAsync(55_000);
      expect(inserts(pool)).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(storage.fetchTournamentRecords).toHaveBeenCalledTimes(1);
      expect(storage.fetchTournamentRecords).toHaveBeenCalledWith({ tournamentIds: [ID] });
      const [insert] = inserts(pool);
      expect(insert).toBeDefined();
      const [, params] = insert;
      expect(params[0]).toBe(ID);
      expect(params[4]).toBe('none');
      expect(JSON.parse(params[7])).toMatchObject({ tournamentId: ID, triggers: ['draws'], courts: 4 });
      expect(service.pendingTriggers()).toEqual({});
      expect(service.getStatus()).toMatchObject({ generated: 1, failures: 0, pending: 0 });
    });

    it('further triggers push the rebuild back, but never past the max wait', async () => {
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'assignMatchUpCourt' }] });
      // an operator scheduling without pause: a trigger every 30 s for 12 minutes
      for (let i = 0; i < 24; i += 1) {
        await vi.advanceTimersByTimeAsync(30_000);
        service.noteMutation({ tournamentId: ID, methods: [{ method: 'assignMatchUpCourt' }] });
        if (i === 10) expect(inserts(pool)).toHaveLength(0); // 5.5 min: still debounced
      }
      // rebuilt at the 10-minute ceiling, then debounced again from the next trigger
      expect(inserts(pool)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(70_000);
      expect(inserts(pool)).toHaveLength(2);
    });

    it('a rebuild resets the size baseline to the profiled size', async () => {
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'setMatchUpStatus' }], recordBytes: 10_000_000 });
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'addDrawDefinition' }] });
      await vi.advanceTimersByTimeAsync(65_000);
      expect(inserts(pool)).toHaveLength(1);
      // the record is far smaller than the first-sight baseline; after the rebuild its own size is the baseline
      const profiled = JSON.parse(inserts(pool)[0][1][7]).recordBytes;
      service.noteMutation({
        tournamentId: ID,
        methods: [{ method: 'setMatchUpStatus' }],
        recordBytes: profiled + 1000,
      });
      expect(service.pendingTriggers()).toEqual({});
    });

    it('a failed rebuild is counted and reported, never thrown', async () => {
      pool.query.mockRejectedValueOnce(new Error('relation "tournament_load_profile" does not exist'));
      service.noteMutation({ tournamentId: ID, methods: [{ method: 'addDrawDefinition' }] });
      await vi.advanceTimersByTimeAsync(65_000);
      expect(service.getStatus()).toMatchObject({ generated: 0, failures: 1 });
      expect(service.getStatus().lastError).toMatch(/does not exist/);
    });

    it('a tournament that is gone is skipped', async () => {
      service.onModuleDestroy();
      storage = makeStorage(false);
      service = makeService(pool, storage);
      expect(await service.regenerate(ID)).toEqual({ error: 'Tournament not found' });
      expect(inserts(pool)).toHaveLength(0);
    });

    it('drains at most four per tick, one at a time', async () => {
      for (let i = 0; i < 10; i += 1)
        service.noteMutation({ tournamentId: `t-${i}`, methods: [{ method: 'addEvent' }] });
      vi.setSystemTime(Date.now() + 61_000);
      let inFlight = 0;
      let maxInFlight = 0;
      storage.fetchTournamentRecords.mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return {} as any;
      });
      await service.drain();
      expect(storage.fetchTournamentRecords).toHaveBeenCalledTimes(4);
      expect(maxInFlight).toBe(1);
      expect(Object.keys(service.pendingTriggers())).toHaveLength(6);
    });
  });
});

describe('readRollup', () => {
  it('reads nothing as null, and numbers from the numeric strings pg returns', async () => {
    const empty = { query: vi.fn(async () => ({ rows: [{ mutations: '0' }] })) };
    expect(await readRollup(empty as any, 't', 24)).toBeNull();
    const row = {
      mutations: '120',
      peak_hour_mutations: '90',
      total_elapsed_ms: '6000',
      max_elapsed_ms: '400',
      max_record_bytes: '800000',
    };
    const full = { query: vi.fn(async () => ({ rows: [row] })) };
    expect(await readRollup(full as any, 't', 24)).toEqual({
      windowHours: 24,
      mutations: 120,
      peakHourMutations: 90,
      totalElapsedMs: 6000,
      maxElapsedMs: 400,
      maxRecordBytes: 800_000,
    });
  });
});
