import { recordPartialSaveEvidence, resetPartialShardMutationStats } from '../factory/helpers/executionQueuePartial';
import { LoadWindowService } from './load-window.service';
import type { Pool } from 'pg';

/** The load window reports the partial-save counters that moved while it was open, not the process totals. */
it('reports partial saves made inside the window only', () => {
  resetPartialShardMutationStats();
  vi.stubEnv('CFS_PARTIAL_SHARD_MUTATIONS', 'true');
  vi.stubEnv('CFS_TEST_PARTIAL_MUTATION_LOG', '');
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_READS', 'true');
  vi.stubEnv('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS', 't');
  const service = new LoadWindowService({ connect: vi.fn() } as unknown as Pool);
  try {
    recordPartialSaveEvidence('t', { success: true } as any); // before the window: not counted in it
    const { windowId } = service.start();
    recordPartialSaveEvidence('t', { success: true } as any);
    recordPartialSaveEvidence('t', { error: 'x', refused: 'stale' } as any);
    const { partialSaves } = service.read(windowId, false);
    expect(partialSaves).toMatchObject({ pid: process.pid, scope: 'process', enabled: true, tournaments: 1 });
    expect(partialSaves.counts).toMatchObject({ saved: 1, refused: 1, failed: 0, quarantined: 0 });

    const reset = service.reset(windowId);
    recordPartialSaveEvidence('t', { error: 'x', retryable: true } as any);
    expect(service.read(reset.windowId, true).partialSaves.counts).toMatchObject({ saved: 0, refused: 0, failed: 1 });
  } finally {
    service.onModuleDestroy();
    vi.unstubAllEnvs();
    resetPartialShardMutationStats();
  }
});
