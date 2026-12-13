/**
 * Resolve a CORS `origin` option from a comma-separated env allowlist.
 *
 * - Unset / empty / `*`  → `'*'` (permissive). Preserves the historical
 *   behavior so nothing regresses until an operator opts in, and keeps local
 *   dev and public fan embeds working out of the box.
 * - Comma-separated list → an exact-match allowlist. The `cors` package (and
 *   Socket.IO, which delegates to it) reflects the request `Origin` only when
 *   it appears in the array and blocks the preflight otherwise.
 *
 * Reads `process.env` directly rather than through Nest's ConfigService so the
 * same helper works both in `bootstrap()` (HTTP CORS) AND inside
 * `@WebSocketGateway()` decorators, which are evaluated at class-definition
 * (import) time — before ConfigModule initializes. The consequence: these vars
 * must be present in the real process environment (PM2 `ecosystem.config.js` or
 * the shell), the same contract as `NODE_ENV` / `APP_MODE` in `main.ts`. A
 * value that only lives in a dotenv `.env` file may not be loaded yet when a
 * gateway decorator runs — which is safe here because the unset default is `*`.
 *
 * CFS uses Bearer tokens, not cookies, so it never sets `credentials: true`;
 * therefore the `*` default is valid (the `*`-with-credentials restriction
 * does not apply).
 */
export function resolveCorsOrigins(raw: string | undefined): string[] | '*' {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '*') return '*';
  return trimmed
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * The tournament a request is about, named by the client so a routing proxy can place the request without reading
 * its body (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §7). It names a tournament the client already knows; it is
 * not topology.
 */
export const TOURNAMENT_ID_HEADER = 'X-Tournament-Id';

/**
 * The HTTP CORS options `main.ts` installs. A function rather than an inline literal so a spec preflights against
 * exactly what the server runs.
 */
export function buildCorsOptions(rawOrigins: string | undefined = process.env.CFS_CORS_ORIGINS) {
  return {
    // PUT/PATCH/DELETE back the console's edit flows (provider settings, user +
    // provisioner management). Same-origin in prod (NGINX), but cross-origin in
    // dev/e2e (console on a separate Vite port) — without these the browser
    // blocks the preflight and the edit silently fails (net::ERR_FAILED).
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    // Browsers already preflight CFS's calls (they carry `Authorization`), so allowing the tournament header here is
    // all a client needs to send it. Left off this list, the preflight fails and the call never leaves the browser.
    allowedHeaders: ['Content-Type', 'Authorization', 'If-None-Match', TOURNAMENT_ID_HEADER],
    // Browsers hide non-safelisted response headers from cross-origin
    // JavaScript by default. `ETag` is what TMX's i18n runtime-loader
    // reads to detect locale versions and populate its localStorage
    // cache — without exposing it explicitly here, `response.headers.etag`
    // is `undefined` in the browser, the cache is never written, and
    // language switching silently falls back to English on reload.
    exposedHeaders: ['ETag'],
    // Allowlist-driven: set CFS_CORS_ORIGINS (comma-separated) in prod to lock
    // this to known first-party + provider white-label origins. Unset → '*'
    // (unchanged behavior). Same var gates the /tmx and /hiveid socket gateways.
    origin: resolveCorsOrigins(rawOrigins),
  };
}
