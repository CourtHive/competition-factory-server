import { tournamentEngineAsync } from 'competition-factory';

import type { IProjectionOutboxStorage, ProjectionDelta, ProjectionSource } from 'src/storage/interfaces';
import asyncGlobalState from 'src/modules/factory/engines/asyncGlobalState';
import { buildProjectionDeltas } from './buildProjectionDeltas';
import { projectionDrawFootprint } from './projectionFootprint';
import { ProjectionIntent } from './projectionTypes';

export interface DeltaDrainResult {
  /** Tournaments examined. */
  examined: number;
  enqueued: number;
  /** A save landed between the read and the fence on the last optimistic attempt; built under the share lock instead. */
  locked: number;
  missing: number;
  failed: number;
}

/** Optimistic attempts before the producer builds a tournament's batch under the tournaments row's share lock. */
export const OPTIMISTIC_ATTEMPTS = 3;

/**
 * Build the read-model deltas that mutations recorded as intents in deferred mode (PROJECTION_DELTA_MODE=deferred;
 * migration 073; Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md 2.7), off the tournament lock.
 *
 * Per tournament: read its pending intents (oldest first), then the STORED record, build the deltas from that record,
 * and commit them through the snapshot path's fence: inserted only if `tournaments.updated_at` is still the value read,
 * in the transaction that deletes the rows the batch covered. Why the result converges with what an inline build would
 * have written: every intent in the batch committed before the record was read, so the record holds each one's change
 * (or a later one), and the rows are built from it; a mutation that commits after the read changes `updated_at`, so
 * the fence refuses and the batch is rebuilt from a record that includes it; a mutation that commits after the fence
 * waits on the share lock and its own intents form a later batch. Intents are read before the record, so a mutation
 * that lands between the two reads is in the record but not the batch: its intents stay and are built again, which
 * re-writes the same rows.
 *
 * Many mutations of one tournament become one build. A tournament written faster than a build completes would keep
 * refusing the optimistic fence, so after `OPTIMISTIC_ATTEMPTS` the batch is built under the share lock: progress is
 * guaranteed, and the cost is that tournament's saves waiting for one build.
 */
export async function drainDeltaRequests(
  outbox: IProjectionOutboxStorage,
  { limit = 25, maxAttempts = 5, batchRows = 500 }: { limit?: number; maxAttempts?: number; batchRows?: number } = {},
): Promise<DeltaDrainResult> {
  const result: DeltaDrainResult = { examined: 0, enqueued: 0, locked: 0, missing: 0, failed: 0 };
  for (const tournamentId of await outbox.pendingDeltaTournaments(limit, maxAttempts)) {
    result.examined += 1;
    let upToSeq: string | undefined;
    try {
      const outcome = await serve(outbox, tournamentId, batchRows, (seq) => (upToSeq = seq));
      result[outcome] += 1;
    } catch (err: any) {
      result.failed += 1;
      if (upToSeq) await outbox.recordDeltaFailure(tournamentId, upToSeq, err?.message ?? String(err));
    }
  }
  return result;
}

async function serve(
  outbox: IProjectionOutboxStorage,
  tournamentId: string,
  batchRows: number,
  noteBatch: (upToSeq: string) => void,
): Promise<'enqueued' | 'locked' | 'missing'> {
  for (let attempt = 0; attempt < OPTIMISTIC_ATTEMPTS; attempt++) {
    // Intents first, then the record: see the ordering argument above.
    const batch = await outbox.readDeltaRequests(tournamentId, batchRows);
    if (!batch) return 'enqueued';
    noteBatch(batch.upToSeq);
    // a batch built from its draws alone reads only those, with the shell and the participants (projectionFootprint)
    const drawIds = projectionDrawFootprint(batch.intents);
    const source = await outbox.readForProjection(tournamentId, drawIds ? { drawIds } : undefined);
    if (!source) {
      await outbox.completeDeltas({ tournamentId, upToSeq: batch.upToSeq, updatedAt: '', deltas: [] });
      return 'missing';
    }
    const deltas = await deltasFor(batch.intents, source);
    const outcome = await outbox.completeDeltas({
      tournamentId,
      upToSeq: batch.upToSeq,
      updatedAt: source.updatedAt,
      ...(source.revision === undefined ? {} : { revision: source.revision }),
      deltas,
    });
    if (outcome !== 'changed') return outcome;
  }

  const batch = await outbox.readDeltaRequests(tournamentId, batchRows);
  if (!batch) return 'enqueued';
  noteBatch(batch.upToSeq);
  const outcome = await outbox.completeDeltasLocked({
    tournamentId,
    upToSeq: batch.upToSeq,
    build: (source) => deltasFor(batch.intents, source),
  });
  return outcome === 'missing' ? 'missing' : 'locked';
}

/**
 * The deltas for `intents`, built from a stored record exactly as the inline path builds them from the mutation's final
 * state: the record is set once, then each draw the intents name is flattened on its own (`allDrawMatchUps`, as
 * executionQueue does), so a batch that names one draw of a large tournament flattens that draw only.
 */
export async function deltasFor(intents: ProjectionIntent[], source: ProjectionSource): Promise<ProjectionDelta[]> {
  const tournamentRecord = source.tournamentRecord;
  const tournamentId = tournamentRecord?.tournamentId;
  if (!tournamentId || !intents.length) return [];
  return asyncGlobalState.runWithInstanceState(async () => {
    let loaded = false;
    return buildProjectionDeltas({
      intents,
      tournamentRecords: { [tournamentId]: tournamentRecord },
      flattenDraw: async (tid: string, drawId: string) => {
        if (tid !== tournamentId) return [];
        if (!loaded) {
          await tournamentEngineAsync.setState(tournamentRecord);
          loaded = true;
        }
        const res: any = await tournamentEngineAsync.allDrawMatchUps({ tournamentId, drawId, inContext: true });
        // A draw the stored record no longer holds was deleted after the intent: its rows go with its own delete intent.
        return res?.matchUps ?? [];
      },
      // The record holds every draw the intents name (whole, or read draw-scoped for exactly those draws:
      // projectionFootprint), so a changed matchUp's competitor rows can be written with it.
      resultRowSets: true,
    });
  });
}
