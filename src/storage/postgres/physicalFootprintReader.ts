import type {
  PhysicalFootprintRead,
  PhysicalFootprintRequest,
  ShardBodiesAfterSave,
} from '../interfaces/tournament-storage.interface';
import { classifyTournament, type LifecycleClass } from '../../modules/telemetry/lifecycleClass';
import type { DrawDefinition, Participant, Tournament } from 'competition-factory';
import { ACTIVE_SHARD_CACHE_REVISIONS_SQL } from './shardCacheRevisionGuard';
import { ACTIVE_SHARD_SYNC_SQL } from './physicalFootprintTrigger';
import { commandClient, commandTransaction } from './commandTransaction';
import {
  drawBodyKey,
  type ShardBodyCache,
  type ShardBodyHandle,
  type ShardBodyLocation,
  type ShardBodySnapshot,
} from './shardBodyCache';
import { shardCacheReadObserver } from './shardCacheObservation';
import type { Pool } from 'pg';

export type { PhysicalFootprintRead, PhysicalFootprintRequest } from '../interfaces/tournament-storage.interface';

type Footprint = PhysicalFootprintRequest['footprint'];
type Scope = 'draw' | 'drawParticipants' | 'eventDraws';

function named(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0;
}

function scopeOf({ tournamentId, footprint, drawEventIds }: PhysicalFootprintRequest): Scope | undefined {
  if (
    !footprint ||
    !Array.isArray(footprint.shards) ||
    !Array.isArray(footprint.drawIds) ||
    !Array.isArray(footprint.eventIds)
  )
    return;
  const { tournament, shards, drawIds, eventIds, wholeRecordMethods } = footprint;
  if (!named(tournamentId) || tournament !== false || wholeRecordMethods?.length || !drawIds.length) return;
  if (!drawIds.every(named) || new Set(drawIds).size !== drawIds.length) return;
  if (Object.entries(drawEventIds ?? {}).some(([draw, event]) => !drawIds.includes(draw) || !named(event))) return;
  // Match the exact supported shapes. An unknown or broader requirement must reach the existing full reader.
  const exactly = (...expected: Footprint['shards']) =>
    expected.length === shards.length && expected.every((shard) => shards.includes(shard));
  if (eventIds.length === 0) {
    if (exactly('shell', 'draw')) return 'draw';
    if (exactly('shell', 'draw', 'drawParticipants')) return 'drawParticipants';
  }
  if (
    exactly('shell', 'draw', 'eventDraws', 'participants') &&
    eventIds.length === 1 &&
    named(eventIds[0]) &&
    drawIds.length === 1
  )
    return Object.values(drawEventIds ?? {}).every((id) => id === eventIds[0]) ? 'eventDraws' : undefined;
  return undefined;
}

/** Plan eligibility only. Layout, trigger, physical membership and revision are checked during the read. */
export function supportsPhysicalFootprint(request: PhysicalFootprintRequest): boolean {
  return scopeOf(request) !== undefined;
}

interface DrawRow {
  event_id: string;
  event_ord: number;
  draw_id: string;
  ord: number;
  draw: DrawDefinition;
  ambiguous?: boolean;
}

interface PhysicalRow {
  shell: Tournament;
  draws: DrawRow[];
  /** The tournament's participants row: its whole `participants` array, or null when it has none. */
  roster: Participant[] | null;
  parent_revision: string | null;
  updated_at: Date | string | null;
}

// Look up the target across the tournament BEFORE applying its claimed event binding. The physical event
// is every row of (tournament_id, event_ord), including any sibling with a missing or inconsistent label.
const eventOrdinal = (eventParam: string) => `(SELECT min(anchor.event_ord)
   FROM draw_definitions anchor
  WHERE anchor.tournament_id = t.tournament_id AND anchor.draw_id = ANY($2::text[])
 HAVING count(*) = 1 AND min(anchor.event_id) = ${eventParam})`;

// A sibling's ID must also resolve uniquely when the factory looks it up across events.
// This probes the draw_id index without selecting any other draw's JSON.
const siblingAmbiguity = `EXISTS (SELECT 1 FROM draw_definitions other
  WHERE other.tournament_id = selected.tournament_id AND other.draw_id = selected.draw_id
    AND other.event_ord <> selected.event_ord) AS ambiguous`;

// The participants row: one row per tournament, whole.
const roster = `(SELECT r.participants FROM tournament_rosters r WHERE r.tournament_id = t.tournament_id)`;

// As the shell: a hit returns no body. `has_roster` tells a hit from a tournament without a participants row.
const conditionalRoster = `CASE WHEN revisions.active THEN r.cache_revision::text END AS roster_token,
                 CASE WHEN revisions.active AND r.cache_revision = $5::uuid THEN NULL ELSE r.participants::text END AS roster_body,
                 r.tournament_id IS NOT NULL AS has_roster`;
const coldRoster = `CASE WHEN revisions.active THEN r.cache_revision::text END AS roster_token,
                 r.participants::text AS roster_body, r.tournament_id IS NOT NULL AS has_roster`;
const noRoster = 'NULL::text AS roster_token, NULL::text AS roster_body, false AS has_roster';

const conditionalShell = `CASE WHEN revisions.active THEN s.cache_revision::text END AS shell_token,
                 CASE WHEN revisions.active AND s.cache_revision = $3::uuid THEN NULL ELSE s.shell::text END AS shell_body`;
const conditionalDraw = `CASE WHEN revisions.active THEN selected.cache_revision END AS token,
                       CASE WHEN revisions.active AND selected.cache_revision::text = ($4::jsonb ->> (event_ord::text || '/' || ord::text))
                            THEN NULL ELSE draw::text END AS body`;

// Check revision authority once, even for a collection of thousands of rows. If a trigger is
// inactive all bodies cross the wire and every admission token is NULL. This also makes a session
// with an outstanding write ineligible if it escaped the normal command-transaction entry point.
const revisionGate = `/* conditional physical footprint */ WITH revision_gate AS MATERIALIZED (
  SELECT ${ACTIVE_SHARD_CACHE_REVISIONS_SQL} AND pg_current_xact_id_if_assigned() IS NULL AS active
) `;

// Empty hints make every row a miss. Transfer body text separately from its metadata so PostgreSQL
// does not quote each body as a nested JSON string. Both aggregates use the same physical key order.
const coldDraws = `SELECT json_agg(json_build_object('event_id', event_id, 'event_ord', event_ord, 'draw_id', draw_id,
                        'ord', ord, 'token', token, 'ambiguous', ambiguous) ORDER BY event_ord, ord) AS draws,
                     string_agg(draw::text, chr(30) ORDER BY event_ord, ord) AS draw_bodies`;

type ReadMode = 'plain' | 'hinted' | 'cold';

function selectParts(scope: Scope, mode: ReadMode = 'plain', authoritative = false) {
  const event = scope === 'eventDraws';
  const cold = mode === 'cold';
  const conditional = mode !== 'plain';
  const shell = cold
    ? 'CASE WHEN revisions.active THEN s.cache_revision::text END AS shell_token, s.shell::text AS shell_body'
    : conditional
      ? conditionalShell
      : 's.shell';
  const rosterColumns =
    scope === 'draw'
      ? conditional
        ? noRoster
        : 'NULL AS roster'
      : cold
        ? coldRoster
        : conditional
          ? conditionalRoster
          : `${roster} AS roster`;
  const collections = `parts.draws${cold ? ', parts.draw_bodies' : ''}, ${rosterColumns}`;
  const drawColumns = cold
    ? `draw, CASE WHEN revisions.active THEN selected.cache_revision END AS token, ${event ? siblingAmbiguity : 'false AS ambiguous'}`
    : `${conditional ? conditionalDraw : 'draw'} ${event ? ', ' + siblingAmbiguity : ''}`;
  return `${conditional ? revisionGate : ''}SELECT ${shell}, t.updated_at,
                 t.xmin::text || '/' || extract(epoch FROM t.updated_at)::text AS parent_revision,
                 ${collections}
            FROM tournaments t
            JOIN tournament_storage_layout l ON l.tournament_id = t.tournament_id AND l.layout = 'sharded'
            JOIN tournament_shells s ON s.tournament_id = t.tournament_id${conditional ? ' CROSS JOIN revision_gate revisions' : ''}
            CROSS JOIN LATERAL (
              ${cold ? coldDraws : 'SELECT json_agg(d ORDER BY d.event_ord, d.ord) AS draws'} FROM (
                SELECT event_id, event_ord, draw_id, ord, ${drawColumns}
                  FROM draw_definitions selected
                 WHERE tournament_id = t.tournament_id
                   AND ${event ? 'event_ord = ' + eventOrdinal(mode === 'hinted' ? '$6' : '$3') : 'draw_id = ANY($2::text[])'}
              ) d HAVING count(*) > 0
            ) parts${conditional && scope !== 'draw' ? ' LEFT JOIN tournament_rosters r ON r.tournament_id = t.tournament_id' : ''}
           WHERE t.tournament_id = $1${authoritative ? ' AND t.data IS NULL' : ''}
             AND ${ACTIVE_SHARD_SYNC_SQL}${conditional ? ' AND NOT pg_catalog.pg_is_in_recovery()' : ''}`;
}

function emptyShard(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

function installDraws(record: Tournament, rows: DrawRow[], request: PhysicalFootprintRequest, scope: Scope): boolean {
  const { events } = record;
  if (!Array.isArray(events) || events.some((e) => !named(e?.eventId) || !emptyShard(e.drawDefinitions))) return false;
  if (new Set(events.map((e) => e.eventId)).size !== events.length) return false;

  const seen = new Set<string>();
  for (const { draw_id, event_id, event_ord, draw, ord, ambiguous } of rows) {
    const event = events[event_ord];
    if (ambiguous || !named(draw_id) || seen.has(draw_id) || draw?.drawId !== draw_id || ord < 0) return false;
    if (!event || event.eventId !== event_id || !Array.isArray(event.drawDefinitions)) return false;
    if (
      request.drawEventIds &&
      Object.prototype.hasOwnProperty.call(request.drawEventIds, draw_id) &&
      request.drawEventIds[draw_id] !== event_id
    )
      return false;
    if (scope === 'eventDraws' && (event_id !== request.footprint.eventIds[0] || ord !== event.drawDefinitions.length))
      return false;
    seen.add(draw_id);
    event.drawDefinitions.push(draw);
  }
  return request.footprint.drawIds.every((id) => seen.has(id));
}

function installRoster(record: Tournament, participants: Participant[] | null, scope: Scope): boolean {
  // The participants row exists exactly when the shell has `participants: []` (migration 071). A draw-only read
  // does not load it.
  if (scope !== 'draw' && (participants !== null) !== Array.isArray(record.participants)) return false;
  if (participants !== null && !Array.isArray(participants)) return false;
  const roster = participants ?? [];
  const ids = new Set<string>();
  for (const participant of roster) {
    const participantId = participant?.participantId;
    if (!named(participantId) || ids.has(participantId)) return false;
    ids.add(participantId);
  }
  for (const { individualParticipantIds: members } of roster) {
    if (members !== undefined && (!Array.isArray(members) || members.some((id) => !ids.has(id)))) return false;
  }
  if (scope !== 'draw') {
    // These explicit links can disprove roster completeness. The complete participants row supplies the rest
    // (including references in extension values/keys); do not infer a closure from entries.
    const hasEntries = (element: { entries?: { participantId?: string }[] }) =>
      element.entries === undefined ||
      (Array.isArray(element.entries) && element.entries.every((entry) => ids.has(entry?.participantId ?? '')));
    if (!record.events?.every((event) => hasEntries(event) && (event.drawDefinitions ?? []).every(hasEntries)))
      return false;
  }
  // The factory's 'participants' projection preserves an absent roster; its draw-only reduction installs [].
  if (scope !== 'eventDraws' || record.participants !== undefined) record.participants = roster;
  return true;
}

function assemble(
  row: PhysicalRow | undefined,
  request: PhysicalFootprintRequest,
  scope: Scope,
): PhysicalFootprintRead {
  const { tournamentId, footprint } = request;
  if (!row) return { kind: 'fallback', reason: 'missing-shards-or-layout' };

  const record = row.shell;
  if (
    record?.tournamentId !== tournamentId ||
    !row.parent_revision ||
    !row.updated_at ||
    !emptyShard(record.participants)
  )
    return { kind: 'fallback', reason: 'invalid-shards' };
  if (!installDraws(record, row.draws, request, scope) || !installRoster(record, row.roster, scope))
    return { kind: 'fallback', reason: 'invalid-shards' };
  const drawLocations = Object.fromEntries(
    row.draws.map(({ draw_id, event_id, event_ord, ord }) => [
      draw_id,
      { eventId: event_id, eventOrd: event_ord, ord },
    ]),
  );
  return {
    kind: 'partial',
    tournamentRecord: record,
    loadedFootprint: {
      tournament: false,
      shards: scope === 'drawParticipants' ? ['shell', 'draw', 'participants'] : [...footprint.shards],
      drawIds: [...footprint.drawIds],
      eventIds: [...footprint.eventIds],
      wholeRecordMethods: [],
    },
    parentRevision: row.parent_revision,
    previousServerUpdatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    drawLocations,
  };
}

interface WireBody {
  token: string | null;
  body: string | null;
}

interface ConditionalRow extends Pick<PhysicalRow, 'updated_at' | 'parent_revision'> {
  shell_token: string | null;
  shell_body: string | null;
  draws: (Omit<DrawRow, 'draw'> & WireBody)[];
  roster_token: string | null;
  roster_body: string | null;
  has_roster: boolean;
}

function hintArgs(request: PhysicalFootprintRequest, scope: Scope, snapshot: ShardBodySnapshot): unknown[] {
  const drawTokens: Record<string, string> = {};
  for (const [key, handle] of snapshot.draws) drawTokens[key] = handle.token;
  const args: unknown[] = [request.tournamentId, request.footprint.drawIds, snapshot.shell?.token ?? null, drawTokens];
  if (scope !== 'draw') args.push(snapshot.roster?.token ?? null);
  if (scope === 'eventDraws') args.push(request.footprint.eventIds[0]);
  return args;
}

// JSONB text escapes U+001E in strings and its emitted whitespace cannot contain U+001E.
// The separator therefore identifies boundaries even when original user data contains that character.
function attachColdBodies(rows: WireBody[] | null, text: string | null) {
  const bodies = text === null ? [] : text.split('\u001e');
  if (bodies.length !== (rows?.length ?? 0)) throw new Error('Mismatched physical body count');
  rows?.forEach((row, index) => {
    row.body = bodies[index];
  });
}

async function selectConditionalRow(
  db: Pick<Pool, 'query'>,
  request: PhysicalFootprintRequest,
  scope: Scope,
  snapshot: ShardBodySnapshot,
): Promise<ConditionalRow | undefined> {
  const authoritative = !!request.authoritative;
  if (snapshot.shell || snapshot.draws.size || snapshot.roster) {
    const result = await db.query<ConditionalRow>(
      selectParts(scope, 'hinted', authoritative),
      hintArgs(request, scope, snapshot),
    );
    return result.rows[0];
  }
  const args = [request.tournamentId, request.footprint.drawIds];
  if (scope === 'eventDraws') args.push(request.footprint.eventIds[0]);
  const result = await db.query<ConditionalRow & { draw_bodies: string }>(
    selectParts(scope, 'cold', authoritative),
    args,
  );
  const row = result.rows[0];
  if (row) attachColdBodies(row.draws, row.draw_bodies);
  return row;
}

interface PendingBody {
  location: ShardBodyLocation;
  token: string;
  text: string;
}

/**
 * THE WRITE PATH (CFS_SHARD_CACHE_WRITE_PATH; docs/storage-configuration.md, "The write path"). A locked mutation
 * fetch keeps nothing at read time. What it transferred is kept only after the save that follows has committed, and
 * only for rows that save did not change: a changed row's body read here is no longer its revision. Every token the
 * read returned is a committed row version, since the revision gate withholds tokens from a transaction that has
 * written; so what is kept can only be a body some committed revision holds, whatever happens to the command.
 */
function retainAfterSave(
  cache: ShardBodyCache,
  tournamentId: string,
  pending: PendingBody[],
  lifecycle: LifecycleClass,
): ShardBodiesAfterSave | undefined {
  if (!pending.length) return undefined;
  let done = false;
  return {
    retain(changed) {
      if (done) return;
      done = true;
      for (const body of pending) {
        const { location } = body;
        const stale =
          location.kind === 'shell'
            ? changed.shell
            : location.kind === 'roster'
              ? changed.participants
              : changed.drawIds.includes(location.drawId);
        if (stale) {
          cache.writePath.skippedChanged++;
          continue;
        }
        cache.put(tournamentId, location, body.token, body.text, lifecycle);
        cache.writePath.retained++;
      }
    },
  };
}

async function conditionalRead(
  pool: Pool,
  request: PhysicalFootprintRequest,
  scope: Scope,
  cache: ShardBodyCache,
  writePath = false,
): Promise<PhysicalFootprintRead> {
  const { tournamentId, footprint } = request;
  const snapshot = cache.snapshot(tournamentId, footprint.drawIds, footprint.eventIds[0], scope !== 'draw');
  const pending: PendingBody[] = [];
  const hits = { shell: 0, draw: 0, roster: 0 },
    loaded = { shell: 0, draw: 0, roster: 0 };
  // Only while a measurement window is open: the bodies' byte sizes, counted after the timer stops. The write path
  // keeps its own counters (cache.writePath), so a mutation's fetch never moves the read figures.
  const observe = writePath ? undefined : shardCacheReadObserver(pool);
  let transferredBytes = 0;
  const loadedTexts: string[] = [];
  let reusedBytes = 0;
  function decode<T>(
    text: string | null,
    token: string | null,
    location: ShardBodyLocation,
    handle?: ShardBodyHandle,
  ): T {
    if (text === null) {
      if (!handle || handle.token !== token)
        throw new Error('Physical shard hit without its validated snapshot handle');
      hits[location.kind]++;
      reusedBytes += handle.bytes;
      return handle.parse<T>();
    }
    loaded[location.kind]++;
    if (observe) loadedTexts.push(text);
    if (writePath) transferredBytes += Buffer.byteLength(text, 'utf8');
    if (token !== null) pending.push({ location, token, text });
    return JSON.parse(text);
  }

  let result: PhysicalFootprintRead;
  let lifecycle: LifecycleClass;
  const started = observe ? process.hrtime.bigint() : undefined;
  try {
    // The write path reads where the command writes: on its transaction's connection when it has one.
    const row = await selectConditionalRow(writePath ? (commandClient(pool) ?? pool) : pool, request, scope, snapshot);
    if (!row) return { kind: 'fallback', reason: 'missing-shards-or-layout' };
    const shell = decode<Tournament>(row.shell_body, row.shell_token, { kind: 'shell' }, snapshot.shell);
    // From the shell's dates, as the load profile and the router classify: no extra read.
    lifecycle = classifyTournament(shell);
    const draws = row.draws.map((d) => {
      const location: ShardBodyLocation = {
        kind: 'draw',
        eventOrd: d.event_ord,
        ord: d.ord,
        eventId: d.event_id,
        drawId: d.draw_id,
      };
      const draw = decode<DrawDefinition>(
        d.body,
        d.token,
        location,
        snapshot.draws.get(drawBodyKey(d.event_ord, d.ord)),
      );
      return {
        event_id: d.event_id,
        event_ord: d.event_ord,
        draw_id: d.draw_id,
        ord: d.ord,
        ambiguous: d.ambiguous,
        draw,
      };
    });
    const roster = row.has_roster
      ? decode<Participant[]>(row.roster_body, row.roster_token, { kind: 'roster' }, snapshot.roster)
      : null;
    result = assemble(
      { shell, draws, roster, updated_at: row.updated_at, parent_revision: row.parent_revision },
      request,
      scope,
    );
  } finally {
    snapshot.release();
  }
  if (writePath) {
    if (result.kind !== 'partial') return result;
    const counters = cache.writePath;
    counters.reads++;
    counters.hits += hits.shell + hits.draw + hits.roster;
    counters.misses += loaded.shell + loaded.draw + loaded.roster;
    counters.reusedBytes += reusedBytes;
    counters.transferredBytes += transferredBytes;
    const retain = retainAfterSave(cache, tournamentId, pending, lifecycle);
    return retain ? { ...result, retainAfterSave: retain } : result;
  }
  if (result.kind === 'partial') {
    const elapsedNs = started === undefined ? undefined : process.hrtime.bigint() - started;
    // Keep the original row text. The assembled shell now also points at other rows.
    for (const { location, token, text } of pending) cache.put(tournamentId, location, token, text, lifecycle);
    if (observe && elapsedNs !== undefined) {
      const transferredBytes = loadedTexts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);
      observe(hits, loaded, { lifecycle, elapsedNs, reusedBytes, transferredBytes });
    }
  }
  return result;
}

/**
 * One primary statement owns the layout, binding, membership, versions and bodies. The command
 * connection uses the plain SELECT so uncommitted data can never enter or hit the shared LRU
 * (with the write path on, the revision gate gives a transaction that has written no token, to the same end).
 * The caller marks the returned private object and owns whole-record fallback and persistence.
 *
 * `writePath` (CFS_SHARD_CACHE_WRITE_PATH): an authoritative read, one a mutation will write back, may use the cache
 * too. Each reused body is validated against its row's revision in the same statement that returns the parent
 * revision the save's compare-and-swap is checked against, so the record is the one the plain SELECT would have
 * returned at that snapshot; transferred bodies are kept only after the save commits (`retainAfterSave`).
 */
export async function readPhysicalFootprint(
  pool: Pool,
  request: PhysicalFootprintRequest,
  cache?: ShardBodyCache,
  options?: { writePath?: boolean },
): Promise<PhysicalFootprintRead> {
  const scope = scopeOf(request);
  if (!scope) return { kind: 'fallback', reason: 'unsupported-footprint' };
  // An authoritative read is one a mutation will write back: never served from the shared cache, unless the write path
  // is on.
  if (cache?.enabled && !request.authoritative && !commandTransaction.getStore())
    return conditionalRead(pool, request, scope, cache);
  if (cache?.enabled && request.authoritative && options?.writePath)
    return conditionalRead(pool, request, scope, cache, true);
  const { tournamentId, footprint } = request;
  const args =
    scope === 'eventDraws'
      ? [tournamentId, footprint.drawIds, footprint.eventIds[0]]
      : [tournamentId, footprint.drawIds];
  const {
    rows: [row],
  } = await (commandClient(pool) ?? pool).query<PhysicalRow>(selectParts(scope, 'plain', request.authoritative), args);
  return assemble(row, request, scope);
}
