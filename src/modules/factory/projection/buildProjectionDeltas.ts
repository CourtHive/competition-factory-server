import { participantConstants, readModel } from 'competition-factory';

import { ProjectionDelta } from 'src/storage/interfaces/projection-outbox-storage.interface';

import { ProjectionIntent } from './projectionTypes';
import {
  TABLE_TOURNAMENTS,
  TABLE_TOURNAMENT_DISCOVERY,
  TABLE_EVENTS,
  TABLE_DRAWS,
  TABLE_STRUCTURES,
  TABLE_SEEDS,
  TABLE_MATCH_UPS,
  TABLE_MATCH_UP_COMPETITORS,
  TABLE_ENTRIES,
  TABLE_VENUES,
  TABLE_COURTS,
  TABLE_ORDER_OF_PLAY,
  TABLE_SCHEDULING_PROFILE,
  TABLE_PARTICIPANT_PUBLISH,
  TABLE_TOURNAMENT_VENUES,
  LINK_CANONICAL,
} from './projectionConstants';

// Sourced from factory rather than redeclared locally: this must be the SAME value
// factory stamps into `match_up_competitors.participant_type`, or the TEAM-grain
// name update below silently matches nothing.
const { TEAM: TEAM_PARTICIPANT } = participantConstants;

// Row builders + person/publish resolution come from the factory read-model
// toolkit — the SINGLE source shared with cast() (no CFS-local copy). The
// incremental producer stays per-draw; it just reuses the same row logic.
const {
  entryRows,
  eventRow,
  drawRow,
  structureRow,
  seedRow,
  matchUpResultRow,
  matchUpRowSet,
  tournamentRow,
  venueRow,
  courtRow,
  orderOfPlayRow,
  schedulingProfileRows,
  participantPublishRow,
  resolveMatchUpPublishState,
  getEventPublishStatus,
  isEventPublished,
  applyProgressionEdges,
  getTournamentPublishStatus,
} = readModel;
type MatchUpRowContext = readModel.MatchUpRowContext;

// cast() builds the tournaments row with `projectedTournamentRow` where the installed factory has
// it: that builder adds the columns a full projection carries beyond `tournamentRow`. Using the
// same one keeps this producer byte-identical to cast(). A factory without it has no such columns,
// so `tournamentRow` is already the whole row there. Read from the toolkit by name, not
// destructured, so this compiles against either.
type TournamentRowBuilder = (record: any) => ReturnType<typeof tournamentRow>;
const projectTournamentRow: TournamentRowBuilder =
  (readModel as unknown as { projectedTournamentRow?: TournamentRowBuilder }).projectedTournamentRow ?? tournamentRow;

export interface BuildDeltasArgs {
  intents: ProjectionIntent[];
  tournamentRecords: Record<string, any>;
  // Bounded per-draw flatten against the mutation's final state — returns the
  // hydrated (in-context) matchUps of ONE draw. Injected so the engine specifics
  // stay in executionQueue and this module is purely testable.
  flattenDraw: (tournamentId: string, drawId: string) => Promise<any[]>;
  // Write a changed matchUp's full row set (its competitor rows too) rather than the result row alone: the competitor
  // rows of the matchUp a score moves a player into change with the score. It needs a flatten of the draw, so only a
  // caller holding the WHOLE record asks for it: Projection-Producer, which reads the stored record. The inline flush
  // can hold a partial record, on which the factory refuses the draw flatten (allDrawMatchUps declares no footprint),
  // so it keeps the result row until that footprint is declared.
  resultRowSets?: boolean;
}

// Grouped, de-duplicated intents.
interface Grouped {
  flattenDraws: Map<string, DrawScope>; // key tid::drawId
  touched: Set<string>; // tournamentIds needing a tournaments upsert
  participants: Set<string>; // tournamentIds needing a WHOLE entries refresh (an unscoped intent)
  entryEvents: Map<string, Set<string>>; // tournamentId → eventIds whose entry set is replaced
  entryParticipants: Map<string, Set<string>>; // tournamentId → participantIds whose entry rows are replaced
  events: Set<string>; // tournamentIds needing an events refresh
  draws: Map<string, DrawScope>; // key tid::drawId (draw + its structures re-project)
  seeds: Map<string, string>; // structureId → tournamentId (seeds re-project per structure)
  orderOfPlay: Set<string>; // tournamentIds needing an order-of-play publish-state refresh
  schedulingProfiles: Map<string, any[]>; // tournamentId → the scheduling plan to re-project
  participantPublish: Set<string>; // tournamentIds needing a participant-list publish-state refresh
  matchUpResults: Map<string, { tournamentId: string; matchUp: any; drawId?: string }>; // matchUpId → latest
  venues: Map<string, { tournamentId: string; venue: any }>; // venueId → venue
  deleteVenues: { tournamentId: string; venueId: string }[];
  deleteDraws: { tournamentId: string; drawId: string }[];
  deleteMatchUps: Map<string, string>; // matchUpId → tournamentId
  deleteEvents: Map<string, string>; // eventId → tournamentId (dedups AUDIT + DELETE_EVENT)
  deleteParticipants: { tournamentId: string; participantIds: string[] }[];
  claims: Map<string, { tournamentId: string; participantId: string; personId: string }>; // participantId → claim
  // participantId → latest name (competitor rows denormalize participant_name)
  participantNames: Map<string, { tournamentId: string; participantId: string; participantName: string | null }>;
}

function addTo(map: Map<string, Set<string>>, key: string, values: string[]): void {
  const set = map.get(key) ?? new Set<string>();
  for (const value of values) set.add(value);
  map.set(key, set);
}

function drawKey(tournamentId: string, drawId: string): string {
  return `${tournamentId}::${drawId}`;
}

// A draw and the structures an intent limits it to: `structureIds` null means the whole draw.
interface DrawScope {
  tournamentId: string;
  drawId: string;
  structureIds: Set<string> | null;
}

// Joins one more intent's scope into a draw's: named structures add up, and an unscoped intent makes it the whole draw.
function addDrawScope(map: Map<string, DrawScope>, tournamentId: string, drawId: string, structureIds?: string[]) {
  const key = drawKey(tournamentId, drawId);
  const scope = map.get(key) ?? { tournamentId, drawId, structureIds: structureIds ? new Set<string>() : null };
  if (!structureIds) scope.structureIds = null;
  else for (const structureId of structureIds) scope.structureIds?.add(structureId);
  map.set(key, scope);
}

/**
 * The structure ids a scope covers within a draw: each named structure, top-level or a nested round robin group, with
 * the groups nested in it (a group's matchUps carry the group's id). Undefined when the scope is the whole draw, or names every top-level
 * structure, so the caller writes the whole draw.
 */
function scopedStructureIds(scope: DrawScope, draw: any): Set<string> | undefined {
  if (!scope.structureIds) return undefined;
  const topLevel: any[] = (draw?.structures ?? []).filter((structure: any) => structure?.structureId);
  if (topLevel.every((structure) => scope.structureIds!.has(structure.structureId))) return undefined;
  const covered = new Set<string>();
  const addWithin = (structure: any) => {
    if (!structure?.structureId) return;
    covered.add(structure.structureId);
    for (const nested of structure.structures ?? []) addWithin(nested);
  };
  // a named structure at any depth counts: a round robin group owns its own assignments, so its notice names the group
  const visit = (structure: any) => {
    if (!structure?.structureId) return;
    if (scope.structureIds!.has(structure.structureId)) return addWithin(structure);
    for (const nested of structure.structures ?? []) visit(nested);
  };
  for (const structure of topLevel) visit(structure);
  // names that match no structure of the draw are not trusted to scope anything
  return covered.size ? covered : undefined;
}

function group(intents: ProjectionIntent[], records: Record<string, any>): Grouped {
  const g: Grouped = {
    flattenDraws: new Map(),
    touched: new Set(),
    participants: new Set(),
    entryEvents: new Map(),
    entryParticipants: new Map(),
    events: new Set(),
    draws: new Map(),
    seeds: new Map(),
    orderOfPlay: new Set(),
    schedulingProfiles: new Map(),
    participantPublish: new Set(),
    matchUpResults: new Map(),
    venues: new Map(),
    deleteVenues: [],
    deleteDraws: [],
    deleteMatchUps: new Map(),
    deleteEvents: new Map(),
    deleteParticipants: [],
    claims: new Map(),
    participantNames: new Map(),
  };

  for (const intent of intents) {
    switch (intent.kind) {
      case 'flattenDraw':
        addDrawScope(g.flattenDraws, intent.tournamentId, intent.drawId, intent.structureIds);
        g.touched.add(intent.tournamentId);
        break;
      case 'flattenTournamentDraws':
        for (const drawId of tournamentDrawIds(records, intent.tournamentId)) {
          addDrawScope(g.flattenDraws, intent.tournamentId, drawId);
        }
        g.touched.add(intent.tournamentId);
        break;
      case 'republishEvent':
        for (const drawId of eventDrawIds(records, intent.tournamentId, intent.eventId)) {
          addDrawScope(g.flattenDraws, intent.tournamentId, drawId);
        }
        g.touched.add(intent.tournamentId);
        break;
      case 'matchUpResult':
        g.matchUpResults.set(intent.matchUp.matchUpId, {
          tournamentId: intent.tournamentId,
          matchUp: intent.matchUp,
          drawId: intent.drawId,
        });
        break;
      case 'touchTournament':
        g.touched.add(intent.tournamentId);
        break;
      case 'participants':
        if (intent.participantIds?.length) addTo(g.entryParticipants, intent.tournamentId, intent.participantIds);
        else g.participants.add(intent.tournamentId);
        g.touched.add(intent.tournamentId);
        break;
      case 'entries':
        // Same entries-fact refresh as `participants`, but a pure entry change does
        // not alter the tournaments row, so it does not force a tournaments upsert.
        if (intent.eventId) addTo(g.entryEvents, intent.tournamentId, [intent.eventId]);
        else g.participants.add(intent.tournamentId);
        break;
      case 'events':
        g.events.add(intent.tournamentId);
        break;
      case 'draw':
        addDrawScope(g.draws, intent.tournamentId, intent.drawId, intent.structureIds);
        break;
      case 'seeds':
        g.seeds.set(intent.structureId, intent.tournamentId);
        break;
      case 'orderOfPlay':
        g.orderOfPlay.add(intent.tournamentId);
        break;
      case 'schedulingProfile':
        g.schedulingProfiles.set(intent.tournamentId, intent.schedulingProfile);
        break;
      case 'participantPublish':
        g.participantPublish.add(intent.tournamentId);
        break;
      case 'venue':
        g.venues.set(intent.venue.venueId, { tournamentId: intent.tournamentId, venue: intent.venue });
        g.touched.add(intent.tournamentId);
        break;
      case 'deleteVenue':
        g.deleteVenues.push(intent);
        break;
      case 'deleteDraw':
        g.deleteDraws.push(intent);
        break;
      case 'deleteMatchUps':
        for (const matchUpId of intent.matchUpIds) g.deleteMatchUps.set(matchUpId, intent.tournamentId);
        break;
      case 'deleteEvent':
        g.deleteEvents.set(intent.eventId, intent.tournamentId);
        break;
      case 'deleteParticipants':
        g.deleteParticipants.push(intent);
        break;
      case 'claimPerson':
        g.claims.set(intent.participantId, intent);
        break;
      case 'participantName':
        // last write wins within a cycle — the final name is the one to project
        g.participantNames.set(`${intent.tournamentId}::${intent.participantId}`, intent);
        break;
    }
  }
  return g;
}

function tournamentDrawIds(records: Record<string, any>, tournamentId: string): string[] {
  return (records?.[tournamentId]?.events ?? [])
    .flatMap((event: any) => event?.drawDefinitions ?? [])
    .map((drawDefinition: any) => drawDefinition?.drawId)
    .filter(Boolean);
}

function eventDrawIds(records: Record<string, any>, tournamentId: string, eventId: string): string[] {
  const event = (records?.[tournamentId]?.events ?? []).find((e: any) => e?.eventId === eventId);
  return (event?.drawDefinitions ?? []).map((d: any) => d?.drawId).filter(Boolean);
}

function providerIdOf(records: Record<string, any>, tournamentId: string): string | undefined {
  return records?.[tournamentId]?.parentOrganisation?.organisationId;
}

// The event's PUBLIC publish status (the `PUBLISH.STATUS` timeItem value),
// cached per event within a flatten. Same source cast() uses, so the per-matchUp
// publish INTENT + embargo resolve identically across both projection paths.
function eventPublishStatus(record: any, cache: Map<string, any>, eventId?: string): any {
  if (!eventId) return undefined;
  if (cache.has(eventId)) return cache.get(eventId);
  const event = (record?.events ?? []).find((e: any) => e?.eventId === eventId);
  const status = event ? getEventPublishStatus({ event }) : undefined;
  cache.set(eventId, status);
  return status;
}

function upsert(
  tournamentId: string,
  table: string,
  key: Record<string, any>,
  row: Record<string, any>,
  topic: string,
): ProjectionDelta {
  return { tournamentId, op: 'upsert', table, key, row, topic };
}

function del(tournamentId: string, table: string, key: Record<string, any>, topic: string): ProjectionDelta {
  return { tournamentId, op: 'delete', table, key, topic };
}

function update(
  tournamentId: string,
  table: string,
  key: Record<string, any>,
  row: Record<string, any>,
  topic = 'claimPerson',
): ProjectionDelta {
  return { tournamentId, op: 'update', table, key, row, topic };
}

// A person self-claim stamps the canonical personId onto every competitor +
// entry row for the claimed participant (targeted UPDATE — we don't know the
// competitor PKs, so match by participant column). Makes the self-claimed rows
// visible to the person-scoped query.
//
// Both keys carry `tournament_id`. `buildUpdate` emits `WHERE col = $n` for every key
// column and cannot express a join, so before the competitors table carried the column
// this statement was table-wide — its correctness resting entirely on participantIds
// being globally unique, which holds for factory UUIDs but not for mocksEngine
// `nonRandom: 1` seeds, TODS imports that reuse ids across tournaments, or an ingest
// pipeline assigning deterministic ids.
function claimDeltas(g: Grouped): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const { tournamentId, participantId, personId } of g.claims.values()) {
    deltas.push(
      update(
        tournamentId,
        TABLE_MATCH_UP_COMPETITORS,
        { tournament_id: tournamentId, individual_participant_id: participantId },
        { person_id: personId, link_source: LINK_CANONICAL },
      ),
    );
    deltas.push(
      update(
        tournamentId,
        TABLE_ENTRIES,
        { tournament_id: tournamentId, participant_id: participantId },
        { person_id: personId },
      ),
    );
  }
  return deltas;
}

/**
 * A renamed participant's name is denormalized onto `match_up_competitors`. Targeted
 * UPDATEs by participant column (same shape as `claimDeltas` — we do not know the
 * competitor PKs), so a rename costs two statements per participant instead of a
 * full re-flatten of every draw they appear in. Both keys are scoped by
 * `tournament_id` — see the note on `claimDeltas` for why an unscoped rename was a
 * cross-tournament write.
 *
 * Two grains, because `participant_name` means different things per row type
 * (factory `readModelRows.ts`): for INDIVIDUAL and PAIR rows it is the INDIVIDUAL's
 * name and `individual_participant_id` identifies them; for TEAM rows it is the
 * TEAM's name, `individual_participant_id` is NULL, and the team is identified by
 * `side_participant_id`.
 *
 * The TEAM key is discriminated by `participant_type` rather than by
 * `individual_participant_id: null`. That is deliberate and load-bearing: the
 * consumer's `buildUpdate` emits `WHERE col = $n` for every key column, so a null
 * key would become `WHERE individual_participant_id = NULL` — never true in SQL, a
 * silent no-op. Dropping the null instead would over-match and stamp the team's name
 * onto its own players' rows.
 */
function participantNameDeltas(g: Grouped): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const { tournamentId, participantId, participantName } of g.participantNames.values()) {
    const row = { participant_name: participantName };
    deltas.push(
      update(
        tournamentId,
        TABLE_MATCH_UP_COMPETITORS,
        { tournament_id: tournamentId, individual_participant_id: participantId },
        row,
        'participants',
      ),
    );
    deltas.push(
      update(
        tournamentId,
        TABLE_MATCH_UP_COMPETITORS,
        { tournament_id: tournamentId, side_participant_id: participantId, participant_type: TEAM_PARTICIPANT },
        row,
        'participants',
      ),
    );
  }
  return deltas;
}

async function flattenDrawDeltas(
  g: Grouped,
  args: BuildDeltasArgs,
  coveredMatchUpIds: Set<string>,
): Promise<ProjectionDelta[]> {
  const deltas: ProjectionDelta[] = [];
  for (const scope of g.flattenDraws.values()) {
    const { tournamentId, drawId } = scope;
    const record = args.tournamentRecords?.[tournamentId];
    const within = scopedStructureIds(scope, findDrawContext(record, drawId)?.draw);
    const flattened = await args.flattenDraw(tournamentId, drawId);
    // a scoped flatten writes only the named structures' matchUps; the draw is hydrated whole either way
    const matchUps = within ? (flattened ?? []).filter((matchUp: any) => within.has(matchUp?.structureId)) : flattened;

    // Derive the progression edges rather than trusting whatever the flatten carried:
    // draws generated before the edges were materialised (and TODS records not produced
    // by the factory) store none, so a plain flatten projects NULL and a consumer cannot
    // tell "no loser feed" from "never recorded". cast() derives them the same way via
    // the same helper, which is what keeps the two paths byte-identical.
    const drawDefinition = (record?.events ?? [])
      .flatMap((event: any) => event?.drawDefinitions ?? [])
      .find((d: any) => d?.drawId === drawId);
    if (drawDefinition) applyProgressionEdges({ drawDefinitions: [drawDefinition], matchUps });

    const providerId = providerIdOf(args.tournamentRecords, tournamentId);
    const statusCache = new Map<string, any>();
    for (const matchUp of matchUps ?? []) {
      // A team draw's flatten returns each rubber BOTH nested under its TEAM
      // matchUp (as tieMatchUps) AND as a top-level sibling. Skip the top-level
      // rubber (it carries a collectionId) — it is projected as a RUBBER row via
      // its TEAM parent below, so processing it here too would double-project it
      // (once STANDARD, once RUBBER) onto the same match_up_id.
      if (matchUp?.collectionId) continue;
      const rowSet = matchUpRowSetOf(matchUp, { tournamentId, providerId, record, statusCache });
      // replace, not only upsert: a flatten raised by a removed result or a removed BYE must clear the competitor rows
      // of sides that emptied (notice-completeness.spec.ts: feed-in and Curtis removals, a BYE taken out)
      deltas.push(...rowSetDeltas(tournamentId, rowSet, coveredMatchUpIds, 'flattenDraw', true));
    }
  }
  return deltas;
}

/** A hydrated (in-context) matchUp's rows: its match_ups row(s) and competitor rows, with its publish state resolved. */
function matchUpRowSetOf(
  matchUp: any,
  {
    tournamentId,
    providerId,
    record,
    statusCache,
  }: { tournamentId: string; providerId?: string; record: any; statusCache: Map<string, any> },
) {
  // publish INTENT + embargo resolve per-matchUp through the structure/stage/
  // draw cascade (embargo is stored, never collapsed into a visible flag).
  const status = eventPublishStatus(record, statusCache, matchUp?.eventId);
  const { published, embargo, scheduleEmbargo } = resolveMatchUpPublishState(
    status,
    matchUp?.drawId,
    matchUp?.structureId,
    matchUp?.stage,
    matchUp?.roundNumber,
  );
  const ctx: MatchUpRowContext = { tournamentId, providerId, published, embargo, scheduleEmbargo };
  return matchUpRowSet(matchUp, ctx);
}

/**
 * Deltas for a row set. With `replaceCompetitors`, each matchUp's competitor rows are deleted before the survivors
 * are written, so a side that emptied (a result removed, a winner taken back out of the next round) leaves no row.
 */
function rowSetDeltas(
  tournamentId: string,
  { matchUpRows, competitorRows }: { matchUpRows: any[]; competitorRows: any[] },
  coveredMatchUpIds: Set<string>,
  topic: string,
  replaceCompetitors = false,
): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const row of matchUpRows) {
    coveredMatchUpIds.add(row.match_up_id);
    deltas.push(upsert(tournamentId, TABLE_MATCH_UPS, { match_up_id: row.match_up_id }, row, topic));
    if (replaceCompetitors)
      deltas.push(
        del(
          tournamentId,
          TABLE_MATCH_UP_COMPETITORS,
          { tournament_id: tournamentId, match_up_id: row.match_up_id },
          topic,
        ),
      );
  }
  for (const row of competitorRows) {
    deltas.push(
      upsert(
        tournamentId,
        TABLE_MATCH_UP_COMPETITORS,
        { match_up_id: row.match_up_id, side_number: row.side_number, competitor_index: row.competitor_index },
        row,
        topic,
      ),
    );
  }
  return deltas;
}

/**
 * A scored matchUp, and every matchUp a score moves a participant into (a winner advancing, a loser fed into a
 * consolation structure), raise MODIFY_MATCHUP. Its full row set is written from the hydrated draw — the match_ups row
 * and its competitor rows — because the competitors of the next round's matchUp change with the score: a result row
 * alone would leave that matchUp without its players until something re-flattened the whole draw. Each draw is
 * flattened once per batch however many of its matchUps scored. Only with `resultRowSets` (a caller holding the whole
 * record); otherwise, and for an intent without a drawId (recorded before the drawId rode it), the result row alone.
 */
async function resultDeltas(
  g: Grouped,
  args: BuildDeltasArgs,
  coveredMatchUpIds: Set<string>,
): Promise<ProjectionDelta[]> {
  const deltas: ProjectionDelta[] = [];
  const records = args.tournamentRecords;
  const byDraw = new Map<string, { tournamentId: string; drawId: string; matchUps: any[] }>();
  const resultRowOnly: { tournamentId: string; matchUp: any }[] = [];
  for (const result of g.matchUpResults.values()) {
    if (coveredMatchUpIds.has(result.matchUp.matchUpId)) continue; // already fully built by a flatten
    if (!args.resultRowSets || !result.drawId) {
      resultRowOnly.push(result);
      continue;
    }
    const key = drawKey(result.tournamentId, result.drawId);
    const draw = byDraw.get(key) ?? { tournamentId: result.tournamentId, drawId: result.drawId, matchUps: [] };
    draw.matchUps.push(result.matchUp);
    byDraw.set(key, draw);
  }
  for (const { tournamentId, drawId, matchUps } of byDraw.values()) {
    const hydrated = (await args.flattenDraw(tournamentId, drawId)) ?? [];
    const record = records?.[tournamentId];
    const drawDefinition = (record?.events ?? [])
      .flatMap((event: any) => event?.drawDefinitions ?? [])
      .find((d: any) => d?.drawId === drawId);
    if (drawDefinition) applyProgressionEdges({ drawDefinitions: [drawDefinition], matchUps: hydrated });
    const byId = new Map(hydrated.map((m: any) => [m?.matchUpId, m]));
    const providerId = providerIdOf(records, tournamentId);
    const statusCache = new Map<string, any>();
    for (const scored of matchUps) {
      let target: any = byId.get(scored.matchUpId);
      // a rubber is projected through its TEAM matchUp, as the flatten does
      if (target?.collectionId) target = byId.get(target.matchUpTieId);
      if (!target) {
        resultRowOnly.push({ tournamentId, matchUp: scored });
        continue;
      }
      if (coveredMatchUpIds.has(target.matchUpId)) continue;
      const rowSet = matchUpRowSetOf(target, { tournamentId, providerId, record, statusCache });
      deltas.push(...rowSetDeltas(tournamentId, rowSet, coveredMatchUpIds, 'modifyMatchUp', true));
    }
  }
  for (const { tournamentId, matchUp } of resultRowOnly) {
    if (coveredMatchUpIds.has(matchUp.matchUpId)) continue;
    const row = matchUpResultRow(matchUp, tournamentId, providerIdOf(records, tournamentId));
    coveredMatchUpIds.add(row.match_up_id); // a re-scored matchUp must not be deleted this cycle
    deltas.push(upsert(tournamentId, TABLE_MATCH_UPS, { match_up_id: row.match_up_id }, row, 'modifyMatchUp'));
  }
  return deltas;
}

/**
 * One discovery row per tournament the batch touched.
 *
 * THE UNION OF EVERY TOURNAMENT ID IN THE GROUPED INTENTS, deliberately — not a curated list of the
 * mutations known to move this row. A curated list is a denylist that must be maintained: the
 * factory's notice-conformance harness identified six mutations that change a discovery row
 * (deleteEvents, addVenue, modifyVenue, deleteVenue, setTournamentDates in both directions, and
 * setTournamentTier), and a seventh added later would silently stale the row with nothing failing.
 * The union cannot miss one, because any mutation producing ANY intent for a tournament rebuilds it.
 *
 * Over-emitting costs one row per tournament per batch. Under-emitting costs a wrong facet that
 * nobody notices until a search returns the wrong tournaments.
 *
 * NOT `Object.keys(records)`: that map is the WHOLE ENGINE STATE, not the mutated set, so keying off
 * it would emit a row for every loaded tournament on every mutation.
 *
 * The row comes from `readModel.tournamentDiscoveryRow` — the SAME builder `cast()` uses — so the
 * incremental and rebuild paths cannot diverge.
 */
function discoveryDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const tournamentIds = new Set<string>([
    ...g.touched,
    ...g.participants,
    ...g.entryEvents.keys(),
    ...g.entryParticipants.keys(),
    ...g.events,
    ...g.orderOfPlay,
    ...g.participantPublish,
    ...[...g.draws.values()].map((d) => d.tournamentId),
    ...g.seeds.values(),
    ...g.deleteMatchUps.values(),
    ...g.deleteEvents.values(),
    ...g.schedulingProfiles.keys(),
    ...[...g.flattenDraws.values()].map((d) => d.tournamentId),
    ...[...g.matchUpResults.values()].map((m) => m.tournamentId),
    ...[...g.venues.values()].map((v) => v.tournamentId),
    ...[...g.claims.values()].map((c) => c.tournamentId),
    ...[...g.participantNames.values()].map((n) => n.tournamentId),
    ...g.deleteVenues.map((v) => v.tournamentId),
    ...g.deleteDraws.map((d) => d.tournamentId),
    ...g.deleteParticipants.map((p) => p.tournamentId),
  ]);

  const deltas: ProjectionDelta[] = [];
  for (const tournamentId of tournamentIds) {
    const record = records?.[tournamentId];
    if (!record) continue;
    const row = readModel.tournamentDiscoveryRow(record);
    deltas.push(upsert(tournamentId, TABLE_TOURNAMENT_DISCOVERY, { tournament_id: tournamentId }, row, 'discovery'));
  }
  return deltas;
}

function tournamentDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const tournamentId of g.touched) {
    const record = records?.[tournamentId];
    if (!record) continue;
    const row = projectTournamentRow(record);
    deltas.push(upsert(tournamentId, TABLE_TOURNAMENTS, { tournament_id: tournamentId }, row, 'touchTournament'));
  }
  return deltas;
}

// One `events` row per event of each touched tournament. `published` is resolved
// the SAME way cast() does (`!!getEventPublishStatus`) so the incremental rows are
// byte-identical to a rebuild. provider_id comes from the record's parentOrganisation.
function eventDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const tournamentId of g.events) {
    const record = records?.[tournamentId];
    if (!record) continue;
    const providerId = providerIdOf(records, tournamentId);
    for (const event of record.events ?? []) {
      if (!event?.eventId) continue;
      // resolves through the publish cascade — NOT a truthiness test on the PUBLIC
      // envelope, which unPublishEvent retains with undefined-valued keys. Shared with
      // cast() so the two paths cannot diverge.
      const published = isEventPublished(getEventPublishStatus({ event }));
      const row = eventRow(event, tournamentId, providerId, published);
      deltas.push(upsert(tournamentId, TABLE_EVENTS, { event_id: row.event_id }, row, 'events'));
    }
  }
  return deltas;
}

// Locate a structure + its owning event/draw in the final record (for a seeds
// re-projection, the intent carries only the structureId).
// Depth-first search for a structure by id, including nested round-robin group
// sub-structures (a MODIFY_SEED_ASSIGNMENTS notice can carry a group's structureId).
function findNestedStructure(structureList: any[], structureId: string): any {
  for (const structure of structureList ?? []) {
    if (structure?.structureId === structureId) return structure;
    const nested = findNestedStructure(structure?.structures, structureId);
    if (nested) return nested;
  }
  return undefined;
}

function findStructureContext(
  record: any,
  structureId: string,
): { eventId: string; drawId: string; structure: any } | undefined {
  for (const event of record?.events ?? []) {
    for (const draw of event.drawDefinitions ?? []) {
      const structure = findNestedStructure(draw.structures, structureId);
      if (structure) return { eventId: event.eventId, drawId: draw.drawId, structure };
    }
  }
  return undefined;
}

// Locate a draw + its owning event in the final record (a draw intent carries only drawId).
function findDrawContext(record: any, drawId: string): { eventId: string; draw: any } | undefined {
  for (const event of record?.events ?? []) {
    for (const draw of event.drawDefinitions ?? []) {
      if (draw?.drawId === drawId) return { eventId: event.eventId, draw };
    }
  }
  return undefined;
}

// Per draw: upsert the draw row, then its structures. Unscoped, the draw's structure rows are replaced: delete-by-draw,
// then re-insert every structure (a structure can be added or removed within a draw). Scoped to the structures a
// notice named, those are upserted and the rest left alone: the factory lists every remaining structure of a draw for
// a change it cannot name (a structure removed), so a scoped list never hides a removal. The draw upsert precedes its
// structures (structures FK → draws), and the structures delete precedes their re-inserts (array = apply order).
function drawDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const scope of g.draws.values()) {
    const { tournamentId, drawId } = scope;
    const record = records?.[tournamentId];
    if (!record) continue;
    const found = findDrawContext(record, drawId);
    if (!found) continue; // draw gone (deleted) → its delete deltas handle removal
    const providerId = providerIdOf(records, tournamentId);
    const drawRowData = drawRow(found.draw, tournamentId, found.eventId, providerId);
    deltas.push(upsert(tournamentId, TABLE_DRAWS, { draw_id: drawId }, drawRowData, 'draw'));
    const within = scopedStructureIds(scope, found.draw);
    if (!within)
      deltas.push(del(tournamentId, TABLE_STRUCTURES, { tournament_id: tournamentId, draw_id: drawId }, 'draw'));
    const ctxBase = { tournamentId, eventId: found.eventId, drawId, providerId };
    const structures = within
      ? found.draw.structures.filter((structure: any) => within.has(structure?.structureId))
      : found.draw.structures;
    collectStructureDeltas(structures, ctxBase, null, tournamentId, deltas);
  }
  return deltas;
}

// Emit a structures upsert for each structure and its nested round-robin group
// sub-structures (mirrors cast's collectStructures). `parentStructureId` = the
// owning CONTAINER for a nested group (null at the top level), so a matchUp's
// structure_id — which points at the GROUP — resolves to a structures row.
function collectStructureDeltas(
  structureList: any[],
  ctxBase: { tournamentId: string; eventId: string; drawId: string; providerId: string | undefined },
  parentStructureId: string | null,
  tournamentId: string,
  deltas: ProjectionDelta[],
): void {
  for (const structure of structureList ?? []) {
    if (!structure?.structureId) continue;
    const row = structureRow(structure, { ...ctxBase, parentStructureId });
    deltas.push(upsert(tournamentId, TABLE_STRUCTURES, { structure_id: row.structure_id }, row, 'draw'));
    collectStructureDeltas(structure.structures, ctxBase, structure.structureId, tournamentId, deltas);
  }
}

// Seeds re-project PER STRUCTURE as delete-by-structure THEN re-insert: a seed set
// can SHRINK (a cleared seed), which an upsert-only refresh would leave stale. The
// delete is emitted before its upserts (array order = apply order), so on a rebuild
// (empty table) it is a harmless no-op and the net equals cast().
function seedDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const [structureId, tournamentId] of g.seeds) {
    const record = records?.[tournamentId];
    if (!record) continue;
    deltas.push(del(tournamentId, TABLE_SEEDS, { tournament_id: tournamentId, structure_id: structureId }, 'seeds'));
    const found = findStructureContext(record, structureId);
    if (!found) continue; // structure gone (its draw was deleted) → the delete stands alone
    const providerId = providerIdOf(records, tournamentId);
    for (const assignment of found.structure.seedAssignments ?? []) {
      if (!assignment?.participantId) continue;
      const ctx = { tournamentId, eventId: found.eventId, drawId: found.drawId, structureId, providerId };
      const row = seedRow(assignment, ctx);
      deltas.push(
        upsert(
          tournamentId,
          TABLE_SEEDS,
          { structure_id: row.structure_id, seed_number: row.seed_number },
          row,
          'seeds',
        ),
      );
    }
  }
  return deltas;
}

// Order-of-play PUBLICATION state: one row when published, resolved from the final
// record (same source cast() uses); an unpublish deletes the row.
function orderOfPlayDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const tournamentId of g.orderOfPlay) {
    const record = records?.[tournamentId];
    if (!record) continue;
    const status = getTournamentPublishStatus({ tournamentRecord: record });
    const oop = status && 'orderOfPlay' in status ? status.orderOfPlay : undefined;
    if (oop?.published) {
      const row = orderOfPlayRow(tournamentId, oop);
      deltas.push(upsert(tournamentId, TABLE_ORDER_OF_PLAY, { tournament_id: tournamentId }, row, 'orderOfPlay'));
    } else {
      deltas.push(del(tournamentId, TABLE_ORDER_OF_PLAY, { tournament_id: tournamentId }, 'orderOfPlay'));
    }
  }
  return deltas;
}

// Participant-list PUBLICATION state: one row when published, resolved from the final
// record; an unpublish deletes the row (mirrors orderOfPlayDeltas).
function participantPublishDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const tournamentId of g.participantPublish) {
    const record = records?.[tournamentId];
    if (!record) continue;
    const status = getTournamentPublishStatus({ tournamentRecord: record });
    const participants = status && 'participants' in status ? status.participants : undefined;
    if (participants?.published) {
      const row = participantPublishRow(tournamentId, participants);
      deltas.push(
        upsert(tournamentId, TABLE_PARTICIPANT_PUBLISH, { tournament_id: tournamentId }, row, 'participantPublish'),
      );
    } else {
      deltas.push(del(tournamentId, TABLE_PARTICIPANT_PUBLISH, { tournament_id: tournamentId }, 'participantPublish'));
    }
  }
  return deltas;
}

// The scheduling PLAN: delete-by-tournament + re-insert the flattened rows (the plan
// can shrink). Projected from the intent's profile (byte-identical to cast, which reads
// the same stored profile).
function schedulingProfileDeltas(g: Grouped): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const [tournamentId, profile] of g.schedulingProfiles) {
    deltas.push(del(tournamentId, TABLE_SCHEDULING_PROFILE, { tournament_id: tournamentId }, 'schedulingProfile'));
    for (const row of schedulingProfileRows(tournamentId, profile)) {
      deltas.push(
        upsert(
          tournamentId,
          TABLE_SCHEDULING_PROFILE,
          {
            tournament_id: row.tournament_id,
            schedule_date: row.schedule_date,
            venue_id: row.venue_id,
            round_order: row.round_order,
          },
          row,
          'schedulingProfile',
        ),
      );
    }
  }
  return deltas;
}

// Entries re-project as delete-by-tournament THEN re-insert the survivors: an
// entry set can SHRINK (removeEventEntries / a withdrawn entry) while the
// participant record is KEPT, so an upsert-only refresh would leave the removed
// entry as a stale row (the removal fires no deleteParticipants/deleteEvent). The
// delete is emitted before its upserts (array order = apply order), so on a rebuild
// against an empty table it is a harmless no-op and the net equals cast(). Runs
// BEFORE claimDeltas in buildProjectionDeltas, so the person-claim UPDATE still
// lands on the freshly re-inserted rows.
function entryDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  const upsertEntry = (tournamentId: string, row: any) =>
    deltas.push(
      upsert(
        tournamentId,
        TABLE_ENTRIES,
        { tournament_id: row.tournament_id, event_id: row.event_id, participant_id: row.participant_id },
        row,
        'participants',
      ),
    );
  // An unscoped intent: the whole tournament's entries, as a rebuild does.
  for (const tournamentId of g.participants) {
    deltas.push(del(tournamentId, TABLE_ENTRIES, { tournament_id: tournamentId }, 'participants'));
    for (const row of entryRows(records?.[tournamentId])) upsertEntry(tournamentId, row);
  }
  // Scoped intents keep the same delete-then-reinsert guarantee within their scope: an event's entry set, and a
  // participant's rows across events, can each shrink, and the delete clears whatever no longer survives. A
  // tournament already refreshed whole is skipped; a participant's rows inside a refreshed event are not written twice.
  const tournamentIds = new Set([...g.entryEvents.keys(), ...g.entryParticipants.keys()]);
  for (const tournamentId of tournamentIds) {
    if (g.participants.has(tournamentId)) continue;
    const rows = entryRows(records?.[tournamentId]);
    const eventIds = g.entryEvents.get(tournamentId) ?? new Set<string>();
    for (const eventId of eventIds) {
      deltas.push(del(tournamentId, TABLE_ENTRIES, { tournament_id: tournamentId, event_id: eventId }, 'participants'));
      for (const row of rows) if (row.event_id === eventId) upsertEntry(tournamentId, row);
    }
    for (const participantId of g.entryParticipants.get(tournamentId) ?? []) {
      deltas.push(
        del(
          tournamentId,
          TABLE_ENTRIES,
          { tournament_id: tournamentId, participant_id: participantId },
          'participants',
        ),
      );
      for (const row of rows) if (row.participant_id === participantId) upsertEntry(tournamentId, row);
    }
  }
  return deltas;
}

function venueDeltas(g: Grouped, records: Record<string, any>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const { tournamentId, venue } of g.venues.values()) {
    const row = venueRow(venue);
    deltas.push(upsert(tournamentId, TABLE_VENUES, { venue_id: row.venue_id }, row, 'venue'));
    deltas.push(
      upsert(
        tournamentId,
        TABLE_TOURNAMENT_VENUES,
        { tournament_id: tournamentId, venue_id: row.venue_id },
        { tournament_id: tournamentId, venue_id: row.venue_id },
        'venue',
      ),
    );
    // courts nest under the venue: delete-by-venue + re-insert (a court can be
    // added/removed within a venue). The venue upsert precedes them (courts FK → venues).
    // Scoped by tournament as well as venue: a venue is a CROSS-tournament dimension
    // (shared-facility scheduling), so an unscoped delete-by-venue wiped the court rows
    // another tournament at the same venue had projected, and that tournament would not
    // re-project them until its own venue changed next.
    const providerId = providerIdOf(records, tournamentId);
    deltas.push(del(tournamentId, TABLE_COURTS, { tournament_id: tournamentId, venue_id: row.venue_id }, 'venue'));
    for (const court of venue.courts ?? []) {
      if (!court?.courtId) continue;
      const courtRowData = courtRow(court, { venueId: row.venue_id, tournamentId, providerId });
      deltas.push(upsert(tournamentId, TABLE_COURTS, { court_id: courtRowData.court_id }, courtRowData, 'venue'));
    }
  }
  return deltas;
}

function deleteDeltas(g: Grouped, coveredMatchUpIds: Set<string>): ProjectionDelta[] {
  const deltas: ProjectionDelta[] = [];
  for (const { tournamentId, venueId } of g.deleteVenues) {
    deltas.push(
      del(tournamentId, TABLE_TOURNAMENT_VENUES, { tournament_id: tournamentId, venue_id: venueId }, 'deleteVenue'),
    );
  }
  for (const { tournamentId, drawId } of g.deleteDraws) {
    const key = { tournament_id: tournamentId, draw_id: drawId };
    deltas.push(
      del(tournamentId, TABLE_MATCH_UPS, key, 'deleteDraw'), // competitors cascade
      del(tournamentId, TABLE_SEEDS, key, 'deleteDraw'), // seeds don't FK a structures table
      del(tournamentId, TABLE_DRAWS, key, 'deleteDraw'), // structures cascade via draws FK
    );
  }
  // Individual matchUp removals. A matchUp that was ALSO (re)built this cycle is in
  // coveredMatchUpIds — skip it, else the delete (emitted last) would undo the upsert
  // for a draw replace that reuses the same matchUpIds. Competitors cascade on the FK.
  for (const [matchUpId, tournamentId] of g.deleteMatchUps) {
    if (coveredMatchUpIds.has(matchUpId)) continue;
    deltas.push(
      del(tournamentId, TABLE_MATCH_UPS, { tournament_id: tournamentId, match_up_id: matchUpId }, 'deletedMatchUpIds'),
    );
  }
  for (const [eventId, tournamentId] of g.deleteEvents) {
    const key = { tournament_id: tournamentId, event_id: eventId };
    deltas.push(
      del(tournamentId, TABLE_EVENTS, key, 'deleteEvent'),
      del(tournamentId, TABLE_MATCH_UPS, key, 'deleteEvent'),
      del(tournamentId, TABLE_ENTRIES, key, 'deleteEvent'),
      del(tournamentId, TABLE_SEEDS, key, 'deleteEvent'),
      del(tournamentId, TABLE_DRAWS, key, 'deleteEvent'), // structures cascade via draws FK
    );
  }
  for (const { tournamentId, participantIds } of g.deleteParticipants) {
    for (const participantId of participantIds) {
      deltas.push(
        del(
          tournamentId,
          TABLE_ENTRIES,
          { tournament_id: tournamentId, participant_id: participantId },
          'deleteParticipants',
        ),
      );
    }
  }
  return deltas;
}

/**
 * Turn the buffered dirty-intents into concrete read-model deltas against the
 * mutation's FINAL saved state. Ordering respects the read-model FKs: parents
 * (tournaments, venues) upserted before children (match_ups → competitors,
 * entries, tournament_venues); deletes last.
 */
export async function buildProjectionDeltas(args: BuildDeltasArgs): Promise<ProjectionDelta[]> {
  const g = group(args.intents, args.tournamentRecords);
  const coveredMatchUpIds = new Set<string>();

  const flatten = await flattenDrawDeltas(g, args, coveredMatchUpIds);
  const results = await resultDeltas(g, args, coveredMatchUpIds);

  return [
    ...tournamentDeltas(g, args.tournamentRecords),
    // after tournamentDeltas: the discovery row FKs to query_tournaments, so its parent
    // must be upserted first within the same span.
    ...discoveryDeltas(g, args.tournamentRecords),
    ...eventDeltas(g, args.tournamentRecords),
    ...drawDeltas(g, args.tournamentRecords),
    ...seedDeltas(g, args.tournamentRecords),
    ...orderOfPlayDeltas(g, args.tournamentRecords),
    ...schedulingProfileDeltas(g),
    ...participantPublishDeltas(g, args.tournamentRecords),
    ...venueDeltas(g, args.tournamentRecords),
    ...flatten,
    ...results,
    ...entryDeltas(g, args.tournamentRecords),
    ...claimDeltas(g),
    // after `flatten`: when both fire the flatten already wrote the correct name, and
    // this is then a harmless no-op re-write of the same value.
    ...participantNameDeltas(g),
    ...deleteDeltas(g, coveredMatchUpIds),
  ];
}
