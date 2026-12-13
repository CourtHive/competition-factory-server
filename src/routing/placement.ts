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
 */

export interface PlacementTournament {
  tournamentId: string;
  /** Predicted load, in any consistent unit (record bytes, expected scorers, recent mutation rate). Default 1. */
  load?: number;
}

export interface Placement {
  /** tournamentId -> process. */
  byTournament: Map<string, string>;
  /** process -> summed load placed on it (every process of the pool, zero included). */
  loads: Map<string, number>;
  /** The cap each process was held to: (1 + epsilon) times the average load per process. */
  capacity: number;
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
 * Bounded-load placement of a whole pool. Deterministic for a given set of processes, tournaments and loads: the
 * heaviest tournaments are placed first (ties on id), each on the first process of its own ranking that stays within
 * the cap. A tournament heavier than the cap itself (one giant among small ones) goes to the least-loaded process of
 * its ranking, so it is never refused a home.
 */
export function placeBoundedLoad(
  tournaments: readonly PlacementTournament[],
  processes: readonly string[],
  { epsilon = 0.25 }: { epsilon?: number } = {},
): Placement {
  if (!processes.length) throw new Error('NO_PROCESSES');
  if (!(epsilon >= 0)) throw new Error('INVALID_EPSILON');
  if (new Set(processes).size !== processes.length) throw new Error('DUPLICATE_PROCESSES');

  const weighted = tournaments.map((t) => ({ tournamentId: t.tournamentId, load: loadOf(t) }));
  const total = weighted.reduce((sum, t) => sum + t.load, 0);
  const capacity = (1 + epsilon) * (total / processes.length);
  const loads = new Map(processes.map((p) => [p, 0]));
  const byTournament = new Map<string, string>();

  const ordered = [...weighted].sort((a, b) => b.load - a.load || a.tournamentId.localeCompare(b.tournamentId));
  for (const { tournamentId, load } of ordered) {
    if (byTournament.has(tournamentId)) throw new Error('DUPLICATE_TOURNAMENT ' + tournamentId);
    const ranking = rendezvousRanking(tournamentId, processes);
    const fits = ranking.find((p) => (loads.get(p) ?? 0) + load <= capacity);
    const chosen =
      fits ?? ranking.reduce((best, p) => ((loads.get(p) ?? 0) < (loads.get(best) ?? 0) ? p : best), ranking[0]);
    byTournament.set(tournamentId, chosen);
    loads.set(chosen, (loads.get(chosen) ?? 0) + load);
  }
  return { byTournament, loads, capacity };
}

function loadOf(tournament: PlacementTournament): number {
  const load = tournament.load ?? 1;
  if (!Number.isFinite(load) || load < 0) throw new Error('INVALID_LOAD ' + tournament.tournamentId);
  return load;
}
