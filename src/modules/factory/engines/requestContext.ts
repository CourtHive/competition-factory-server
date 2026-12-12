import { AsyncLocalStorage } from 'node:async_hooks';

import type { DeltaBuffer } from '../projection/projectionTypes';
import type { WriteScope } from '../helpers/writeScope';

/**
 * Request-scoped context for the factory notice subscriptions.
 *
 * DECISION: these three live in a CFS-owned AsyncLocalStorage, NOT in the factory engine state.
 * WHY: `publicNotices`, `deltaBuffer` and the per-request `cacheManager` are server concerns.
 * The factory owns the shape of `ImplemtationGlobalStateTypes`; widening it with CFS fields would
 * put the server's request plumbing inside the library's contract.
 *
 * WHY IT EXISTS AT ALL: the subscription handlers are deploy-scoped in shape — identical on every
 * request, nothing tournament-, provider- or user-dependent. They were re-registered per mutation
 * solely to rebind these three via closure, and because factory subscriptions are a single
 * per-context slot per topic, a second concurrent request overwrote the first's handlers and its
 * notices were delivered into the wrong arrays. Registering the handlers ONCE globally and reading
 * the per-request values from here removes that failure mode by construction: there is no longer
 * anything to overwrite. See competition-factory#4564.
 */
export type FactoryRequestContext = {
  publicNotices?: any[];
  deltaBuffer?: DeltaBuffer;
  services?: any;
  /**
   * `ged|<tid>|<eid>` keys this request evicted precisely, because a notice carried the eventId.
   *
   * Read by the controller's `invalidateTournamentCache`: when non-empty it skips its blanket
   * per-event sweep, trusting the targeted evictions. When EMPTY it sweeps every `ged|` key as
   * before. That is the fail-safe — a mutation whose notices never carry an eventId records
   * nothing here and gets the old, broader behaviour rather than leaving stale event data.
   */
  evictedEventKeys?: Set<string>;

  /**
   * Cache-key prefixes whose per-entity narrowing CANNOT be trusted this request, because a notice
   * that changed something at that grain did not carry the id needed to target it.
   *
   * This exists because a silent skip is indistinguishable from "nothing changed". `MODIFY_MATCHUP`
   * declares a `structureId` on its envelope but 57 of factory's 61 `modifyMatchUpNotice` call sites
   * never pass one — including every score path. Evicting nothing and then letting the controller
   * SPARE `gsd|` keys served a stale structure payload for the full TTL. Recording the prefix here
   * makes the controller sweep that tier instead, which is coarse but correct.
   */
  unnarrowablePrefixes?: Set<string>;

  /**
   * Every notice topic that fired during this request.
   *
   * Answers a different question from `evictedEventKeys` / `unnarrowablePrefixes`. Those ask *which
   * ENTITY changed* — this event, that draw — so the controller can spare the entities that did not.
   * This asks *what KIND of change it was*, so the controller can spare a cache entry that the kind
   * of change cannot possibly affect. The tournament participant roster (`gtp|<tid>`) is the case:
   * it is discarded today by every mutation, including every score, and a score cannot alter it.
   *
   * Recorded by wrapping the handler map at registration rather than by each handler opting in — a
   * topic added later must be recorded automatically, because a list someone has to remember to
   * update is precisely how "invalidate less" turns into "serve stale".
   */
  noticeTopics?: Set<string>;

  /**
   * Every drawId a notice named this request (`drawIdsFromNotice`), every draw a DELETED_DRAW_IDS notice removed,
   * and every draw an ADD_DRAW_DEFINITION notice created.
   *
   * Read once the save has committed, to take the targets of the deferred, report-only draw-integrity scan — see
   * helpers/executionQueueIntegrity.ts. Recorded centrally by the same wrapper that records `noticeTopics`, so a
   * draw-bearing topic added later is found without a list to update.
   */
  touchedDrawIds?: Set<string>;
  deletedDrawIds?: Set<string>;
  addedDrawIds?: Set<string>;

  /**
   * External effects a notice asks for (a draw-deletion audit row, a provider calendar update), held until the
   * mutation's records are saved.
   *
   * A notice describes work the engine did in memory, which is not always work the server keeps: a queue that is
   * refused after part of it committed still delivers the committed part's notices when rollback is off, and the
   * server then saves nothing. An effect run at notice time would record a deletion, or move a calendar row, that the
   * stored record never shows. `executionQueue` runs these only after a successful save and drops them otherwise.
   * Absent outside `executionQueue`, where an effect runs as `afterCommandCommit` decides.
   */
  savedEffects?: Array<() => Promise<void>>;

  /**
   * The rows this request's modifying notices say it changed (helpers/writeScope.ts), recorded by the engine
   * provider's `markModified` for every write, announced or not. Present only for a partly loaded sharded tournament
   * whose save writes back by notice; absent, nothing is recorded.
   */
  writeScope?: WriteScope;
};

const asyncLocalStorage = new AsyncLocalStorage<FactoryRequestContext>();

/**
 * DECISION: absent context returns an empty object rather than throwing or inventing state.
 * WHY: the handlers are registered process-wide, so they can fire for work that never established
 * a request context. Every consumer already guards (`services?.cacheManager`, `if (!publicNotices)
 * continue`, recorders no-op on an undefined buffer), so an empty context degrades to "collect
 * nothing, evict nothing" — never to another request's arrays.
 */
const EMPTY: FactoryRequestContext = Object.freeze({});

/** Bind a request context to `fn` and every async context it spawns. */
export function runWithRequestContext<T>(context: FactoryRequestContext, fn: () => T): T {
  return asyncLocalStorage.run(context, fn);
}

/** The current request's context, or an empty one when called outside a request. */
export function getRequestContext(): FactoryRequestContext {
  return asyncLocalStorage.getStore() ?? EMPTY;
}
