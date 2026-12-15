import { auditConstants, governors, asyncEngine, globalState, topicConstants } from 'competition-factory';
import { afterCommandCommit } from 'src/storage/postgres/commandTransaction';
import { drawIdsFromNotice } from '../helpers/executionQueueIntegrity';
import { getRequestContext } from './requestContext';
import asyncGlobalState from './asyncGlobalState';
import { Logger } from '@nestjs/common';
import {
  recordAddDraw,
  recordAddMatchUps,
  recordDeleteDraw,
  recordDeleteEvent,
  recordDeleteMatchUps,
  recordDeleteParticipants,
  recordDeleteEventsFromAudit,
  recordDeleteVenue,
  recordDraw,
  recordEntries,
  recordEvents,
  recordOrderOfPlay,
  recordParticipantPublish,
  recordSchedulingProfile,
  recordMatchUpResult,
  recordParticipants,
  recordPersonClaims,
  recordPositionAssignments,
  recordRepublishEvent,
  recordSeeds,
  recordTournamentPolicies,
  recordTouchTournament,
  recordVenue,
} from '../projection/deltaBuffer';

// constants and types
import { CANONICAL_PERSON } from 'src/common/constants/canonicalPerson';
import type { FactoryEngineTyped } from 'competition-factory';
import type { FactoryRequestContext } from './requestContext';

const traverse = true;
const global = true;
const depth = 1;

globalState.setStateMethods(governors, traverse, depth, global); // globally imports methods from governors
globalState.setStateProvider(asyncGlobalState);
// Draw-only writes stamp their draw definitions. Tournament-wide changes still stamp the shell.
globalState.setStampScope('modified');
globalState.setGlobalSubscriptions({
  subscriptions: {
    // any subscriptions that don't need access to cacheManager can go here
  },
});
// CODES Phase 6: the server is the canonical audit trail for drawDeletions.
// The factory suppresses all local drawDeletions writes when this is true,
// dispatches only the AUDIT topic notice. The AuditService subscription below
// captures the snapshot.
globalState.setAuditAuthorityServer(true);
// DECISION: no module-scope createInstanceState().
// WHY: seeding once at import gave every request in the process the SAME instance state —
// per-request isolation in name only. Each entry point now establishes its own context via
// asyncGlobalState.runWithInstanceState(). getInstanceState() lazily creates a context-scoped
// state and warns when an entry point forgets — it never shares one process-wide state.
// See competition-factory#4564.

// DECISION: the subscription handlers are registered ONCE, at module scope, and read their
// per-request values from the request context instead of from closures.
// WHY: every handler below is deploy-scoped in shape — identical on every request, nothing
// tournament-, provider- or user-dependent. They were re-registered on every mutation solely to
// rebind publicNotices / deltaBuffer / cacheManager via closure. Factory keeps ONE subscription
// slot per topic, so a second concurrent request overwrote the first's handlers and delivered its
// notices into the wrong arrays. Registering once removes that failure mode by construction —
// there is nothing left to overwrite — and takes per-request registration off the mutation hot
// path. See competition-factory#4564.
const requestPublicNotices = () => getRequestContext().publicNotices;
const requestDeltaBuffer = () => getRequestContext().deltaBuffer;
const requestServices = () => getRequestContext().services;

/**
 * An external effect a notice asks for, run once the mutation's records are saved (see
 * FactoryRequestContext.savedEffects). Outside `executionQueue` there is no save to wait for, and the effect runs
 * after the durable command commits, or at once when there is none.
 */
const afterSave = (effect: () => Promise<void>) => {
  const savedEffects = getRequestContext().savedEffects;
  if (savedEffects) savedEffects.push(effect);
  else void afterCommandCommit(effect);
};

/**
 * Delete the per-event `ged|<tid>|<eid>` key and record that a targeted eviction happened.
 *
 * The controller's `invalidateTournamentCache` consults `requestEvictedEventKeys()` and skips its
 * blanket `ged|` sweep only when at least one targeted eviction was recorded. That is the fail-safe:
 * a mutation whose notices never carry an eventId evicts nothing here, the set stays empty, and the
 * controller falls back to the old tournament-wide behaviour rather than serving stale event data.
 */
const evictKey = (key: string) => {
  requestServices()?.cacheManager?.del(key);
  getRequestContext().evictedEventKeys?.add(key);
};

/**
 * Evict the EVENT tier. Both `drawsProfile` variants are separate documents under separate keys, so
 * both must go — the controller spares a per-entity key only on an EXACT `evicted.has(key)` match, so
 * omitting the thin one would serve a stale draw list for the full TTL. Same reasoning as
 * `evictDrawData` below.
 */
const evictEventData = (tournamentId, eventId) => {
  if (!tournamentId) return;
  if (!eventId) {
    getRequestContext().unnarrowablePrefixes?.add('ged|');
    return;
  }
  evictKey(`ged|${tournamentId}|${eventId}`);
  evictKey(`ged|${tournamentId}|${eventId}|s`);
  evictKey(`ged|${tournamentId}|${eventId}|n`);
};

/**
 * Evict the DRAW tier. Both `structuresProfile` variants are separate documents under separate keys,
 * so both must go — sparing the thin one would serve a stale structure list.
 */
const evictDrawData = (tournamentId, drawId) => {
  if (!tournamentId) return;
  if (!drawId) {
    getRequestContext().unnarrowablePrefixes?.add('gdd|');
    return;
  }
  evictKey(`gdd|${tournamentId}|${drawId}`);
  evictKey(`gdd|${tournamentId}|${drawId}|s`);
  evictKey(`gdd|${tournamentId}|${drawId}|n`);
};

/**
 * Evict the STRUCTURE tier.
 *
 * A missing `structureId` is NOT a no-op: it means something changed at structure grain that we
 * cannot attribute, so the controller must not spare `gsd|` keys. Returning quietly here is what
 * turned "invalidate less" into "serve stale".
 */
const evictStructureData = (tournamentId, structureId) => {
  if (!tournamentId) return;
  if (!structureId) {
    getRequestContext().unnarrowablePrefixes?.add('gsd|');
    return;
  }
  evictKey(`gsd|${tournamentId}|${structureId}`);
};

/**
 * Publishing changes which draws, structures and rounds the public may see, and the public reads
 * them through the DRAW (`gdd|`) and STRUCTURE (`gsd|`) tiers as well as the event tier. Evicting
 * only `ged|` left courthive-public serving a structure, draw or round for the full 3-minute TTL
 * after it was withheld: found by the Guidon publishing journey, where unpublishing a qualifying
 * draw's MAIN reached the stored publish state and `eventdata`, while `drawdata` answered from cache
 * with both structures.
 *
 * Both tiers are marked unnarrowable rather than targeted. The notice's `eventData` is built with
 * the publish state applied, so it lists only what is visible AFTER the change: the draw or
 * structure just withheld is exactly the one it omits. The controller sweeps an unnarrowable tier
 * tournament-wide, which is the fail-safe direction.
 */
const sweepPublishTiers = () => {
  getRequestContext().unnarrowablePrefixes?.add('gdd|');
  getRequestContext().unnarrowablePrefixes?.add('gsd|');
};

const clearCache = (tournamentId) => {
  if (!tournamentId || typeof tournamentId !== 'string') return;
  // Evict every fixed-shape per-tournament cache key on every mutation-triggered notice. Mutations
  // arrive only as `POST /factory` (the socket executionQueue was retired 2026-10-09), whose
  // invalidateTournamentCache then sweeps everything else through its key side-table, flag-variant
  // gti|<tid>|<flags> keys included.
  requestServices()?.cacheManager?.del(`gti|${tournamentId}`);
  requestServices()?.cacheManager?.del(`gtm|${tournamentId}`);
  requestServices()?.cacheManager?.del(`gac|${tournamentId}`);
  requestServices()?.cacheManager?.del(`gtp|${tournamentId}`);
  requestServices()?.cacheManager?.del(`gmr|${tournamentId}`);
};
/**
 * Topic → handler map. Exported so the wiring can be asserted directly: registration happens once
 * at module load, so a spec cannot capture it by spying on a per-request call. Handlers read their
 * per-request values from the request context — drive them inside
 * `runWithRequestContext({ deltaBuffer, publicNotices })`.
 */

export const subscriptionHandlers = {
  [topicConstants.MERGE_INDIVIDUAL_PARTICIPANTS]: (params) => {
    // A consolidation changes competitive identities without changing draw positions or scores.
    // Ordinary MODIFY_MATCHUP projects slim result columns only; rebuild the affected competitor rows explicitly.
    for (const item of params ?? []) {
      recordPositionAssignments(
        requestDeltaBuffer(),
        (item.drawIds ?? []).map((drawId: string) => ({
          tournamentId: item.tournamentId,
          drawId,
        })),
      );
    }
  },
  [topicConstants.MODIFY_MATCHUP]: (params) => {
    for (const item of params) {
      clearCache(item.tournamentId);
      recordMatchUpResult(requestDeltaBuffer(), item);
      // A score changes the structure it is in AND the draw containing it, so both tiers go — but
      // only THOSE. Sibling structures and other draws keep their cached payloads, which is the whole
      // point of giving them their own keys. drawId/structureId ride the notice as of factory 6.27.0.
      evictStructureData(item.tournamentId, item.structureId);
      evictDrawData(item.tournamentId, item.drawId);
      const matchUp = item?.matchUp;
      const notices = requestPublicNotices();
      if (!matchUp || !notices) continue;
      notices.push({
        topic: topicConstants.MODIFY_MATCHUP,
        tournamentId: item.tournamentId,
        matchUp: {
          matchUpStatus: matchUp.matchUpStatus,
          drawPositions: matchUp.drawPositions,
          winningSide: matchUp.winningSide,
          matchUpId: matchUp.matchUpId,
          score: matchUp.score,
        },
      });
    }
  },
  [topicConstants.MODIFY_POSITION_ASSIGNMENTS]: (params) => {
    recordPositionAssignments(requestDeltaBuffer(), params);
    for (const item of params) {
      // Clear event data cache using the eventId from position assignment notices
      evictEventData(item.tournamentId, item.eventId);
      evictStructureData(item.tournamentId, item.structureId);
      evictDrawData(item.tournamentId, item.drawId);
      clearCache(item.tournamentId);
      requestPublicNotices()?.push({
        topic: topicConstants.MODIFY_POSITION_ASSIGNMENTS,
        positionAssignments: item.positionAssignments,
        tournamentId: item.tournamentId,
        structureId: item.structureId,
        eventId: item.eventId,
        drawId: item.drawId,
      });
    }
  },
  [topicConstants.PUBLISH_EVENT]: (params) => {
    if (Array.isArray(params)) {
      recordEvents(requestDeltaBuffer(), params); // event.published flag on the events row
      sweepPublishTiers();
      for (const item of params) {
        const eventId = item.eventData?.eventInfo?.eventId;
        if (item.tournamentId && eventId) {
          // Invalidate rather than seed: the controller's cacheFx wraps the
          // factory result as { success, eventData, participants }, but
          // item.eventData here is only the inner eventData object — seeding
          // it directly would serve a participants-less shape to the next
          // public reader for the full TTL, blanking every bracket side to TBD.
          evictEventData(item.tournamentId, eventId);
        }
        clearCache(item.tournamentId);
        recordRepublishEvent(requestDeltaBuffer(), item.tournamentId, eventId);
        requestPublicNotices()?.push({
          topic: topicConstants.PUBLISH_EVENT,
          tournamentId: item.tournamentId,
          eventId,
        });
      }
    }
  },
  [topicConstants.UNPUBLISH_EVENT]: (params) => {
    recordEvents(requestDeltaBuffer(), params); // event.published flag on the events row
    sweepPublishTiers();
    for (const item of params) {
      evictEventData(item.tournamentId, item.eventId);
      clearCache(item.tournamentId);
      recordRepublishEvent(requestDeltaBuffer(), item.tournamentId, item.eventId);
      requestPublicNotices()?.push({
        topic: topicConstants.UNPUBLISH_EVENT,
        tournamentId: item.tournamentId,
        eventId: item.eventId,
      });
    }
  },
  [topicConstants.UNPUBLISH_ORDER_OF_PLAY]: (params) => {
    recordOrderOfPlay(requestDeltaBuffer(), params); // order-of-play publication state
    for (const item of params) {
      if (item?.tournamentId) {
        const key = `gtm|${item.tournamentId}`;
        requestServices()?.cacheManager?.del(key);
      }
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId); // refresh tournaments.published
      requestPublicNotices()?.push({
        topic: topicConstants.UNPUBLISH_ORDER_OF_PLAY,
        tournamentId: item.tournamentId,
      });
    }
  },
  [topicConstants.PUBLISH_ORDER_OF_PLAY]: (params) => {
    recordOrderOfPlay(requestDeltaBuffer(), params); // order-of-play publication state
    for (const item of params) {
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId); // refresh tournaments.published
      requestPublicNotices()?.push({
        topic: topicConstants.PUBLISH_ORDER_OF_PLAY,
        tournamentId: item.tournamentId,
      });
    }
  },
  [topicConstants.PUBLISH_PARTICIPANTS]: (params) => {
    recordParticipantPublish(requestDeltaBuffer(), params); // participant-list publish state
    for (const item of params) {
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId); // refresh tournaments.published
      requestPublicNotices()?.push({
        topic: topicConstants.PUBLISH_PARTICIPANTS,
        tournamentId: item.tournamentId,
      });
    }
  },
  [topicConstants.UNPUBLISH_PARTICIPANTS]: (params) => {
    recordParticipantPublish(requestDeltaBuffer(), params);
    for (const item of params) {
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId);
      requestPublicNotices()?.push({
        topic: topicConstants.UNPUBLISH_PARTICIPANTS,
        tournamentId: item.tournamentId,
      });
    }
  },
  // A tournament published for its REGISTRATION PHASE — information published, nothing inside it yet
  // (factory 7.0.0, punch list P23). It is the first publish that can make a tournament public with no
  // draw, so without these the read model would keep `published = false` for exactly the tournaments
  // online search exists to find. No participant data changes, so no roster concern.
  [topicConstants.PUBLISH_TOURNAMENT_INFO]: (params) => {
    for (const item of params) {
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId); // refresh tournaments.published
      requestPublicNotices()?.push({
        topic: topicConstants.PUBLISH_TOURNAMENT_INFO,
        tournamentId: item.tournamentId,
      });
    }
  },
  [topicConstants.UNPUBLISH_TOURNAMENT_INFO]: (params) => {
    for (const item of params) {
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId);
      requestPublicNotices()?.push({
        topic: topicConstants.UNPUBLISH_TOURNAMENT_INFO,
        tournamentId: item.tournamentId,
      });
    }
  },
  // the tournament went dark (no information, order-of-play, participants or published event)
  // → refresh the aggregate tournaments.published flag.
  [topicConstants.UNPUBLISH_TOURNAMENT]: (params) => {
    for (const item of params) {
      clearCache(item.tournamentId);
      recordTouchTournament(requestDeltaBuffer(), item.tournamentId);
    }
  },
  [topicConstants.AUDIT]: (params) => {
    // Each params entry: { tournamentId, detail: auditTrail }
    // auditTrail is an array of audit entries; deleteDrawDefinitions emits
    // one entry per deleted draw with action=DELETE_DRAW_DEFINITIONS and
    // payload.drawDefinitions being a single-element array of the snapshot.
    // Event deletion fires ONLY an AUDIT notice (no dedicated topic) —
    // record the read-model delete before the auditService guard so it
    // runs even when audit is unavailable.
    recordDeleteEventsFromAudit(requestDeltaBuffer(), params, auditConstants.DELETE_EVENTS);
    const auditService = requestServices()?.auditService;
    if (!auditService) return;
    for (const item of params) {
      const { tournamentId, detail } = item ?? {};
      if (!tournamentId || !Array.isArray(detail)) continue;
      for (const entry of detail) {
        if (entry?.action !== auditConstants.DELETE_DRAW_DEFINITIONS) continue;
        const drawDefinitions = entry?.payload?.drawDefinitions ?? [];
        const eventId = entry?.payload?.eventId;
        const auditData = entry?.payload?.auditData;
        for (const drawDefinition of drawDefinitions) {
          const record = {
            tournamentId,
            eventId,
            drawId: drawDefinition?.drawId,
            drawName: drawDefinition?.drawName,
            drawType: drawDefinition?.drawType,
            deletedDrawSnapshot: drawDefinition,
            auditData,
            userId: requestServices()?.userId,
            userEmail: requestServices()?.userEmail,
            source: requestServices()?.auditSource,
          };
          // A deletion is recorded only once the record that no longer holds the draw is saved.
          afterSave(() =>
            auditService.recordDrawDeletion(record).catch(() => {
              /* fail-soft — AuditService logs internally */
            }),
          );
        }
      }
    }
  },
  [topicConstants.MODIFY_TOURNAMENT_DETAIL]: (params) => {
    const tournamentUpdates = params.reduce((tu, item) => {
      const { tournamentId, ...updates } = item;
      tu[tournamentId] = { ...tu[tournamentId], ...updates };
      return tu;
    }, {});

    for (const [tournamentId, tournamentUpdate] of Object.entries(tournamentUpdates)) {
      recordTouchTournament(requestDeltaBuffer(), tournamentId);
      // The notice carries only the attributes that changed: `appliedPolicies` means tournament policies did, and a
      // round-naming policy renames rounds in every draw (notice-completeness.spec.ts).
      if ((tournamentUpdate as any)?.appliedPolicies) recordTournamentPolicies(requestDeltaBuffer(), tournamentId);
      const { parentOrganisation, ...updates } = tournamentUpdate as any;
      const providerId = parentOrganisation?.organisationId;
      if (providerId) {
        const storage = requestServices()?.tournamentStorageService;
        // Not awaited, so inside a durable command it must not run on the command's connection: its later
        // queries could land after COMMIT, on a client already released to another request. It runs after
        // the save (and the commit) instead, and the save path has already re-derived the calendar row from the record.
        if (storage)
          afterSave(() =>
            storage
              .modifyProviderCalendar({ providerId, tournamentId, updates })
              .then(() => undefined)
              .catch((err) => Logger.error(`Calendar update failed: ${err?.message}`, 'getMutationEngine')),
          );
      }
    }
  },
  // ── Read-model projection producers (flag-gated via requestDeltaBuffer()) ─────────
  // Each recorder is a no-op when requestDeltaBuffer() is undefined (feature off), so
  // subscribing here is inert on the mutation path until switched on. These
  // topics had no prior CFS subscription; the factory only retains a notice
  // when a subscription exists, so they must be registered to be observed.
  [topicConstants.ADD_MATCHUPS]: (params) => recordAddMatchUps(requestDeltaBuffer(), params),
  [topicConstants.ADD_DRAW_DEFINITION]: (params) => {
    recordAddDraw(requestDeltaBuffer(), params); // flatten matchUps
    recordDraw(requestDeltaBuffer(), params);
    for (const item of params ?? []) evictDrawData(item?.tournamentId, item?.drawDefinition?.drawId ?? item?.drawId); // draw + structures rows
  },
  [topicConstants.MODIFY_DRAW_DEFINITION]: (params) => {
    recordDraw(requestDeltaBuffer(), params, { scoped: true });
    // `modifyDrawNotice` carries eventId, and fires alongside every MODIFY_MATCHUP that has a
    // drawDefinition — so this is where a SCORE gets its per-event eviction. MODIFY_MATCHUP does not
    // carry an eventId of its own on every path, so evicting here keeps the score path precise.
    for (const item of params ?? []) {
      evictEventData(item?.tournamentId, item?.eventId);
      // The drawId is nested — this topic has no top-level one. Covers draw-shape changes that never
      // emit a MODIFY_MATCHUP (structure edits, seeding), which would otherwise leave `gdd|` stale.
      evictDrawData(item?.tournamentId, item?.drawDefinition?.drawId);
      // Every structure of the draw goes. The notice is per draw: its `structureId` names at most one
      // of the structures a call changed, and a change it alone announces (a rename, a format, an
      // attached or reset structure) has no other notice to evict `gsd|` for it. A draw that arrives
      // without its structures cannot be attributed, so `gsd|` is not spared at all.
      // Not narrowed to the notice's `structureIds` (the read model's structure rows are): a `gsd|` payload
      // carries the draw's `drawInfo` (updatedAt, drawActive, drawCompleted, participantPlacements,
      // drawPublished) beside its one structure, so any change to the draw changes every structure's payload.
      // A round robin's groups are structures inside its container, and are read by their own ids.
      const structures = item?.drawDefinition?.structures;
      if (!structures?.length) evictStructureData(item?.tournamentId, undefined);
      const evictWithin = (within: any[] = []) => {
        for (const structure of within) {
          evictStructureData(item?.tournamentId, structure?.structureId);
          evictWithin(structure?.structures);
        }
      };
      evictWithin(structures);
    }
  },
  [topicConstants.ADD_PARTICIPANTS]: (params) => {
    recordParticipants(requestDeltaBuffer(), params);
    recordPersonClaims(requestDeltaBuffer(), params, CANONICAL_PERSON);
  },
  [topicConstants.MODIFY_PARTICIPANTS]: (params) => {
    recordParticipants(requestDeltaBuffer(), params);
    recordPersonClaims(requestDeltaBuffer(), params, CANONICAL_PERSON);
  },
  [topicConstants.ADD_EVENT]: (params) => recordEvents(requestDeltaBuffer(), params),
  [topicConstants.MODIFY_EVENT]: (params) => recordEvents(requestDeltaBuffer(), params),
  [topicConstants.DELETE_EVENT]: (params) => recordDeleteEvent(requestDeltaBuffer(), params),
  // publishing/un-publishing event seeding flips the event's publish status
  // (getEventPublishStatus, which drives events.published in cast) — re-cast the
  // events rows so query_events.published does not go stale on a seeding publish.
  [topicConstants.PUBLISH_EVENT_SEEDING]: (params) => recordEvents(requestDeltaBuffer(), params),
  [topicConstants.UNPUBLISH_EVENT_SEEDING]: (params) => recordEvents(requestDeltaBuffer(), params),
  [topicConstants.MODIFY_EVENT_ENTRIES]: (params) => recordEntries(requestDeltaBuffer(), params),
  [topicConstants.MODIFY_DRAW_ENTRIES]: (params) => recordEntries(requestDeltaBuffer(), params),
  [topicConstants.MODIFY_SEED_ASSIGNMENTS]: (params) => recordSeeds(requestDeltaBuffer(), params),
  [topicConstants.MODIFY_SCHEDULING_PROFILE]: (params) => recordSchedulingProfile(requestDeltaBuffer(), params),
  [topicConstants.ADD_VENUE]: (params) => recordVenue(requestDeltaBuffer(), params),
  [topicConstants.MODIFY_VENUE]: (params) => recordVenue(requestDeltaBuffer(), params),
  [topicConstants.DELETE_VENUE]: (params) => recordDeleteVenue(requestDeltaBuffer(), params),
  [topicConstants.DELETED_DRAW_IDS]: (params) => recordDeleteDraw(requestDeltaBuffer(), params),
  [topicConstants.DELETED_MATCHUP_IDS]: (params) => recordDeleteMatchUps(requestDeltaBuffer(), params),
  [topicConstants.DELETE_PARTICIPANTS]: (params) => recordDeleteParticipants(requestDeltaBuffer(), params),
};

// DECISION: registration stays PER REQUEST, but the handler map is a module-scope constant.
// WHY: factory's addNotice drops a notice unless an INSTANCE subscription exists for the topic
// (`!instanceState.subscriptions[topic] && !isGlobalSubscription`), so registering only via
// setGlobalSubscriptions silently collects nothing — caught by the audit and broadcast e2e specs.
// Re-registration is now harmless: every request writes the SAME function references, so a
// concurrent request overwriting another's subscriptions is a no-op rather than a hijack. The
// hazard was never the re-registration — it was the handlers closing over per-request data.

/**
 * A mutation engine instance. Subscriptions are registered once at module scope (above), so this
 * no longer takes services / publicNotices / deltaBuffer — the handlers read those from the
 * request context the caller establishes via runWithRequestContext().
 */
/**
 * Notice topics after which the tournament participant roster (`gtp|<tid>`) is UNCHANGED, so the
 * controller may keep its cached copy instead of discarding it.
 *
 * An ALLOW-LIST, and deliberately so. Keeping the roster when it should have been discarded serves a
 * stale one — a withdrawn player still listed, a corrected name still wrong — for the full TTL, and
 * nothing reports it. Anything absent from this set keeps today's discard-everything behaviour, so an
 * omission costs a little performance rather than correctness.
 *
 * The roster payload (`publicQueries.getParticipants`) is built WITHOUT `allParticipantResults` and
 * WITHOUT `withDraws`, so it carries no results, no draws and no matchUps. What it does carry —
 * `events[]` entry data, `seedings`, `timeItems`, name/person/rankings/ratings — is what the excluded
 * topics can move.
 *
 * Membership here is evidence-backed, not inferred. Measured against factory `mocksEngine`, with a
 * positive control proving the check can see a change (a `modifyParticipant` rename moves 1 entry):
 *   - completing qualifying matchUps  → 0 roster entries change  (MODIFY_MATCHUP)
 *   - a LANDED `assignDrawPosition`   → 0 roster entries change  (MODIFY_POSITION_ASSIGNMENTS)
 *
 * Draw-definition topics are deliberately ABSENT despite looking safe: generating or modifying a draw
 * is adjacent to entry handling and has not been probed. The win is dominated by MODIFY_MATCHUP
 * anyway, so there is nothing to gain by guessing.
 *
 * See `Mentat/planning/D2_PARTICIPANT_CACHE_ATTRIBUTION.md`.
 */
export const ROSTER_SAFE_TOPICS: ReadonlySet<string> = new Set([
  topicConstants.MODIFY_MATCHUP,
  topicConstants.ADD_MATCHUPS,
  topicConstants.DELETED_MATCHUP_IDS,
  topicConstants.MODIFY_POSITION_ASSIGNMENTS,
  topicConstants.MODIFY_SCHEDULING_PROFILE,
  topicConstants.ADD_VENUE,
  topicConstants.MODIFY_VENUE,
  topicConstants.DELETE_VENUE,
  topicConstants.PUBLISH_ORDER_OF_PLAY,
  topicConstants.UNPUBLISH_ORDER_OF_PLAY,
  topicConstants.MODIFY_TOURNAMENT_DETAIL,
  topicConstants.AUDIT,
]);

/**
 * Record the draws a notice names, for the deferred draw-integrity scan. Only when the request asked for them (the
 * sets exist), and never at the cost of the handler: a failure to record is a failure of the check, not the notice.
 */
function recordTouchedDraws(context: FactoryRequestContext, topic: string, params: any) {
  if (!context.touchedDrawIds) return;
  try {
    const { touched, deleted, added } = drawIdsFromNotice(topic, params);
    for (const drawId of touched) context.touchedDrawIds?.add(drawId);
    for (const drawId of deleted) context.deletedDrawIds?.add(drawId);
    for (const drawId of added) context.addedDrawIds?.add(drawId);
  } catch (err: any) {
    Logger.warn(
      `draw-integrity: could not read drawIds from ${topic}: ${err?.message ?? String(err)}`,
      'DrawIntegrity',
    );
  }
}

/**
 * The handler map, wrapped so every topic that fires is recorded on the request context.
 *
 * Wrapped centrally rather than by editing each handler: a topic added to `subscriptionHandlers`
 * later is then recorded with no further action, and an unrecorded topic would silently look like
 * "nothing of that kind happened" — which is the direction that serves stale data.
 */
const recordingSubscriptionHandlers = Object.fromEntries(
  Object.entries(subscriptionHandlers).map(([topic, handler]) => [
    topic,
    (params: any) => {
      const context = getRequestContext();
      context.noticeTopics?.add(topic);
      recordTouchedDraws(context, topic, params);
      return (handler as (p: any) => any)(params);
    },
  ]),
);

export function getMutationEngine(): FactoryEngineTyped {
  const engineAsync = asyncEngine() as unknown as FactoryEngineTyped;
  // DECISION: register AFTER asyncEngine() — engine construction resets the instance state's
  // subscriptions, so registering first silently produced a context with zero subscriptions and
  // addNotice then dropped every notice (no handler fired at all).
  globalState.setSubscriptions({ subscriptions: recordingSubscriptionHandlers });
  return engineAsync;
}
