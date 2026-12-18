import { subscribePlacementInvalidations, type PlacementSubscription } from '../pools/placementInvalidation';
import {
  type PlacementTournament,
  type PlacementDecision,
  rendezvousRanking,
  rendezvousProcess,
  placeBoundedLoad,
} from '../placement';
import type { UpstreamChoice, UpstreamChoiceInput, UpstreamRefusal } from './upstream';
import type { PlacementInvalidation } from '../pools/placementInvalidation';
import type { PlacementSource } from '../pools/placementSource';
import { PRESENT_POOL, type PoolSettings } from './settings';
import type { ProbeUpstream } from './upstreamHealth';
import type { RouterLogger } from './proxyServer';
import type { IncomingMessage } from 'node:http';
import {
  type TournamentActivity,
  type PlacementOverrides,
  type TournamentFacts,
  type PlacementRule,
  placementGroup,
  emptyOverrides,
  resolvePool,
} from '../pools/resolvePool';

/**
 * POOL ROUTING (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4, §5, §8; R4): the router's `chooseUpstream` when pools
 * are configured. For each request it resolves the tournament's pool (`resolvePool.ts`: override row, provider row,
 * date class, then activity for an undated tournament), then the process within the pool.
 *
 * WHAT IS CACHED, AND WHEN IT IS READ AGAIN
 *
 * - The override rows and the activity (tournaments with a mutation inside `ROUTE_ACTIVE_HOURS`, and their recorded sizes): read
 *   whole every `CFS_ROUTER_REFRESH_SECONDS`, and the override rows again at once on a placement invalidation (Redis).
 * - Each tournament's facts (provider, dates, links): read the first time a request names it, batched, and trusted for
 *   `CFS_ROUTER_ROUTE_TTL_SECONDS`. An expired entry keeps serving while it is read again in the background, so a
 *   request never waits on Postgres for a tournament the router already knows.
 * - The placement within each pool: bounded-load rendezvous (`placement.ts`) over the pool's live processes, recomputed
 *   on every refresh, invalidation and change in the live set (or in a process's id), never per request. Its
 *   population is the tournaments in shared state (the activity and the override rows), the same on every router
 *   instance, so two routers place a busy tournament on the same process.
 * - FIRST ROUTE: a tournament outside that population (new, or cold read-only traffic) is placed once, the first time
 *   a request names it, against the pool's current loads: the first process of its rendezvous ranking that stays
 *   within `(1 + epsilon)` times the average once it is added, counting the population's placed loads and the other
 *   tournaments placed this way. It stays there until it joins the population, where its claim has recorded that
 *   process as its owner and it is kept. Plain rendezvous here was blind to load: the tournaments that became active
 *   together bunched on some processes, were claimed there, and the keep cap then moved the excess at the next
 *   refresh, each move a hand-off. These first-route placements are this router's own state, not shared, so two
 *   routers can place one new tournament differently; the claim's owner record reconciles them at the next refresh,
 *   and the ownership fence keeps the moment between safe. A first-route placement on a process that leaves the pool
 *   is dropped, and the tournament is placed again on its next request.
 * - STICKY: an active tournament stays on the process that owns it now (the activity's `ownerProcess`, written by the
 *   claim; each process reports its id on the health probe) until that process holds more than the keep cap:
 *   `(1 + keepEpsilon)` times the pool's average, and never less than the average plus one tournament (`placement.ts`),
 *   so in a pool with fewer active tournaments than processes a process may keep two. Without this, a tournament first routed by plain rendezvous and claimed there was moved
 *   as soon as its activity put it in the population, and one tournament joining or growing could move others: each
 *   move a hand-off that refuses and resends the old owner's queued commands. The owner is shared state too, so routers
 *   still agree.
 * - Routes: memoised per tournament from the above, and dropped whenever any of it changes.
 *
 * PLACEMENT DECISIONS. Every rebuild records how each placed group's process was decided (`RouterPlacementDecision`)
 * and counts a group as moved when it is not kept on its owner and its process differs from where it was routed
 * before: its previous placement in the same pool, or, placed for the first time, its plain rendezvous process. A kept
 * group is never a move (it goes where its owner is), a group that changed pool is a pool move, not counted here, and
 * nothing placed by the router's first refresh is a move: before it, this router had routed nothing by activity. The
 * health snapshot carries the last rebuild's decisions and the moves since start by cause, and a rebuild that moves
 * any group logs one line per pool, so an unexpected hand-off can be traced to its cause.
 *
 * LINKED TOURNAMENTS are placed as one group under the group key (the smallest member id): the same pool, and the same
 * process, for every member. A request whose tournaments still land in different pools is refused with the retryable
 * TOURNAMENTS_SPLIT_ACROSS_POOLS (§10, decision 1); one whose tournaments share a pool is sent to its first
 * tournament's process.
 *
 * FAILURE (§8). Postgres down: cached routes keep serving, and a tournament not yet seen is placed by the override rows
 * already cached and otherwise as `unknown` dates, i.e. `present`, re-read every few seconds until Postgres answers.
 * Redis down: routes stay cached and override changes arrive by the refresh timer instead; on reconnecting the router
 * reloads, since anything published meanwhile was lost. A pool that is not configured or has no live process routes
 * to `present`; the ownership fence keeps the hand-off there and back safe.
 *
 * HAND-OFF (§5.2). When a tournament's pool changes, its next request goes to the new process, whose first write claims
 * the tournament (CFS_OWNER_EPOCH_GRANTS) and fences the old owner's late saves. The router does not retry a fenced
 * command: retrying would mean holding every request body until its answer, and the router streams. The client
 * resends; a durable command id makes the resend exactly-once.
 */

export const TOURNAMENTS_SPLIT_ACROSS_POOLS = 'TOURNAMENTS_SPLIT_ACROSS_POOLS';

// Loads are in MiB of recorded record size; a tournament whose size is unknown counts as 1 (one sizeable record).
const MIB = 1024 * 1024;
const UNKNOWN_LOAD = 1;
// A tournament whose facts could not be read (Postgres unreachable), or that was not stored yet, is read again this
// soon. A request that creates a tournament is routed before its row exists; caching that absence for the full TTL
// would keep the new tournament on `present` long after its dates say otherwise.
export const FAILED_FACTS_RETRY_MS = 5_000;
// Facts not used for this many TTLs, and not part of the placed population, are dropped on a refresh.
const EVICT_AFTER_TTLS = 5;

export interface PoolRoute {
  /** The pool the request goes to, after falling back to `present`. */
  pool: string;
  /** The pool the rules chose, before any fallback. */
  resolvedPool: string;
  rule: PlacementRule | 'unplaced';
  /** The linked group's key, or undefined for a request with no tournament. */
  groupKey?: string;
  members: string[];
  process: URL;
}

interface FactsEntry {
  /** Undefined when no such tournament is stored, or when the read failed. */
  facts?: TournamentFacts;
  failed?: boolean;
  expiresAt: number;
  usedAt: number;
}

export interface PoolRouterOptions {
  settings: PoolSettings;
  source: PlacementSource;
  probe: ProbeUpstream;
  logger: RouterLogger;
  now?: () => number;
}

/**
 * How the router decided a placed group's process: the placement's own decision, with `noOwner` split by why no
 * owner was known. `noOwnerRecorded`: no member's row names an owner (never claimed, or claimed with grants off).
 * `ownerUnknown`: a row names an owner whose id no probe of this router has reported (not started, or restarted).
 */
export type RouterPlacementDecision = Exclude<PlacementDecision, 'noOwner'> | 'noOwnerRecorded' | 'ownerUnknown';

export const ROUTER_PLACEMENT_DECISIONS: readonly RouterPlacementDecision[] = [
  'kept',
  'displaced',
  'ownerNotInPool',
  'noOwnerRecorded',
  'ownerUnknown',
];

/** The decisions that move a group off its owner, or place one whose owner is not known: the hand-off causes. */
export type RouterMoveCause = Exclude<RouterPlacementDecision, 'kept'>;

const MOVE_CAUSES = ROUTER_PLACEMENT_DECISIONS.filter((decision): decision is RouterMoveCause => decision !== 'kept');

const noDecisions = () =>
  Object.fromEntries(ROUTER_PLACEMENT_DECISIONS.map((decision) => [decision, 0])) as Record<
    RouterPlacementDecision,
    number
  >;

const noMoves = () => Object.fromEntries(MOVE_CAUSES.map((cause) => [cause, 0])) as Record<RouterMoveCause, number>;

interface GroupOwner {
  href?: string;
  /** Why no owner is known; undefined when `href` is. */
  missing?: 'noOwnerRecorded' | 'ownerUnknown';
}

const count = (counts: Record<string, number>, key: string) => (counts[key] = (counts[key] ?? 0) + 1);

const firstValue = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** A stable key for a request without a tournament, so one client (and one Socket.IO session) stays on one process. */
function clientKey(request: IncomingMessage): string {
  const forwarded = firstValue(request.headers['x-forwarded-for'])?.split(',')[0]?.trim();
  return forwarded || request.socket?.remoteAddress || 'unknown';
}

export class PoolRouter {
  private readonly pools: Map<string, URL[]>;
  private readonly upstreamByHref = new Map<string, URL>();
  private readonly live = new Map<string, boolean>();
  /** process href -> the id its last probe reported, and the reverse, for the owners in the activity. */
  private readonly processIdByHref = new Map<string, string>();
  private hrefByProcessId = new Map<string, string>();
  private readonly facts = new Map<string, FactsEntry>();
  private readonly pending = new Map<string, Promise<void>>();
  private overrides: PlacementOverrides = emptyOverrides();
  private activity = new Map<string, TournamentActivity>();
  /** pool -> group key -> process href. */
  private placements = new Map<string, Map<string, string>>();
  /** pool -> process href -> load the last rebuild placed there. */
  private placedLoads = new Map<string, Map<string, number>>();
  /** pool -> group key -> its first-route placement, for groups outside the population (see FIRST ROUTE). */
  private firstRoutes = new Map<string, Map<string, { href: string; load: number }>>();
  private routes = new Map<string, PoolRoute>();
  private readonly now: () => number;
  private timers: ReturnType<typeof setInterval>[] = [];
  private subscription?: PlacementSubscription;
  private redisState: 'off' | 'connecting' | 'ready' | 'down';
  private lastRedisErrorAt = 0;

  private readonly counters = {
    byPool: {} as Record<string, number>,
    byProcess: {} as Record<string, number>,
    byRule: {} as Record<string, number>,
    refused: {} as Record<string, number>,
    fallbacks: 0,
    refreshes: 0,
    refreshFailures: 0,
    invalidations: 0,
    factsReads: 0,
    factsFailures: 0,
    lastRefreshAt: null as string | null,
    /** The last rebuild's decisions, summed over pools. */
    decisions: noDecisions(),
    /** Groups moved within a pool since start, by the decision that placed them. */
    moves: noMoves(),
    lastMoveAt: null as string | null,
    /** Groups placed against the current loads on their first route, since start. */
    firstRoutes: 0,
  };

  constructor(private readonly options: PoolRouterOptions) {
    this.pools = options.settings.pools;
    this.now = options.now ?? Date.now;
    this.redisState = options.settings.redisUrl ? 'connecting' : 'off';
    for (const urls of this.pools.values())
      for (const url of urls) {
        this.upstreamByHref.set(url.href, url);
        // Optimistic until the first probe: a router that starts before its processes answer still routes.
        this.live.set(url.href, true);
      }
  }

  /** The router's `chooseUpstream`. Synchronous for every tournament it has seen. */
  readonly choose = (input: UpstreamChoiceInput): UpstreamChoice | Promise<UpstreamChoice> => {
    const ids = input.tournamentIds?.length ? input.tournamentIds : input.tournamentId ? [input.tournamentId] : [];
    if (!ids.length) return this.routed(this.unplacedRoute(input.request)).process;

    const cached = ids.map((id) => this.cachedRoute(id));
    if (cached.every((route): route is PoolRoute => !!route)) return this.decide(cached);
    return this.loadFacts(ids).then(() => this.decide(ids.map((id) => this.cachedRoute(id) ?? this.unknownRoute(id))));
  };

  /** Reads everything placement depends on, then rebuilds. Never throws: a failed read keeps what was cached. */
  async refresh(): Promise<void> {
    const { activeHours } = this.options.settings;
    let failed = false;
    try {
      this.overrides = await this.options.source.readOverrides();
    } catch (error) {
      failed = true;
      this.options.logger.warn(`placement: cannot read the override rows, keeping the cached ones: ${describe(error)}`);
    }
    try {
      this.activity = await this.options.source.readActivity(activeHours);
    } catch (error) {
      failed = true;
      this.options.logger.warn(`placement: cannot read the activity, keeping the cached one: ${describe(error)}`);
    }
    const population = this.population();
    await this.loadFacts(population, { expired: true });
    // The placed tournaments and their peers stay: a peer's facts decide its group's key.
    const keep = new Set(population);
    for (const id of population)
      for (const peer of this.facts.get(id)?.facts?.linkedTournamentIds ?? []) keep.add(peer);
    this.evictFacts(keep);
    this.rebuild();
    this.counters.refreshes += 1;
    if (failed) this.counters.refreshFailures += 1;
    this.counters.lastRefreshAt = new Date(this.now()).toISOString();
  }

  /** An override changed: reload the rows (and the named tournaments' links) now rather than at the next refresh. */
  async invalidate(invalidation: PlacementInvalidation | undefined): Promise<void> {
    if (!invalidation) return this.refresh().then(() => void (this.counters.invalidations += 1));
    try {
      this.overrides = await this.options.source.readOverrides();
    } catch (error) {
      this.options.logger.warn(
        `placement: invalidation received but the override rows are unreadable: ${describe(error)}`,
      );
    }
    const named = invalidation.tournamentIds ?? [];
    if (named.length) await this.loadFacts(named, { expired: true, force: true });
    this.rebuild();
    this.counters.invalidations += 1;
  }

  /** Probes every process once; a change in any pool's live set rebuilds the placement. */
  async probe(): Promise<void> {
    const results = await Promise.all(
      [...this.upstreamByHref.values()].map(async (url) => [url.href, await this.options.probe(url)] as const),
    );
    let changed = false;
    for (const [href, { alive, processId }] of results) {
      if (alive && processId && this.processIdByHref.get(href) !== processId) {
        // A new id is a (re)started process: the tournaments its previous run owned are no longer held there.
        changed = true;
        this.processIdByHref.set(href, processId);
      }
      if (this.live.get(href) === alive) continue;
      changed = true;
      this.live.set(href, alive);
      this.options.logger.warn(`placement: ${href} is ${alive ? 'back' : 'not answering'}; re-placing its pool`);
    }
    if (!changed) return;
    this.hrefByProcessId = new Map([...this.processIdByHref].map(([href, id]) => [id, href]));
    this.rebuild();
  }

  async start(): Promise<void> {
    const { refreshMs, healthMs, redisUrl } = this.options.settings;
    await Promise.all([this.refresh(), this.probe()]);
    this.timers.push(setInterval(() => void this.refresh(), refreshMs));
    this.timers.push(setInterval(() => void this.probe(), healthMs));
    for (const timer of this.timers) timer.unref();
    if (redisUrl) {
      this.subscription = subscribePlacementInvalidations(redisUrl, {
        onInvalidation: (invalidation) => void this.invalidate(invalidation),
        onReady: () => {
          const reconnected = this.redisState === 'down';
          this.redisState = 'ready';
          // Anything published while disconnected was lost: reload rather than wait for the timer.
          if (reconnected) {
            this.options.logger.info('placement: Redis is back; reloading the placement');
            void this.refresh();
          }
        },
        onError: (error) => {
          if (this.redisState !== 'down' || this.now() - this.lastRedisErrorAt > 60_000) {
            this.options.logger.warn(`placement: Redis unavailable, routes stay cached: ${describe(error)}`);
            this.lastRedisErrorAt = this.now();
          }
          this.redisState = 'down';
        },
      });
    }
  }

  async stop(): Promise<void> {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    await this.subscription?.close();
  }

  /** The route a tournament takes now, reading its facts first if needed. For operators and tests. */
  async routeOf(tournamentId: string): Promise<PoolRoute> {
    return this.cachedRoute(tournamentId) ?? (await this.loadFacts([tournamentId]), this.cachedRoute(tournamentId)!);
  }

  snapshot() {
    return {
      pools: Object.fromEntries(
        [...this.pools].map(([name, urls]) => [
          name,
          {
            processes: urls.map((url) => url.href),
            live: urls.filter((url) => this.live.get(url.href)).map((url) => url.href),
            placedGroups: this.placements.get(name)?.size ?? 0,
            firstRouteGroups: this.firstRoutes.get(name)?.size ?? 0,
          },
        ]),
      ),
      routed: {
        byPool: { ...this.counters.byPool },
        byProcess: { ...this.counters.byProcess },
        byRule: { ...this.counters.byRule },
        fallbacksToPresent: this.counters.fallbacks,
      },
      refused: { ...this.counters.refused },
      placement: {
        activeTournaments: this.activity.size,
        tournamentOverrides: this.overrides.tournaments.size,
        providerOverrides: this.overrides.providers.size,
        cachedTournaments: this.facts.size,
        refreshes: this.counters.refreshes,
        refreshFailures: this.counters.refreshFailures,
        lastRefreshAt: this.counters.lastRefreshAt,
        invalidations: this.counters.invalidations,
        factsReads: this.counters.factsReads,
        factsFailures: this.counters.factsFailures,
        redis: this.redisState,
        decisions: { ...this.counters.decisions },
        moves: { ...this.counters.moves },
        lastMoveAt: this.counters.lastMoveAt,
        firstRoutes: this.counters.firstRoutes,
      },
    };
  }

  private decide(routes: PoolRoute[]): UpstreamChoice {
    const pools = [...new Set(routes.map((route) => route.pool))];
    if (pools.length > 1) {
      count(this.counters.refused, TOURNAMENTS_SPLIT_ACROSS_POOLS);
      const refusal: UpstreamRefusal = {
        status: 409,
        error: TOURNAMENTS_SPLIT_ACROSS_POOLS,
        retryable: true,
        message: `the request's tournaments are placed in different pools (${pools.join(', ')})`,
      };
      return refusal;
    }
    return this.routed(routes[0]).process;
  }

  private routed(route: PoolRoute): PoolRoute {
    count(this.counters.byPool, route.pool);
    count(this.counters.byProcess, route.process.href);
    count(this.counters.byRule, route.rule);
    if (route.pool !== route.resolvedPool) this.counters.fallbacks += 1;
    return route;
  }

  /** Live processes of a pool; `present` with none live still names its processes, so a request is at least tried. */
  private liveOf(pool: string): string[] {
    const urls = this.pools.get(pool) ?? [];
    const live = urls.filter((url) => this.live.get(url.href)).map((url) => url.href);
    if (live.length || pool !== PRESENT_POOL) return live;
    return urls.map((url) => url.href);
  }

  private unplacedRoute(request: IncomingMessage): PoolRoute {
    const href = rendezvousProcess(clientKey(request), this.liveOf(PRESENT_POOL));
    const process = this.upstreamByHref.get(href)!;
    return { pool: PRESENT_POOL, resolvedPool: PRESENT_POOL, rule: 'unplaced', members: [], process };
  }

  /** A tournament whose facts are still missing after a read: placed on the override rows alone, else `present`. */
  private unknownRoute(tournamentId: string): PoolRoute {
    return this.computeRoute(tournamentId, { tournamentId })!;
  }

  private cachedRoute(tournamentId: string): PoolRoute | undefined {
    const entry = this.facts.get(tournamentId);
    if (!entry) return undefined;
    const now = this.now();
    entry.usedAt = now;
    const memo = this.routes.get(tournamentId);
    const linked = entry.facts?.linkedTournamentIds ?? [];
    // A member never read makes the group key unknown; the caller reads it before routing.
    if (!memo && linked.some((id) => !this.facts.has(id))) return undefined;
    const expired = [tournamentId, ...linked].filter((id) => (this.facts.get(id)?.expiresAt ?? 0) <= now);
    if (expired.length) void this.loadFacts(expired, { expired: true });
    if (memo) return memo;
    const route = this.computeRoute(tournamentId, entry.facts ?? { tournamentId });
    if (route) this.routes.set(tournamentId, route);
    return route;
  }

  /**
   * The pool, group and process of a tournament. `placeFirstRoute` false (a rebuild, which needs only the pool and
   * group) leaves an unplaced group unplaced rather than place it against loads that are being recomputed.
   */
  private computeRoute(tournamentId: string, own: TournamentFacts, placeFirstRoute = true): PoolRoute | undefined {
    // A peer that is stored, or whose read failed (it may be), is a member; one known not to exist is not.
    const members = placementGroup(own, (id) => {
      const entry = this.facts.get(id);
      return !!entry && (!!entry.facts || !!entry.failed);
    });
    const resolution = resolvePool({
      members: members.map((id) => (id === tournamentId ? own : (this.facts.get(id)?.facts ?? { tournamentId: id }))),
      overrides: this.overrides,
      activity: this.activity,
      now: this.now(),
      activeHours: this.options.settings.activeHours,
    });
    const pool = this.liveOf(resolution.pool).length ? resolution.pool : PRESENT_POOL;
    const groupKey = members[0];
    const href =
      this.placements.get(pool)?.get(groupKey) ??
      (placeFirstRoute ? this.firstRoute(pool, groupKey, members) : rendezvousProcess(groupKey, this.liveOf(pool)));
    const process = this.upstreamByHref.get(href);
    if (!process) return undefined;
    return { pool, resolvedPool: resolution.pool, rule: resolution.rule, groupKey, members, process };
  }

  /**
   * FIRST ROUTE: the process of a group outside the population, placed once against the pool's current loads (the
   * last rebuild's, plus the other first-route placements) and then kept. Its load counts as it would in the
   * population; a tournament not yet recorded counts as one record of unknown size.
   */
  private firstRoute(pool: string, groupKey: string, members: readonly string[]): string {
    const processes = this.liveOf(pool);
    const inPool = this.firstRoutes.get(pool) ?? new Map<string, { href: string; load: number }>();
    const known = inPool.get(groupKey);
    if (known && processes.includes(known.href)) return known.href;
    if (!processes.length) return rendezvousProcess(groupKey, processes);

    const loads = new Map(processes.map((href) => [href, this.placedLoads.get(pool)?.get(href) ?? 0]));
    for (const [key, placed] of inPool)
      if (key !== groupKey && loads.has(placed.href)) loads.set(placed.href, loads.get(placed.href)! + placed.load);
    const load = members.reduce((sum, member) => sum + this.loadOf(member), 0);
    const total = [...loads.values()].reduce((sum, held) => sum + held, 0) + load;
    const capacity = (1 + this.options.settings.epsilon) * (total / processes.length);
    const ranking = rendezvousRanking(groupKey, processes);
    const href =
      ranking.find((p) => loads.get(p)! + load <= capacity) ??
      ranking.reduce((best, p) => (loads.get(p)! < loads.get(best)! ? p : best), ranking[0]);

    // A group placed in one pool is placed in no other: its pool changed.
    for (const [other, placed] of this.firstRoutes) if (other !== pool) placed.delete(groupKey);
    inPool.set(groupKey, { href, load });
    this.firstRoutes.set(pool, inPool);
    this.counters.firstRoutes += 1;
    return href;
  }

  /** The tournaments placed by bounded load: those in shared state, so every router instance places them alike. */
  private population(): string[] {
    return [...new Set([...this.activity.keys(), ...this.overrides.tournaments.keys()])];
  }

  private rebuild() {
    const previous = this.placements;
    this.routes.clear();
    this.placements = new Map();
    const groups = new Map<string, Map<string, PlacementTournament>>();
    const missing = new Map<string, GroupOwner['missing']>();
    for (const id of this.population()) {
      const entry = this.facts.get(id);
      const route = this.computeRoute(id, entry?.facts ?? { tournamentId: id }, false);
      if (!route?.groupKey) continue;
      const inPool = groups.get(route.pool) ?? new Map<string, PlacementTournament>();
      groups.set(route.pool, inPool);
      if (inPool.has(route.groupKey)) continue;
      const owner = this.ownerOf(route.members);
      if (owner.missing) missing.set(route.groupKey, owner.missing);
      inPool.set(route.groupKey, {
        tournamentId: route.groupKey,
        load: route.members.reduce((sum, member) => sum + this.loadOf(member), 0),
        current: owner.href,
      });
    }
    const { epsilon, keepEpsilon } = this.options.settings;
    const placements = new Map<string, Map<string, string>>();
    const placedLoads = new Map<string, Map<string, number>>();
    const decisions = noDecisions();
    for (const [pool, inPool] of groups) {
      const processes = this.liveOf(pool);
      if (!processes.length) continue;
      const placed = placeBoundedLoad([...inPool.values()], processes, { epsilon, keepEpsilon });
      placements.set(pool, placed.byTournament);
      placedLoads.set(pool, placed.loads);
      const moved = noMoves();
      let movedCount = 0;
      for (const [groupKey, href] of placed.byTournament) {
        const own = placed.decisions.get(groupKey)!;
        const decision: RouterPlacementDecision = own === 'noOwner' ? missing.get(groupKey)! : own;
        decisions[decision] += 1;
        // A kept group goes where its owner already is: no hand-off, whatever it was routed to before.
        if (decision === 'kept') continue;
        const before = this.routedBefore(previous, pool, groupKey, processes);
        if (before === undefined || before === href) continue;
        moved[decision] += 1;
        movedCount += 1;
      }
      if (!movedCount) continue;
      for (const cause of MOVE_CAUSES) this.counters.moves[cause] += moved[cause];
      this.counters.lastMoveAt = new Date(this.now()).toISOString();
      const by = MOVE_CAUSES.filter((cause) => moved[cause])
        .map((cause) => `${cause} ${moved[cause]}`)
        .join(', ');
      this.options.logger.info(
        `placement: ${pool}: moved ${movedCount} of ${placed.byTournament.size} placed tournament(s) within the pool (${by})`,
      );
    }
    this.counters.decisions = decisions;
    this.placements = placements;
    this.placedLoads = placedLoads;
    this.pruneFirstRoutes();
    this.routes.clear();
  }

  /**
   * Drops the first-route placements of groups now in the population (placed by the rebuild) and of those on a
   * process no longer live in their pool (placed again on their next request).
   */
  private pruneFirstRoutes() {
    for (const [pool, inPool] of this.firstRoutes) {
      const live = new Set(this.liveOf(pool));
      for (const [groupKey, { href }] of inPool)
        if (!live.has(href) || this.placements.get(pool)?.has(groupKey)) inPool.delete(groupKey);
      if (!inPool.size) this.firstRoutes.delete(pool);
    }
  }

  /**
   * The process a group was routed to before this rebuild, within `pool`: its previous placement there, else its
   * first-route placement, else its plain rendezvous process. Undefined when it was placed in another pool (a pool
   * move), or when no refresh has completed yet (nothing was routed by activity before).
   */
  private routedBefore(
    previous: Map<string, Map<string, string>>,
    pool: string,
    groupKey: string,
    processes: readonly string[],
  ): string | undefined {
    const there = previous.get(pool)?.get(groupKey) ?? this.firstRoutes.get(pool)?.get(groupKey)?.href;
    if (there) return there;
    if (!this.counters.refreshes) return undefined;
    for (const [other, placed] of previous) if (other !== pool && placed.has(groupKey)) return undefined;
    return rendezvousProcess(groupKey, processes);
  }

  /**
   * The process a linked group is on now: the first member, in group order, whose recorded owner is a process this
   * router has probed. Members are claimed together (one process serves the group), so they normally agree. With none,
   * why: no member's row names an owner, or a row names one this router has not probed.
   */
  private ownerOf(members: readonly string[]): GroupOwner {
    let recorded = false;
    for (const member of members) {
      const owner = this.activity.get(member)?.ownerProcess;
      if (owner === undefined) continue;
      recorded = true;
      const href = this.hrefByProcessId.get(owner);
      if (href) return { href };
    }
    return { missing: recorded ? 'ownerUnknown' : 'noOwnerRecorded' };
  }

  private loadOf(tournamentId: string): number {
    const bytes = this.activity.get(tournamentId)?.recordBytes;
    return bytes && bytes > 0 ? bytes / MIB : UNKNOWN_LOAD;
  }

  /**
   * Reads the facts of the named tournaments, then of their linked peers. Without `expired`, only tournaments never
   * read; with it, also those past their TTL. `force` reads them all. Concurrent reads of one tournament share one
   * query. Never throws.
   */
  private async loadFacts(ids: readonly string[], { expired = false, force = false } = {}): Promise<void> {
    const due = (id: string) => {
      if (force) return true;
      const entry = this.facts.get(id);
      return !entry || (expired && entry.expiresAt <= this.now());
    };
    await this.readFacts(ids.filter(due));
    const peers = new Set<string>();
    for (const id of ids)
      for (const peer of this.facts.get(id)?.facts?.linkedTournamentIds ?? []) if (due(peer)) peers.add(peer);
    await this.readFacts([...peers]);
  }

  private readFacts(ids: string[]): Promise<void> {
    const waits: Promise<void>[] = [];
    const toRead: string[] = [];
    for (const id of new Set(ids)) {
      const inFlight = this.pending.get(id);
      if (inFlight) waits.push(inFlight);
      else toRead.push(id);
    }
    if (toRead.length) {
      const read = this.options.source.readFacts(toRead).then(
        (found) => {
          this.counters.factsReads += 1;
          const now = this.now();
          const { routeTtlMs } = this.options.settings;
          for (const id of toRead) {
            const facts = found.get(id);
            const expiresAt = now + (facts ? routeTtlMs : Math.min(routeTtlMs, FAILED_FACTS_RETRY_MS));
            this.facts.set(id, { facts, expiresAt, usedAt: now });
          }
        },
        (error) => {
          this.counters.factsFailures += 1;
          this.options.logger.warn(`placement: cannot read ${toRead.length} tournament(s): ${describe(error)}`);
          const now = this.now();
          for (const id of toRead) {
            const prior = this.facts.get(id);
            // Keep what was known: a stale route beats a guess (§8).
            if (prior?.facts) prior.expiresAt = now + FAILED_FACTS_RETRY_MS;
            else this.facts.set(id, { failed: true, expiresAt: now + FAILED_FACTS_RETRY_MS, usedAt: now });
          }
        },
      );
      const settled = read.finally(() => {
        for (const id of toRead) this.pending.delete(id);
        this.routes.clear();
      });
      for (const id of toRead) this.pending.set(id, settled);
      waits.push(settled);
    }
    return Promise.all(waits).then(() => undefined);
  }

  private evictFacts(keep: Set<string>) {
    const cutoff = this.now() - EVICT_AFTER_TTLS * this.options.settings.routeTtlMs;
    for (const [id, entry] of this.facts) if (!keep.has(id) && entry.usedAt < cutoff) this.facts.delete(id);
    // A first-route placement lives as long as its group's facts: one not routed for a while is placed afresh.
    for (const [pool, inPool] of this.firstRoutes) {
      for (const groupKey of inPool.keys()) if (!this.facts.has(groupKey)) inPool.delete(groupKey);
      if (!inPool.size) this.firstRoutes.delete(pool);
    }
  }
}

function describe(error: unknown): string {
  return (error as any)?.code ?? (error as any)?.message ?? String(error);
}
