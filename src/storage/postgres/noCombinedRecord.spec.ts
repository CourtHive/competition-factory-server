import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Postgres never builds a combined tournament record (migration 071). A sharded tournament is a shell row, one
 * participants row and one row per draw; the server reads them as separate rows. This fails when any source outside
 * the migrations that created and then removed them names the per-participant table or the functions that rebuilt a
 * record from shards. Specs are not scanned: they may name these to assert their absence.
 */
const SRC = join(__dirname, '../..');
const FORBIDDEN = /tournament_reassemble|tournament_document\s*\(|tournament_participants/;
const MIGRATION = /storage\/postgres\/migrations\/(\d{3})-/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return /\.(ts|sql|mjs|js|mdx)$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [path] : [];
  });
}

it('no source rebuilds a tournament record from its shards, or names the per-participant table', () => {
  const scanned = sources(SRC).filter((path) => {
    const migration = MIGRATION.exec(relative(SRC, path));
    return !migration || Number(migration[1]) > 71;
  });
  expect(scanned.length).toBeGreaterThan(100);
  expect(scanned.some((path) => path.endsWith('postgres-tournament.storage.ts'))).toBe(true);
  const offending = scanned.filter((path) => FORBIDDEN.test(readFileSync(path, 'utf8'))).map((p) => relative(SRC, p));
  expect(offending).toEqual([]);
});

it('detects a reference when one is present', () => {
  expect(FORBIDDEN.test('SELECT tournament_document(tournament_id, data) FROM tournaments')).toBe(true);
  expect(FORBIDDEN.test('SELECT * FROM tournament_participants')).toBe(true);
  expect(FORBIDDEN.test('SELECT tournament_shell(tournament_id, data)')).toBe(false);
});
