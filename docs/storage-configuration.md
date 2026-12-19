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

The setting has no effect unless physical footprint reads are on. Mutations never read from the cache (their fetch is
authoritative), and a command transaction never fills it.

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
