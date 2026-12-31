import { tools } from 'competition-factory';
import { appendFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';

import type {
  FootprintNarrowing,
  FootprintSaveBasis,
  FootprintSaveResult,
  ITournamentStorage,
  PhysicalFootprintRead,
  PhysicalFootprintRequest,
} from 'src/storage/interfaces/tournament-storage.interface';

/**
 * PARTIAL SHARD MUTATIONS — a mutation on a sharded tournament loads only the part of the record its footprint names,
 * and saves only that part back (Mentat planning/CFS_RECORD_SHARDING_EXPLORATION.md §9, slices 2–3 as one change).
 *
 *   CFS_PARTIAL_SHARD_MUTATIONS=true   on; off by default, and inert without it.
 *
 * Only for a tournament the server has a physical reader for (CFS_PHYSICAL_FOOTPRINT_READS and
 * CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS) whose shards are its record (068). Any other tournament, a mutation whose
 * factory footprint needs the whole record, a footprint the reader cannot serve, or any fallback the read reports,
 * loads and saves the whole record exactly as before.
 *
 * The read always includes the participants row (one row per tournament), even where the footprint asks only for
 * draws: the projection hydrates matchUps with participants, and a save that names any participant writes the row. The
 * engine is told what was loaded (`loadedFootprint`), so a method that reaches beyond it is refused rather than run
 * against missing data.
 *
 * DRIFT FENCE (migration 081, src/modules/shard-drift): a tournament the drift sentinel has quarantined is never read or
 * saved partly; it loads and saves the whole record, which is what every tournament does with this flag off. Its rows
 * disagree with each other or with its document, and a partial save writes rows back to the places a partial read found
 * them, on top of that disagreement. The whole-record path is the one production runs without the flag, so the fence
 * never makes a tournament less writable than the flag being off. A lookup that fails counts as quarantined. The check
 * is made inside the tournament lock, before the read: a mutation that starts after the quarantine commits is whole.
 */

type Footprint = PhysicalFootprintRequest['footprint'];

export interface PartialFetch {
  tournamentId: string;
  tournamentRecords: Record<string, any>;
  serverUpdatedAt: Record<string, string>;
  basis: FootprintSaveBasis;
}

/**
 * This process's counts since it started. Each mutation on a tournament the partial path serves (flag on, one
 * tournament with a physical reader) lands in exactly one of `partial`, `wholeRecord`, `unsupported`, `fallback`,
 * `quarantined`, `sampledWhole` or `assertedWhole`; each `partial` read is then saved as exactly one of `saved`,
 * `refused` or `failed`. `narrowed`: saves that sent only the rows the notices named. `narrowingMisses`: saves with at
 * least one shadow miss; `missedRows`: the rows among them.
 *
 * `sampledWhole` and `assertedWhole` are the mutations the caller took off the partial path before it was asked
 * (`countWholeRecordByRequest`): the shadow sampler's, and an operator command's. Without them a tenth of the writes
 * at SHARD_SHADOW_SAMPLE_RATE=0.1, and every write made at the operator desk, were in no count at all.
 */
const stats = {
  partial: 0,
  saved: 0,
  refused: 0,
  failed: 0,
  narrowed: 0,
  narrowingMisses: 0,
  missedRows: 0,
  wholeRecord: 0,
  unsupported: 0,
  fallback: 0,
  quarantined: 0,
  sampledWhole: 0,
  assertedWhole: 0,
};

export type PartialShardMutationCounts = typeof stats;

/** Why a caller needs the whole record of a tournament that could have been read partly. */
export type WholeRecordReason = 'precondition' | 'sampled';

export function partialShardMutationStats(): PartialShardMutationCounts {
  return { ...stats };
}

/**
 * The operator's view of the counts (GET /admin/shard-drift, the load window): per process, so `pid` says which one,
 * with the settings that decide whether they can move at all.
 */
export function partialShardMutationSnapshot(env: Record<string, string | undefined> = process.env) {
  return {
    pid: process.pid,
    scope: 'process' as const,
    enabled: partialShardMutationsEnabled(env),
    narrowing: narrowedShardWrites(env),
    counts: partialShardMutationStats(),
  };
}

export function resetPartialShardMutationStats() {
  for (const key of Object.keys(stats)) stats[key] = 0;
}

export function partialShardMutationsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CFS_PARTIAL_SHARD_MUTATIONS === 'true';
}

/**
 * CFS_NARROWED_SHARD_WRITES: which rows a partial save sends. `on`: only the rows the mutation's notices named.
 * `shadow`: everything loaded, then what the database found had changed is checked against the notices, and any row
 * that changed without being named is logged as a miss. Anything else (the default): everything loaded.
 */
export function narrowedShardWrites(env: Record<string, string | undefined> = process.env): FootprintNarrowing {
  const value = env.CFS_NARROWED_SHARD_WRITES;
  return value === 'on' || value === 'shadow' ? value : 'off';
}

const DRAW_SHARDS = new Set(['shell', 'draw', 'participants', 'drawParticipants']);

/** The footprint the read asks for: the factory's, with the whole roster added. Undefined when it cannot be served. */
export function withRoster(footprint: Footprint): Footprint | undefined {
  const { shards, drawIds, eventIds } = footprint;
  if (!drawIds?.length) return undefined;
  if (!eventIds?.length && shards.every((shard) => DRAW_SHARDS.has(shard)))
    return { ...footprint, shards: ['shell', 'draw', 'drawParticipants'] };
  // one event's draws: the reader's eventDraws scope loads that event's draws and the roster
  return footprint;
}

/** Each method's drawId → eventId, as sent. Undefined when two methods disagree about a draw's event. */
function drawEventBindings(methods: any[]): Record<string, string> | undefined {
  const bindings: Record<string, string> = {};
  for (const { params } of methods) {
    if (!params?.drawId || !params.eventId) continue;
    if (bindings[params.drawId] && bindings[params.drawId] !== params.eventId) return undefined;
    bindings[params.drawId] = params.eventId;
  }
  return bindings;
}

/** The tournament and its reader, when the partial path serves this mutation at all: flag on, one tournament, a reader. */
function servedPartly({
  methods,
  tournamentIds,
  storage,
}: {
  methods: any[];
  tournamentIds: string[];
  storage: Pick<ITournamentStorage, 'readerForTournament'>;
}) {
  if (!partialShardMutationsEnabled() || tournamentIds.length !== 1 || !methods?.length) return undefined;
  const [tournamentId] = tournamentIds;
  const read = storage.readerForTournament?.(tournamentId);
  return read ? { tournamentId, read } : undefined;
}

/**
 * The caller needs the whole record whatever the footprint says: an operator command asserts a precondition on it
 * (`precondition`), or the shadow sampler compares against it (`sampled`). The partial path is then never asked, so
 * the mutation is counted here, and only where the partial path would have served it (the same test as
 * `fetchPartialForMutation` makes first). It changes nothing about which path the mutation takes.
 */
export function countWholeRecordByRequest({
  reason,
  methods,
  tournamentIds,
  storage,
}: {
  reason: WholeRecordReason;
  methods: any[];
  tournamentIds: string[];
  storage: Pick<ITournamentStorage, 'readerForTournament'>;
}) {
  const served = servedPartly({ methods, tournamentIds, storage });
  if (!served) return;
  stats[reason === 'sampled' ? 'sampledWhole' : 'assertedWhole'] += 1;
  writeEvidence(`${reason} ${served.tournamentId} ${methods.map(({ method }) => method).join(',')}`);
}

/**
 * Inside the lock, in place of the whole-record fetch. Undefined means: fetch the whole record. `methods` must be
 * final (references resolved from match_up_index), since the footprint is planned from them before anything is read.
 */
export async function fetchPartialForMutation({
  methods,
  tournamentIds,
  storage,
}: {
  methods: any[];
  tournamentIds: string[];
  storage: Pick<ITournamentStorage, 'readerForTournament' | 'shardDriftQuarantined'>;
}): Promise<PartialFetch | undefined> {
  const served = servedPartly({ methods, tournamentIds, storage });
  if (!served) return undefined;
  const { tournamentId, read } = served;

  const names = methods.map(({ method }) => method).join(',');
  if (await quarantined(storage, tournamentId)) {
    stats.quarantined += 1;
    writeEvidence(`quarantined ${tournamentId} ${names}`);
    return undefined;
  }
  let footprint: Footprint;
  try {
    footprint = tools.getMutationFootprint({ methods });
  } catch {
    stats.unsupported += 1;
    writeEvidence(`unsupported ${tournamentId} ${names} footprint-threw`);
    return undefined;
  }
  if (!footprint || footprint.tournament || footprint.wholeRecordMethods?.length) {
    stats.wholeRecord += 1;
    writeEvidence(`whole ${tournamentId} ${names}`);
    return undefined;
  }
  const request = withRoster(footprint);
  const drawEventIds = drawEventBindings(methods);
  if (!request || !drawEventIds) {
    stats.unsupported += 1;
    writeEvidence(`unsupported ${tournamentId} ${names} ${request ? 'draw-in-two-events' : 'no-draw'}`);
    return undefined;
  }

  const result: PhysicalFootprintRead = await read({ footprint: request, drawEventIds, authoritative: true });
  if (result.kind === 'fallback' || !result.loadedFootprint.shards.includes('participants')) {
    stats.fallback += 1;
    writeEvidence(`fallback ${tournamentId} ${names} ${result.kind === 'fallback' ? result.reason : 'no-roster'}`);
    return undefined;
  }
  stats.partial += 1;
  const tournamentRecord: any = result.tournamentRecord;
  return {
    tournamentId,
    tournamentRecords: { [tournamentId]: tournamentRecord },
    serverUpdatedAt: { [tournamentId]: result.previousServerUpdatedAt },
    basis: {
      parentRevision: result.parentRevision,
      drawLocations: result.drawLocations,
      eventIds: (tournamentRecord.events ?? []).map((event: any) => event.eventId),
      loadedFootprint: result.loadedFootprint,
      // CFS_SHARD_CACHE_WRITE_PATH: the save keeps these in the shard cache once the command commits
      ...(result.retainAfterSave && { retainAfterSave: result.retainAfterSave }),
    },
  };
}

/** The drift fence: true when the tournament is quarantined, or when that cannot be told. */
async function quarantined(storage: Pick<ITournamentStorage, 'shardDriftQuarantined'>, tournamentId: string) {
  if (!storage.shardDriftQuarantined) return false;
  try {
    return await storage.shardDriftQuarantined(tournamentId);
  } catch (error: any) {
    Logger.warn(
      `shard drift quarantine lookup failed for tournament ${tournamentId}; taking the whole-record path: ${error?.message}`,
      'ShardDriftFence',
    );
    return true;
  }
}

/**
 * Counts every partial save's outcome (`saved`, `refused`, `failed`, narrowing and misses) in `stats`, always.
 *
 * Evidence, test environments only. CFS_TEST_PARTIAL_MUTATION_LOG names a file that gets one line per partial save (`saved`,
 * `refused` or `failed`, then the tournamentId), and one per mutation that took the whole-record path instead and
 * why (`whole`, `unsupported` or `fallback`, the tournamentId, the methods, the reason), so a whole-stack run can show
 * that partial mutations happened, none was refused, and what kept the rest whole: a green run proves nothing if every
 * mutation quietly took the whole-record path. Ignored under NODE_ENV=production.
 */
export function recordPartialSaveEvidence(
  tournamentId: string,
  saved: FootprintSaveResult,
  env: Record<string, string | undefined> = process.env,
) {
  const outcome = saved.success ? 'saved' : saved.refused ? 'refused' : 'failed';
  const written = saved.written;
  stats[outcome] += 1;
  if (written?.mode === 'narrowed') stats.narrowed += 1;
  if (written?.misses?.length) {
    stats.narrowingMisses += 1;
    stats.missedRows += written.misses.length;
  }
  const detail = written
    ? ` ${written.mode} shell=${written.sent.shell ? 1 : 0} draws=${written.sent.draws}` +
      ` participants=${Number(written.sent.participants)} changed=${Number(written.changed.shell) + written.changed.drawIds.length + Number(written.changed.participants)}`
    : '';
  writeEvidence(`${outcome} ${tournamentId}${detail}`, env);
  if (written?.misses?.length) writeEvidence(`missed ${tournamentId} ${written.misses.join(',')}`, env);
}

function writeEvidence(line: string, env: Record<string, string | undefined> = process.env) {
  const file = env.CFS_TEST_PARTIAL_MUTATION_LOG;
  if (!file || env.NODE_ENV === 'production') return;
  appendFileSync(file, `${line}\n`);
}
