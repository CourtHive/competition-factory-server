#!/usr/bin/env node
/**
 * shard-tournament.mjs — the operator path for ONE tournament: opt it in to the `sharded` layout, check it, or revert
 * it to `document`. The runbook is docs/sharding-operations.md.
 *
 *   node src/scripts/sharding/shard-tournament.mjs check   <tournamentId> [--json]
 *   node src/scripts/sharding/shard-tournament.mjs opt-in  <tournamentId> [--dry-run] [--json]
 *   node src/scripts/sharding/shard-tournament.mjs revert  <tournamentId> [--dry-run] [--json]
 *
 * check    Read only. Prints the layout, whether the tournament is in tournament_shard_drift, its row counts, the
 *          record the server reads (bytes, events, draws, matchUps), its revision, updated_at and owner_epoch, and
 *          whether this database has record sharding enabled. Exits 1 on any problem.
 * opt-in   document → sharded, by set_tournament_storage_layout(id, 'sharded'), which splits the record into rows and
 *          checks each row against its part. Needs enable-record-sharding.sql first.
 * revert   sharded → document, by the server's own code (returnTournamentToDocument): the rows are placed into one
 *          record by the server, never by Postgres, and checked row by row before they are dropped.
 *
 * Both changes run in one transaction that waits at most 5 s for the tournament's row lock, and commit only when the
 * check afterwards is clean and the whole record read after the switch equals, deep and exact, the whole record read
 * before it. Otherwise nothing changes and the script exits 1. --dry-run does all of that and then rolls back.
 * A tournament already in the layout asked for is checked and left as it is.
 *
 * Uses the compiled server (`pnpm build` first) and the PG_* settings of `.env`.
 * Exit codes: 0 done and clean, 1 refused or a problem found, 2 usage.
 */
import 'dotenv/config';
import { createRequire } from 'module';
import { existsSync } from 'fs';
import path from 'path';
import pg from 'pg';

const USAGE = 'usage: shard-tournament.mjs <check|opt-in|revert> <tournamentId> [--dry-run] [--json]';
const args = process.argv.slice(2);
const flags = new Set(args.filter((arg) => arg.startsWith('--')));
const [command, tournamentId, ...rest] = args.filter((arg) => !arg.startsWith('--'));
const unknown = [...flags].filter((flag) => flag !== '--dry-run' && flag !== '--json');
if (!['check', 'opt-in', 'revert'].includes(command) || !tournamentId || rest.length || unknown.length) {
  console.error(USAGE);
  process.exit(2);
}
if (command === 'check' && flags.has('--dry-run')) {
  console.error('check changes nothing; --dry-run applies to opt-in and revert');
  process.exit(2);
}
const dryRun = flags.has('--dry-run');
const json = flags.has('--json');

const require = createRequire(import.meta.url);
const compiled = path.resolve(import.meta.dirname, '../../../build/src/storage/postgres/shardingOperator.js');
if (!existsSync(compiled)) {
  console.error(`not built: ${compiled} is missing; run pnpm build first`);
  process.exit(1);
}
const { checkTournament, optInTournament, revertTournament } = require(compiled);

function describe(check) {
  const lines = [
    `tournament   ${check.tournamentId}`,
    `layout       ${check.layout}${check.shardsAreTheRecord ? ' (shards are the record; data is NULL)' : ''}`,
    `drift        ${check.drift ? 'LISTED in tournament_shard_drift' : 'none'}`,
    `rows         shell ${check.rows.shell}, participants ${check.rows.participantsRow}, draws ${check.rows.draws}, ` +
      `match_up_index ${check.rows.matchUpIndex}, layout ${check.rows.layoutRow}`,
  ];
  if (check.record)
    lines.push(
      `record       ${check.record.bytes} bytes, ${check.record.events} events, ${check.record.draws} draws, ` +
        `${check.record.matchUps} matchUps`,
    );
  if (check.revision) lines.push(`revision     ${check.revision} (updated_at ${check.updatedAt})`);
  if (check.ownerEpoch !== undefined)
    lines.push(`owner        epoch ${check.ownerEpoch}${check.ownerProcess ? `, process ${check.ownerProcess}` : ''}`);
  lines.push(
    `database     record sharding ${check.database.shardingEnabled ? 'enabled' : 'NOT enabled'}; new tournaments ` +
      `${check.database.newTournamentsSharded ? 'sharded' : 'not sharded'}`,
  );
  lines.push(check.problems.length ? `PROBLEMS     ${check.problems.join('\n             ')}` : 'problems     none');
  return lines.join('\n');
}

const OUTCOME = {
  changed: (action) => (action === 'opt-in' ? 'sharded: committed' : 'returned to document: committed'),
  unchanged: (action) => (action === 'opt-in' ? 'already sharded: nothing to do' : 'already document: nothing to do'),
  'rolled-back': () => 'dry run: the switch verified, then was rolled back; nothing changed',
};

const pool = new pg.Pool({
  host: process.env.PG_HOST,
  port: process.env.PG_PORT ? Number(process.env.PG_PORT) : undefined,
  user: process.env.PG_USER,
  password: process.env.PG_PASSWORD,
  database: process.env.PG_DATABASE,
  max: 2,
});
try {
  if (command === 'check') {
    const check = await checkTournament(pool, tournamentId);
    console.log(json ? JSON.stringify(check, null, 2) : describe(check));
    if (check.problems.length) process.exitCode = 1;
  } else {
    const operate = command === 'opt-in' ? optInTournament : revertTournament;
    const result = await operate(pool, tournamentId, { dryRun });
    if (json) console.log(JSON.stringify(result, null, 2));
    else console.log(`${OUTCOME[result.outcome](result.action)} (was ${result.before})\n${describe(result.check)}`);
    if (result.check.problems.length) process.exitCode = 1;
  }
} catch (error) {
  const message = error?.message ?? String(error);
  if (json) console.log(JSON.stringify({ tournamentId, action: command, error: message }, null, 2));
  else console.error(`stopped: ${message}${command === 'check' ? '' : ' (rolled back)'}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
