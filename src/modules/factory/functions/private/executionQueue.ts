import { scheduleDrawIntegrityScan, snapshotTouchedDraws } from '../../helpers/executionQueueIntegrity';
import { operatorPostcondition, operatorScorePrecondition } from '../../../operator/scoreRequest';
import { createDeltaBuffer, withDrawChangeFlattens } from '../../projection/deltaBuffer';
import { HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { runWithRequestContext } from 'src/modules/factory/engines/requestContext';
import { observeQueueRead } from 'src/modules/telemetry/footprintLocalityQueue';
import { documentRequests } from '../../projection/participantDocumentRequests';
import { deltaMode, intentsByTournament } from '../../projection/deltaRequests';
import { buildProjectionDeltas } from '../../projection/buildProjectionDeltas';
import { tournamentEngineAsync, factoryConstants } from 'competition-factory';
import { afterCommandCommit } from 'src/storage/postgres/commandTransaction';
import { footprintLocality } from 'src/modules/telemetry/footprintLocality';
import asyncGlobalState from 'src/modules/factory/engines/asyncGlobalState';
import { runDurableCommand } from 'src/storage/postgres/commandReceipts';
import { withoutRecoveryData } from '../../helpers/withoutRecoveryData';
import { refusedAsRolledBack } from '../../helpers/refusedAsRolledBack';
import { refusedTestDataMethods } from '../../helpers/testDataMethods';
import { loadFetchedRecords } from '../../helpers/loadFetchedRecords';
import { getMutationEngine } from '../../engines/getMutationEngine';
import { withTournamentLock } from 'src/services/tournamentMutex';
import { FENCED_BY_NEWER_OWNER } from 'src/common/constants/app';
import { drawIntegrityMode } from '../../helpers/drawIntegrity';
import { warmEventDataCache } from './warmEventDataCache';
import { newWriteScope } from '../../helpers/writeScope';
import { withoutReportedNoOps } from './presenceNoOps';
import {
  captureShardShadow,
  physicalShadowTransaction,
  planShardShadow,
  sampleShardShadow,
  scheduleShardShadow,
} from '../../helpers/executionQueueShadow';
import {
  countWholeRecordByRequest,
  fetchPartialForMutation,
  narrowedShardWrites,
  partialShardMutationsEnabled,
  recordPartialSaveEvidence,
} from '../../helpers/executionQueuePartial';

import type { PartialFetch, WholeRecordReason } from '../../helpers/executionQueuePartial';
import type { TournamentStorageService } from 'src/storage/tournament-storage.service';
import type { ShadowBatch, ShadowPlan } from '../../helpers/executionQueueShadow';
import type { DrawIntegrityBatch } from '../../helpers/executionQueueIntegrity';
import type { ProjectionIntent } from '../../projection/projectionTypes';
import type { IProjectionOutboxStorage } from 'src/storage/interfaces';
import type { AuditService } from 'src/modules/audit/audit.service';
import type { WriteScope } from '../../helpers/writeScope';

export async function executionQueue(
  payload: any,
  services?: any,
  storage?: TournamentStorageService,
  auditService?: AuditService,
): Promise<any> {
  // the caller's `rollbackOnError` does not reach the engine: see the queue below
  const { methods = [] } = payload ?? {};
  const tournamentIds = payload?.tournamentIds || (payload?.tournamentId && [payload.tournamentId]) || [];

  if (!tournamentIds.length) {
    Logger.error('No tournamentRecord provided');
    return { error: 'No tournamentIds provided' };
  }

  if (!storage) return { error: 'Storage not provided' };
  // When the command arrived, before it waits for the lock: a process deposed while it waited refuses it (below).
  const receivedAt = performance.now();

  // refused before the lock and the first write: a test-data method rewrites the live record (helpers/testDataMethods)
  const refused = refusedTestDataMethods(methods);
  if (refused.length) {
    Logger.warn(`executionQueue refused test-data methods: ${refused.join(', ')}`);
    const { INVALID_ACTION } = factoryConstants.errorConditionConstants;
    return { error: { ...INVALID_ACTION, message: 'Test-data methods are not accepted' }, context: { refused } };
  }

  try {
    const publicNotices: any[] = [];
    // `ged|<tid>|<eid>` keys evicted precisely by notice handlers that carried an eventId. Returned
    // so the controller can skip its blanket per-event sweep — and, when EMPTY, deliberately fall
    // back to it. See FactoryRequestContext.evictedEventKeys.
    const evictedEventKeys = new Set<string>();
    // Prefixes whose narrowing cannot be trusted this request — see
    // FactoryRequestContext.unnarrowablePrefixes. Returned alongside the evicted keys so the
    // controller can sweep exactly those tiers instead of sparing them.
    const unnarrowablePrefixes = new Set<string>();
    // Every notice topic this mutation fired — see FactoryRequestContext.noticeTopics. Returned so
    // the controller can decide whether the participant roster could possibly have changed.
    const noticeTopics = new Set<string>();
    // Collect cache keys to clear AFTER save to avoid race condition
    // where an HTTP read repopulates the cache with stale data between
    // cache-clear (during mutation) and save (after mutation). A Set: one score raises several notices that each
    // evict the same tournament- and draw-level keys, and one DEL per key is all the flush needs.
    const cacheKeysToDelete = new Set<string>();
    const deferredClearCache = {
      del: (key: string) => cacheKeysToDelete.add(key),
      set: services?.cacheManager?.set?.bind(services.cacheManager),
    };

    // READ-MODEL PROJECTION: when the outbox feature is enabled, create a
    // request-scoped delta buffer that the getMutationEngine subscription
    // handlers fill with per-row dirty-intents. Flushed post-commit below.
    // When disabled, the buffer is undefined and every recorder is a no-op —
    // zero mutation-path behavior change.
    const projectionOutbox = services?.projectionOutbox;
    const deltaBuffer = projectionOutbox?.isEnabled ? createDeltaBuffer(tournamentIds) : undefined;

    // DRAW INTEGRITY (report only, deferred — helpers/executionQueueIntegrity.ts). The notice wrapper fills these
    // with the drawIds this mutation's notices name; with DRAW_INTEGRITY_MODE=off they stay undefined and the
    // wrapper records nothing. The scan targets are taken inside the lock once the save has committed, and the
    // scan itself is scheduled only after the lock is released and the response is built.
    const integrityEnabled = drawIntegrityMode() !== 'off';
    const touchedDrawIds = integrityEnabled ? new Set<string>() : undefined;
    const deletedDrawIds = integrityEnabled ? new Set<string>() : undefined;
    const addedDrawIds = integrityEnabled ? new Set<string>() : undefined;
    let integrityBatch: DrawIntegrityBatch | undefined;
    // SHARD SHADOW (sampled, off by default): see executionQueueShadow.ts
    let shadowPlan: ShadowPlan | undefined;
    let shadowBatch: ShadowBatch | undefined;

    // DECISION: establish this mutation's OWN factory engine state before taking the lock.
    // WHY: the engine state was previously seeded once at module scope, so every request in the
    // process shared one object. withTournamentLock only serialises mutations on the SAME
    // tournament, so a different-tournament mutation — or any concurrent read calling
    // queryEngine.setState — could replace the records this mutation is working on during
    // `await mutationEngine.executionQueue(...)`. The context propagates into the lock callback
    // and every async step below it. See competition-factory#4564.
    // External effects the notices ask for, run only once the save below succeeds (FactoryRequestContext.savedEffects).
    const savedEffects: Array<() => Promise<void>> = [];
    const requestContext = {
      savedEffects,
      publicNotices,
      deltaBuffer,
      evictedEventKeys,
      unnarrowablePrefixes,
      noticeTopics,
      touchedDrawIds,
      deletedDrawIds,
      addedDrawIds,
      // What the notices say changed, for a partial save that writes back only those rows (helpers/writeScope.ts).
      writeScope: partialShardMutationsEnabled() ? newWriteScope() : undefined,
      services: {
        ...services,
        cacheManager: deferredClearCache,
        tournamentStorageService: storage,
        auditService,
        userId: payload?.userId,
        userEmail: payload?.userEmail,
        auditSource: payload?.auditSource?.type === 'provisioner' ? 'provisioner' : (payload?.source ?? 'tmx'),
      },
    };

    const mutationResult = await runWithRequestContext(requestContext, async () =>
      asyncGlobalState.runWithInstanceState(async () =>
        withTournamentLock(tournamentIds, async () => {
          // OWNERSHIP (CFS_OWNER_EPOCH_GRANTS): claim before the read, inside the lock and outside the command's
          // transaction. Claimed at save time instead, a write another process committed between this read and the
          // claim would be in neither the read nor fenced, and this save would replace it.
          // A command queued here before this process was deposed is refused without a claim and answered as fenced,
          // like a fenced save: the client resends it, and placement sends it to the current owner. Claiming for it
          // instead would take the tournament back from that owner (the ownership bounce).
          const claim = await storage?.claimTournaments?.(tournamentIds, { receivedAt });
          if (claim?.refused?.length) return { error: FENCED_BY_NEWER_OWNER, fenced: true, tournamentIds };
          // MUTATION MIRROR (local role only): its queue row is written below, in this command's transaction, so a
          // command without a commandId runs in one too (receipt-less). With no mirror, nothing changes.
          const mirror = services?.mutationMirror;
          const runCommand = (apply: () => Promise<any>) =>
            runDurableCommand(payload, services?.commandReceipts, apply, { transaction: !!mirror });
          return runCommand(async () => {
            // LOAD PROFILE (Stage 0 of tournament-affinity sharding): the clock
            // starts after the lock is acquired, so what is measured is the work
            // itself — fetch, mutate, save — and not time spent queueing behind
            // another mutation on the same tournament. Lock-wait is a different
            // measurement with a different meaning and mixing them would make a
            // contended tournament look expensive when it is merely popular.
            const startedAt = Date.now();

            // Backfill drawId/eventId for matchUpId-only setMatchUpStatus calls
            // (score-relay-style producers don't know the drawId): from
            // match_up_index BEFORE the fetch, where a sharded tournament has one
            // (what a footprint-driven fetch needs: the draws named before anything
            // is loaded), then from the lock-acquired record for whatever is left.
            await resolveMatchUpReferencesFromIndex(methods, tournamentIds, storage);

            const sampled = sampleShardShadow(tournamentIds, methods);
            const shadowTransaction = sampled ? physicalShadowTransaction(storage, tournamentIds[0]) : undefined;
            const assertion = payload[operatorScorePrecondition];
            const { result, partial } = await fetchForMutation({
              methods,
              tournamentIds,
              storage,
              wholeRecord: wholeRecordReason(!!assertion, sampled),
              captureRevision: !!(assertion || shadowTransaction),
            });
            if (result.error) return result;
            if (footprintLocality && !partial)
              observeQueueRead(footprintLocality, tournamentIds, methods, result.tournamentRecords);

            await assertion?.(result.tournamentRecords);
            await resolveMatchUpReferences(methods, result.tournamentRecords);

            // After getMutationEngine(): constructing the engine resets this request's instance state.
            const mutationEngine = getMutationEngine();
            const loaded = loadForMutation(mutationEngine, result.tournamentRecords, partial);
            if (loaded.error) return loaded;
            // Before the queue runs: it mutates the fetched records in place, and the shadow needs them as fetched.
            if (sampled)
              shadowPlan = await planShardShadow({
                transaction: shadowTransaction,
                methods,
                tournamentIds,
                tournamentRecords: result.tournamentRecords,
              });
            // ROLLBACK OFF, whatever the caller sent. A refused queue is never saved, and its records are discarded with
            // this request, so the stored record already is the rollback; an in-memory snapshot would only copy every
            // loaded record inside the lock. The refusal is reported as rolled back (refusedAsRolledBack), because
            // nothing of it was stored.
            // THE ENGINE RUNS ON A COPY (P69). It keeps some objects it is given (`addDrawDefinition` stores the
            // caller's drawDefinition), so later writes in the queue land in them. Everything after this reads
            // `methods` as sent — the audit row, `appliedMethods`, the broadcast to other desks, the mirror — and a
            // desk replaying the written-into params refuses them. Copied here, after resolveMatchUpReferences and
            // the operator stamping, whose additions are meant to travel.
            const innerResult = refusedAsRolledBack(await mutationEngine.executionQueue(structuredClone(methods)));
            // When the saved rows were written, and when they had been written before this mutation (read
            // inside the lock, so nothing came between). The ack and the broadcast carry both: a client that
            // was current at `previousServerUpdatedAt` and applies this mutation is current at
            // `serverUpdatedAt`; one that was behind stays behind, and its staleness probe says so (P49).
            let serverUpdatedAt: Record<string, string> | undefined;
            const previousServerUpdatedAt: Record<string, string> | undefined = result.serverUpdatedAt;
            // The engine's live records, read without a copy: the save serialises them and the projection
            // below only reads them. Read from the provider rather than from `result.tournamentRecords`,
            // because the queue may have replaced the object it was given.
            const mutatedTournamentRecords: any = asyncGlobalState.getTournamentRecords();

            if (innerResult.success) {
              // A successful method can have skipped its target. Refuse before persisting or broadcasting.
              payload[operatorPostcondition]?.(mutatedTournamentRecords);
              const updateResult: any = await saveMutated(
                storage,
                partial,
                mutatedTournamentRecords,
                requestContext.writeScope,
              );
              if (!updateResult.success) {
                // A fenced save is NOT a retryable persistence failure — it means
                // this process was deposed as owner of the tournament and the
                // record it just mutated represents a history that no longer
                // exists. Surfaced distinctly (`fenced: true`) so the caller
                // re-resolves its route rather than retrying, and so the ack
                // carries the real reason. Both paths return early, which is what
                // keeps the cache-clear, audit, and projection-flush hooks below
                // from running against a write that never landed.
                if (updateResult.fenced) {
                  recordLoadProfile({
                    services,
                    tournamentIds,
                    tournamentRecords: result.tournamentRecords,
                    methodCount: methods.length,
                    elapsedMs: Date.now() - startedAt,
                    bytes: {},
                    fenced: true,
                  });
                  return { error: updateResult.error, fenced: true, tournamentIds };
                }
                // a partial save the mutated record no longer fits wrote nothing, and would be refused again
                return updateResult.refused
                  ? { error: updateResult.error }
                  : { error: 'Could not persist tournament record(s)', retryable: true };
              }

              recordLoadProfile({
                services,
                tournamentIds,
                tournamentRecords: mutatedTournamentRecords,
                methodCount: methods.length,
                elapsedMs: Date.now() - startedAt,
                bytes: updateResult.bytes ?? {},
              });
              // After the commit only: a rolled-back command changed nothing a profile describes.
              const profiledBytes = updateResult.bytes ?? {};
              void afterCommandCommit(async () =>
                noteProfileTriggers({ services, tournamentIds, methods, bytes: profiledBytes, partial: !!partial }),
              );
              serverUpdatedAt = updateResult.serverUpdatedAt;

              // The records are saved, so the effects their notices asked for describe what is stored. A refused
              // queue never gets here and its effects are dropped, even where the engine delivered notices for work it
              // had committed before the refusal: that work was not saved.
              for (const effect of savedEffects) void afterCommandCommit(effect);

              // Still inside the lock, and only once the write has committed: a rolled-back durable command never
              // runs this, so the scan can never report on a state that was not saved. References, not copies —
              // see snapshotTouchedDraws. Synchronous and non-throwing.
              await afterCommandCommit(async () => {
                shadowBatch = captureShardShadow(shadowPlan, mutatedTournamentRecords);
                integrityBatch = snapshotTouchedDraws({
                  tournamentRecords: mutatedTournamentRecords,
                  touchedDrawIds,
                  deletedDrawIds,
                  addedDrawIds,
                  methods,
                });
              });
            }

            // READ-MODEL PROJECTION FLUSH: after the save, inside the lock. Build per-row deltas
            // from the mutation's FINAL saved state and enqueue them to the outbox. Inside a
            // durable command the enqueue joins the command's transaction (transactional
            // outbox, C2): the deltas commit or roll back with the record and its receipt, so
            // a crash after COMMIT cannot lose them and a rolled-back command leaves none.
            // Failed mutations skip this (innerResult.success false) so the read model can
            // never get ahead of the record. Fail-soft: an outbox error never blocks the ack, and
            // it is no longer left to a manual rebuild: a failed span records a snapshot request
            // in the same transaction, which Projection-Producer serves from the stored record
            // (RECOVERY-004, Mentat/planning/RECOVERY_004_MISSED_ENQUEUE_REPAIR.md).
            if (deltaBuffer && projectionOutbox && innerResult.success)
              await flushProjection({
                // the per-request decision: a draw changed without a matchUp notice is flattened here
                intents: withDrawChangeFlattens(deltaBuffer.intents),
                projectionOutbox,
                mutatedTournamentRecords,
                partial: !!partial,
                tournamentIds,
                methods,
              });

            await afterCommandCommit(async () => {
              // Now that save is complete, flush deferred cache deletions
              for (const key of cacheKeysToDelete) {
                services?.cacheManager?.del(key);
              }

              // AUDIT HOOK: record the mutation after save completes, inside the lock.
              // Fail-soft: audit errors are logged but never block the ack.
              if (auditService) {
                auditService
                  .recordMutation({
                    tournamentIds,
                    userId: payload?.userId,
                    userEmail: payload?.userEmail,
                    source: payload?.auditSource?.type === 'provisioner' ? 'provisioner' : (payload?.source ?? 'tmx'),
                    methods: methods.map((m: any) => ({ method: m.method, params: m.params })),
                    status: innerResult.success ? 'applied' : innerResult.error ? 'rejected' : 'partial',
                    errorCode: serializeErrorCode(innerResult.error),
                    metadata: buildAuditMetadata(payload),
                  })
                  .catch((err) => Logger.error(`Audit hook failed: ${err.message}`, 'executionQueue'));
              }
            });

            // What every other copy applies: the stamped methods, without the intentions that wrote nothing here.
            // Set whenever it differs from what the sender sent, so the sender, the broadcast and the mirror agree.
            const applied = innerResult.success ? withoutReportedNoOps(methods, innerResult.results) : undefined;

            // The mirror's row, in the command's transaction: it commits with the record and the receipt, or rolls
            // back with them. A failed insert fails the command (no savepoint): a mutation this server acknowledged
            // but could not queue would never reach upstream. An intention that wrote nothing is not mirrored. The
            // command's own identity travels with the row, so upstream receipts deduplicate a resend.
            if (mirror && applied?.methods.length)
              await mirror.enqueue({
                tournamentIds,
                methods: structuredClone(applied.methods),
                commandId: payload?.commandId,
                commandActor: payload?.commandActor,
                commandFingerprint: payload?.commandFingerprint,
              });

            const canonicalResult =
              applied && (payload?.serverStamped || applied.dropped)
                ? {
                    ...innerResult,
                    appliedMethods: structuredClone(applied.methods),
                  }
                : innerResult;
            return serverUpdatedAt ? { ...canonicalResult, serverUpdatedAt, previousServerUpdatedAt } : canonicalResult;
          });
        }),
      ),
    );

    Logger.debug(`[executionQueue] publicNotices: ${publicNotices.length}`);
    // Opt-in cache warming, here rather than in the controller so it stays beside the mutation it
    // follows; the controller passes `trackCacheKey` so a warmed key enters its side-table.
    // Runs after the mutation has been saved, so the rebuilt payload reflects the write.
    const warmedEventKeys = payload?.warmCache
      ? await warmEventDataCache({
          evictedEventKeys: [...evictedEventKeys],
          cacheManager: services?.cacheManager,
          trackKey: services?.trackCacheKey,
          storage,
        })
      : [];

    // After the lock is released and the response is built: the scans run on later turns of the event loop, so
    // nothing here waits on them and nothing they do can reach this request. REPORT ONLY on this path, whatever
    // DRAW_INTEGRITY_MODE says (`enforce` governs the wholesale save; enforcing here is a separate decision).
    // Changes in a draw's finding set are also persisted (draw_integrity_findings) when the bag carries the writer.
    scheduleDrawIntegrityScan(integrityBatch, services?.drawIntegrityFindings);
    scheduleShardShadow(shadowBatch);

    return {
      ...withoutRecoveryData(mutationResult),
      // a refused queue stored nothing, so it has nothing to announce, whatever notices the engine delivered
      publicNotices: mutationResult?.success ? publicNotices : [],
      evictedEventKeys: [...evictedEventKeys],
      unnarrowablePrefixes: [...unnarrowablePrefixes],
      noticeTopics: [...noticeTopics],
      warmedEventKeys,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    Logger.error(`executionQueue exception for tournaments [${tournamentIds.join(', ')}]: ${message}`);
    // Capture exceptions in the audit log too — these are the most opaque
    // failures (e.g. storage timeout, lock acquisition failure) and the
    // ones most useful to triage post-incident.
    if (auditService) {
      auditService
        .recordMutation({
          tournamentIds,
          userId: payload?.userId,
          userEmail: payload?.userEmail,
          source: payload?.auditSource?.type === 'provisioner' ? 'provisioner' : (payload?.source ?? 'tmx'),
          methods: methods.map((m: any) => ({ method: m.method, params: m.params })),
          status: 'rejected',
          errorCode: message,
          metadata: buildAuditMetadata(payload),
        })
        .catch((auditErr) => Logger.error(`Audit hook failed (catch branch): ${auditErr.message}`, 'executionQueue'));
    }
    if (payload?.commandId !== undefined) {
      if (err instanceof HttpException) throw err;
      throw new ServiceUnavailableException('Durable command outcome uncertain; retry with the same command ID');
    }
    return { error: message, tournamentIds };
  }
}

/** An operator precondition asserts on the whole record, and a shadow-sampled mutation compares against it. */
function wholeRecordReason(asserted: boolean, sampled: boolean): WholeRecordReason | undefined {
  if (asserted) return 'precondition';
  return sampled ? 'sampled' : undefined;
}

/**
 * The locked fetch. PARTIAL SHARD MUTATIONS (off by default; executionQueuePartial.ts): only the part of a sharded
 * tournament the footprint names, saved back as that part by `saveMutated`. Never when the whole record is needed
 * (`wholeRecord` says why); such a mutation is counted, so the partial path's counts still cover every write.
 */
async function fetchForMutation({
  methods,
  tournamentIds,
  storage,
  wholeRecord,
  captureRevision,
}: {
  methods: any[];
  tournamentIds: string[];
  storage: TournamentStorageService;
  wholeRecord: WholeRecordReason | undefined;
  captureRevision: boolean;
}): Promise<{ result: any; partial?: PartialFetch }> {
  if (wholeRecord) countWholeRecordByRequest({ reason: wholeRecord, methods, tournamentIds, storage });
  const partial = wholeRecord ? undefined : await fetchPartialForMutation({ methods, tournamentIds, storage });
  if (partial) return { result: partial, partial };
  const result = await storage.fetchTournamentRecords(
    captureRevision ? { tournamentIds, captureRevision: true } : { tournamentIds },
  );
  return { result };
}

/**
 * Hand the fetched records to the engine. A partial record also says what it holds, so a method that needs more is
 * refused instead of reading what is missing; the mark is held beside this record object and goes with it.
 */
function loadForMutation(engine: any, tournamentRecords: Record<string, any>, partial?: PartialFetch): any {
  const loaded = loadFetchedRecords(tournamentRecords);
  if (loaded.error || !partial) return loaded;
  const marked = engine.loadedFootprint(partial.basis.loadedFootprint, partial.tournamentId);
  return marked?.success ? loaded : { error: marked?.error ?? 'Could not mark the partial record' };
}

/**
 * Save the mutated records: whole, or only what a partial fetch loaded, in the shape `saveTournamentRecords` reports.
 * A refused partial save (the record no longer fits the rows it was read from) wrote nothing and says so (`refused`).
 */
async function saveMutated(
  storage: TournamentStorageService,
  partial: PartialFetch | undefined,
  records: Record<string, any>,
  scope?: WriteScope,
): Promise<any> {
  if (!partial)
    return storage.saveTournamentRecords({
      tournamentRecords: records,
      // This path raised factory notices, so the delta buffer below already holds the incremental projection — the
      // facade must not re-project the whole tournament on every mutation.
      projectionMode: 'deltas',
    });
  const { tournamentId, basis } = partial;
  const saved = await storage.saveTournamentFootprint({
    tournamentRecord: records?.[tournamentId],
    basis,
    scope,
    narrowing: narrowedShardWrites(),
  });
  recordPartialSaveEvidence(tournamentId, saved);
  if (!saved.success) return saved;
  return {
    success: true,
    bytes: { [tournamentId]: saved.bytes ?? 0 },
    serverUpdatedAt: saved.serverUpdatedAt ? { [tournamentId]: saved.serverUpdatedAt } : {},
  };
}

/**
 * Reduce a factory error to a stable, queryable string for
 * `audit_log.error_code`. Factory errors are objects (`{ code, message }`),
 * but some internal failures return a plain string (e.g. 'Storage not
 * provided'). The prior `String(error)` stringified the OBJECT case to the
 * useless literal "[object Object]", which made it impossible to filter
 * rejected rows by failure class. Prefer the stable `code` (e.g.
 * ERR_INVALID_DATE), fall back to the human message, then a JSON dump.
 */
function serializeErrorCode(error: any): string | undefined {
  if (!error) return undefined;
  if (typeof error === 'string') return error;
  return error.code ?? error.message ?? JSON.stringify(error);
}

/**
 * Pack the durable correlation fields from a TMX payload into the audit
 * `metadata` JSONB. Keys that aren't present in the payload are omitted so
 * the JSONB stays compact for REST/provisioner paths that don't supply them.
 */
function buildAuditMetadata(payload: any): Record<string, any> | undefined {
  const meta: Record<string, any> = {};
  if (payload?.ackId) meta.ackId = payload.ackId;
  if (payload?.tmxVersion) meta.tmxVersion = payload.tmxVersion;
  if (payload?.factoryVersion) meta.factoryVersion = payload.factoryVersion;
  if (payload?.timestamp) meta.clientTimestamp = payload.timestamp;
  return Object.keys(meta).length ? meta : undefined;
}

/**
 * Emit one load-profile sample per tournament touched by this mutation
 * (Stage 0 of tournament-affinity sharding — see
 * Mentat/planning/CFS_TOURNAMENT_AFFINITY_SHARDING.md).
 *
 * Synchronous and non-throwing by construction: `LoadProfileService.record()`
 * is a few map operations, buffers in memory, and flushes on an interval. It
 * runs on the mutation hot path inside the tournament lock, which is precisely
 * why it must never await a write — instrumenting the path with a per-mutation
 * Postgres round-trip would add latency to the code being measured and change
 * the shape of what it reports.
 *
 * Absent from `services` (any caller that has not been wired, and every unit
 * test) this is a no-op — telemetry must never be able to fail a mutation.
 */
function recordLoadProfile({
  services,
  tournamentIds,
  tournamentRecords,
  methodCount,
  elapsedMs,
  bytes,
  fenced,
}: {
  services?: any;
  tournamentIds: string[];
  tournamentRecords?: Record<string, any>;
  methodCount: number;
  elapsedMs: number;
  bytes: Record<string, number>;
  fenced?: boolean;
}): void {
  const loadProfile = services?.loadProfile;
  if (!loadProfile?.record) return;

  for (const tournamentId of tournamentIds) {
    loadProfile.record({
      tournamentId,
      tournamentRecord: tournamentRecords?.[tournamentId],
      elapsedMs,
      methodCount,
      recordBytes: bytes[tournamentId] ?? 0,
      fenced,
    });
  }
}

/**
 * Tell the tournament profile builder (program item 3.1, TournamentProfileService) about a committed mutation, so it
 * can mark a profile stale when dates, draws, entries, the schedule or the record's size changed. Synchronous and
 * non-throwing: a map lookup per method and a size comparison; the rebuild runs later, off the lock. A no-op when the
 * builder is absent from `services` or disabled (LOAD_PROFILE_BUILDER_ENABLED).
 */
function noteProfileTriggers({
  services,
  tournamentIds,
  methods,
  bytes,
  partial,
}: {
  services?: any;
  tournamentIds: string[];
  methods: any[];
  bytes: Record<string, number>;
  partial: boolean;
}): void {
  const tournamentProfiles = services?.tournamentProfiles;
  if (!tournamentProfiles?.noteMutation) return;
  for (const tournamentId of tournamentIds)
    tournamentProfiles.noteMutation({ tournamentId, methods, recordBytes: bytes[tournamentId] ?? 0, partial });
}

/**
 * Backfill `drawId`/`eventId` on `setMatchUpStatus` methods that only
 * carry a `matchUpId`. Operates on the lock-acquired tournament record
 * passed in by the caller — no additional storage round-trip.
 *
 * Scope: only the single-tournament case. For a multi-tournament
 * executionQueue payload, we refuse to guess which tournament owns the
 * matchUpId — searching all records risks resolving to the wrong
 * tournament's draw (matchUpIds are usually UUIDs but can collide in
 * fixtures or replay payloads, and the factory error from "no match"
 * is preferable to mutating the wrong draw). The caller is expected to
 * pass drawId/eventId explicitly in that case.
 *
 * Mutates each eligible method's `params` in place. Uses
 * `tournamentEngineAsync` — the per-request-isolated engine variant
 * built atop `asyncEngine()` + `importMethods(governors, true, 1)`.
 * Each request gets its own state, so a concurrent call to the same
 * helper (or anywhere else that reads from `tournamentEngineAsync`)
 * can't contaminate this one's `setState(...).findMatchUp(...)` pair.
 *
 * Closes code-review fix #9 from the 2026-06-01 punch-list-cleanup
 * session. Earlier the call used the sync `tournamentEngine` singleton
 * and relied on the read-only invariant "no other src/ caller touches
 * the sync engine on the same hot path" — fragile by design. The
 * factory promoted `tournamentEngineAsync` to its public index in PR
 * #4405 so this swap is now possible without a custom governor build.
 */
// a setMatchUpStatus that names its matchUp but neither its draw nor its event
const unresolvedScoreEntries = (methods: any[]) =>
  (methods ?? []).filter(
    (m) => m?.method === 'setMatchUpStatus' && m.params?.matchUpId && !m.params.drawId && !m.params.eventId,
  );

/**
 * The draws of matchUpId-only score entries from `match_up_index`, inside the lock and before the fetch. The index is
 * kept for sharded tournaments alone (migration 062's trigger rebuilds it from every saved record), so for a document
 * tournament this finds nothing and `resolveMatchUpReferences` resolves from the record, as before. One indexed query,
 * and only when the queue holds such an entry.
 */
async function resolveMatchUpReferencesFromIndex(
  methods: any[],
  tournamentIds: string[],
  storage: TournamentStorageService,
): Promise<void> {
  if (tournamentIds?.length !== 1) return;
  const pending = unresolvedScoreEntries(methods);
  if (!pending.length) return;
  const matchUpIds = [...new Set<string>(pending.map(({ params }) => params.matchUpId))];
  const draws = await storage.fetchMatchUpDraws({ tournamentId: tournamentIds[0], matchUpIds });
  for (const { params } of pending) {
    const found = draws?.[params.matchUpId];
    if (!found) continue;
    params.drawId = found.drawId;
    if (found.eventId) params.eventId = found.eventId;
  }
}

async function resolveMatchUpReferences(
  methods: any[],
  tournamentRecords: Record<string, any> | undefined,
): Promise<void> {
  if (!methods?.length || !tournamentRecords) return;
  const tournamentIds = Object.keys(tournamentRecords);
  if (tournamentIds.length !== 1) return;
  const tournamentRecord = tournamentRecords[tournamentIds[0]];
  if (!tournamentRecord) return;

  // tournamentEngineAsync's setState + findMatchUp return promises; the
  // per-call state isolation runs the methods through asyncEngineInvoke
  // which is genuinely async. Each iteration awaits both calls.
  for (const { params } of unresolvedScoreEntries(methods)) {
    await tournamentEngineAsync.setState(tournamentRecord);
    const found: any = await tournamentEngineAsync.findMatchUp({ matchUpId: params.matchUpId });
    if (found?.matchUp?.drawId) {
      params.drawId = found.matchUp.drawId;
      if (found.matchUp.eventId) params.eventId = found.matchUp.eventId;
    }
  }
}

/**
 * The read-model side of a successful mutation, inside its tournament lock and transaction: the projection deltas
 * (built here in inline mode; recorded as intents for Projection-Producer in deferred mode) and the participant document
 * requests. Fail-soft: a failure requests a snapshot repair instead of failing the mutation.
 */
async function flushProjection(args: {
  intents: ProjectionIntent[];
  projectionOutbox: IProjectionOutboxStorage;
  mutatedTournamentRecords: Record<string, any>;
  partial: boolean;
  tournamentIds: string[];
  methods: any[];
}): Promise<void> {
  if (deltaMode() === 'deferred') await requestDeferredDeltas(args);
  else await enqueueInlineDeltas(args);

  // PUBLIC PARTICIPANT DOCUMENTS (W3), in either delta mode: one row per stale tournament, naming the participants
  // whose documents changed (076), inside the lock and the command's transaction, like a snapshot request. Projection-Producer builds the documents off the lock. Only a
  // participant or policy change requests one, so scoring adds nothing here. Fail-soft.
  const { intents, projectionOutbox, tournamentIds, methods } = args;
  try {
    const stale = documentRequests({ intents, methods, tournamentIds });
    if (stale.tournamentIds.length) {
      await projectionOutbox.requestParticipantDocuments(stale.tournamentIds, 'mutation', {
        participantIds: stale.participantIds,
      });
    }
  } catch (err: any) {
    Logger.error(`Participant document request failed: ${err?.message}`, 'executionQueue');
    // a snapshot span rebuilds every read-model row of the tournament, documents' sources included
    await requestRepair(projectionOutbox, tournamentIds, 'document_request_failed');
  }
}

/**
 * DEFERRED (PROJECTION_DELTA_MODE=deferred, migration 073): no delta is built inside the lock. The intents the notices
 * raised are recorded in the command's transaction, so they commit or roll back with the record exactly as inline
 * deltas do, and Projection-Producer builds the rows from the stored record off the lock (deltaProducer.ts). A failed
 * request falls back to a snapshot repair.
 */
async function requestDeferredDeltas({
  intents,
  projectionOutbox,
  tournamentIds,
}: {
  intents: ProjectionIntent[];
  projectionOutbox: IProjectionOutboxStorage;
  tournamentIds: string[];
}): Promise<void> {
  try {
    await projectionOutbox.requestDeltas(intentsByTournament(intents));
  } catch (err: any) {
    Logger.error(`Projection delta request failed: ${err?.message}`, 'executionQueue');
    await requestRepair(projectionOutbox, tournamentIds, 'delta_request_failed');
  }
}

/** INLINE (the default): build the deltas from the mutation's final state and enqueue them, inside the lock. */
async function enqueueInlineDeltas({
  intents,
  projectionOutbox,
  mutatedTournamentRecords,
  partial,
  tournamentIds,
}: {
  intents: ProjectionIntent[];
  projectionOutbox: IProjectionOutboxStorage;
  mutatedTournamentRecords: Record<string, any>;
  partial: boolean;
  tournamentIds: string[];
}): Promise<void> {
  try {
    const deltas = await buildProjectionDeltas({
      intents,
      tournamentRecords: mutatedTournamentRecords,
      // Bounded per-draw flatten against the mutation's FINAL saved state. Uses tournamentEngineAsync (per-request
      // async_hooks isolation, the same engine resolveMatchUpReferences uses) because the mutation engine instance does
      // not expose query methods. It shares this request's instance state, which already holds the saved records, so
      // the query reads them in place instead of copying the whole record once per draw. The query writes nothing.
      // The builder calls it for each draw an intent asks to flatten and for the draw of each changed matchUp, whose
      // competitor rows are written with its result. On a partial record both are draws the mutation loaded, with the
      // shell and the participants: what the factory's footprint for allDrawMatchUps asks for.
      flattenDraw: async (tournamentId: string, drawId: string) => {
        if (!mutatedTournamentRecords?.[tournamentId]) return [];
        if (asyncGlobalState.getTournamentRecords() !== mutatedTournamentRecords) {
          asyncGlobalState.setTournamentRecords(mutatedTournamentRecords);
        }
        const res: any = await tournamentEngineAsync.allDrawMatchUps({ tournamentId, drawId, inContext: true });
        // On a partial record a refusal must not read as a draw with no matchUps: fail the flush, which requests a
        // snapshot repair from the stored record.
        if (partial && !res?.matchUps) throw new Error(`partial record could not flatten draw ${drawId}`);
        return res?.matchUps ?? [];
      },
    });
    await projectionOutbox.enqueue(deltas);
  } catch (err: any) {
    Logger.error(`Projection outbox flush failed: ${err?.message}`, 'executionQueue');
    await requestRepair(projectionOutbox, tournamentIds, 'enqueue_failed');
  }
}

/**
 * A saved mutation whose read-model update failed asks for a full snapshot of its tournaments, so the read model is
 * repaired from the stored record instead of staying stale until someone notices (RECOVERY-004). The request is
 * recorded in the save's transaction, in its own savepoint, so it commits with the record. If it fails too, the
 * tournaments are named in the error so an operator can rebuild them; it never blocks the ack.
 */
async function requestRepair(
  outbox: Pick<IProjectionOutboxStorage, 'requestSnapshots'>,
  tournamentIds: string[],
  source: string,
) {
  try {
    await outbox.requestSnapshots(tournamentIds, source);
  } catch (err: any) {
    Logger.error(
      `Projection repair request failed (${source}); rebuild ${tournamentIds.join(', ')} by hand: ${err?.message}`,
      'executionQueue',
    );
  }
}
