import { LIFECYCLE_CLASS, type LifecycleClass } from '../../modules/telemetry/lifecycleClass';
import { summarizeHistogram } from '../../modules/telemetry/histogramSummary';
import { createHistogram } from 'node:perf_hooks';
import type { Pool } from 'pg';
import {
  emptyWritePathCounters,
  emptyShardCacheCounters,
  SHARD_EVICTION_CAUSES,
  type ShardBodyCache,
  type ShardCacheClassCounters,
  type ShardCacheGauges,
  type ShardCacheWritePathCounters,
} from './shardBodyCache';

interface PartCounts {
  shell: number;
  draw: number;
  roster: number;
}

/** What the reader knows about one completed cache-enabled read, beyond its part counts. */
export interface ShardReadDetail {
  /** The tournament's class at read time, from the shell the read returned (`classifyTournament`). */
  lifecycle: LifecycleClass;
  /** From just before the SELECT to the assembled record: the round trip, body parsing and assembly. */
  elapsedNs: bigint;
  /** UTF-8 body bytes served from the cache. */
  reusedBytes: number;
  /** UTF-8 body bytes PostgreSQL sent. */
  transferredBytes: number;
}

const emptyCounts = (): PartCounts => ({ shell: 0, draw: 0, roster: 0 });
const partTotal = (p: PartCounts) => p.shell + p.draw + p.roster;

type ObserveRead = (reused: PartCounts, transferred: PartCounts, detail?: ShardReadDetail) => void;
const windows = new WeakMap<Pool, ObserveRead>();
const caches = new WeakMap<Pool, Set<ShardBodyCache>>();

/** Capture the pool's current observer immediately before starting the SELECT. */
export function shardCacheReadObserver(pool: Pool) {
  return windows.get(pool);
}

/** Make a cache's gauges and counters visible to the measurement windows opened on its pool. */
export function registerShardBodyCache(pool: Pool, cache: ShardBodyCache) {
  let registered = caches.get(pool);
  if (!registered) caches.set(pool, (registered = new Set()));
  registered.add(cache);
}

type Histogram = ReturnType<typeof createHistogram>;
interface ClassReads {
  reads: number;
  warmReads: number;
  coldReads: number;
  hits: number;
  misses: number;
  reusedBytes: number;
  transferredBytes: number;
  warm: Histogram;
  cold: Histogram;
}
const emptyReads = (): ClassReads => ({
  reads: 0,
  warmReads: 0,
  coldReads: 0,
  hits: 0,
  misses: 0,
  reusedBytes: 0,
  transferredBytes: 0,
  warm: createHistogram(),
  cold: createHistogram(),
});

function addCounters(into: ShardCacheClassCounters, from: ShardCacheClassCounters, sign: 1 | -1) {
  into.fills += sign * from.fills;
  into.fillBytes += sign * from.fillBytes;
  into.rejected += sign * from.rejected;
  for (const cause of SHARD_EVICTION_CAUSES) {
    into.evictions[cause] += sign * from.evictions[cause];
    into.evictedBytes[cause] += sign * from.evictedBytes[cause];
  }
}

function ratio(part: number, whole: number) {
  return whole ? part / whole : null;
}

/** One class's figures, or the totals: reads, hit ratio, bytes, cold penalty, fills and evictions, holdings. */
function report(reads: ClassReads, counters: ShardCacheClassCounters, held: { entries: number; bytes: number }) {
  const warmReadMs = summarizeHistogram(reads.warm);
  const coldReadMs = summarizeHistogram(reads.cold);
  return {
    reads: reads.reads,
    warmReads: reads.warmReads,
    coldReads: reads.coldReads,
    hits: reads.hits,
    misses: reads.misses,
    hitRatio: ratio(reads.hits, reads.hits + reads.misses),
    reusedBytes: reads.reusedBytes,
    transferredBytes: reads.transferredBytes,
    byteHitRatio: ratio(reads.reusedBytes, reads.reusedBytes + reads.transferredBytes),
    warmReadMs,
    coldReadMs,
    // What a read that had to fetch at least one body cost over one that fetched none, at the median.
    coldPenaltyMs: warmReadMs.p50 !== null && coldReadMs.p50 !== null ? coldReadMs.p50 - warmReadMs.p50 : null,
    // Mean body bytes PostgreSQL sent per cold read.
    coldBytesPerRead: reads.coldReads ? reads.transferredBytes / reads.coldReads : null,
    ...counters,
    heldEntries: held.entries,
    heldBytes: held.bytes,
  };
}

export function measureShardCache(pool: Pool) {
  const counts = { reads: 0, reused: emptyCounts(), transferred: emptyCounts() };
  const byClass = new Map<LifecycleClass, ClassReads>();
  const total = emptyReads();
  const observe: ObserveRead = (reused, transferred, detail) => {
    if (windows.get(pool) !== observe) return;
    counts.reads++;
    for (const part of ['shell', 'draw', 'roster'] as const) {
      counts.reused[part] += reused[part];
      counts.transferred[part] += transferred[part];
    }
    const lifecycle = detail?.lifecycle ?? LIFECYCLE_CLASS.UNKNOWN;
    let reads = byClass.get(lifecycle);
    if (!reads) byClass.set(lifecycle, (reads = emptyReads()));
    const hits = partTotal(reused),
      misses = partTotal(transferred);
    for (const into of [total, reads]) {
      into.reads++;
      into.hits += hits;
      into.misses += misses;
      if (misses) into.coldReads++;
      else into.warmReads++;
      if (!detail) continue;
      into.reusedBytes += detail.reusedBytes;
      into.transferredBytes += detail.transferredBytes;
      (misses ? into.cold : into.warm).record(detail.elapsedNs > 0 ? detail.elapsedNs : BigInt(1));
    }
  };
  // Counters are cumulative on each cache; a window reports the change since it opened.
  const baseline = new Map<ShardBodyCache, Map<LifecycleClass, ShardCacheClassCounters>>();
  const writeBaseline = new Map<ShardBodyCache, ShardCacheWritePathCounters>();
  for (const cache of caches.get(pool) ?? []) {
    baseline.set(cache, cache.counters());
    writeBaseline.set(cache, cache.writePathCounters());
  }
  windows.set(pool, observe);
  return {
    /** Parts reused and transferred: the window's original, stable shape. */
    snapshot: () => ({ reads: counts.reads, reused: { ...counts.reused }, transferred: { ...counts.transferred } }),
    /**
     * Hit ratio, bytes, cold penalty, fills, rejections and evictions by cause within the window, and what the
     * pool's caches hold now, in total and by lifecycle class.
     */
    stats: () => {
      const windowCounters = new Map<LifecycleClass, ShardCacheClassCounters>();
      const totalCounters = emptyShardCacheCounters();
      const gauges: Omit<ShardCacheGauges, 'byClass'> & { caches: number } = {
        caches: 0,
        budgetBytes: 0,
        retainedBytes: 0,
        pinnedBytes: 0,
        entries: 0,
        tournaments: 0,
      };
      const held = new Map<LifecycleClass, { entries: number; bytes: number }>();
      const writePath = emptyWritePathCounters();
      for (const cache of caches.get(pool) ?? []) {
        const writeNow = cache.writePathCounters();
        const writeBefore = writeBaseline.get(cache) ?? emptyWritePathCounters();
        for (const key of Object.keys(writePath) as (keyof ShardCacheWritePathCounters)[])
          writePath[key] += writeNow[key] - writeBefore[key];
        const now = cache.gauges();
        gauges.caches++;
        for (const key of ['budgetBytes', 'retainedBytes', 'pinnedBytes', 'entries', 'tournaments'] as const)
          gauges[key] += now[key];
        for (const [lifecycle, h] of Object.entries(now.byClass) as [
          LifecycleClass,
          { entries: number; bytes: number },
        ][]) {
          const into = held.get(lifecycle) ?? { entries: 0, bytes: 0 };
          into.entries += h.entries;
          into.bytes += h.bytes;
          held.set(lifecycle, into);
        }
        const before = baseline.get(cache);
        for (const [lifecycle, c] of cache.counters()) {
          let into = windowCounters.get(lifecycle);
          if (!into) windowCounters.set(lifecycle, (into = emptyShardCacheCounters()));
          addCounters(into, c, 1);
          addCounters(totalCounters, c, 1);
          const prior = before?.get(lifecycle);
          if (prior) {
            addCounters(into, prior, -1);
            addCounters(totalCounters, prior, -1);
          }
        }
      }
      const classes = new Set([...byClass.keys(), ...windowCounters.keys(), ...held.keys()]);
      const heldTotal = { entries: gauges.entries, bytes: [...held.values()].reduce((sum, h) => sum + h.bytes, 0) };
      return {
        ...gauges,
        ...report(total, totalCounters, heldTotal),
        // Mutations' locked fetches (CFS_SHARD_CACHE_WRITE_PATH), apart from the read figures above. The bodies they
        // keep after commit are counted in `fills` as well, as every body the cache takes is.
        writePath: { ...writePath, hitRatio: ratio(writePath.hits, writePath.hits + writePath.misses) },
        byClass: Object.fromEntries(
          [...classes]
            .sort()
            .map((lifecycle) => [
              lifecycle,
              report(
                byClass.get(lifecycle) ?? emptyReads(),
                windowCounters.get(lifecycle) ?? emptyShardCacheCounters(),
                held.get(lifecycle) ?? { entries: 0, bytes: 0 },
              ),
            ]),
        ),
      };
    },
    close: () => {
      if (windows.get(pool) === observe) windows.delete(pool);
    },
  };
}
