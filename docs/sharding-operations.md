# Record sharding: operations runbook

This is the operator's page for turning record sharding on in a deployment, opting single tournaments in and out,
checking them, and turning everything off again. The design, measurements and program live in Mentat
(`planning/CFS_HIVE_SCALE_PROGRAM.md`, item 1.7). [Storage Configuration](./storage-configuration.md) and the Storybook
Storage Overview cover how storage works; the drift sentinel and its quarantine are described in
[Storage Configuration: Shard drift sentinel](./storage-configuration.md#shard-drift-sentinel).

Commands below run from the deployed CFS release directory, with the same `.env` CFS uses (the `PG_*` settings).
`psql` lines use those settings too:

```bash
psql -v ON_ERROR_STOP=1 -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DATABASE" ...
```

## What sharding changes

A tournament is stored in one of two layouts.

- **document** (the default): the whole record is one JSONB value in `tournaments.data`.
- **sharded**: the record is a shell row, one participants row and one row per draw. `tournaments.data` is NULL and
  the rows are the record. CFS reads the rows separately and puts them together in the server. Postgres never builds
  a combined record.

Every whole-record save of a sharded tournament still works. A database trigger writes it into the rows in the same
statement. Sharding on its own changes only where the bytes live. The speed comes from the settings below, which let
a mutation load and write only the draws it touches.

## The settings

Each setting is read when a process starts, so a change needs a restart of the process that reads it (see
[Restarting](#restarting)). All of them are off by default.

| Setting                                                                                  | Read by                                                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                        | Off                                                                   |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `enable-record-sharding.sql`                                                             | database                                                                | Installs the triggers that let a tournament be sharded, and lets `tournaments.data` be NULL. Nothing is sharded by this alone.                                                                                                                                                                                                                                                                                                      | `disable-record-sharding.sql`                                         |
| `shard-new-tournaments.sql`                                                              | database                                                                | Every tournament created afterwards is sharded from its first write. Existing tournaments are not touched.                                                                                                                                                                                                                                                                                                                          | `DROP TRIGGER IF EXISTS tournaments_shard_by_default ON tournaments;` |
| `CFS_PHYSICAL_FOOTPRINT_READS=true` with `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=id1,id2` | Factory-Server                                                          | Lets CFS read only the rows a request needs, for the tournaments named. Production must name them: `*` is refused there and an error is logged. A tournament not named always uses the whole-record path, even if it is sharded.                                                                                                                                                                                                    | unset, or remove the id                                               |
| `CFS_PARTIAL_SHARD_MUTATIONS=true`                                                       | Factory-Server                                                          | A mutation on a named, sharded tournament loads only the draws its footprint names plus the participants row, and saves only those rows. It is refused, writing nothing, if the tournament changed since the read; the client retries. A mutation that needs the whole record still takes the whole-record path.                                                                                                                    | unset or `false`                                                      |
| `CFS_NARROWED_SHARD_WRITES`                                                              | Factory-Server                                                          | Which rows a partial save sends. `shadow`: everything it loaded, and any row that changed without the mutation naming it is logged as a miss. `on`: only the rows the mutation named. Anything else: everything loaded. Has no effect without partial mutations.                                                                                                                                                                    | unset                                                                 |
| `CFS_SHARD_DRIFT_SENTINEL_MS`                                                            | Factory-Server                                                          | Every this many milliseconds (at least 10000), checks a batch of sharded tournaments (`CFS_SHARD_DRIFT_SENTINEL_BATCH`, default 25) against the drift view and **quarantines** any that drifted: an alert goes out once, and its mutations stop being partial and load and save the whole record. They are never refused. Turn it on with partial mutations; the readiness check warns when partial mutations are on and it is off. | unset or `0`                                                          |
| `SHARD_SHADOW_SAMPLE_RATE`                                                               | Factory-Server                                                          | Report only. The fraction (0 to 1) of eligible mutations that are run a second time against a partial record off the request path and compared. It costs CPU.                                                                                                                                                                                                                                                                       | `0` or unset                                                          |
| `CFS_SHARD_CACHE_BYTES`                                                                  | Factory-Server                                                          | Bytes of shard bodies each process keeps between requests for the named tournaments. Each body is checked against its row's revision before it is used.                                                                                                                                                                                                                                                                             | `0` or unset                                                          |
| `PROJECTION_DELTA_MODE=deferred`                                                         | Factory-Server (writes intents) and Projection-Producer (builds deltas) | Read-model deltas are built by Projection-Producer after the save instead of inside the tournament lock. It needs `PROJECTION_OUTBOX_ENABLED=true` and a running Projection-Producer. Independent of sharding.                                                                                                                                                                                                                      | `inline` or unset                                                     |
| `READ_MODEL_TABLES`                                                                      | Projection-Producer                                                     | `unlogged` (**already the default**) or `logged`. The outbox writes no WAL when unlogged, and is rebuilt after a crash. A switch rewrites the table under an exclusive lock, so treat it as a maintenance action.                                                                                                                                                                                                                   | n/a                                                                   |

`CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS` names tournaments by id. A `*` in the list stands for every tournament. A
production host refuses it; a development host accepts it: see
[Every tournament, on a development host](#every-tournament-on-a-development-host).

These are **not** for Monday, and should stay as they are:

- `CFS_OWNER_EPOCH_GRANTS`: only with the router sending each tournament to one process. With one Factory-Server process
  it adds nothing, and turning it on for only some processes makes them fence each other.
- `SOCKET_IO_REDIS_ADAPTER`: needed only when more than one CFS process serves sockets.
- The router (`build/src/router.main.js`): disabled in `ecosystem.config.js`, and nothing in production routes through it.
- `HECATON_PROFILE`: a setting of the Mentat simulation scripts. CFS does not read it.
- `CFS_TEST_SHARD_EVERY_TOURNAMENT`, `CFS_TEST_SHARD_NEW_TOURNAMENTS`, `CFS_TEST_PARTIAL_MUTATION_LOG`: test
  environments only. The first two refuse to boot under `NODE_ENV=production`.

### Safe order

Turn on one layer at a time, and leave each one running clean before adding the next:

1. `enable-record-sharding.sql`. On its own this shards nothing.
2. Opt in one or a few pilot tournaments with `shard-tournament.mjs` (below), then `check` them.
3. Name the pilots in `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS`, with `CFS_PHYSICAL_FOOTPRINT_READS=true`,
   `CFS_PARTIAL_SHARD_MUTATIONS=true` and `CFS_NARROWED_SHARD_WRITES=shadow`.
4. Once shadow has run with no misses, set `CFS_NARROWED_SHARD_WRITES=on`.
5. `shard-new-tournaments.sql`, when the pilots have been clean. New tournaments are then sharded, but they get
   partial mutations only once they are named in `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS`.
6. `PROJECTION_DELTA_MODE=deferred` and `CFS_SHARD_CACHE_BYTES` are independent of the rest. Turn each on separately,
   so a change in behaviour can be traced to one setting.

## Monday switch-on

### Before you start

1. **The build.** The release you are running must include `src/scripts/sharding/shard-tournament.mjs` and its compiled
   module `build/src/storage/postgres/shardingOperator.js`. CFS 5.4.0 does not. If it is missing, run the CFS release
   that adds it first. The SQL scripts are in 5.4.0.
2. **Migrations.** Every migration up to and including `081-shard-drift-quarantine.sql` is applied (081 is the
   drift sentinel's quarantine; without it the sentinel cannot quarantine and the fence has nothing to read):

   ```sql
   SELECT max(name) FROM schema_migrations;
   ```

3. **A clean starting point.** This should return `0 | 0 | f`:

   ```sql
   SELECT (SELECT count(*) FROM tournament_storage_layout) AS layouts,
          (SELECT count(*) FROM tournament_shard_drift) AS drift,
          EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'tournaments'::regclass
                   AND tgname LIKE 'tournaments_shard_%') AS triggers;
   ```

4. **A backup** you have just checked, from before the first step.
5. **The pilots.** Pick the tournaments to opt in first, and note their ids. Prefer a tournament with real but modest
   activity. Do not pick one that is in its busiest hour.
6. **A quiet moment for the SQL steps.** `enable-record-sharding.sql` and `shard-new-tournaments.sql` each take a lock on
   `tournaments` that blocks writes while it waits. Each attempt waits at most 2 seconds, then gives way and tries
   again, up to 10 times. A busy moment makes them fail cleanly rather than stall writes, but a quiet one is better.

### Step 1: enable sharding in the database

```bash
psql -v ON_ERROR_STOP=1 ... -f src/scripts/sharding/enable-record-sharding.sql
```

The last line it prints should read `record sharding: enabled`. Nothing is sharded yet, and every request behaves as
before. Each save now does one extra primary-key probe of an empty table.

### Step 2: opt in the pilot tournaments

For each pilot:

```bash
node src/scripts/sharding/shard-tournament.mjs check   <tournamentId>
node src/scripts/sharding/shard-tournament.mjs opt-in  <tournamentId> --dry-run
node src/scripts/sharding/shard-tournament.mjs opt-in  <tournamentId>
node src/scripts/sharding/shard-tournament.mjs check   <tournamentId>
```

The final `check` must show `layout sharded`, `drift none`, `shell 1`, the participants and draw counts, a
`match_up_index` count equal to the record's matchUps, and `problems none`.

### Step 3: the Factory-Server settings

In the deployment's `.env`:

```bash
CFS_PHYSICAL_FOOTPRINT_READS=true
CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=<pilot id>,<pilot id>
CFS_PARTIAL_SHARD_MUTATIONS=true
CFS_NARROWED_SHARD_WRITES=shadow
CFS_SHARD_DRIFT_SENTINEL_MS=60000
```

Then restart Factory-Server (see [Restarting](#restarting)). If `PROJECTION_DELTA_MODE=deferred` is being turned on
too, do it as its own change: set it, restart Projection-Producer first and check it is producing, then restart
Factory-Server.

Check the restart took, as a super-admin, from what the process reports:

- `GET /admin/config/readiness`: the `shard-drift-sentinel` check is `ok`, not WARN.
- `GET /admin/shard-drift`: `sentinel.enabled` and `sentinel.timerRunning` are `true`, `partialSaves.enabled` is
  `true`, `partialSaves.narrowing` is `shadow` and `partialSaves.tournaments` is the number of pilots you named. After
  the first interval `sentinel.ticks` is above 0 on at least one process (one tick runs across all of them per
  interval), and `open` is `0`.
- After the first scores on a pilot, `partialSaves.counts.saved` moves. See [The partial-save counters](#the-partial-save-counters).

### Step 4: narrowed writes

After shadow has run through real traffic on the pilots with no `narrowed-write shadow miss` lines in the
Factory-Server log, and `partialSaves.counts.narrowingMisses` still `0` on every process in `GET /admin/shard-drift`
while `saved` has grown, set `CFS_NARROWED_SHARD_WRITES=on` and restart Factory-Server. After the restart
`partialSaves.narrowing` reads `on`, and `partialSaves.counts.narrowed` grows with `saved`.

### Step 5: shard new tournaments

```bash
psql -v ON_ERROR_STOP=1 ... -f src/scripts/sharding/shard-new-tournaments.sql
```

It refuses, changing nothing, unless step 1 has run. Tournaments created afterwards are sharded from their first
write. Existing tournaments stay as they are, however often they are saved: the default acts when a tournament's row
is created, never on a later write. To shard an existing one, opt it in
([One tournament: opt in, check, revert](#one-tournament-opt-in-check-revert)).

### Restarting

PM2 keeps the environment a process was started with. A plain `pm2 restart`, even with `--update-env`, has been seen
to keep an old value and to miss new ones. To change a setting:

1. Change it in the `.env` file only. Never set a flag on the `pm2` command line: PM2 stores it, and it then beats the
   `.env` file. That includes the later change that turns the flag off.
2. Delete and start the process, from the release directory, so it reads its environment fresh:

   ```bash
   pm2 delete Factory-Server && pm2 start ecosystem.config.js --only Factory-Server
   ```

3. Order: Projection-Producer before Factory-Server when a projection setting changes, so the producer is ready for
   the intents Factory-Server records. A sharding-only change restarts Factory-Server alone. Score-Relay and
   Audit-Worker do not read any of these settings.
4. Check the setting from what the process does, not from the process environment. A NestJS process loads `.env`
   itself, so the value may not show in the environment PM2 reports.

### What to watch

- **Drift.** This must stay empty. Check it after each step, then regularly:

  ```sql
  SELECT tournament_id FROM tournament_shard_drift;
  ```

  With the sentinel on, it checks this for you and quarantines what it finds: `GET /admin/shard-drift` lists the open
  quarantines (`open`, `quarantines`), and each new one raises a `SHARD DRIFT in tournament …` error line (context
  `ShardDriftSentinel`) once. See [If drift appears](#if-drift-appears).

- **The partial-save counters**, on `GET /admin/shard-drift` (below).

- **Each pilot.** `shard-tournament.mjs check <tournamentId>` exits 0 and prints `problems none`.
- **The Factory-Server log**, for these lines:
  - `narrowed-write shadow miss for tournament …`: a row changed that the mutation did not name. Leave narrowing at
    `shadow` and report it.
  - `partial save of tournament … not written`: a partial save lost a race and was refused. The client retries. An
    occasional line under concurrent scoring is expected; a steady stream on one tournament is not.
  - `FENCED (…)`: should never appear with grants off.
  - `ShardShadow` errors (`mismatch`, `refused`, `error`): only when `SHARD_SHADOW_SAMPLE_RATE` is above 0. A check
    that agrees is logged at debug level only; every outcome is counted (see
    [The shadow sampler's counts](#the-shadow-samplers-counts)).
  - `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=* is refused in production`: the list holds `*`, which a production host
    refuses. Name the tournaments.
- **Mutation errors and latency** on the pilots, against the same tournaments the day before.

### The partial-save counters

`GET /admin/shard-drift` (super-admin) returns, beside the sentinel's figures, `partialSaves`: the counts of the
Factory-Server process that answered, since it started.

```json
{
  "partialSaves": {
    "pid": 41234,
    "scope": "process",
    "enabled": true,
    "narrowing": "shadow",
    "tournaments": 2,
    "counts": {
      "partial": 120,
      "saved": 118,
      "refused": 2,
      "failed": 0,
      "narrowed": 0,
      "narrowingMisses": 0,
      "missedRows": 0,
      "wholeRecord": 14,
      "unsupported": 3,
      "fallback": 0,
      "quarantined": 0,
      "assertedWhole": 9
    }
  }
}
```

`tournaments` is how many tournaments the process can read partly: the number of ids in
`CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS`, or `"all"` where `*` was accepted. At `0` no count can move.

**They are per process.** Each Factory-Server process keeps its own counts and loses them on restart; `pid` says
which process answered. With more than one process, read each (or sum what you read) before drawing conclusions.
The same figures, counted only for the window, are in a load-profile window's `partialSaves`
(`src/modules/telemetry/LOAD_WINDOWS.md`).

Each mutation on a named, sharded tournament is counted once in `partial`, `wholeRecord`, `unsupported`, `fallback`,
`quarantined` or `assertedWhole`, and each `partial` once more in `saved`, `refused` or `failed`:

| Count                           | Means                                                                              | Expect                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `partial`                       | loaded only part of the record                                                     | grows with scoring on the pilots                                 |
| `saved`                         | partial save written                                                               | close to `partial`                                               |
| `refused`                       | partial save lost a race and wrote nothing; the client retries                     | occasional under concurrent scoring; a steady rise needs the log |
| `failed`                        | partial save failed for another reason                                             | `0`; any rise needs the log                                      |
| `narrowed`                      | saves that sent only the rows the mutation named (`CFS_NARROWED_SHARD_WRITES=on`)  | `0` in shadow, grows with `saved` once on                        |
| `narrowingMisses`, `missedRows` | shadow saves where a row changed that the mutation did not name, and how many rows | `0`; see step 4                                                  |
| `wholeRecord`                   | the mutation needed the whole record                                               | some, for event and tournament changes                           |
| `unsupported`                   | a footprint the partial path does not serve                                        | some                                                             |
| `fallback`                      | the partial read gave up and the whole record was used                             | near `0`                                                         |
| `quarantined`                   | the tournament is quarantined: loaded and saved whole                              | `0`; anything else means an open quarantine                      |
| `assertedWhole`                 | a match desk command (`POST /operator/…`): it asserts on the whole record first    | every write made from the match desk                             |

`fence.partialSavesDowngraded` is the same figure as `quarantined`.

`assertedWhole` is decided before the mutation's footprint is planned, so it also holds its share of the mutations
that would otherwise have counted as `wholeRecord`, `unsupported`, `fallback` or `quarantined`. Through CFS 5.7.6 it
was not counted: every write from the match desk moved no count, and `partial` read lower than the writes made.

A flag that is on with every count still `0` after scoring on a pilot means the pilots are not reaching the partial
path: check `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS` and that the restart took.

### The shadow sampler's counts

The same answer carries `shardShadow`: the counts of the shadow check (`SHARD_SHADOW_SAMPLE_RATE`) for the process
that answered, since it started, and the rate it runs at.

```json
{
  "shardShadow": {
    "pid": 41234,
    "scope": "process",
    "sampleRate": 0.1,
    "counts": {
      "physicalSelected": 15,
      "physicalStale": 0,
      "physicalFallback": 0,
      "physicalReadError": 0,
      "sampled": 15,
      "wholeRecord": 2,
      "partial": 118,
      "shed": 0,
      "match": 15,
      "mismatch": 0,
      "refused": 0,
      "error": 0,
      "physicalOutcomes": { "match": 15, "mismatch": 0, "refused": 0, "error": 0 },
      "pending": 0
    }
  }
}
```

The sampler picks a mutation on one tournament with probability `sampleRate`. A picked mutation is checked only when
it ran on the whole record: after the answer, the same methods are run again on a partial record and the draws
compared. A picked mutation that was read and saved partly is counted (`partial`) and not checked, because it already
ran on a partial record and there is no whole record to compare against. The sampler never takes a write off the
partial path. Through CFS 5.7.6 it did: a picked write was loaded and saved whole, so at a rate of `0.1` about one
write in ten on a pilot was a whole-record write.

| Count                                                    | Means                                                                                                       | Expect                                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `sampled`                                                | picked, and checked on a partial record                                                                     | about `sampleRate` of eligible writes  |
| `wholeRecord`                                            | picked, but the mutation needs the whole record: nothing to check                                           | some                                   |
| `partial`                                                | picked, but the mutation was read and saved partly: nothing to compare against                              | grows with scoring on the pilots       |
| `match`                                                  | the partial run left the same draws as the save                                                             | close to `sampled` once `pending` is 0 |
| `mismatch`, `refused`, `error`                           | the partial run differed, was refused, or threw; each is also an error in the log                           | `0`; report any                        |
| `shed`                                                   | checks dropped because too many were waiting                                                                | `0` outside a burst                    |
| `pending`                                                | checks picked and not yet finished                                                                          | `0` at rest                            |
| `physicalSelected`                                       | the partial record was read from the shard rows                                                             | informational                          |
| `physicalStale`, `physicalFallback`, `physicalReadError` | it was cut from the fetched record instead: rows at another revision, a read not served, a read that failed | informational                          |
| `physicalOutcomes`                                       | the outcomes of the checks counted in `physicalSelected`                                                    | no `mismatch`, `refused` or `error`    |

These counts are per process and are lost on restart, like the partial-save counters.

### How to tell it worked

- `check` on each pilot shows `layout sharded` and `problems none`, and its record grows as it is scored (`record …
bytes`, `revision` changing).
- `SELECT tournament_id, layout FROM tournament_storage_layout;` lists the pilots and, after step 5, new tournaments.
- After step 5, a tournament created through TMX appears there too, with `tournaments.data` NULL.
- With partial mutations on, a score on a pilot writes one draw row: `draw_definitions.updated_at` moves for that draw
  only, and the other draws of the tournament keep theirs.
- `GET /admin/shard-drift` shows `partialSaves.counts.saved` growing, `failed` and `narrowingMisses` at `0`, and `open`
  at `0`.
- Directors see nothing different. TMX and the public views read the same records as before.

## Every tournament, on a development host

A production host reads and saves partly only the tournaments named in `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS`. A
development host can cover every tournament without a list:

```bash
APP_MODE=development
CFS_PHYSICAL_FOOTPRINT_READS=true
CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=*
CFS_PARTIAL_SHARD_MUTATIONS=true
CFS_NARROWED_SHARD_WRITES=shadow
```

- `*` is accepted by a process that is not a production build (`NODE_ENV` other than `production`: tests and local
  stacks), and by a production build only where `APP_MODE` is exactly `development`. A development host that runs the
  production build has both.
- Every other production build refuses it, one with `APP_MODE` missing or misspelt included, and logs
  `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=* is refused in production: name the tournaments`. Ids named beside the `*`
  still count.
- A production build that accepts it logs
  `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=*: every tournament is read partly (APP_MODE=development)` once at start,
  and `GET /admin/shard-drift` shows `partialSaves.tournaments` as `"all"`.
- A tournament that is not sharded is still loaded and saved whole. Its partial read finds no shards and gives way,
  which costs one extra read per write and is counted in `fallback`. On such a host `fallback` therefore grows with
  writes to unsharded tournaments, and is not a sign of trouble. With `shard-new-tournaments.sql` installed, every
  tournament created on the host is sharded, and read and saved partly from its first write.
- `APP_MODE` describes the host, not the data it holds. A host with `APP_MODE=development` that points at a
  production database would read every tournament in it partly. Keep `APP_MODE=production` wherever production data
  is served.

## One tournament: opt in, check, revert

```bash
node src/scripts/sharding/shard-tournament.mjs check   <tournamentId> [--json]
node src/scripts/sharding/shard-tournament.mjs opt-in  <tournamentId> [--dry-run] [--json]
node src/scripts/sharding/shard-tournament.mjs revert  <tournamentId> [--dry-run] [--json]
```

The script needs a built release (`pnpm build`) and the `PG_*` settings. Exit codes: 0 done and clean, 1 refused or a
problem found, 2 a usage error.

**check** reads only. It prints:

- the layout;
- whether the tournament is in `tournament_shard_drift`;
- its row counts: shell, participants row, draws, `match_up_index` and layout row;
- the record the server reads: bytes, events, draws and matchUps;
- its revision (the row version a partial save compares against), `updated_at`, `owner_epoch` and owner process;
- whether the database has sharding enabled, and whether new tournaments are sharded.

It exits 1 when any of these is wrong:

- the tournament does not exist;
- it is in the drift view;
- the server cannot read a whole record for it, or reads another tournament's;
- a sharded tournament has no shell, a participants row that does not match its record, or a `match_up_index` that
  does not list exactly its draws' matchUps (the drift view does not check the index);
- a document tournament has shard rows left behind;
- a sharded tournament is in a database where sharding is not enabled.

**opt-in** switches document to sharded with `set_tournament_storage_layout(id, 'sharded')`. That function splits the
record into rows and checks each row against its part of the record.

**revert** switches sharded to document through CFS's own code (`returnTournamentToDocument`). The server reads the
rows, puts them together into one record, and hands it to `set_tournament_storage_layout(id, 'document', record)`. That
function checks every row against its part before it writes `data` and drops the rows.

Both run as one transaction that waits at most 5 seconds for the tournament's row lock. They commit only when two
things hold. First, `check` afterwards finds no problem. Second, the whole record read after the switch equals the
whole record read before it, compared field by field. If either fails, nothing changes and the script exits 1.
`--dry-run` does the whole switch and the comparison, then rolls back. A tournament already in the layout asked for is
checked and left as it is.

The switch keeps the row's `updated_at`, so TMX clients that hold the tournament are not made stale by it. The
revision does change: a partial mutation that read the tournament just before the switch is refused when it saves, and
retried.

A tournament named in `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS` can be reverted without a restart. Its mutations go back
to the whole-record path as soon as it is a document again. Remove it from the list at the next restart.

Drift does not block a revert on its own. The revert refuses any record that does not equal the rows, so a tournament
whose rows disagree with each other stays sharded, and the script says why. That needs investigating before anything
else: see [If drift appears](#if-drift-appears).

## Kill switch and rollback

Each level below stops more, and each was exercised by
`src/modules/factory/functions/private/executionQueue.shardingKillSwitch.e2e.spec.ts`.

| To stop                          | Do                                                                                                                                                                                | What happens to sharded tournaments                                                                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Narrowed writes                  | `CFS_NARROWED_SHARD_WRITES=shadow` (or unset), restart Factory-Server                                                                                                             | Partial saves send every row they loaded.                                                                                                                                              |
| Partial mutations                | `CFS_PARTIAL_SHARD_MUTATIONS` unset, restart Factory-Server                                                                                                                       | They **stay sharded**. Each mutation loads the whole record from the rows and saves the whole record, and the trigger writes it into the rows. Mutations succeed, with no data change. |
| Partial reads for one tournament | Remove its id from `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS`, restart                                                                                                               | That tournament uses the whole-record path, still sharded.                                                                                                                             |
| One tournament                   | `shard-tournament.mjs revert <tournamentId>`                                                                                                                                      | It is a document again; no restart needed.                                                                                                                                             |
| New tournaments being sharded    | `DROP TRIGGER IF EXISTS tournaments_shard_by_default ON tournaments;`                                                                                                             | Existing sharded tournaments stay sharded; new ones are documents.                                                                                                                     |
| Sharding entirely                | Unset the Factory-Server settings and restart; then `node src/scripts/sharding/return-sharded-tournaments.mjs`; then `psql … -f src/scripts/sharding/disable-record-sharding.sql` | Every tournament is a document, one at a time, each through the server's code; then the triggers are removed.                                                                          |

Back out step by step, in the reverse of the switch-on order:

- **Step 5:** drop `tournaments_shard_by_default`.
- **Steps 3 and 4:** unset the Factory-Server settings and restart Factory-Server. Nothing in the database needs to
  change.
- **Step 2:** `revert` each pilot.
- **Step 1:** run `return-sharded-tournaments.mjs`, then `disable-record-sharding.sql`. The disable script refuses,
  changing nothing, while any tournament's rows are still its record, so it cannot leave a tournament without one.
  `tournaments.data` stays nullable after it. Restoring NOT NULL would scan the whole table under an exclusive lock,
  and it is not needed.

The fastest safe stop for live trouble is to unset `CFS_PARTIAL_SHARD_MUTATIONS` and restart Factory-Server. It takes
the new code paths out of every request without moving any data, and the reverts can then be done calmly.

### If drift appears

With the sentinel on, partial saves stop on their own: a drifted tournament is **quarantined** as soon as a tick finds
it, and `GET /admin/shard-drift` lists it with which rows disagree (`detail`) and whether it still drifts
(`drifting`). While quarantined, its mutations load and save the whole record, as with `CFS_PARTIAL_SHARD_MUTATIONS`
off. **A quarantined tournament keeps taking writes as whole-record saves; they are never refused** (CA, 2026-12-19).
Directors see nothing different.

**A quarantine never clears itself.** A whole-record save can make the rows agree again under the drifted value, so
the drift view can stop finding a tournament whose rows are consistent but not right. Only an operator clears it, after
the steps below:

```text
POST /admin/shard-drift/<tournamentId>/clear
```

The clear is refused (`outcome: "still-drifting"`) while the drift view still finds the tournament. From SQL:
`SELECT clear_shard_drift_quarantine('<tournamentId>', '<who>');`. `POST /admin/shard-drift/tick` runs a check now,
even with the timer off.

Then, with or without the sentinel:

1. Stop partial mutations for that tournament: remove it from `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS` and restart.
   Whole-record saves keep working. (Quarantined, it is already whole; this keeps it whole after a clear.)
2. Run `shard-tournament.mjs check <tournamentId> --json` and keep the output.
3. Try `shard-tournament.mjs revert <tournamentId> --dry-run`. If it verifies, the rows still make one consistent
   record, and a real revert returns it to a document.
4. If it refuses, do not edit the rows by hand and do not run `disable-record-sharding.sql`. Collect the check output
   and the log lines, and escalate. The tournament keeps working on the whole-record path for as long as the server
   can read it. When it cannot, requests that need its whole record fail with an error rather than run against a
   broken record.

## What not to do

- Do not build a record in SQL to fix or revert a tournament: no `jsonb_set` or `jsonb_agg` assembly of a document
  from the shard tables. Returning to a document is always done by the server (`revert`, or
  `return-sharded-tournaments.mjs`).
- Do not run `shard-every-tournament.sql` on production. It is for test environments.
- Do not set `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=*` in production. It is refused. Do not set `APP_MODE=development`
  on a production host to get round that.
- Do not edit or delete rows in `tournament_shells`, `tournament_rosters`, `draw_definitions` or `match_up_index`, or
  set `tournaments.data` by hand, for a sharded tournament.
- Do not drop the `tournaments_shard_sync` or `tournaments_shard_authority` trigger by hand while any tournament is
  sharded. A save would then write `data` beside rows that no longer follow it. Use `disable-record-sharding.sql`,
  which checks first.
- Do not put flags on the `pm2` command line, or restart with a plain `pm2 restart` and assume the new value took.
- Do not turn on `CFS_OWNER_EPOCH_GRANTS` without the router.
- Do not set `CFS_NARROWED_SHARD_WRITES=on` before `shadow` has run clean on real traffic.
- Do not opt in or revert many tournaments in a loop during a busy period. Each switch locks one tournament's row for
  the length of its transaction, which reads the whole record twice and compares it. Do them one at a time, at a
  quiet moment.
