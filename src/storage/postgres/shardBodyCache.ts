import { LIFECYCLE_CLASS, type LifecycleClass } from '../../modules/telemetry/lifecycleClass';
import { Logger } from '@nestjs/common';

// PostgreSQL supplies the revision and JSON text from one statement. Only that statement can
// authorize use of a handle. Each parse returns an object owned by the individual reader.
export interface ShardBodyHandle {
  readonly token: string;
  /** UTF-8 bytes of the retained body: what a hit saved PostgreSQL from sending. */
  readonly bytes: number;
  parse<T>(): T;
}

export type ShardBodyLocation =
  | { kind: 'shell' }
  | { kind: 'draw'; eventOrd: number; ord: number; eventId: string; drawId: string }
  | { kind: 'roster' };

export interface ShardBodySnapshot {
  readonly shell?: ShardBodyHandle;
  readonly draws: ReadonlyMap<string, ShardBodyHandle>;
  readonly roster?: ShardBodyHandle;
  release(): void;
}

export function drawBodyKey(eventOrd: number, ord: number): string {
  return eventOrd + '/' + ord;
}

const emptySnapshot: ShardBodySnapshot = {
  draws: new Map(),
  release() {},
};

// Charge the actual body bytes, both bytes of every JS key/token code unit and fixed
// allowances for the entry, its Map slots and tournament index (even for a lone shell).
// Each entry also reserves its first snapshot lease, so a full LRU can still serve reads.
// Additional overlapping leases draw from the same budget. This is a retention budget;
// the query's private parsed record and PostgreSQL result have request lifetimes.
const entryOverhead = 512;
const leaseOverhead = 384;

/**
 * Why an entry left the cache. `budget`: the LRU made room for a fill. `revision`: a fill of the same row at a newer
 * revision replaced it (the validating SELECT returned a changed body). `explicit`: the tournament was deleted
 * through this adapter, so its entries were dropped rather than left to age out.
 */
export const SHARD_EVICTION_CAUSES = ['budget', 'revision', 'explicit'] as const;
export type ShardEvictionCause = (typeof SHARD_EVICTION_CAUSES)[number];

/** Cumulative for the cache's lifetime, per lifecycle class of the tournament when its body was filled. */
export interface ShardCacheClassCounters {
  fills: number;
  fillBytes: number;
  /** Fills refused: one body larger than the whole budget, or no room left beside the pinned entries. */
  rejected: number;
  evictions: Record<ShardEvictionCause, number>;
  evictedBytes: Record<ShardEvictionCause, number>;
}

export interface ShardCacheGauges {
  budgetBytes: number;
  /** Everything charged to the budget: entries, their overheads and extra snapshot leases. */
  retainedBytes: number;
  /** Charged bytes an in-flight read holds pinned, which the LRU cannot evict. */
  pinnedBytes: number;
  entries: number;
  tournaments: number;
  /** Entries and their charged bytes by the lifecycle class each was filled under (leases excluded). */
  byClass: Partial<Record<LifecycleClass, { entries: number; bytes: number }>>;
}

const zeroCauses = (): Record<ShardEvictionCause, number> => ({ budget: 0, revision: 0, explicit: 0 });
export const emptyShardCacheCounters = (): ShardCacheClassCounters => ({
  fills: 0,
  fillBytes: 0,
  rejected: 0,
  evictions: zeroCauses(),
  evictedBytes: zeroCauses(),
});
const copyCounters = (c: ShardCacheClassCounters): ShardCacheClassCounters => ({
  ...c,
  evictions: { ...c.evictions },
  evictedBytes: { ...c.evictedBytes },
});

interface TournamentEntries {
  readonly id: string;
  shell?: Entry;
  draws: Map<string, Entry>;
  roster?: Entry;
}

interface Entry {
  index: TournamentEntries;
  lifecycle: LifecycleClass;
  location: ShardBodyLocation;
  drawKey: string;
  token: string;
  body: Buffer;
  bytes: number;
  pins: number;
}

// A short slice can otherwise keep a much larger source string alive.
function ownString(value: string) {
  return Buffer.from(value, 'utf16le').toString('utf16le');
}

/**
 * The write path's use of the cache (CFS_SHARD_CACHE_WRITE_PATH), cumulative for the cache's lifetime. `reads`: locked
 * mutation fetches that went through the cache. `hits` / `misses`: bodies reused and transferred over shell, draw and
 * participants parts. `retained`: bodies a read transferred and the cache kept once its save had committed;
 * `skippedChanged`: bodies not kept because that save changed the row (the body read is no longer its revision).
 */
export interface ShardCacheWritePathCounters {
  reads: number;
  hits: number;
  misses: number;
  reusedBytes: number;
  transferredBytes: number;
  retained: number;
  skippedChanged: number;
}

export const emptyWritePathCounters = (): ShardCacheWritePathCounters => ({
  reads: 0,
  hits: 0,
  misses: 0,
  reusedBytes: 0,
  transferredBytes: 0,
  retained: 0,
  skippedChanged: 0,
});

export class ShardBodyCache {
  private readonly tournaments = new Map<string, TournamentEntries>();
  /** Incremented by the physical reader and the save that follows a write-path read; read with writePathCounters(). */
  readonly writePath: ShardCacheWritePathCounters = emptyWritePathCounters();
  private readonly recency = new Set<Entry>(); // LRU to MRU, across kinds and tournaments
  private charged = 0;
  private pinnedBytes = 0;
  private readonly counts = new Map<LifecycleClass, ShardCacheClassCounters>();

  constructor(private readonly budget: number) {
    if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError('Invalid shard cache byte budget');
  }

  get enabled() {
    return this.budget > 0;
  }

  get retainedBytes() {
    return this.charged;
  }

  get tournamentCount() {
    return this.tournaments.size;
  }

  private countersFor(lifecycle: LifecycleClass) {
    let counters = this.counts.get(lifecycle);
    if (!counters) this.counts.set(lifecycle, (counters = emptyShardCacheCounters()));
    return counters;
  }

  private evict(entry: Entry, cause: ShardEvictionCause) {
    this.remove(entry);
    const counters = this.countersFor(entry.lifecycle);
    counters.evictions[cause]++;
    counters.evictedBytes[cause] += entry.bytes;
  }

  /** A copy of the lifetime counters, by lifecycle class. */
  counters(): Map<LifecycleClass, ShardCacheClassCounters> {
    return new Map([...this.counts].map(([lifecycle, c]) => [lifecycle, copyCounters(c)]));
  }

  /** A copy of the write path's lifetime counters. */
  writePathCounters(): ShardCacheWritePathCounters {
    return { ...this.writePath };
  }

  /** What the cache holds now. Walks the entries: for the admin surface, not the read path. */
  gauges(): ShardCacheGauges {
    const byClass: ShardCacheGauges['byClass'] = {};
    for (const entry of this.recency) {
      const held = (byClass[entry.lifecycle] ??= { entries: 0, bytes: 0 });
      held.entries++;
      held.bytes += entry.bytes;
    }
    return {
      budgetBytes: this.budget,
      retainedBytes: this.charged,
      pinnedBytes: this.pinnedBytes,
      entries: this.recency.size,
      tournaments: this.tournaments.size,
      byClass,
    };
  }

  /** Drop every entry of a tournament this process deleted. Snapshots still holding one keep it until released. */
  evictTournament(tournamentId: string): void {
    const index = this.tournaments.get(tournamentId);
    if (!index) return;
    const entries = [index.shell, ...index.draws.values(), index.roster];
    for (const entry of entries) if (entry) this.evict(entry, 'explicit');
  }

  private remove(entry: Entry) {
    const { index, location } = entry;
    this.recency.delete(entry);
    if (location.kind === 'shell') index.shell = undefined;
    else if (location.kind === 'draw') index.draws.delete(entry.drawKey);
    else index.roster = undefined;
    if (!index.shell && !index.draws.size && !index.roster) this.tournaments.delete(index.id);
    if (!entry.pins) this.charged -= entry.bytes;
  }

  put(
    tournamentId: string,
    location: ShardBodyLocation,
    token: string,
    jsonText: string,
    lifecycle: LifecycleClass = LIFECYCLE_CLASS.UNKNOWN,
  ): void {
    if (!this.budget) return;
    let index = this.tournaments.get(tournamentId);
    const drawKey = location.kind === 'draw' ? drawBodyKey(location.eventOrd, location.ord) : '';
    let prior: Entry | undefined;
    let keyUnits = tournamentId.length + token.length;
    if (location.kind === 'draw') {
      prior = index?.draws.get(drawKey);
      keyUnits += drawKey.length + location.eventId.length + location.drawId.length;
    } else if (location.kind === 'roster') prior = index?.roster;
    else prior = index?.shell;

    if (prior?.token === token) return; // concurrent fills for the identical physical row version
    // Old snapshots may still own it, including after an oversized replacement.
    if (prior) this.evict(prior, 'revision');

    const counters = this.countersFor(lifecycle);
    const overhead = entryOverhead + leaseOverhead + 2 * keyUnits;
    if (overhead + jsonText.length > this.budget) {
      counters.rejected++;
      return;
    }
    const bodyBytes = Buffer.byteLength(jsonText, 'utf8');
    const bytes = overhead + bodyBytes;
    if (bytes + this.pinnedBytes > this.budget) {
      counters.rejected++;
      return;
    }
    for (const entry of this.recency) {
      if (this.charged + bytes <= this.budget) break;
      if (!entry.pins) this.evict(entry, 'budget');
    }

    // Removal/eviction above can unlink the last entry of this very tournament.
    index = this.tournaments.get(tournamentId);
    if (!index) {
      index = { id: ownString(tournamentId), draws: new Map() };
      this.tournaments.set(index.id, index);
    }
    // A small pooled Buffer could pin a much larger slab. Give each body its own exact-sized backing store.
    const body = Buffer.allocUnsafeSlow(bodyBytes);
    body.write(jsonText, 'utf8');
    const owned: ShardBodyLocation =
      location.kind === 'draw'
        ? {
            kind: 'draw',
            eventOrd: location.eventOrd,
            ord: location.ord,
            eventId: ownString(location.eventId),
            drawId: ownString(location.drawId),
          }
        : location.kind === 'shell'
          ? { kind: 'shell' }
          : { kind: 'roster' };
    const entry: Entry = { index, lifecycle, location: owned, drawKey, token: ownString(token), body, bytes, pins: 0 };
    if (owned.kind === 'draw') index.draws.set(drawKey, entry);
    else if (owned.kind === 'roster') index.roster = entry;
    else index.shell = entry;
    this.recency.add(entry);
    this.charged += bytes;
    counters.fills++;
    counters.fillBytes += bytes;
  }

  private pin(entry: Entry | undefined, leases: Array<() => void>): ShardBodyHandle | undefined {
    if (!entry) return;
    if (entry.pins) {
      if (this.charged + leaseOverhead > this.budget) return;
      this.charged += leaseOverhead;
      this.pinnedBytes += leaseOverhead;
    } else this.pinnedBytes += entry.bytes;
    entry.pins++;
    // Clear the captured reference on release, including for a handle saved independently of its snapshot.
    let pinned: Entry | undefined = entry;
    leases.push(() => {
      if (!pinned) return;
      if (--pinned.pins) {
        this.charged -= leaseOverhead;
        this.pinnedBytes -= leaseOverhead;
      } else {
        this.pinnedBytes -= pinned.bytes;
        if (!this.recency.has(pinned)) this.charged -= pinned.bytes;
      }
      pinned = undefined;
    });
    return {
      get token() {
        if (!pinned) throw new Error('Shard body snapshot was released');
        return pinned.token;
      },
      bytes: entry.body.length,
      parse: <T>() => {
        if (!pinned) throw new Error('Shard body snapshot was released');
        // Only a SQL-validated hit promotes the entry. Sending a hint for an unused row does not.
        if (this.recency.delete(pinned)) this.recency.add(pinned);
        return JSON.parse(pinned.body.toString('utf8')) as T;
      },
    };
  }

  snapshot(
    tournamentId: string,
    drawIds: readonly string[],
    eventId: string | undefined,
    includeRoster: boolean,
  ): ShardBodySnapshot {
    const index = this.tournaments.get(tournamentId);
    if (!index) return emptySnapshot;
    const leases: Array<() => void> = [];
    const shell = this.pin(index.shell, leases);
    const draws = new Map<string, ShardBodyHandle>();
    for (const [key, entry] of index.draws) {
      const at = entry.location;
      if (at.kind !== 'draw' || (at.eventId !== eventId && !drawIds.includes(at.drawId))) continue;
      const handle = this.pin(entry, leases);
      if (handle) draws.set(key, handle);
    }
    const roster = includeRoster ? this.pin(index.roster, leases) : undefined;
    if (!leases.length) return emptySnapshot;
    return {
      shell,
      draws,
      roster,
      release() {
        for (const release of leases) release();
        leases.length = 0;
        draws.clear();
      },
    };
  }
}

/**
 * The per-worker budget when CFS_SHARD_CACHE_BYTES is unset (hive scale program 2.6; CA 2026-12-12: on by default).
 * 64 MiB holds the shell, event draws and participants row of about forty of the largest retained tournaments
 * (1-2.5 MiB documents) or a few hundred median ones, and it is the budget the cache was qualified at. Bodies are
 * exact-sized Buffers outside the V8 heap. docs/storage-configuration.md has the evidence.
 */
export const DEFAULT_SHARD_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * The worker's cache, or undefined when it is off. Unset or blank: the default budget. `0`: off, the uncached physical
 * reader. A positive integer: that budget. Anything else is refused with a warning and leaves the cache off, the
 * uncached reader every cache read falls back to, rather than guessing a budget.
 */
export function configuredShardBodyCache(value = process.env.CFS_SHARD_CACHE_BYTES): ShardBodyCache | undefined {
  const text = value?.trim();
  if (!text) return new ShardBodyCache(DEFAULT_SHARD_CACHE_BYTES);
  const bytes = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(bytes)) {
    new Logger('ShardBodyCache').warn(`CFS_SHARD_CACHE_BYTES=${JSON.stringify(value)} is not a byte count: cache off`);
    return;
  }
  return bytes > 0 ? new ShardBodyCache(bytes) : undefined;
}

/**
 * CFS_SHARD_CACHE_WRITE_PATH: whether a mutation's locked fetch may reuse revision-validated bodies from this cache
 * (hive scale program 2.2; docs/storage-configuration.md, "The write path"). Unset or blank: off, and the locked fetch
 * is the plain authoritative SELECT it has always been. `true`: on. Anything else is refused with a warning and leaves
 * it off. Inert without the cache itself (CFS_SHARD_CACHE_BYTES) and partial shard mutations.
 */
export function shardCacheWritePathEnabled(value = process.env.CFS_SHARD_CACHE_WRITE_PATH): boolean {
  const text = value?.trim();
  if (!text) return false;
  if (text === 'true') return true;
  new Logger('ShardBodyCache').warn(
    `CFS_SHARD_CACHE_WRITE_PATH=${JSON.stringify(value)} is not "true": write path off`,
  );
  return false;
}
