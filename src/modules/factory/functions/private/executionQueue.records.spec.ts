import { jsonbRoundTrip } from '../../../../tests/helpers/jsonbRoundTrip';
import { defined } from '../../../../tests/helpers/defined';
import { mocksEngine, tournamentEngineAsync, factoryConstants } from 'competition-factory';
import { executionQueue } from './executionQueue';

import type { TournamentStorageService } from 'src/storage/tournament-storage.service';

/**
 * The mutation path works on the fetched records themselves: one copy for the rollback snapshot
 * (the factory's), none for loading, saving or projecting. Storage hands every fetch its own
 * objects (ITournamentStorage.fetchTournamentRecords), which is what makes that safe.
 */

const { tournamentRecord: template } = mocksEngine.generateTournamentRecord({
  eventProfiles: [{ eventName: 'E', drawProfiles: [{ drawSize: 4 }] }],
});
const tournamentId = template.tournamentId;

function storage(records = () => ({ [tournamentId]: structuredClone(template) })) {
  const fetched: Record<string, any>[] = [];
  return {
    fetched,
    fetchTournamentRecords: vi.fn(async () => {
      const tournamentRecords = records();
      fetched.push(tournamentRecords);
      return { success: true, tournamentRecords };
    }),
    saveTournamentRecords: vi.fn<(params: { tournamentRecords: Record<string, any> }) => Promise<{ success: boolean }>>(
      async () => ({ success: true }),
    ),
  };
}

const run = (payload: any, persisted: ReturnType<typeof storage>, services?: any) =>
  executionQueue(payload, services, persisted as unknown as TournamentStorageService);

afterEach(() => vi.restoreAllMocks());

it('saves the fetched record itself, mutated, without copying it', async () => {
  const persisted = storage();
  const result: any = await run(
    {
      tournamentIds: [tournamentId],
      methods: [{ method: 'setTournamentName', params: { tournamentName: 'Borrowed' } }],
    },
    persisted,
  );
  expect(result.success).toBe(true);

  const fetchedRecord = persisted.fetched[0][tournamentId];
  const saved = persisted.saveTournamentRecords.mock.calls[0][0];
  expect(saved.tournamentRecords[tournamentId]).toBe(fetchedRecord);
  expect(fetchedRecord.tournamentName).toBe('Borrowed');
});

it('saves nothing when the queue is rolled back', async () => {
  const persisted = storage();
  const result: any = await run(
    {
      tournamentIds: [tournamentId],
      rollbackOnError: true,
      methods: [
        { method: 'setTournamentName', params: { tournamentName: 'Discarded' } },
        { method: 'setTournamentDates', params: { startDate: 'not a date' } },
      ],
    },
    persisted,
  );
  expect(result.rolledBack).toBe(true);
  expect(persisted.saveTournamentRecords).not.toHaveBeenCalled();
});

it('refuses records whose keys are not their tournamentIds, as setState did', async () => {
  const persisted = storage(() => ({ wrongKey: structuredClone(template) }));
  const result: any = await run(
    { tournamentIds: ['wrongKey'], methods: [{ method: 'setTournamentName', params: { tournamentName: 'X' } }] },
    persisted,
  );
  expect(result.error).toEqual(factoryConstants.errorConditionConstants.INVALID_RECORDS);
  expect(persisted.saveTournamentRecords).not.toHaveBeenCalled();
});

it('projects a new draw from the saved record without loading a copy per draw', async () => {
  const withoutDraw = () => {
    const record = structuredClone(template);
    defined(record.events)[0].drawDefinitions = [];
    return { [tournamentId]: record };
  };
  const drawDefinition = structuredClone(defined(defined(template.events)[0].drawDefinitions)[0]);
  const eventId = defined(template.events)[0].eventId;

  const persisted = storage(withoutDraw);
  const projectionOutbox = {
    isEnabled: true,
    enqueue: vi.fn(async () => undefined),
    requestParticipantDocuments: vi.fn(async () => undefined),
  };
  const setState = vi.spyOn(tournamentEngineAsync, 'setState');

  const result: any = await run(
    { tournamentIds: [tournamentId], methods: [{ method: 'addDrawDefinition', params: { drawDefinition, eventId } }] },
    persisted,
    { projectionOutbox },
  );
  expect(result.success).toBe(true);
  expect(setState).not.toHaveBeenCalled();

  const deltas = (projectionOutbox.enqueue.mock.calls[0] as any)[0];
  const matchUpRows = deltas.filter((delta) => delta.table === 'match_ups');
  expect(matchUpRows).toHaveLength(3); // a draw of 4: two semifinals and a final
  expect(matchUpRows.every((delta) => delta.tournamentId === tournamentId)).toBe(true);
  // a draw changes no participant, so no public participant document is requested
  expect(projectionOutbox.requestParticipantDocuments).not.toHaveBeenCalled();
});

it("requests the tournament's public participant documents when a participant changes", async () => {
  const projectionOutbox = {
    isEnabled: true,
    enqueue: vi.fn(async () => undefined),
    requestParticipantDocuments: vi.fn(async () => undefined),
  };
  const participant = {
    participantId: 'w3-new-participant',
    participantType: 'INDIVIDUAL',
    participantRole: 'COMPETITOR',
    person: { standardFamilyName: 'New', standardGivenName: 'Player' },
  };

  const result: any = await run(
    {
      tournamentIds: [tournamentId],
      methods: [{ method: 'addParticipants', params: { participants: [participant] } }],
    },
    storage(),
    { projectionOutbox },
  );

  expect(result.success).toBe(true);
  // the request names the participant the notice named, so only that document is rebuilt
  expect(projectionOutbox.requestParticipantDocuments).toHaveBeenCalledWith([tournamentId], 'mutation', {
    participantIds: { [tournamentId]: [participant.participantId] },
  });
});

describe('PROJECTION_DELTA_MODE=deferred', () => {
  const original = process.env.PROJECTION_DELTA_MODE;
  beforeEach(() => {
    process.env.PROJECTION_DELTA_MODE = 'deferred';
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PROJECTION_DELTA_MODE;
    else process.env.PROJECTION_DELTA_MODE = original;
  });
  const deferredOutbox = () => ({
    isEnabled: true,
    enqueue: vi.fn(async () => undefined),
    requestDeltas: vi.fn(async () => undefined),
    requestSnapshots: vi.fn(async () => undefined),
    requestParticipantDocuments: vi.fn(async () => undefined),
  });

  it('records the intents and builds no delta inside the lock', async () => {
    const withoutDraw = () => {
      const record = structuredClone(template);
      defined(record.events)[0].drawDefinitions = [];
      return { [tournamentId]: record };
    };
    const drawDefinition = structuredClone(defined(defined(template.events)[0].drawDefinitions)[0]);
    const eventId = defined(template.events)[0].eventId;
    const projectionOutbox = deferredOutbox();
    const flatten = vi.spyOn(tournamentEngineAsync, 'allDrawMatchUps');

    const result: any = await run(
      {
        tournamentIds: [tournamentId],
        methods: [{ method: 'addDrawDefinition', params: { drawDefinition, eventId } }],
      },
      storage(withoutDraw),
      { projectionOutbox },
    );

    expect(result.success).toBe(true);
    expect(projectionOutbox.enqueue).not.toHaveBeenCalled();
    expect(flatten).not.toHaveBeenCalled();
    expect(projectionOutbox.requestDeltas).toHaveBeenCalledTimes(1);
    const [entries] = (projectionOutbox.requestDeltas.mock.calls[0] as any) ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0].tournamentId).toBe(tournamentId);
    expect(entries[0].intents.some((intent: any) => intent.kind === 'flattenDraw')).toBe(true);
    // the intents travel through JSONB
    expect(jsonbRoundTrip(entries[0].intents)).toEqual(entries[0].intents);
  });

  it('still requests public participant documents when a participant changes', async () => {
    const projectionOutbox = deferredOutbox();
    const participant = {
      participantId: 'deferred-new-participant',
      participantType: 'INDIVIDUAL',
      participantRole: 'COMPETITOR',
      person: { standardFamilyName: 'New', standardGivenName: 'Player' },
    };
    const result: any = await run(
      {
        tournamentIds: [tournamentId],
        methods: [{ method: 'addParticipants', params: { participants: [participant] } }],
      },
      storage(),
      { projectionOutbox },
    );
    expect(result.success).toBe(true);
    expect(projectionOutbox.requestDeltas).toHaveBeenCalledTimes(1);
    expect(projectionOutbox.requestParticipantDocuments).toHaveBeenCalledWith([tournamentId], 'mutation', {
      participantIds: { [tournamentId]: [participant.participantId] },
    });
  });

  it('requests a snapshot repair when the intents cannot be recorded', async () => {
    const projectionOutbox = deferredOutbox();
    projectionOutbox.requestDeltas.mockRejectedValueOnce(new Error('outbox down'));
    const result: any = await run(
      {
        tournamentIds: [tournamentId],
        methods: [{ method: 'setTournamentName', params: { tournamentName: 'Deferred' } }],
      },
      storage(),
      { projectionOutbox },
    );
    expect(result.success).toBe(true);
    expect(projectionOutbox.requestSnapshots).toHaveBeenCalledWith([tournamentId], 'delta_request_failed');
  });
});

it('sends one DEL per cache key after a score, however many notices evicted it', async () => {
  const cacheManager = { del: vi.fn(async () => undefined), set: vi.fn(async () => undefined) };
  const drawDefinition = defined(template.events?.[0]?.drawDefinitions?.[0]);
  const structure: any = defined(drawDefinition.structures?.[0]);
  const matchUp = defined(defined(structure.matchUps as any[]).find((m: any) => m.roundNumber === 1));
  const { outcome } = mocksEngine.generateOutcomeFromScoreString({ scoreString: '6-1 6-1', winningSide: 1 });

  const result: any = await run(
    {
      tournamentIds: [tournamentId],
      methods: [
        {
          method: 'setMatchUpStatus',
          params: { drawId: drawDefinition.drawId, matchUpId: matchUp.matchUpId, outcome },
        },
      ],
    },
    storage(),
    { cacheManager },
  );

  expect(result.success).toBe(true);
  const keys = cacheManager.del.mock.calls.map((call: any[]) => call[0]);
  expect(keys).toContain(`gti|${tournamentId}`);
  expect(keys).toContain(`gdd|${tournamentId}|${drawDefinition.drawId}`);
  expect(keys.length).toBe(new Set(keys).size);
});
