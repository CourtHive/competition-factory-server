import { DeltaBuffer, ProjectionIntent } from './projectionTypes';
import { timeItemConstants } from 'competition-factory';

const { ASSIGN_COURT, ASSIGN_VENUE, COURT_ORDER, SCHEDULED_DATE, SCHEDULED_TIME } = timeItemConstants;
const scheduleItems = new Set([ASSIGN_COURT, ASSIGN_VENUE, COURT_ORDER, SCHEDULED_DATE, SCHEDULED_TIME]);

/**
 * Request-scoped delta buffer. Created in executionQueue ONLY when the
 * projection-outbox feature is enabled; when absent every recorder below is a
 * no-op (guarded on a falsy `buffer`), so the mutation path is untouched.
 *
 * `tournamentIds` is the mutation's tournament scope, used to attribute notices
 * whose payload omits `tournamentId` (some draw/participant notices only carry
 * it when the caller passed it).
 */
export function createDeltaBuffer(tournamentIds: string[]): DeltaBuffer {
  return { intents: [], tournamentIds };
}

// Resolve the tournamentId for a notice item: prefer the payload's own id,
// else fall back to the mutation's sole tournament (the common single-record
// case). Returns undefined when the scope is ambiguous — the caller skips.
function tidOf(buffer: DeltaBuffer, itemTournamentId: string | undefined): string | undefined {
  if (itemTournamentId) return itemTournamentId;
  return buffer.tournamentIds.length === 1 ? buffer.tournamentIds[0] : undefined;
}

function push(buffer: DeltaBuffer | undefined, intent: ProjectionIntent): void {
  buffer?.intents.push(intent);
}

// ── ADD_MATCHUPS / ADD_DRAW_DEFINITION → bounded draw flatten ────────────────

/** ADD_MATCHUPS: `{ matchUps, tournamentId, eventId }`. Flatten each distinct
 *  draw the new matchUps belong to (the one point matchUp rows are created). */
export function recordAddMatchUps(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId) continue;
    const drawIds = new Set<string>();
    for (const matchUp of item?.matchUps ?? []) {
      if (matchUp?.drawId) drawIds.add(matchUp.drawId);
    }
    for (const drawId of drawIds) push(buffer, { kind: 'flattenDraw', tournamentId, drawId });
    push(buffer, { kind: 'touchTournament', tournamentId });
  }
}

/** ADD_DRAW_DEFINITION: `{ drawDefinition, tournamentId, eventId }`, key drawId. */
export function recordAddDraw(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    const drawId = item?.drawDefinition?.drawId;
    if (!tournamentId || !drawId) continue;
    push(buffer, { kind: 'flattenDraw', tournamentId, drawId });
    push(buffer, { kind: 'touchTournament', tournamentId });
  }
}

/** MODIFY_POSITION_ASSIGNMENTS: `{ positionAssignments, tournamentId, drawId, structureId, … }`.
 *  Position changes alter WHO is in each matchUp of the structure that owns the assignments (a round robin group owns
 *  its own), so the flatten is scoped to it. A structure the change feeds raises its own notice. Without a
 *  structureId the whole draw is re-flattened. */
export function recordPositionAssignments(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId || !item?.drawId) continue;
    const structureIds = namedStructureIds(item?.structureId ? [item.structureId] : undefined);
    push(
      buffer,
      structureIds
        ? { kind: 'flattenDraw', tournamentId, drawId: item.drawId, structureIds }
        : { kind: 'flattenDraw', tournamentId, drawId: item.drawId },
    );
  }
}

// ── MODIFY_MATCHUP → the changed matchUp's rows ──────────────────────────────

/**
 * The fields of a notice's matchUp that its result row reads (`readModel.matchUpResultRow`): status, winning side, the
 * two score strings, placement and progression edges. A stored legacy record may still use schedule time items.
 * Keep only the values and timestamps Factory uses to resolve them. No sides, check-ins or unrelated history.
 */
export function resultFieldsOf(matchUp: any): any {
  const { matchUpId, matchUpStatus, winningSide, winnerMatchUpId, loserMatchUpId, scheduledDate, venueId } = matchUp;
  const slim: any = { matchUpId, matchUpStatus, winningSide, winnerMatchUpId, loserMatchUpId, scheduledDate, venueId };
  if (matchUp.score) {
    slim.score = { scoreStringSide1: matchUp.score.scoreStringSide1, scoreStringSide2: matchUp.score.scoreStringSide2 };
  }
  if (matchUp.schedule) {
    const {
      scheduledDate: date,
      scheduledTime,
      calledAt,
      courtOrder,
      courtId,
      venueId: scheduledVenueId,
    } = matchUp.schedule;
    slim.schedule = { scheduledDate: date, scheduledTime, calledAt, courtOrder, courtId, venueId: scheduledVenueId };
  }
  if (Array.isArray(matchUp.timeItems)) {
    const items = matchUp.timeItems
      .filter((item) => scheduleItems.has(item?.itemType))
      .map(({ itemType, itemValue, createdAt }) => ({ itemType, itemValue, createdAt }));
    if (items.length) slim.timeItems = items;
  }
  return slim;
}

/** MODIFY_MATCHUP: `{ matchUp, tournamentId, drawId, context }`. Record the result fields straight from the notice,
 *  and the draw: the builder flattens it once per batch and writes each changed matchUp's full row set from it
 *  (buildProjectionDeltas resultDeltas). A notice that names no draw gets the result row alone. */
export function recordMatchUpResult(buffer: DeltaBuffer | undefined, item: any): void {
  if (!buffer) return;
  const tournamentId = tidOf(buffer, item?.tournamentId);
  const matchUp = item?.matchUp?.matchUpId ? resultFieldsOf(item.matchUp) : undefined;
  if (!tournamentId || !matchUp?.matchUpId) return;
  const drawId: string | undefined = item?.drawId || undefined;
  push(
    buffer,
    drawId
      ? { kind: 'matchUpResult', tournamentId, matchUp, drawId }
      : { kind: 'matchUpResult', tournamentId, matchUp },
  );
}

// ── tournament detail / participants / publish ──────────────────────────────

/** MODIFY_TOURNAMENT_DETAIL carrying `appliedPolicies`: tournament policies changed, so every draw is re-flattened. */
export function recordTournamentPolicies(buffer: DeltaBuffer | undefined, tournamentId: string | undefined): void {
  if (!buffer) return;
  const tid = tidOf(buffer, tournamentId);
  if (tid) push(buffer, { kind: 'flattenTournamentDraws', tournamentId: tid });
}

export function recordTouchTournament(buffer: DeltaBuffer | undefined, tournamentId: string | undefined): void {
  if (!buffer) return;
  const tid = tidOf(buffer, tournamentId);
  if (tid) push(buffer, { kind: 'touchTournament', tournamentId: tid });
}

/** ADD_PARTICIPANTS / MODIFY_PARTICIPANTS: `{ tournamentId, participants }`.
 *  Entry membership/person may have changed → refresh the entries fact. */
export function recordParticipants(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  // One entries intent per tournament, scoped to the participants the notices named. A notice that names none (or a
  // participant without an id) cannot be scoped, so its tournament falls back to the whole entries refresh.
  const scopes = new Map<string, Set<string> | undefined>();
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId) continue;
    const named: string[] = Array.isArray(item?.participants)
      ? item.participants.map((p: any) => p?.participantId)
      : [];
    const scoped = named.length > 0 && named.every(Boolean);
    const prior = scopes.has(tournamentId) ? scopes.get(tournamentId) : new Set<string>();
    if (!prior || !scoped) scopes.set(tournamentId, undefined);
    else scopes.set(tournamentId, new Set([...prior, ...named]));
  }
  for (const [tournamentId, ids] of scopes) {
    push(
      buffer,
      ids
        ? { kind: 'participants', tournamentId, participantIds: [...ids].sort() }
        : { kind: 'participants', tournamentId },
    );
  }
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId) continue;
    // The `participants` intent above refreshes the ENTRIES fact only. A participant's
    // name is also denormalized onto `match_up_competitors.participant_name`, which is
    // written exclusively by the draw-scoped flatten — so a rename left those rows stale
    // (found by the factory notice-conformance FIDELITY oracle). Fan out a targeted
    // name update per changed participant; the notice payload already carries the new
    // name, so this costs no record walk and no re-flatten.
    for (const participant of item?.participants ?? []) {
      const participantId = participant?.participantId;
      if (!participantId) continue;
      push(buffer, {
        kind: 'participantName',
        tournamentId,
        participantId,
        participantName: participant?.participantName ?? null,
      });
    }
  }
}

/** MODIFY_EVENT_ENTRIES / MODIFY_DRAW_ENTRIES: `{ tournamentId, eventId, entries }` /
 *  `{ tournamentId, eventId, drawId, drawEntries }`. Entry membership/status/position
 *  changed WITHOUT necessarily touching a participant record — refresh the entries
 *  fact directly. (The factory only began dispatching these topics with the
 *  notice-completeness work; before that, entries only refreshed on ADD/MODIFY_PARTICIPANTS.) */
export function recordEntries(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  // Entry rows are event-grained (entryRows walks event.entries), so a notice naming its event re-projects only that
  // event's entries. One without an eventId falls back to the whole tournament's entries.
  const seen = new Set<string>();
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId) continue;
    const eventId: string | undefined = item?.eventId || undefined;
    const key = `${tournamentId}::${eventId ?? '*'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    push(buffer, eventId ? { kind: 'entries', tournamentId, eventId } : { kind: 'entries', tournamentId });
  }
}

/** ADD_DRAW_DEFINITION `{ drawDefinition, tournamentId, eventId }` / MODIFY_DRAW_DEFINITION
 *  `{ tournamentId, eventId, drawDefinition, structureIds }`. Re-project the draw + its
 *  structures. (ADD_DRAW_DEFINITION also flattens matchUps via recordAddDraw — this is
 *  additive.)
 *
 *  With `scoped`, the intent carries the notice's `structureIds`: the structures the call changed, joined across the
 *  notices the factory coalesced (factory 8.3). A notice that lists none cannot be attributed and stays unscoped, the
 *  fail-safe direction. A new draw is never scoped: every one of its structures is new. */
export function recordDraw(buffer: DeltaBuffer | undefined, params: any[], { scoped = false } = {}): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    const drawId = item?.drawDefinition?.drawId ?? item?.drawId;
    if (!tournamentId || !drawId) continue;
    const structureIds = scoped ? namedStructureIds(item?.structureIds) : undefined;
    push(
      buffer,
      structureIds ? { kind: 'draw', tournamentId, drawId, structureIds } : { kind: 'draw', tournamentId, drawId },
    );
  }
}

function namedStructureIds(listed: unknown): string[] | undefined {
  if (!Array.isArray(listed) || !listed.length || !listed.every((id) => typeof id === 'string' && id)) return undefined;
  return [...new Set(listed as string[])].sort();
}

/**
 * Decided once per request, when its intents are complete: a draw change that came with no matchUp notice for its
 * draw (a round-naming policy attached to the draw, a structure renamed) can still move matchUp rows (`round_name`,
 * `structure_name`), and nothing else in the request will write them. Each such draw is flattened, limited to the
 * structures its notices named. A draw whose matchUps the request already writes (a score, a position change, a new
 * draw) gets no extra flatten.
 *
 * Here and not in the builder: Projection-Producer groups the intents of many requests, after which "this request
 * changed only the draw" can no longer be told.
 */
export function withDrawChangeFlattens(intents: ProjectionIntent[]): ProjectionIntent[] {
  const written = new Set<string>(); // tid::drawId, or tid::* for every draw of a tournament
  for (const intent of intents) {
    if (intent.kind === 'flattenDraw') written.add(`${intent.tournamentId}::${intent.drawId}`);
    else if (intent.kind === 'flattenTournamentDraws') written.add(`${intent.tournamentId}::*`);
    else if (intent.kind === 'matchUpResult' && intent.drawId) written.add(`${intent.tournamentId}::${intent.drawId}`);
  }
  // tid::drawId → the draw's scope: the structures named, or null once any notice for it named none
  const scopes = new Map<string, { tournamentId: string; drawId: string; structureIds: Set<string> | null }>();
  for (const intent of intents) {
    if (intent.kind !== 'draw') continue;
    const key = `${intent.tournamentId}::${intent.drawId}`;
    if (written.has(key) || written.has(`${intent.tournamentId}::*`)) continue;
    const scope = scopes.get(key) ?? {
      tournamentId: intent.tournamentId,
      drawId: intent.drawId,
      structureIds: new Set(),
    };
    if (!intent.structureIds) scope.structureIds = null;
    else for (const structureId of intent.structureIds) scope.structureIds?.add(structureId);
    scopes.set(key, scope);
  }
  const flattens: ProjectionIntent[] = [...scopes.values()].map(({ tournamentId, drawId, structureIds }) =>
    structureIds
      ? { kind: 'flattenDraw', tournamentId, drawId, structureIds: [...structureIds].sort() }
      : { kind: 'flattenDraw', tournamentId, drawId },
  );
  return flattens.length ? [...intents, ...flattens] : intents;
}

/** PUBLISH_ORDER_OF_PLAY `{ tournamentId, scheduledDates, eventIds }` / UNPUBLISH_ORDER_OF_PLAY
 *  `{ tournamentId, ... }`. Re-project the order-of-play publication state from the final
 *  record (published → upsert; unpublished → delete). */
export function recordOrderOfPlay(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  const seen = new Set<string>();
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && !seen.has(tournamentId)) {
      seen.add(tournamentId);
      push(buffer, { kind: 'orderOfPlay', tournamentId });
    }
  }
}

/** PUBLISH_PARTICIPANTS / UNPUBLISH_PARTICIPANTS: `{ tournamentId }`. Re-project the
 *  participant-list publication state (published → upsert; unpublished → delete). */
export function recordParticipantPublish(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  const seen = new Set<string>();
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && !seen.has(tournamentId)) {
      seen.add(tournamentId);
      push(buffer, { kind: 'participantPublish', tournamentId });
    }
  }
}

/** MODIFY_SCHEDULING_PROFILE: `{ tournamentId, schedulingProfile }`. Carry the profile in
 *  the intent so the flat plan is projected from exactly what was set (delete-by-tournament
 *  + re-insert; the plan can shrink). */
export function recordSchedulingProfile(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId)
      push(buffer, { kind: 'schedulingProfile', tournamentId, schedulingProfile: item?.schedulingProfile ?? [] });
  }
}

/** MODIFY_SEED_ASSIGNMENTS: `{ tournamentId, eventId, drawId, structureId, seedAssignments }`.
 *  A structure's seeds changed → re-project the seeds fact for that structure. Keyed
 *  by structureId so the builder does a delete-by-structure + re-insert (a cleared
 *  seed must not leave a stale row). */
export function recordSeeds(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && item?.structureId) push(buffer, { kind: 'seeds', tournamentId, structureId: item.structureId });
  }
}

/** ADD_EVENT / MODIFY_EVENT / PUBLISH_EVENT / UNPUBLISH_EVENT: an event was added
 *  or its attributes / publish state changed → re-project the event rows for the
 *  tournament. Payloads vary ({ event, tournamentId } / { eventId, tournamentId } /
 *  { eventData, tournamentId }) but all carry (or fall back to) tournamentId. */
export function recordEvents(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  const seen = new Set<string>();
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && !seen.has(tournamentId)) {
      seen.add(tournamentId);
      push(buffer, { kind: 'events', tournamentId });
    }
  }
}

/** DELETE_EVENT: `{ eventIds, tournamentId }`. Delete the event row + cascade its
 *  match_ups / entries. Deduped by eventId with the AUDIT-derived deleteEvent path
 *  in buildProjectionDeltas (both push a `deleteEvent` intent for the same id). */
export function recordDeleteEvent(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId) continue;
    for (const eventId of item?.eventIds ?? []) {
      if (eventId) push(buffer, { kind: 'deleteEvent', tournamentId, eventId });
    }
  }
}

/** Person self-claim: `addPersonOtherId` stamps `CANONICAL_PERSON` on a
 *  participant's `person.personOtherIds[]` and fires MODIFY_PARTICIPANTS. Detect
 *  that stamp and record a claimPerson intent so the read model's `person_id`
 *  (competitor + entry rows for that participantId) is updated to the canonical
 *  id — otherwise the person-scoped query (getMyParticipations) can't see the
 *  self-claimed rows (they carry only a provider personId, or NULL). Idempotent:
 *  fires on every modification of a claimed participant, always the same value. */
export function recordPersonClaims(buffer: DeltaBuffer | undefined, params: any[], canonicalOrg: string): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId) continue;
    for (const participant of item?.participants ?? []) {
      const participantId = participant?.participantId;
      const otherIds = participant?.person?.personOtherIds ?? [];
      const canonical = otherIds.find((o: any) => o?.organisationId === canonicalOrg);
      if (participantId && canonical?.personId) {
        push(buffer, { kind: 'claimPerson', tournamentId, participantId, personId: canonical.personId });
      }
    }
  }
}

/** PUBLISH_EVENT `{ eventData, tournamentId }` / UNPUBLISH_EVENT `{ tournamentId,
 *  eventId }`. Re-flatten the event's draws to recompute the `published` flag. */
export function recordRepublishEvent(
  buffer: DeltaBuffer | undefined,
  tournamentId: string | undefined,
  eventId: string | undefined,
): void {
  if (!buffer) return;
  const tid = tidOf(buffer, tournamentId);
  if (tid && eventId) push(buffer, { kind: 'republishEvent', tournamentId: tid, eventId });
}

// ── venues ──────────────────────────────────────────────────────────────────

/** ADD_VENUE / MODIFY_VENUE: `{ venue, tournamentId }`. */
export function recordVenue(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && item?.venue?.venueId) push(buffer, { kind: 'venue', tournamentId, venue: item.venue });
  }
}

/** DELETE_VENUE: `{ venueId, tournamentId }`. */
export function recordDeleteVenue(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && item?.venueId) push(buffer, { kind: 'deleteVenue', tournamentId, venueId: item.venueId });
  }
}

// ── deletes ─────────────────────────────────────────────────────────────────

/** DELETED_DRAW_IDS: `{ drawId, tournamentId, eventId }` (one per drawId). */
export function recordDeleteDraw(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (tournamentId && item?.drawId) push(buffer, { kind: 'deleteDraw', tournamentId, drawId: item.drawId });
  }
}

/** DELETED_MATCHUP_IDS: `{ matchUpIds, tournamentId, eventId }`. Individual
 *  matchUp removals that are NOT a whole-draw delete (structure/round removal,
 *  ad-hoc matchUp removal). A whole-draw delete is handled by DELETED_DRAW_IDS.
 *  The build guards against deleting a matchUp that was ALSO (re)built this cycle
 *  (e.g. a draw replace fires delete + add for the same ids). */
export function recordDeleteMatchUps(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    const matchUpIds = item?.matchUpIds ?? [];
    if (tournamentId && matchUpIds.length) push(buffer, { kind: 'deleteMatchUps', tournamentId, matchUpIds });
  }
}

/** DELETE_PARTICIPANTS: `{ participantIds, tournamentId }`. */
export function recordDeleteParticipants(buffer: DeltaBuffer | undefined, params: any[]): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    const participantIds = item?.participantIds ?? [];
    if (tournamentId && participantIds.length)
      push(buffer, { kind: 'deleteParticipants', tournamentId, participantIds });
  }
}

/** Event deletion fires only an AUDIT notice: `{ tournamentId, detail }` where
 *  `detail[].action === DELETE_EVENTS` (auditConstants) and the deleted event's
 *  id is on the entry payload. Extract eventId(s) and record a delete-by-event. */
export function recordDeleteEventsFromAudit(
  buffer: DeltaBuffer | undefined,
  params: any[],
  deleteEventsAction: string,
): void {
  if (!buffer || !Array.isArray(params)) return;
  for (const item of params) {
    const tournamentId = tidOf(buffer, item?.tournamentId);
    if (!tournamentId || !Array.isArray(item?.detail)) continue;
    for (const entry of item.detail) {
      if (entry?.action !== deleteEventsAction && entry?.type !== deleteEventsAction) continue;
      const eventId = entry?.payload?.eventId ?? entry?.payload?.event?.eventId;
      if (eventId) push(buffer, { kind: 'deleteEvent', tournamentId, eventId });
    }
  }
}
