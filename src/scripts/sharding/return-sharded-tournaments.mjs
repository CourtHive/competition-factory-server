#!/usr/bin/env node
/**
 * return-sharded-tournaments.mjs — return sharded tournaments to the `document` layout, one at a time: those named,
 * or every one when none is named.
 *
 * For a tournament whose shards are its record, the server's own code reads its shell, participants row and draw
 * rows, places them into one record, and hands it to set_tournament_storage_layout(id, 'document', record), which
 * checks every row against its part before writing it (migration 071). Postgres never builds the record. Run this
 * before disable-record-sharding.sql, which refuses while any tournament's shards are still its record.
 *
 * Uses the compiled server (`pnpm build` first) and the PG_* settings of `.env`.
 *
 *   node src/scripts/sharding/return-sharded-tournaments.mjs [tournamentId ...]
 */
import 'dotenv/config';
import { createRequire } from 'module';
import { existsSync } from 'fs';
import path from 'path';
import pg from 'pg';

const require = createRequire(import.meta.url);
const compiled = path.resolve(import.meta.dirname, '../../../build/src/storage/postgres/returnToDocument.js');
if (!existsSync(compiled)) {
  console.error(`not built: ${compiled} is missing; run pnpm build first`);
  process.exit(1);
}
const { returnEveryShardedTournament, returnTournamentToDocument } = require(compiled);
const named = process.argv.slice(2);

const pool = new pg.Pool({
  host: process.env.PG_HOST,
  port: process.env.PG_PORT ? Number(process.env.PG_PORT) : undefined,
  user: process.env.PG_USER,
  password: process.env.PG_PASSWORD,
  database: process.env.PG_DATABASE,
});
try {
  let count = 0;
  if (named.length) {
    for (const tournamentId of named) {
      await returnTournamentToDocument(pool, tournamentId);
      console.log(`returned ${tournamentId} to the document layout`);
      count += 1;
    }
  } else count = await returnEveryShardedTournament(pool, (line) => console.log(line));
  console.log(`${count} tournament(s) returned to the document layout`);
} catch (error) {
  console.error(`stopped: ${error.message}; the tournament named was not changed`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
