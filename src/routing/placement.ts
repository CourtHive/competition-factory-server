import { createHash } from 'node:crypto';

/**
 * IN-POOL PLACEMENT (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4.2-4.3, R3): which CFS process of a pool serves a
 * tournament. Pure functions: the router (and the rig) feed them the pool's live processes and each tournament's
 * predicted load, and route every request for a tournament to the process it is placed on.
 *
 * Rendezvous (highest-random-weight) hashing ranks every process for a tournament by a stable hash of the pair, so a
 * process joining or leaving moves only the tournaments that ranked it first. Hashing alone ignores size: ids that
 * correlate with size (one provider's large events created together; a corpus generated in a pattern) can put every
 * heavy tournament on one process, which then sets the tail latency of every tournament it serves while the others idle.
 * Bounded load closes that gap: a tournament takes the first process in its ranking whose placed load stays within
 * `(1 + epsilon)` times the pool's average, so no process carries much more than its share.
 *
 * Bounded load alone is not stable: it places the heaviest tournaments first against a cap set by the whole population,
 * so one tournament joining, or one record growing, can move others, and each move is an ownership hand-off (a claim,
 * a fenced old owner, its queued commands resent). So a tournament that is already on a live process of the pool (its
 * `current` owner) stays there unless that process would hold more than `(1 + keepEpsilon)` times the average; only the
 * rest are placed by bounded load, around the ones kept.
 *
 * The keep cap never falls below the average plus one tournament: `max(average, largest) + largest`, where `largest`
 * is the heaviest tournament's load. In a pool with fewer tournaments than processes the average is less than one
 * tournament, so `(1 + keepEpsilon)` times it can be less than two: every process holding two would be over it, and
 * one of the two would be moved although the pool has nowhere much better to put it. The floor lets a process keep
 * one tournament more than its share. In a large pool it binds only when one tournament is large next to the average.
 */

export interface PlacementTournament {
  tournamentId: string;
  /** Predicted load, in any consistent unit (record bytes, expected scorers, recent mutation rate). Default 1. */
  load?: number;
  /** The process that owns the tournament now, when known. Ignored unless it is one of the pool's processes. */
  current?: string;
}

/**
 * How a tournament's process was decided. `kept`: it stays on its current owner. `displaced`: its owner is live in
 * the pool but would exceed the keep cap. `ownerNotInPool`: its owner is not one of the pool's live processes.
 * `noOwner`: no current owner was given.
 */
export type PlacementDecision = 'kept' | 'displaced' | 'ownerNotInPool' | 'noOwner';

export interface Placement {
  /** tournamentId -> process. */
  byTournament: Map<string, string>;
  /** tournamentId -> how its process was decided. */
  decisions: Map<string, PlacementDecision>;
  /** process -> summed load placed on it (every process of the pool, zero included). */
  loads: Map<string, number>;
  /** The cap each process was held to: (1 + epsilon) times the average load per process. */
  capacity: number;
  /** The cap a process may hold and keep its owned tournaments: see `placeBoundedLoad`. */
  keepCapacity: number;
}

/** The rendezvous weight of a (tournament, process) pair: the first 8 bytes of a SHA-256, as an unsigned integer. */
export function rendezvousWeight(tournamentId: string, processId: string): bigint {
  return createHash('sha256').update(tournamentId).update('\u0000').update(processId).digest().readBigUInt64BE(0);
}

/** Every process, best first, for one tournament. Ties (vanishingly rare) break on the process id. */
export function rendezvousRanking(tournamentId: string, processes: readonly string[]): string[] {
  return [...processes]
    .map((processId) => ({ processId, weight: rendezvousWeight(tournamentId, processId) }))
    .sort((a, b) => (a.weight === b.weight ? a.processId.localeCompare(b.processId) : a.weight > b.weight ? -1 : 1))
    .map(({ processId }) => processId);
}

/** Plain rendezvous placement: the first process in the tournament's ranking. Stable, but blind to load. */
export function rendezvousProcess(tournamentId: string, processes: readonly string[]): string {
  if (!processes.length) throw new Error('NO_PROCESSES');
  return rendezvousRanking(tournamentId, processes)[0];
}

/**
 * Bounded-load placement of a whole pool. Deterministic for a given set of processes, tournaments, loads and current
 * owners, so every router instance computes the same placement from the same shared state.
 *
 * 1. Kept: heaviest first (ties on id), a tournament whose `current` owner is one of the processes stays there while
 *    that process holds at most the keep cap, `max((1 + keepEpsilon) x average, max(average, largest) + largest)`, or
 *    when it is the first kept there (a giant stays put rather than move for being large). Heaviest first, because
 *    moving a large record costs the most.
 * 2. Placed: every other tournament, heaviest first, on the first process of its own ranking that stays within
 *    `(1 + epsilon)` times the average. One heavier than that cap (one giant among small ones) goes to the
 *    least-loaded process of its ranking, so it is never refused a home.
 *
 * With no `current` owners this is plain bounded-load rendezvous.
 */
export function placeBoundedLoad(
  tournaments: readonly PlacementTournament[],
  processes: readonly string[],
  { epsilon = 0.25, keepEpsilon = 2 * epsilon }: { epsilon?: number; keepEpsilon?: number } = {},
): Placement {
  if (!processes.length) throw new Error('NO_PROCESSES');
  if (!(epsilon >= 0)) throw new Error('INVALID_EPSILON');
  if (!(keepEpsilon >= epsilon)) throw new Error('INVALID_KEEP_EPSILON');
  if (new Set(processes).size !== processes.length) throw new Error('DUPLICATE_PROCESSES');

  const weighted = tournaments.map((t) => ({ tournamentId: t.tournamentId, load: loadOf(t), current: t.current }));
  const total = weighted.reduce((sum, t) => sum + t.load, 0);
  const average = total / processes.length;
  const capacity = (1 + epsilon) * average;
  const largest = weighted.reduce((max, t) => Math.max(max, t.load), 0);
  const keepCapacity = Math.max((1 + keepEpsilon) * average, Math.max(average, largest) + largest);
  const loads = new Map(processes.map((p) => [p, 0]));
  const byTournament = new Map<string, string>();
  const decisions = new Map<string, PlacementDecision>();
  const ids = new Set<string>();

  const ordered = [...weighted].sort((a, b) => b.load - a.load || a.tournamentId.localeCompare(b.tournamentId));
  for (const { tournamentId } of ordered) {
    if (ids.has(tournamentId)) throw new Error('DUPLICATE_TOURNAMENT ' + tournamentId);
    ids.add(tournamentId);
  }

  for (const { tournamentId, load, current } of ordered) {
    if (current === undefined) {
      decisions.set(tournamentId, 'noOwner');
      continue;
    }
    if (!loads.has(current)) {
      decisions.set(tournamentId, 'ownerNotInPool');
      continue;
    }
    const held = loads.get(current)!;
    if (held > 0 && held + load > keepCapacity) {
      decisions.set(tournamentId, 'displaced');
      continue;
    }
    decisions.set(tournamentId, 'kept');
    byTournament.set(tournamentId, current);
    loads.set(current, held + load);
  }

  for (const { tournamentId, load } of ordered) {
    if (byTournament.has(tournamentId)) continue;
    const ranking = rendezvousRanking(tournamentId, processes);
    const fits = ranking.find((p) => (loads.get(p) ?? 0) + load <= capacity);
    const chosen =
      fits ?? ranking.reduce((best, p) => ((loads.get(p) ?? 0) < (loads.get(best) ?? 0) ? p : best), ranking[0]);
    byTournament.set(tournamentId, chosen);
    loads.set(chosen, (loads.get(chosen) ?? 0) + load);
  }
  return { byTournament, decisions, loads, capacity, keepCapacity };
}

function loadOf(tournament: PlacementTournament): number {
  const load = tournament.load ?? 1;
  if (!Number.isFinite(load) || load < 0) throw new Error('INVALID_LOAD ' + tournament.tournamentId);
  return load;
}
