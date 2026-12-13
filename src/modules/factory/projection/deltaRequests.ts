import { ProjectionIntent } from './projectionTypes';

const DEFERRED = 'deferred';

/**
 * `PROJECTION_DELTA_MODE`: `inline` (default) builds a mutation's read-model deltas inside the tournament lock, as
 * before; `deferred` records the mutation's projection intents in its transaction (migration 073) and Projection-Producer
 * builds the deltas off the lock (Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md, 2.7). Read per call, as
 * `PROJECTION_SNAPSHOT_MODE` is, so the default leaves behaviour unchanged until a deploy turns it on.
 */
export function deltaMode(): 'inline' | 'deferred' {
  return process.env.PROJECTION_DELTA_MODE === DEFERRED ? DEFERRED : 'inline';
}

/**
 * A mutation's intents, one entry per tournament they name, in the order they were raised. Order matters only within a
 * tournament (the builder keeps the latest of repeated rows), and it is kept.
 */
export function intentsByTournament(
  intents: ProjectionIntent[],
): { tournamentId: string; intents: ProjectionIntent[] }[] {
  const grouped = new Map<string, ProjectionIntent[]>();
  for (const intent of intents) {
    if (!intent?.tournamentId) continue;
    const list = grouped.get(intent.tournamentId) ?? [];
    list.push(intent);
    grouped.set(intent.tournamentId, list);
  }
  return [...grouped.entries()].map(([tournamentId, list]) => ({ tournamentId, intents: list }));
}
