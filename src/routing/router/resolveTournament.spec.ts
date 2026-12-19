import { resolveTournament, TOURNAMENT_ROUTES } from './resolveTournament';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const resolve = (url: string, headers: Record<string, string | string[]> = {}) => resolveTournament({ url, headers });

describe('resolveTournament', () => {
  describe('header', () => {
    it('reads X-Tournament-Id first, over a route and a query that name other tournaments', () => {
      const headers = { 'x-tournament-id': 'from-header' };
      expect(resolve('/factory/tournamentinfo/from-route?tournamentId=from-query', headers)).toEqual({
        kind: 'header',
        tournamentId: 'from-header',
        tournamentIds: ['from-header'],
      });
    });

    it('routes a body-only mutation by the header alone', () => {
      expect(resolve('/factory', { 'x-tournament-id': 'T-1' })).toEqual({
        kind: 'header',
        tournamentId: 'T-1',
        tournamentIds: ['T-1'],
      });
    });

    it('routes by the first id of a comma-separated list, trimmed, and returns every id once', () => {
      expect(resolve('/factory', { 'x-tournament-id': ' T-1 , T-2, T-1' })).toEqual({
        kind: 'header',
        tournamentId: 'T-1',
        tournamentIds: ['T-1', 'T-2'],
      });
      expect(resolve('/factory', { 'x-tournament-id': ', T-2' })).toEqual({
        kind: 'header',
        tournamentId: 'T-2',
        tournamentIds: ['T-2'],
      });
    });

    it('falls through when the header is empty or absurdly long', () => {
      expect(resolve('/factory', { 'x-tournament-id': '  ' })).toEqual({ kind: 'none' });
      expect(resolve('/factory?tournamentId=Q', { 'x-tournament-id': 'x'.repeat(300) })).toEqual({
        kind: 'query',
        tournamentId: 'Q',
        tournamentIds: ['Q'],
      });
    });
  });

  describe('route', () => {
    it.each([
      ['/factory/tournamentinfo/T-1', 'T-1'],
      ['/factory/tournamentinfo/T-1/', 'T-1'],
      ['/factory/assistant-context/T-1', 'T-1'],
      ['/factory/tournaments/T-1/export', 'T-1'],
      ['/provider/by-tournament/T-1/branding', 'T-1'],
      ['/provider/by-tournament/T-1/scoring-launch', 'T-1'],
      ['/provider-key/tournaments/T-1', 'T-1'],
      ['/auth/hiveid/me/claimable/T-1', 'T-1'],
      ['/admin/tournaments/T-1/move-provider', 'T-1'],
      ['/admin/tournaments/T-1/availability/pull', 'T-1'],
      ['/admin/tournaments/T-1/registrations/R-9/accept', 'T-1'],
      ['/admin/projection/rebuild/T-1', 'T-1'],
      ['/admin/rankings-webhook/republish/T-1', 'T-1'],
      ['/admin/load-profile/profile/T-1', 'T-1'],
      ['/admin/load-profile/profile/T-1/regenerate', 'T-1'],
      ['/factory/tournamentinfo/with%20space', 'with space'],
    ])('%s -> %s', (url, tournamentId) => {
      expect(resolve(url)).toEqual({ kind: 'route', tournamentId, tournamentIds: [tournamentId] });
    });

    it('reads the route before the query', () => {
      expect(resolve('/factory/tournamentinfo/R?tournamentId=Q')).toEqual({
        kind: 'route',
        tournamentId: 'R',
        tournamentIds: ['R'],
      });
    });

    it('does not match a longer or different path', () => {
      expect(resolve('/factory/tournamentinfo')).toEqual({ kind: 'none' });
      expect(resolve('/factory/tournamentinfo/T-1/extra')).toEqual({ kind: 'none' });
      expect(resolve('/provider-key/tournaments')).toEqual({ kind: 'none' });
      expect(resolve('/xfactory/tournamentinfo/T-1')).toEqual({ kind: 'none' });
    });

    it('ignores a segment that does not decode', () => {
      expect(resolve('/factory/tournamentinfo/%E0%A4%A')).toEqual({ kind: 'none' });
    });
  });

  describe('query', () => {
    it('reads a tournamentId query parameter', () => {
      expect(resolve('/factory/version?tournamentId=Q-1')).toEqual({
        kind: 'query',
        tournamentId: 'Q-1',
        tournamentIds: ['Q-1'],
      });
      expect(resolve('/anything?a=1&tournamentId=Q%2F1')).toEqual({
        kind: 'query',
        tournamentId: 'Q/1',
        tournamentIds: ['Q/1'],
      });
    });

    it('ignores an empty one', () => {
      expect(resolve('/factory/version?tournamentId=')).toEqual({ kind: 'none' });
    });
  });

  describe('none', () => {
    it.each([
      '/',
      '/factory',
      '/factory/save',
      '/auth/login',
      '/provider/calendar',
      '/socket.io/?EIO=4&transport=polling',
    ])('%s names no tournament', (url) => {
      expect(resolve(url)).toEqual({ kind: 'none' });
    });

    it('tolerates a request without a url', () => {
      expect(resolveTournament({ headers: {} })).toEqual({ kind: 'none' });
    });
  });
});

/**
 * Drift guard: every controller route whose path carries `:tournamentId` or `:tid` must resolve by route. A new route
 * that names a tournament in its path fails here until it is added to TOURNAMENT_ROUTES.
 */
describe('TOURNAMENT_ROUTES covers the controllers', () => {
  const srcRoot = join(__dirname, '..', '..');

  function controllerFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return controllerFiles(path);
      return entry.name.endsWith('.controller.ts') ? [path] : [];
    });
  }

  const TOURNAMENT_PARAM = /:(tournamentId|tid)\b/;
  const CONTROLLER = /@Controller\(\s*['"`]([^'"`]*)['"`]/;
  const ROUTE = /@(Get|Post|Put|Patch|Delete)\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/;

  // `{ file, method, path }` for each route whose full path names a tournament, with the tournament param filled in.
  const routes = controllerFiles(srcRoot).flatMap((file) => {
    let prefix = '';
    const found: { file: string; method: string; path: string }[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const controller = CONTROLLER.exec(line);
      if (controller) prefix = controller[1];
      const route = ROUTE.exec(line);
      if (!route) continue;
      const full = `/${[prefix, route[2] ?? ''].filter(Boolean).join('/')}`.replace(/\/+/g, '/');
      if (!TOURNAMENT_PARAM.test(full)) continue;
      const path = full.replace(/:(tournamentId|tid)\b/g, 'T-SCAN').replace(/:\w+/g, 'other');
      found.push({ file: relative(srcRoot, file), method: route[1], path });
    }
    return found;
  });

  it('found the routes it is guarding (the scan is not empty)', () => {
    // Ten such routes at the time of writing; a scan that found none would pass everything below vacuously.
    expect(routes.length).toBeGreaterThanOrEqual(10);
    expect(routes.map((r) => r.path)).toContain('/factory/tournamentinfo/T-SCAN');
  });

  it('resolves every one of them by route', () => {
    const missed = routes.filter((r) => resolve(r.path).tournamentId !== 'T-SCAN');
    expect(missed).toEqual([]);
  });

  it('has no pattern left over from a removed route', () => {
    const unused = TOURNAMENT_ROUTES.filter((pattern) => !routes.some((r) => pattern.test(r.path)));
    expect(unused).toEqual([]);
  });
});
