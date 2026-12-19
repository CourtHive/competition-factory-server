import type { IncomingHttpHeaders } from 'node:http';

/**
 * The tournament a request is about, read without touching its body (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §7).
 *
 * In order, the first that applies wins:
 *
 * 1. `header`: `X-Tournament-Id`, which TMX and the mutation services set from the payload they already build. When it
 *    lists several ids (comma-separated), the first is the routing key and all of them are returned, so pool routing
 *    can refuse a request whose tournaments are placed in different pools (R4).
 * 2. `route`: a tournament id in the path of a CFS route that carries one ({@link TOURNAMENT_ROUTES}).
 * 3. `query`: a `tournamentId` query parameter. No CFS route reads one today; it is accepted so a GET read that names
 *    its tournament that way is routed without a router change.
 * 4. `none`: auth, providers, calendars, and every body-only request without the header.
 *
 * Bodies are never read here. A body fallback (`tournamentIds` on `POST /factory`, the record on `POST /factory/save`)
 * would force the router to buffer every body before choosing an upstream, which is the cost R0 is measuring the hop
 * WITHOUT; it is later work, for clients that cannot yet send the header.
 */

export const TOURNAMENT_ID_HEADER_NAME = 'x-tournament-id';
export const TOURNAMENT_ID_QUERY_PARAM = 'tournamentId';

export type ResolutionKind = 'header' | 'route' | 'query' | 'none';
export const RESOLUTION_KINDS: readonly ResolutionKind[] = ['header', 'route', 'query', 'none'];

export interface TournamentResolution {
  kind: ResolutionKind;
  tournamentId?: string;
  /** Every tournament named, `tournamentId` first. Several only from a comma-separated header. */
  tournamentIds?: string[];
}

/**
 * The CFS routes whose path names a tournament, derived from the controllers (`:tournamentId` or `:tid`). Matched
 * against the path as CFS receives it, so a router mounted behind a path-rewriting proxy sees the same paths CFS does.
 * `resolveTournament.spec.ts` scans the controllers and fails when a route that carries a tournament id is missing
 * from this list.
 */
export const TOURNAMENT_ROUTES: readonly RegExp[] = [
  /^\/factory\/tournamentinfo\/([^/]+)\/?$/,
  /^\/factory\/assistant-context\/([^/]+)\/?$/,
  /^\/factory\/tournaments\/([^/]+)\/export\/?$/,
  /^\/provider\/by-tournament\/([^/]+)\/(?:branding|scoring-launch)\/?$/,
  /^\/provider-key\/tournaments\/([^/]+)\/?$/,
  /^\/auth\/hiveid\/me\/claimable\/([^/]+)\/?$/,
  /^\/admin\/tournaments\/([^/]+)\/(?:move-provider|availability|registrations)(?:\/.*)?$/,
  /^\/admin\/projection\/rebuild\/([^/]+)\/?$/,
  /^\/admin\/rankings-webhook\/republish\/([^/]+)\/?$/,
  /^\/admin\/shard-drift\/([^/]+)\/clear\/?$/,
  /^\/admin\/load-profile\/profile\/([^/]+)(?:\/regenerate)?\/?$/,
];

// Generous for a UUID or a descriptive id; anything longer is not a tournament id and is not used to route.
const MAX_ID_LENGTH = 256;

function usableId(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  if (!id || id.length > MAX_ID_LENGTH) return undefined;
  return id;
}

function fromHeader(headers: IncomingHttpHeaders): string[] {
  const raw = headers[TOURNAMENT_ID_HEADER_NAME];
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  const ids = new Set<string>();
  for (const part of value?.split(',') ?? []) {
    const id = usableId(part);
    if (id) ids.add(id);
  }
  return [...ids];
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function fromRoute(pathname: string): string | undefined {
  for (const pattern of TOURNAMENT_ROUTES) {
    const match = pattern.exec(pathname);
    if (match) return usableId(decodeSegment(match[1]));
  }
  return undefined;
}

function splitUrl(url: string): { pathname: string; search: string } {
  const queryAt = url.indexOf('?');
  if (queryAt < 0) return { pathname: url, search: '' };
  return { pathname: url.slice(0, queryAt), search: url.slice(queryAt + 1) };
}

export function resolveTournament(request: { url?: string; headers: IncomingHttpHeaders }): TournamentResolution {
  const header = fromHeader(request.headers);
  if (header.length) return { kind: 'header', tournamentId: header[0], tournamentIds: header };

  const { pathname, search } = splitUrl(request.url ?? '/');
  const route = fromRoute(pathname);
  if (route) return { kind: 'route', tournamentId: route, tournamentIds: [route] };

  if (search) {
    const query = usableId(new URLSearchParams(search).get(TOURNAMENT_ID_QUERY_PARAM) ?? undefined);
    if (query) return { kind: 'query', tournamentId: query, tournamentIds: [query] };
  }

  return { kind: 'none' };
}
