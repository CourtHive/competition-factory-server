import {
  countWholeRecordByRequest,
  fetchPartialForMutation,
  partialShardMutationStats,
  partialShardMutationsEnabled,
  resetPartialShardMutationStats,
  recordPartialSaveEvidence,
  withRoster,
} from './executionQueuePartial';
import { mkdtempSync, readFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const footprint = (shards: string[], eventIds: string[] = []): any => ({
  tournament: false,
  shards,
  drawIds: ['d1'],
  eventIds,
  wholeRecordMethods: [],
});

/** Every count at zero, from the counts' own names. */
const NO_COUNT = Object.fromEntries(Object.keys(partialShardMutationStats()).map((name) => [name, 0]));

describe('partial shard mutations: planning', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is on only when CFS_PARTIAL_SHARD_MUTATIONS is exactly true', () => {
    expect(partialShardMutationsEnabled({})).toBe(false);
    expect(partialShardMutationsEnabled({ CFS_PARTIAL_SHARD_MUTATIONS: '1' })).toBe(false);
    expect(partialShardMutationsEnabled({ CFS_PARTIAL_SHARD_MUTATIONS: 'true' })).toBe(true);
  });

  it.each([[['shell', 'draw']], [['shell', 'draw', 'drawParticipants']], [['shell', 'draw', 'participants']]])(
    'reads a draw footprint %j with the whole roster',
    (shards) => {
      expect(withRoster(footprint(shards))?.shards).toEqual(['shell', 'draw', 'drawParticipants']);
    },
  );

  it('keeps an event-draws footprint, which already loads the roster', () => {
    const eventDraws = footprint(['shell', 'draw', 'eventDraws', 'participants'], ['e1']);
    expect(withRoster(eventDraws)).toEqual(eventDraws);
  });

  it('cannot serve a footprint that names no draw', () => {
    expect(withRoster({ ...footprint(['shell']), drawIds: [] })).toBeUndefined();
  });

  it('never reads when off, for more than one tournament, or for a tournament without a reader', async () => {
    const read = vi.fn();
    const storage = { readerForTournament: () => read };
    const methods = [{ method: 'setMatchUpFormat', params: { drawId: 'd1', matchUpFormat: 'SET1-S:6/TB7' } }];
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'false');
    expect(await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage })).toBeUndefined();
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    expect(await fetchPartialForMutation({ methods, tournamentIds: ['t', 'u'], storage })).toBeUndefined();
    expect(
      await fetchPartialForMutation({
        methods,
        tournamentIds: ['t'],
        storage: { readerForTournament: () => undefined },
      }),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('asks for an authoritative read, and loads the whole record on any fallback', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    const read = vi.fn().mockResolvedValue({ kind: 'fallback', reason: 'missing-shards-or-layout' });
    const methods = [
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e1', matchUpFormat: 'SET1-S:6/TB7' } },
    ];
    expect(
      await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage: { readerForTournament: () => read } }),
    ).toBeUndefined();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ authoritative: true, drawEventIds: { d1: 'e1' } }));
  });

  it('loads the whole record when two methods place one draw in different events', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    const read = vi.fn();
    const methods = [
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e1', matchUpFormat: 'SET1-S:6/TB7' } },
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e2', matchUpFormat: 'SET1-S:6/TB7' } },
    ];
    expect(
      await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage: { readerForTournament: () => read } }),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('never reads a tournament the drift sentinel has quarantined, and counts it', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    resetPartialShardMutationStats();
    const read = vi.fn();
    const methods = [
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e1', matchUpFormat: 'SET1-S:6/TB7' } },
    ];
    const shardDriftQuarantined = vi.fn().mockResolvedValue(true);
    const storage = { readerForTournament: () => read, shardDriftQuarantined };
    expect(await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage })).toBeUndefined();
    expect(shardDriftQuarantined).toHaveBeenCalledWith('t');
    expect(read).not.toHaveBeenCalled();
    expect(partialShardMutationStats()).toMatchObject({ quarantined: 1, partial: 0 });
  });

  it('takes a quarantine lookup that fails as quarantined', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    resetPartialShardMutationStats();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const read = vi.fn();
    const methods = [
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e1', matchUpFormat: 'SET1-S:6/TB7' } },
    ];
    const storage = {
      readerForTournament: () => read,
      shardDriftQuarantined: vi.fn().mockRejectedValue(new Error('connection lost')),
    };
    expect(await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(partialShardMutationStats().quarantined).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('quarantine lookup failed'), 'ShardDriftFence');
    warn.mockRestore();
  });

  it('reads a tournament that is not quarantined', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    const read = vi.fn().mockResolvedValue({ kind: 'fallback', reason: 'missing-shards-or-layout' });
    const methods = [
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e1', matchUpFormat: 'SET1-S:6/TB7' } },
    ];
    const storage = { readerForTournament: () => read, shardDriftQuarantined: vi.fn().mockResolvedValue(false) };
    await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage });
    expect(read).toHaveBeenCalledOnce();
  });

  it('counts a mutation the caller took off the partial path, and only where the partial path serves it', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'partial-evidence-')), 'log');
    vi.stubEnv('CFS_TEST_PARTIAL_MUTATION_LOG', file);
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    const methods = [{ method: 'setMatchUpStatus', params: { drawId: 'd1' } }];
    const storage = { readerForTournament: () => vi.fn() };
    resetPartialShardMutationStats();

    countWholeRecordByRequest({ reason: 'sampled', methods, tournamentIds: ['t'], storage });
    countWholeRecordByRequest({ reason: 'precondition', methods, tournamentIds: ['t'], storage });
    countWholeRecordByRequest({ reason: 'precondition', methods, tournamentIds: ['t'], storage });
    const counted = { sampledWhole: 1, assertedWhole: 2 };
    expect(partialShardMutationStats()).toEqual({ ...NO_COUNT, ...counted });

    // what the partial path would not have served is none of its counts: no reader, two tournaments, no method, off
    const noReader = { readerForTournament: () => undefined };
    countWholeRecordByRequest({ reason: 'sampled', methods, tournamentIds: ['t'], storage: noReader });
    countWholeRecordByRequest({ reason: 'sampled', methods, tournamentIds: ['t', 'u'], storage });
    countWholeRecordByRequest({ reason: 'sampled', methods: [], tournamentIds: ['t'], storage });
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'false');
    countWholeRecordByRequest({ reason: 'sampled', methods, tournamentIds: ['t'], storage });
    expect(partialShardMutationStats()).toEqual({ ...NO_COUNT, ...counted });
    expect(readFileSync(file, 'utf8')).toBe(
      'sampled t setMatchUpStatus\nprecondition t setMatchUpStatus\nprecondition t setMatchUpStatus\n',
    );
    resetPartialShardMutationStats();
  });

  it('writes one evidence line per partial save in a test environment, and nothing in production', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'partial-evidence-')), 'log');
    const env = { CFS_TEST_PARTIAL_MUTATION_LOG: file, NODE_ENV: 'test' };
    recordPartialSaveEvidence('t1', { success: true }, env);
    recordPartialSaveEvidence('t2', { error: 'x', refused: 'events changed' }, env);
    recordPartialSaveEvidence('t3', { error: 'x', retryable: true }, env);
    recordPartialSaveEvidence('t4', { success: true }, { ...env, NODE_ENV: 'production' });
    expect(readFileSync(file, 'utf8')).toBe('saved t1\nrefused t2\nfailed t3\n');
  });
});
