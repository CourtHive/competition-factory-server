import {
  fetchPartialForMutation,
  recordPartialSaveEvidence,
  resetPartialShardMutationStats,
} from '../factory/helpers/executionQueuePartial';
import { AdminShardDriftController } from './admin-shard-drift.controller';
import type { ShardDriftSentinel } from './shard-drift.sentinel';

/**
 * GET /admin/shard-drift carries this process's partial-save counters: what an operator turning
 * CFS_PARTIAL_SHARD_MUTATIONS on reads to see saves happen, and what kept the rest whole. The counters are driven through
 * the functions executionQueue calls, not set by hand, so a counter that stops moving fails here.
 */
describe('GET /admin/shard-drift: partial-save counters', () => {
  const sentinel = {
    status: () => ({ enabled: false, ticks: 0 }),
    quarantines: async () => ({ open: 0, cleared: 0, walk: null, quarantines: [] }),
  } as unknown as ShardDriftSentinel;
  const controller = new AdminShardDriftController(sentinel);
  const written = (mode: 'full' | 'narrowed', misses?: string[]) => ({
    mode,
    sent: { shell: false, draws: 1, participants: true },
    changed: { shell: false, drawIds: ['d1'], participants: false },
    ...(misses && { misses }),
  });

  beforeEach(() => resetPartialShardMutationStats());
  afterEach(() => {
    vi.unstubAllEnvs();
    resetPartialShardMutationStats();
  });

  it('reports every outcome, per process, with the settings that let them move', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
    vi.stubEnv('CFS_NARROWED_SHARD_WRITES', 'shadow');
    vi.stubEnv('CFS_TEST_PARTIAL_MUTATION_LOG', '');

    // the fence: a quarantined tournament is sent down the whole-record path, and counted
    const methods = [
      { method: 'setMatchUpFormat', params: { drawId: 'd1', eventId: 'e1', matchUpFormat: 'SET1-S:6/TB7' } },
    ];
    const storage = { readerForTournament: () => vi.fn(), shardDriftQuarantined: vi.fn().mockResolvedValue(true) };
    expect(await fetchPartialForMutation({ methods, tournamentIds: ['t'], storage })).toBeUndefined();

    recordPartialSaveEvidence('t', { success: true, written: written('narrowed') } as any);
    recordPartialSaveEvidence('t', { success: true, written: written('full', ['draw:d2', 'participants']) } as any);
    recordPartialSaveEvidence('t', { error: 'x', refused: 'events changed' } as any);
    recordPartialSaveEvidence('t', { error: 'x', retryable: true } as any);

    const body: any = await controller.status();
    expect(body.success).toBe(true);
    expect(body.partialSaves).toEqual({
      pid: process.pid,
      scope: 'process',
      enabled: true,
      narrowing: 'shadow',
      counts: {
        partial: 0,
        saved: 2,
        refused: 1,
        failed: 1,
        narrowed: 1,
        narrowingMisses: 1,
        missedRows: 2,
        wholeRecord: 0,
        unsupported: 0,
        fallback: 0,
        quarantined: 1,
      },
    });
    // the fence's figure, as before, is the same count
    expect(body.fence).toEqual({ partialSavesDowngraded: 1 });
    expect(body.sentinel).toEqual({ enabled: false, ticks: 0 });
    expect(body.open).toBe(0);
  });

  it('says partial saves are off when the flag is', async () => {
    vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', '');
    vi.stubEnv('CFS_NARROWED_SHARD_WRITES', '');
    const { partialSaves }: any = await controller.status();
    expect(partialSaves).toMatchObject({ enabled: false, narrowing: 'off', counts: { saved: 0, quarantined: 0 } });
  });
});
