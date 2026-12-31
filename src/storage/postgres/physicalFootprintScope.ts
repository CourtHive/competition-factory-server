/**
 * Which tournaments this process reads partly (CFS_PHYSICAL_FOOTPRINT_READS=true with
 * CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS): the ids the list names, or with `*` every tournament.
 *
 * `*` is accepted outside a production build (tests, Guidon, a local stack), and in a production build only on a host
 * that declares itself a development host with APP_MODE=development. A development host runs the production build, so
 * NODE_ENV cannot tell it from production; APP_MODE can. Every other production build refuses `*`, one with APP_MODE
 * missing or misspelt included: a production host names its tournaments.
 */
export type PhysicalFootprintScope = {
  /** A reader for every tournament, named or not. */
  every: boolean;
  /** `*` was asked for and refused. The ids named beside it still count. */
  everyRefused: boolean;
  tournamentIds: string[];
};

type Env = Record<string, string | undefined>;

export const EVERY_TOURNAMENT = '*';

export function everyTournamentAllowed(env: Env = process.env): boolean {
  return env.NODE_ENV !== 'production' || env.APP_MODE === 'development';
}

export function physicalFootprintScope(env: Env = process.env): PhysicalFootprintScope {
  const scope: PhysicalFootprintScope = { every: false, everyRefused: false, tournamentIds: [] };
  if (env.CFS_PHYSICAL_FOOTPRINT_READS !== 'true') return scope;
  for (const value of (env.CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS ?? '').split(',')) {
    const tournamentId = value.trim();
    if (!tournamentId) continue;
    if (tournamentId !== EVERY_TOURNAMENT) scope.tournamentIds.push(tournamentId);
    else if (everyTournamentAllowed(env)) scope.every = true;
    else scope.everyRefused = true;
  }
  return scope;
}
