# Storage Configuration

The server stores all data in **PostgreSQL**. It is the only supported backend
(the former LevelDB backend and the `net-level` client were removed on
2026-05-30). Records are stored as JSONB documents with a handful of
denormalized columns for the fields the server queries directly.

> The canonical, published version of this page lives in the Storybook docs
> under **Storage → Overview** and **Storage → PostgreSQL Setup**
> (<https://courthive.github.io/competition-factory-server/>). This file is the
> local dev/ops runbook; keep the two in sync when the storage layer changes.

For a sharded tournament, use the Storage Overview to qualify the layout, enable physical reads
and set the worker cache budget. Its roadmap links the design, paired benchmarks and Hecaton trial
procedure. [Record sharding and rollout](../src/stories/storage/StorageOverview.mdx#storage-layouts-optional-record-sharding)

To turn sharding on in a deployment, opt tournaments in and out, watch them and turn it off again, follow the
operator runbook: [Record sharding: operations runbook](./sharding-operations.md).

## Local Setup

### 1. Install and create the database

```bash
# macOS (Homebrew)
brew install postgresql@17
brew services start postgresql@17

# Create the database
createdb courthive
```

> **Note:** By default the server connects as `PG_USER` (defaults to
> `courthive`). On a local dev machine you can skip creating a separate role and
> just set `PG_USER` to your system user (run `whoami` to check). The value must
> match an existing PostgreSQL role — run `psql -d postgres -c "\du"` to see what
> roles exist.
>
> If you prefer a dedicated role:
>
> ```bash
> psql -d postgres -c "CREATE ROLE courthive WITH LOGIN;"
> psql -d postgres -c "GRANT ALL PRIVILEGES ON DATABASE courthive TO courthive;"
> # On PostgreSQL 15+ you also need:
> psql -d courthive -c "GRANT ALL ON SCHEMA public TO courthive;"
> ```

**Important:** `dotenv` does **not** override environment variables that are
already set in the shell. If `PG_USER` (or any `PG_*` variable) is exported in
your shell profile, that value takes precedence over `.env`. Run `echo $PG_USER`
to verify, and `unset PG_USER` or correct your profile if needed.

### 2. Configure `.env`

```env
PG_HOST=localhost        # PostgreSQL host
PG_PORT=5432             # PostgreSQL port (default: 5432)
PG_USER=courthive        # must match an existing PostgreSQL role
PG_PASSWORD=             # empty for local trust auth
PG_DATABASE=courthive    # database name
```

### 3. Start the server

```bash
pnpm watch    # development
pnpm start    # production
```

The schema is applied **automatically on startup** — there is no manual
`psql -f` step. See [Schema Migrations](#schema-migrations) below.

## Schema Migrations

Migrations are applied automatically by `MigrationRunnerService`
(`src/storage/postgres/migration-runner.service.ts`) on module init:

- It reads every `.sql` file in `src/storage/postgres/migrations/` and compares
  them against a `schema_migrations` tracking table.
- Pending migrations are applied in filename order, each inside its own
  transaction.
- If any migration fails, **the server does not start** — failing loudly is
  preferred over running against a half-migrated schema.
- Application is serialised across concurrent runners (parallel Jest workers,
  multiple booting instances) via a session-level advisory lock, so a
  new-table migration cannot race itself.

Migration files are idempotent (`CREATE TABLE IF NOT EXISTS`,
`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`), so migrations applied by hand
before the runner existed are recorded as already-applied without harm.

To add a new migration, drop a new numbered `.sql` file into the migrations
directory; it will apply on the next boot.

## Architecture Overview

```text
Controllers / Gateways
        |
    Services (FactoryService, UsersService, etc.)
        |
    TournamentStorageService   <-- calendar + permission side-effects
        |
    Storage Interfaces         <-- ITournamentStorage, IUserStorage, etc.
        |
    +-------------------+
    |    PostgreSQL     |
    |  JSONB documents  |
    +-------------------+
```

The `StorageModule` is a `@Global()` NestJS module that provides 5 storage
interfaces via dependency injection:

- `TOURNAMENT_STORAGE` → `ITournamentStorage`
- `USER_STORAGE` → `IUserStorage`
- `PROVIDER_STORAGE` → `IProviderStorage`
- `CALENDAR_STORAGE` → `ICalendarStorage`
- `AUTH_CODE_STORAGE` → `IAuthCodeStorage`

### Domain Side-Effects

Write operations that involve domain logic (calendar updates, permission
checks) go through `TournamentStorageService`, which wraps the raw
`ITournamentStorage` interface. Read-only public queries use `ITournamentStorage`
directly. This separation keeps domain logic in one place regardless of how the
raw records are persisted.

## PostgreSQL Schema

The schema uses JSONB columns to store the full tournament/user/provider
objects, with denormalized columns for commonly queried fields. The initial
tables are:

```text
tournaments   — tournament_id (PK), provider_id, tournament_name, start_date, end_date, data (JSONB)
users         — email (PK), password, provider_id, roles (JSONB), permissions (JSONB), data (JSONB)
providers     — provider_id (PK), organisation_abbreviation, organisation_name, data (JSONB)
calendars     — provider_abbr (PK), provider (JSONB), tournaments (JSONB array)
reset_codes   — code (PK), email
access_codes  — code (PK), email
```

Later migrations add user UUIDs, user↔provider associations, tournament
assignments, an audit log, provisioner tables, and bolt-history event storage.
The authoritative source is the ordered SQL in
`src/storage/postgres/migrations/`.

## Shard Body Cache

A CFS process that reads sharded tournaments through the physical footprint reader
(`CFS_PHYSICAL_FOOTPRINT_READS=true` with `CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS`) keeps the shell, draw and
participants bodies it last loaded in a worker-local LRU. Every use is validated against the row's revision in the
same SELECT that would otherwise send the body, so a body changed by another process is never served
(`src/storage/postgres/shardBodyCache.ts`; coherence across processes is proven by `shardCacheCoherence.e2e.spec.ts`).

| `CFS_SHARD_CACHE_BYTES` | Behaviour |
| --- | --- |
| unset or blank | **on**, at the default budget of 64 MiB (67108864 bytes) per process |
| `0` | off: the uncached physical reader |
| a positive integer | on, with that many bytes per process |
| anything else | refused with a warning at startup; the cache stays off |

The setting has no effect unless physical footprint reads are on. By default mutations never read from the cache
(their fetch is authoritative), and a command transaction never fills it; `CFS_SHARD_CACHE_WRITE_PATH` below changes
the first and keeps the second.

**Why 64 MiB.** The budget is charged with each body's UTF-8 bytes, its keys and token, and fixed allowances for the
entry and its first snapshot lease. The record-size evidence (Mentat `assessment/2026-11-23-cfs-keep-warm/`):

- Compact documents: ITA median 21 KB and p95 95 KB; audited median 235 KB, p95 480 KB, maximum 886 KB. The large
  qualification tier was 1.02 to 2.54 MiB, with a participants row averaging 581 KB.
- A large tournament's read working set (shell, the selected event's draws, the participants row) is about 1 to
  1.5 MiB, so 64 MiB keeps about forty of the largest tournaments warm per process, or a few hundred median ones.
- The worker-cache model saturated at 1 MiB for bursts on one tournament and at 8 MiB for uniform traffic over
  fifteen large tournaments without their participants; 64 MiB leaves room for the participants rows and for more
  live tournaments per process than that model held.
- The Button qualification ran every hot, cold and sibling measurement at 64 MiB: it is the qualified configuration.

Bodies are exact-sized Buffers outside the V8 heap. Nearly all of the 64 MiB charged is that external memory, which
does not count against the heap limit; the keys and tokens on the heap are charged too. Parsed records are private to
each request and are freed with it. A host
running N CFS processes should allow N × 64 MiB for the cache.

**The budget is per process.** CFS processes are not told which pool they serve or how many processes share it (pool
membership exists only in the router's `CFS_ROUTER_POOLS`), so a pool budget is applied by setting
`CFS_SHARD_CACHE_BYTES` on each of a pool's processes to the pool's budget divided by its process count.

**Watching it.** The super-admin load window (`src/modules/telemetry/LOAD_WINDOWS.md`) reports `shardCacheStats`: hit
ratio, bytes reused and transferred, the cold read penalty, fills, rejected fills and evictions by cause, and what the
cache holds, in total and by lifecycle class. Sustained `budget` evictions of `live` bodies alongside a falling hit
ratio say the budget is too small for the live tournaments that process serves.

### The write path

A partial shard mutation (`CFS_PARTIAL_SHARD_MUTATIONS=true`) fetches the shell, its draws and the participants row
inside the tournament lock, and saves them back with a compare-and-swap on the parent row. With the write path on, that
locked fetch sends the cache's revisions instead of asking for every body, and PostgreSQL sends back only the bodies
whose row has moved (hive scale program 2.2).

| `CFS_SHARD_CACHE_WRITE_PATH` | Behaviour |
| --- | --- |
| unset or blank | **off**: the locked fetch is the plain authoritative SELECT, exactly as before |
| `true` | on |
| anything else | refused with a warning at startup; off |

It has no effect without the cache (`CFS_SHARD_CACHE_BYTES` not `0`), physical footprint reads, and partial shard
mutations.

**When the locked fetch may use a cached body.** All of these hold, or the body is sent:

1. **Validated in the statement the save is checked against.** The cached revision is compared with the row's
   `cache_revision` in the same SELECT that returns the parent revision (`xmin` and `updated_at` of the tournament row)
   the save's compare-and-swap uses, and that applies the authoritative condition (`data IS NULL`, the shards are the
   record). One statement is one snapshot, so the record handed to the engine is byte for byte the one the plain
   SELECT would have returned at that moment: the cache changes what crosses the wire, not what is read.
2. **Read where the command writes.** Inside a command transaction the fetch runs on the transaction's connection,
   after the claim and the drift fence, as the plain fetch does.
3. **Only committed versions.** The revision gate gives no token, and so allows no reuse and no keeping, to a
   transaction that has already written (`pg_current_xact_id_if_assigned()`), and to a database where any of the three
   revision triggers is not `ALWAYS` enabled, or a standby. Every body reused or kept is a row version some transaction
   committed.
4. **A private copy.** Each reuse parses the retained bytes into a new object; the engine mutates its own record, never
   the cache's.

**Other processes.** The tournament lock is per process, so it does not keep another CFS process from writing
between this fetch and its save. It never had to: the save takes the parent row `FOR UPDATE` and refuses a parent
revision that moved (`stale`, retryable), and a newer owner epoch fences it, exactly as for the plain fetch, since
the revision it compares is the one read in the same statement as the bodies. A body changed by another connection
before the fetch is caught by its own row revision, even an SQL update that leaves the parent row alone.

**Keeping what it read: after commit, and not the rows the save changed.** The locked fetch puts nothing in the cache.
The bodies it was sent are kept when the save that follows has been written and its command has committed
(`afterCommandCommit`: after `COMMIT` for a durable command, at once for a command without a transaction, whose save
has already committed), and only for rows that save did not change: a changed row's body as read is no longer its
revision. A durable command that rolls back keeps nothing. A receipt-less command transaction runs its effects after a
refused ROLLBACK as well; what it keeps then is still only bodies of rows the save did not change, whose committed
version is the one read, so nothing uncommitted can enter the cache on any path.

**What never uses it.** A tournament the drift sentinel has quarantined (the fence sends it whole before any read), a
mutation that needs the whole record, an operator-precondition or shadow-sampled mutation (both read the whole record),
and any read that falls back. The whole-record fetch and save are unchanged.

**Evidence.** The 1.3 equivalence and fault specs (`executionQueue.partialShardMutations.e2e.spec.ts`,
`storageFaults.e2e.spec.ts`) run with it off and on; with it on each partial read is preceded by a warming read and must
reuse at least one body. `shardCacheWritePath.e2e.spec.ts` covers a body changed between a cached read and the locked
fetch (by another process's save, or by SQL on one row alone), keeping after commit, a rolled-back command, a
transaction that has written, a mutated record, and a quarantined tournament.

**Watching it.** `shardCacheStats.writePath` in the load window: `reads`, `hits` and `misses` (bodies reused and sent),
`hitRatio`, `reusedBytes`, `transferredBytes`, `retained` (bodies kept after commit) and `skippedChanged` (not kept:
the save changed the row). Write-path fetches are not counted in the read figures; bodies they keep are counted in
`fills`, as every fill is.

## Shard drift sentinel

A scheduled check of the drift view (`tournament_shard_drift`, migration 071) over the tournaments in the
`sharded` layout (migration 081; `src/modules/shard-drift/`). A tournament it finds drifted is **quarantined**:
partial saves stop for it and an alert goes out, once, until an operator clears it. A quarantined tournament keeps
taking writes as whole-record saves; they are never refused (CA, 2026-12-19). A quarantine never clears itself. When
and how to turn it on, and what to do when it fires, is in the
[operations runbook](./sharding-operations.md#if-drift-appears).

| Setting | Default | Meaning |
|---|---|---|
| `CFS_SHARD_DRIFT_SENTINEL_MS` | unset: **off** | Scan interval in milliseconds. Unset, empty or `0` starts no timer. Values below 10000 are raised to 10000. A value that is not a number leaves it off, logs an ERROR at boot and shows as WARN in `GET /admin/config/readiness`. |
| `CFS_SHARD_DRIFT_SENTINEL_BATCH` | `25` | Sharded tournaments checked per tick, at most 500. |

Off by default, like every other sharding switch. Turn it on together with `CFS_PARTIAL_SHARD_MUTATIONS`;
the readiness check warns when partial saves are on and the sentinel is off. While both are off, the
sentinel does nothing and nothing reads the quarantine table.

**What a tick does.** It takes a transaction-scoped advisory lock, so only one tick runs at a time across
every CFS process. If the last tick (on any process) ran less than 90% of an interval ago, it stops there,
so several processes with the same setting still scan once per interval between them. It then checks the
next batch of sharded tournaments in `tournament_id` order, starting after the last tick's cursor, and
wraps to the start at the end. The drift view is narrowed to the batch: the predicate reaches the
`tournaments` primary key, so only those tournaments are compared. Each row is compared with its part of
the record (or the rows with each other); no record is combined in Postgres. The tick runs under a 30 s
statement timeout. Its state (`cursor`, `last_tick_at`, counts for the current pass) is the one row of
`shard_drift_sentinel_state`.

**The quarantine.** A drifted tournament gets an open row in `shard_drift_quarantine`: when it was found,
by which process, and which rows disagree (`detail`, from `tournament_shard_drift_detail`). A tournament
still drifting on later ticks is counted again (`seen_count`, `last_seen_at`), not quarantined or alerted
again. A row an operator inserts by hand is fenced at once and alerted on the next tick.

**The fence.** While a tournament has an open quarantine, a mutation that would have been partial loads
and saves the whole record instead. That is what every tournament does with `CFS_PARTIAL_SHARD_MUTATIONS`
off, so the fence never makes a tournament less writable than the flag being off. A quarantine lookup
that fails counts as quarantined; it runs under a savepoint, so the failure does not spoil the command's
transaction for the whole-record read that follows. A database migration 081 has not reached holds no
quarantine and fences nothing. The check runs inside the tournament lock, before the read: a mutation
that starts after the quarantine commits is whole. One that was already between its read and its save
finishes as a partial save, the same exposure as drift arising between two ticks.

A whole-record save rewrites every row from the record the server read. If that record carries the drift
(a draw whose JSON names another `drawId`, say), the rows agree again afterwards under the drifted value,
and the drift view no longer finds the tournament. The rows are consistent, not necessarily right, which
is why a quarantine is never cleared automatically.

**The alert.** One Nest `ERROR` line, context `ShardDriftSentinel`, starting `SHARD DRIFT in tournament
<id>`, per quarantine. The production log watcher (courthive-notify) posts Nest ERRORs to the CFS errors
topic, so no other transport or setting is involved. The line is written inside the tick's transaction,
before the row is marked `alerted_at`; a tick that fails to commit alerts again on the next one.

**Operator surface** (super-admin):

- `GET /admin/shard-drift`: this process's sentinel counters (ticks, skipped ticks, tournaments
  checked, drift found, quarantined, alerted, failures, last tick), how many partial saves the fence
  turned whole (`fence.partialSavesDowngraded`), the open quarantines with whether each still drifts,
  and the walk's state. Beside them, `partialSaves`: this process's partial-save counters (`pid`, whether
  `CFS_PARTIAL_SHARD_MUTATIONS` is on, the `CFS_NARROWED_SHARD_WRITES` mode, `tournaments` (how many tournaments
  the process can read partly: the number of ids named, or `all`), and `counts`: `partial`, `saved`,
  `refused`, `failed`, `narrowed`, `narrowingMisses`, `missedRows`, `wholeRecord`, `unsupported`, `fallback`,
  `quarantined`, `assertedWhole`), explained in the
  [runbook](./sharding-operations.md#the-partial-save-counters). A load-profile window reports the same counts
  for the window only (`partialSaves`, `src/modules/telemetry/LOAD_WINDOWS.md`). And `shardShadow`: this
  process's shadow-check counts and `SHARD_SHADOW_SAMPLE_RATE`
  ([runbook](./sharding-operations.md#the-shadow-samplers-counts)).
- `POST /admin/shard-drift/tick`: one tick now, even with the timer off. Bounded like any tick.
- `POST /admin/shard-drift/:tournamentId/clear`: clear the quarantine once the rows are repaired.
  Refused with `outcome: "still-drifting"` while the drift view still finds the tournament; the
  clearing user is recorded in `cleared_by`. The same from SQL:
  `SELECT clear_shard_drift_quarantine('<tournamentId>', '<who>')`.
