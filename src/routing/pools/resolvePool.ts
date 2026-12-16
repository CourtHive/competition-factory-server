import { classifyTournament, LIFECYCLE_CLASS, type LifecycleClass } from 'src/modules/telemetry/lifecycleClass';

/**
 * WHICH POOL serves a tournament (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4.1, R4). Pure: the router feeds it what
 * it has read from Postgres (`placementSource.ts`) and caches the answer.
 *
 * The first rule that applies wins:
 *
 * 1. `override`: an override row for the tournament (an administrator's pin, e.g. `premium`).
 * 2. `provider`: an override row for the tournament's provider.
 * 3. `date`: the lifecycle class of its dates: `construction` -> `future`, `live` -> `present`, `archive` -> `past`.
 *    Dates outrank activity: a tournament being built before its start date stays in `future` while operators edit
 *    it, and a completed one stays in `past` while it is read or corrected. A demo tournament used outside its dates
 *    is served from its date pool; an administrator's override places it elsewhere.
 * 4. `activity`: only a group whose dates give no class (`unknown`) gets here. A mutation within `ROUTE_ACTIVE_HOURS`
 *    (default 48) names it `activity`, otherwise `date`; both place it in `present` (fail toward live).
 *
 * LINKED TOURNAMENTS ARE ONE UNIT (§10, decision 1). A request may carry several linked tournaments, and one process
 * must own all of them, so every rule is applied to the linked group as a whole: the newest override row of any member,
 * the newest provider row of any member's provider, the most live date class of any member, and activity on any member.
 * Every member of a group therefore resolves to the same pool, and its group key (the smallest id) places it on the same
 * process. The group is read from the records (`linkedTournamentIds`, which the factory writes symmetrically to every
 * member) rather than stored a second time, so linking and unlinking, which are ordinary mutations the router never
 * sees, cannot leave a stale copy behind.
 *
 * Whether the pool is configured and has a live process is the router's question, not this function's: it falls back
 * to `present` when it is not (§8).
 */

export const POOL_PRESENT = 'present';
export const POOL_PAST = 'past';
export const POOL_FUTURE = 'future';

export type PlacementRule = 'override' | 'provider' | 'activity' | 'date';

/** What the router knows about one tournament from its `tournaments` row and its record's top level. */
export interface TournamentFacts {
  tournamentId: string;
  providerId?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  activeDates?: string[] | null;
  linkedTournamentIds?: string[] | null;
}

/** An override row (`tournament_placement` or `provider_placement`). */
export interface PlacementOverride {
  pool: string;
  reason?: string | null;
  setBy?: string | null;
  /** Epoch ms. The newest row of a group wins. */
  setAt: number;
}

export interface PlacementOverrides {
  tournaments: Map<string, PlacementOverride>;
  providers: Map<string, PlacementOverride>;
}

/** A tournament's recent mutation activity, from `tournament_load_profile`. */
export interface TournamentActivity {
  /** Epoch ms of its last recorded mutation. */
  lastMutationAt: number;
  /** The largest record size its mutations recorded, when known. */
  recordBytes?: number;
  /** The id of the CFS process that claimed it last (`tournaments.owner_process`), when known. In-pool placement only. */
  ownerProcess?: string;
}

export interface PoolResolution {
  pool: string;
  rule: PlacementRule;
  /** The group's date class, set when the date rule decided. */
  dateClass?: LifecycleClass;
}

export const emptyOverrides = (): PlacementOverrides => ({ tournaments: new Map(), providers: new Map() });

const DATE_POOL: Record<LifecycleClass, string> = {
  [LIFECYCLE_CLASS.CONSTRUCTION]: POOL_FUTURE,
  [LIFECYCLE_CLASS.LIVE]: POOL_PRESENT,
  [LIFECYCLE_CLASS.ARCHIVE]: POOL_PAST,
  [LIFECYCLE_CLASS.UNKNOWN]: POOL_PRESENT,
};

// The most live class of a group decides: a group with one member being played is being played.
const LIVENESS: Record<LifecycleClass, number> = {
  [LIFECYCLE_CLASS.LIVE]: 0,
  [LIFECYCLE_CLASS.UNKNOWN]: 0,
  [LIFECYCLE_CLASS.CONSTRUCTION]: 1,
  [LIFECYCLE_CLASS.ARCHIVE]: 2,
};

/**
 * The members of a tournament's linked group, sorted, itself included; the first is the group key. `known` filters out
 * linked ids that name no stored tournament (a deleted peer), which would otherwise change the key.
 */
export function placementGroup(
  facts: TournamentFacts,
  known: (tournamentId: string) => boolean = () => true,
): string[] {
  const members = new Set([facts.tournamentId]);
  for (const id of facts.linkedTournamentIds ?? []) if (typeof id === 'string' && id && known(id)) members.add(id);
  return [...members].sort();
}

function newest(rows: Array<PlacementOverride | undefined>): PlacementOverride | undefined {
  let found: PlacementOverride | undefined;
  for (const row of rows) if (row && (!found || row.setAt > found.setAt)) found = row;
  return found;
}

export function dateClassOf(facts: TournamentFacts, now: number): LifecycleClass {
  return classifyTournament(
    {
      startDate: facts.startDate ?? undefined,
      endDate: facts.endDate ?? undefined,
      activeDates: facts.activeDates ?? [],
    },
    now,
  );
}

/**
 * The pool of a linked group (a lone tournament is a group of one). `members` are the facts of every member; a member
 * whose facts could not be read is passed as `{ tournamentId }`, which has no provider, no activity of its own beyond
 * what `activity` says, and the `unknown` date class.
 */
export function resolvePool({
  members,
  overrides,
  activity,
  now,
  activeHours,
}: {
  members: readonly TournamentFacts[];
  overrides: PlacementOverrides;
  activity: ReadonlyMap<string, TournamentActivity>;
  now: number;
  activeHours: number;
}): PoolResolution {
  if (!members.length) return { pool: POOL_PRESENT, rule: 'date', dateClass: LIFECYCLE_CLASS.UNKNOWN };

  const pinned = newest(members.map((m) => overrides.tournaments.get(m.tournamentId)));
  if (pinned) return { pool: pinned.pool, rule: 'override' };

  const byProvider = newest(members.map((m) => (m.providerId ? overrides.providers.get(m.providerId) : undefined)));
  if (byProvider) return { pool: byProvider.pool, rule: 'provider' };

  const dateClass = members
    .map((m) => dateClassOf(m, now))
    .reduce((best, next) => (LIVENESS[next] < LIVENESS[best] ? next : best));
  if (dateClass !== LIFECYCLE_CLASS.UNKNOWN) return { pool: DATE_POOL[dateClass], rule: 'date', dateClass };

  const since = now - activeHours * 60 * 60 * 1000;
  if (members.some((m) => (activity.get(m.tournamentId)?.lastMutationAt ?? -Infinity) >= since)) {
    return { pool: POOL_PRESENT, rule: 'activity' };
  }
  return { pool: DATE_POOL[dateClass], rule: 'date', dateClass };
}
