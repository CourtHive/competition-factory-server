#!/usr/bin/env node
/**
 * tournament-profiles.mjs — print the profile (CFS hive scale program 3.1) of a set of tournaments: size, events,
 * draws, matchUps, courts, expected concurrent scorers, the observed rollup (migration 043), the predicted load at peak
 * and the placement recommendation. For the test corpus, and for comparing predictions with a Hecaton run.
 *
 * READ-ONLY unless --save, which stores each profile in `tournament_profile` (migration 082). It never writes a
 * placement override: approving a recommendation is src/scripts/routing/placement.mjs.
 *
 * Reads each record the way the server does (its rows; a sharded tournament's shell, participants row and draw rows
 * placed here, never combined in Postgres), one tournament at a time. Uses the compiled server (`pnpm build` first)
 * and the PG_* settings of `.env`.
 *
 *   node src/scripts/profiles/tournament-profiles.mjs <tournamentId> [<tournamentId> ...]
 *   node src/scripts/profiles/tournament-profiles.mjs --file ids.txt          (one id per line, # comments)
 *   node src/scripts/profiles/tournament-profiles.mjs --all [--limit 200]     (most recently updated first)
 *
 * Options:
 *   --json                              one profile per line, as JSON, instead of the table
 *   --scores-per-court-per-minute <n>   the scorers' rate (default 2: point-by-point tennis); the Hecaton rig scores
 *                                       in a closed loop, so compare with it at its own rate (e.g. 600)
 *   --rollup-hours <n>                  the 043 window read for the observed figures (default 168)
 *   --save                              store each profile (tournament_profile, 082)
 */
import 'dotenv/config';
import { createRequire } from 'module';
import { readFileSync, existsSync } from 'fs';
import { parseArgs } from 'util';
import path from 'path';
import pg from 'pg';

const require = createRequire(import.meta.url);
const compiled = (file) => path.resolve(import.meta.dirname, '../../../build/src', file);
const modules = ['modules/telemetry/tournamentProfile.js', 'modules/telemetry/tournament-profile.service.js'];
for (const file of [...modules, 'storage/postgres/tournamentRows.js']) {
  if (!existsSync(compiled(file))) {
    console.error(`not built: ${compiled(file)} is missing; run pnpm build first`);
    process.exit(1);
  }
}
const { buildTournamentProfile, PROFILE_CALIBRATION } = require(compiled(modules[0]));
const { readRollup, writeProfile } = require(compiled(modules[1]));
const { readTournamentRows } = require(compiled('storage/postgres/tournamentRows.js'));

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    file: { type: 'string' },
    all: { type: 'boolean' },
    limit: { type: 'string' },
    json: { type: 'boolean' },
    save: { type: 'boolean' },
    'scores-per-court-per-minute': { type: 'string' },
    'rollup-hours': { type: 'string' },
  },
});

function positive(name, fallback) {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`--${name} takes a positive number, not '${raw}'`);
    process.exit(2);
  }
  return value;
}

const calibration = {
  ...PROFILE_CALIBRATION,
  scoresPerCourtPerMinute: positive('scores-per-court-per-minute', PROFILE_CALIBRATION.scoresPerCourtPerMinute),
  rollupHours: positive('rollup-hours', PROFILE_CALIBRATION.rollupHours),
};

const pool = new pg.Pool({
  host: process.env.PG_HOST,
  port: process.env.PG_PORT ? Number(process.env.PG_PORT) : undefined,
  user: process.env.PG_USER,
  password: process.env.PG_PASSWORD,
  database: process.env.PG_DATABASE,
});

async function tournamentIds() {
  const ids = [...positionals];
  if (values.file)
    ids.push(
      ...readFileSync(values.file, 'utf8')
        .split('\n')
        .map((line) => line.replace(/#.*/, '').trim())
        .filter(Boolean),
    );
  if (values.all) {
    const limit = positive('limit', 200);
    const { rows } = await pool.query('SELECT tournament_id FROM tournaments ORDER BY updated_at DESC LIMIT $1', [
      limit,
    ]);
    ids.push(...rows.map((row) => row.tournament_id));
  }
  return [...new Set(ids)];
}

const COLUMNS = [
  ['tournamentId', 36],
  ['class', 12],
  ['KB', 7],
  ['ev', 3],
  ['dr', 4],
  ['matchUps', 11],
  ['courts', 6],
  ['scorers', 13],
  ['hold ms', 16],
  ['scores/s', 8],
  ['cpu%', 5],
  ['ack ms', 8],
  ['recommendation', 14],
];
const line = (cells) => cells.map((cell, i) => String(cell).padEnd(COLUMNS[i][1])).join(' ');

function row(profile) {
  const { prediction: p } = profile;
  return line([
    profile.tournamentId,
    profile.lifecycleClass,
    Math.round(profile.recordBytes / 1024),
    profile.events,
    profile.draws,
    `${profile.matchUps.remaining}/${profile.matchUps.total}`,
    profile.courts,
    `${profile.expectedConcurrentScorers} (${profile.scorerBasis})`,
    `${p.lockHoldMs} (${p.lockHoldBasis === 'observed' ? 'obs' : 'size'})`,
    p.scoresPerSecond,
    Math.round(p.cpuShare * 100),
    Math.round(p.predictedAckMs),
    profile.recommendation.kind,
  ]);
}

try {
  const ids = await tournamentIds();
  if (!ids.length) {
    console.error('name tournament ids, --file <ids.txt> or --all');
    process.exitCode = 2;
  } else {
    if (!values.json) {
      console.log(
        `scores per court per minute ${calibration.scoresPerCourtPerMinute}, rollup ${calibration.rollupHours} h`,
      );
      console.log(line(COLUMNS.map(([name]) => name)));
    }
    const counts = { none: 0, premium: 0, 'lock-bound': 0, missing: 0 };
    for (const id of ids) {
      const [stored] = await readTournamentRows(pool, [id]);
      if (!stored?.data) {
        counts.missing += 1;
        if (!values.json) console.log(line([id, 'not found']));
        continue;
      }
      const rollup = await readRollup(pool, id, calibration.rollupHours);
      const profile = buildTournamentProfile({
        tournamentRecord: stored.data,
        rollup,
        triggers: ['script'],
        calibration,
      });
      counts[profile.recommendation.kind] += 1;
      if (values.save) await writeProfile(pool, profile);
      if (values.json) console.log(JSON.stringify(profile));
      else {
        console.log(row(profile));
        if (profile.recommendation.kind !== 'none')
          for (const reason of profile.recommendation.reasons) console.log(`    ${reason}`);
      }
    }
    if (!values.json)
      console.log(
        `${ids.length} tournament(s): ${counts.none} none, ${counts.premium} premium, ${counts['lock-bound']} lock-bound` +
          (counts.missing ? `, ${counts.missing} not found` : '') +
          (values.save ? '; profiles stored' : ''),
      );
  }
} catch (error) {
  console.error(`stopped: ${error.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
