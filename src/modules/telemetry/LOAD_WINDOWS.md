# Process measurement windows

The super-admin load-profile routes measure one CFS process. POST `/admin/load-profile/window` starts a fresh window. GET `/admin/load-profile/window/:id` reads it, POST `.../:id/reset` starts a new window with a new ID and POST `.../:id/stop` reads and closes it. Overlapping starts and stale IDs return 409. An abandoned window closes after one hour.

All three histograms return counts and p50/p99/max in milliseconds. Event-loop delay uses the Node histogram at 10 ms resolution (idle readings include that interval). Lock acquisition covers each tournament ID until acquisition settles. Core Postgres pool checkout includes connection establishment, queueing and event-loop scheduling until delivery. Neither wait includes time holding a lock or executing SQL. Samples spanning a boundary belong only to the window in which they began and completed. No sampler, timer, wrapper or per-request clock runs outside a window.

For sustained simulation load, set `SIMULATION_FACTORY_USER_ID` to the seeded user's database UUID and `SIMULATION_FACTORY_LIMIT_PER_MINUTE` to a finite integer above 300 and no more than 60000. The verified user context selects a separate quota on the two factory command and query routes. Other identities and routes use their usual limits. Omit the settings for the normal-limit comparison.

The `shardCache` field counts a cache-enabled read when its SELECT starts and its result passes validation in the same window on the same pool. A reset excludes reads still in flight from both windows.
`reused` counts bodies omitted by PostgreSQL and read from the worker cache. `transferred` counts
bodies returned by PostgreSQL. Each has separate shell, draw and participant counts. One action query
may read hundreds of participant parts. Zero reads can mean the feature was disabled or the requests
used other storage paths. These counters are independent of the optional locality collector.

`shardCacheStats` reports the worker-local shard cache in the same window, for every cache on the window's pool (one
per process in production; `caches` says how many). The window's figures are:

- `reads`, `warmReads` (no body transferred) and `coldReads` (at least one body transferred).
- `hits` and `misses`: bodies reused and transferred, summed over shell, draw and participant parts, and `hitRatio`.
  `reusedBytes` and `transferredBytes` are the UTF-8 body bytes on each side, with `byteHitRatio`.
- `warmReadMs` and `coldReadMs`: count and p50/p99/max of each read from just before its SELECT to the assembled
  record. `coldPenaltyMs` is the difference of their medians; `coldBytesPerRead` is the mean body bytes a cold read
  transferred. Both are null until the window has seen both kinds of read.
- `fills`, `fillBytes`, `rejected` (a body larger than the whole budget, or no room beside pinned entries) and
  `evictions` / `evictedBytes` by cause: `budget` (the LRU made room for a fill), `revision` (a newer revision of the
  same row replaced it) and `explicit` (this process deleted the tournament). These are the change since the window
  opened.
- `writePath`: mutations' locked fetches through the cache (`CFS_SHARD_CACHE_WRITE_PATH`; docs/storage-configuration.md,
  "The write path"), never counted in the read figures above: `reads`, `hits`, `misses`, `hitRatio`, `reusedBytes`,
  `transferredBytes`, `retained` (bodies kept once the command committed) and `skippedChanged` (not kept: the save
  changed that row). Change since the window opened, summed over the pool's caches; not split by class.

Beside them are the gauges at the moment of the read: `budgetBytes`, `retainedBytes` (everything charged to the budget,
including extra snapshot leases), `pinnedBytes` (held by in-flight reads, not evictable), `entries`, `tournaments`,
`heldEntries` and `heldBytes`.

`byClass` repeats every figure except the budget, retained, pinned and tournament gauges for each lifecycle class
(`live`, `construction`, `archive`, `unknown`; `lifecycleClass.ts`). A read takes its class from the shell it returned,
with the classification the load profile and the router use, so it costs no extra query. A held entry keeps the class
of the read that filled it; an eviction or rejection is counted against that class.

**The budget is per process.** `CFS_SHARD_CACHE_BYTES` bounds one process. A CFS process is not told which pool it
serves or how many processes share that pool: pool membership exists only in the router's `CFS_ROUTER_POOLS`. A pool
budget therefore has to be divided by whoever starts the processes: set `CFS_SHARD_CACHE_BYTES` on each process of a
pool to the pool's budget divided by its process count. Deriving it in CFS would need each process to be given its pool
and that pool's process count (or to read them from the router); the per-class figures here are what a pool budget
would be sized from, since the router places tournaments in pools by the same lifecycle class.

`partialSaves` reports the partial shard mutation counters (`CFS_PARTIAL_SHARD_MUTATIONS`;
`src/modules/factory/helpers/executionQueuePartial.ts`) that moved while the window was open: `pid`, `scope`
(`process`), `enabled`, `narrowing` (the `CFS_NARROWED_SHARD_WRITES` mode), `tournaments` (how many tournaments the
process can read partly: the number of ids named, or `all`) and `counts` (`partial`, `saved`,
`refused`, `failed`, `narrowed`, `narrowingMisses`, `missedRows`, `wholeRecord`, `unsupported`, `fallback`,
`quarantined`, `assertedWhole`). The process totals since start are on `GET /admin/shard-drift`;
`docs/sharding-operations.md` says what each count means and what to expect.
