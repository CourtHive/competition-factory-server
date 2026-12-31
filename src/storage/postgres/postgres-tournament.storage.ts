import { configuredShardBodyCache, shardCacheWritePathEnabled } from './shardBodyCache';
import { footprintLocality } from 'src/modules/telemetry/footprintLocality';
import { registerShardBodyCache } from './shardCacheObservation';
import { readPhysicalFootprint } from './physicalFootprintReader';
import { physicalFootprintScope } from './physicalFootprintScope';
import { readTournamentRows } from './tournamentRows';
import { fetchPhysicalShellMetadata } from './physicalShellMetadata';
import { footprintRowsPayload, narrowingMisses } from './footprintWrite';
import { markRecordRevision } from './recordRevision';
import {
  ClaimResult,
  FootprintNarrowing,
  FootprintRowScope,
  FootprintSaveBasis,
  FootprintSaveResult,
  ITournamentStorage,
  PhysicalFootprintReader,
  StorageLayout,
  TournamentMetadata,
} from '../interfaces/tournament-storage.interface';
import { FENCED_BY_NEWER_OWNER, SUCCESS } from 'src/common/constants/app';
import { getTournamentRecords } from 'src/helpers/getTournamentRecords';
import { CFS_PROCESS_ID } from 'src/common/processIdentity';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { factoryConstants } from 'competition-factory';
import { afterCommandCommit, commandClient } from './commandTransaction';
import { PG_POOL } from './postgres.config';
import { Pool } from 'pg';

/**
 * `tournaments.updated_at` as the ISO string clients compare: `NOW()` at every save, so it moves on every
 * write whatever path made it. Reported as `serverUpdatedAt`, never as `updatedAt` — that name already
 * carries the record's own `data.updatedAt`, which almost no record has (P49), and clients deployed before
 * this field existed compare it against a local value that is absent: a real value there would read as
 * permanently stale to them.
 */
/**
 * `deleted_tournaments.deleted_by_user_id` is a UUID column, but key-authenticated callers carry a synthetic
 * principal (`provisioner:<id>`, `provider:<id>`) as their userId. Writing one is a type error that aborts the
 * delete, so only a real user id reaches the column; the principal stays in `deleted_by_email` and audit_log.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The caller's expectation for one tournament: undefined when it named none (an unconditional save). */
export function expectedFor(expected: Record<string, string | null> | undefined, tournamentId: string) {
  if (!expected || typeof expected !== 'object' || !(tournamentId in expected)) return undefined;
  return expected[tournamentId] ?? null;
}

// Postgres error codes for an object that does not exist: a database migration 081 has not reached.
const UNDEFINED_FUNCTION = '42883';
const UNDEFINED_TABLE = '42P01';

export const TOURNAMENT_CHANGED_SINCE_READ = 'Tournament changed since it was read';

const INSERT_TOURNAMENT = `INSERT INTO tournaments (tournament_id, provider_id, tournament_name, start_date, end_date, data, owner_epoch, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`;

const UPSERT_TOURNAMENT = `ON CONFLICT (tournament_id) DO UPDATE SET
         provider_id = EXCLUDED.provider_id,
         tournament_name = EXCLUDED.tournament_name,
         start_date = EXCLUDED.start_date,
         end_date = EXCLUDED.end_date,
         data = EXCLUDED.data,
         owner_epoch = EXCLUDED.owner_epoch,
         updated_at = NOW()
       WHERE tournaments.owner_epoch <= EXCLUDED.owner_epoch
       RETURNING updated_at`;

// `serverUpdatedAt` is the row's time to the millisecond (the driver drops the microseconds), so the row is compared
// truncated to the millisecond as well. Migration 079 moves every NOW() write on by at least a millisecond, so two
// writes never share one.
const UPDATE_TOURNAMENT_IF_UNCHANGED = `UPDATE tournaments SET
         provider_id = $2,
         tournament_name = $3,
         start_date = $4,
         end_date = $5,
         data = $6,
         owner_epoch = $7,
         updated_at = NOW()
       WHERE tournament_id = $1
         AND owner_epoch <= $7
         AND date_trunc('milliseconds', updated_at) = $8::timestamptz
       RETURNING updated_at`;

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

@Injectable()
export class PostgresTournamentStorage implements ITournamentStorage {
  private readonly logger = new Logger(PostgresTournamentStorage.name);

  // Per-tournament fence-rejection counter, driving the A2 throttled-log
  // milestones (1, 10, 100, 1000, then every 50th) and the recovery WARN.
  //
  // A4 — resets on restart, DELIBERATELY. Unlike the audit failure counters
  // (where a reset masks a chronic failure as a first failure), re-emitting the
  // loud line after a restart is the behaviour we want here: a fence rejection
  // means this process was deposed as owner while holding a record, which is
  // never routine and always warrants investigation. The map is empty in normal
  // operation — entries are created only by a rejection and dropped on recovery.
  private readonly fenceRejections = new Map<string, number>();
  /**
   * OWNERSHIP GRANTS (CFS_OWNER_EPOCH_GRANTS; Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §5, R1): the epoch this process
   * claimed for each tournament it has written. Empty while grants are off, when every save carries epoch 0.
   */
  private readonly grantedEpochs = new Map<string, number>();
  // When this process was last fenced on a tournament (performance.now()), until it claims the tournament again.
  private readonly deposedAt = new Map<string, number>();
  private readonly queuedRefusals = new Map<string, number>();

  private readonly physicalReaders = new Map<string, PhysicalFootprintReader>();
  // `*` in CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS, where it is accepted (physicalFootprintScope.ts): a reader for every
  // tournament.
  private physicalReadersForAll = false;
  private physicalReaderCache: ReturnType<typeof configuredShardBodyCache>;
  // The one worker-local shard cache every physical reader of this adapter shares, if any.
  private shardCache: ReturnType<typeof configuredShardBodyCache>;
  // CFS_SHARD_CACHE_WRITE_PATH: a mutation's locked fetch may reuse validated bodies from shardCache.
  private shardCacheWritePath = false;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    if (process.env.CFS_PHYSICAL_FOOTPRINT_READS !== 'true') return;
    const cache = configuredShardBodyCache();
    if (cache) registerShardBodyCache(pool, cache);
    this.shardCache = cache;
    this.shardCacheWritePath = !!cache && shardCacheWritePathEnabled();
    const scope = physicalFootprintScope();
    if (scope.everyRefused)
      this.logger.error('CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=* is refused in production: name the tournaments');
    for (const tournamentId of scope.tournamentIds)
      this.physicalReaders.set(tournamentId, this.physicalReader(tournamentId, cache));
    if (!scope.every) return;
    this.physicalReadersForAll = true;
    this.physicalReaderCache = cache;
    // Said once where it is the exception: a production build that reads every tournament partly.
    if (process.env.NODE_ENV === 'production')
      this.logger.log(
        'CFS_PHYSICAL_FOOTPRINT_TOURNAMENT_IDS=*: every tournament is read partly (APP_MODE=development)',
      );
  }

  private physicalReader(tournamentId: string, cache: ReturnType<typeof configuredShardBodyCache>) {
    const reader: PhysicalFootprintReader = async (request) => {
      const bound = { ...request, tournamentId };
      const read = !cache
        ? await readPhysicalFootprint(this.pool, bound)
        : this.shardCacheWritePath
          ? await readPhysicalFootprint(this.pool, bound, cache, { writePath: true })
          : await readPhysicalFootprint(this.pool, bound, cache);
      if (read.kind === 'partial') markRecordRevision(read.tournamentRecord, tournamentId, read.parentRevision);
      return read;
    };
    return reader;
  }

  readerForTournament(tournamentId: string) {
    const reader = this.physicalReaders.get(tournamentId);
    if (reader || !this.physicalReadersForAll || !tournamentId) return reader;
    return this.physicalReader(tournamentId, this.physicalReaderCache);
  }

  /**
   * An open drift quarantine (migration 081; src/modules/shard-drift), read where the caller's command reads. Inside a
   * command transaction the lookup runs under a savepoint, sent with it as one round trip, so a lookup that fails
   * leaves the command's transaction usable for the whole-record read the fence then takes. A database without 081
   * (the function or table absent) holds no quarantine, and says so; any other failure is thrown for the fence to
   * count as quarantined.
   */
  async shardDriftQuarantined(tournamentId: string): Promise<boolean> {
    const client = commandClient(this.pool);
    try {
      if (!client) {
        const { rows } = await this.pool.query('SELECT shard_drift_quarantined($1) AS quarantined', [tournamentId]);
        return rows[0]?.quarantined === true;
      }
      const results: any = await client.query(
        `SAVEPOINT shard_drift_fence; SELECT shard_drift_quarantined(${client.escapeLiteral(tournamentId)}) AS quarantined;
         RELEASE SAVEPOINT shard_drift_fence`,
      );
      return results[1]?.rows?.[0]?.quarantined === true;
    } catch (error: any) {
      if (client)
        await client
          .query('ROLLBACK TO SAVEPOINT shard_drift_fence; RELEASE SAVEPOINT shard_drift_fence')
          .catch(() => undefined);
      if (error?.code === UNDEFINED_FUNCTION || error?.code === UNDEFINED_TABLE) return false;
      throw error;
    }
  }

  async findTournamentRecord({ tournamentId }: { tournamentId: string }) {
    const [row] = await readTournamentRows(commandClient(this.pool) ?? this.pool, [tournamentId]);
    if (!row) return { error: 'Tournament not found' };
    return { tournamentRecord: row.data };
  }

  async fetchTournamentRecords(params: { tournamentIds?: string[]; tournamentId?: string; captureRevision?: boolean }) {
    if (!params) return { error: { message: 'No params provided' } };

    const tournamentIds =
      (params?.tournamentIds?.length && params.tournamentIds) ||
      [params?.tournamentId].filter((id): id is string => Boolean(id));

    if (!tournamentIds.length) {
      return { error: factoryConstants.errorConditionConstants.MISSING_TOURNAMENT_RECORD };
    }

    const rows = await readTournamentRows(commandClient(this.pool) ?? this.pool, tournamentIds);

    const tournamentRecords: Record<string, any> = {};
    const serverUpdatedAt: Record<string, string> = {};
    for (const row of rows) {
      if (params.captureRevision === true) markRecordRevision(row.data, row.tournament_id, row.record_revision);
      tournamentRecords[row.tournament_id] = row.data;
      serverUpdatedAt[row.tournament_id] = toIso(row.updated_at);
    }

    const fetched = rows.length;
    const notFound = tournamentIds.length - fetched;

    if (!fetched) return { error: factoryConstants.errorConditionConstants.MISSING_TOURNAMENT_RECORD };

    return { ...SUCCESS, tournamentRecords, serverUpdatedAt, fetched, notFound };
  }

  async fetchTournamentUpdatedAt({ tournamentId }: { tournamentId?: string }) {
    if (!tournamentId) {
      return { error: factoryConstants.errorConditionConstants.MISSING_TOURNAMENT_RECORD };
    }

    const [metadata] = await this.fetchTournamentMetadata([tournamentId]);
    if (!metadata) return { error: factoryConstants.errorConditionConstants.MISSING_TOURNAMENT_RECORD };
    return { ...SUCCESS, ...metadata };
  }

  async fetchTournamentMetadata(tournamentIds: string[]): Promise<TournamentMetadata[]> {
    if (tournamentIds.length === 1 && this.readerForTournament(tournamentIds[0])) {
      return fetchPhysicalShellMetadata(this.pool, tournamentIds, (ids) => this.fetchDocumentMetadata(ids));
    }
    return this.fetchDocumentMetadata(tournamentIds);
  }

  private async fetchDocumentMetadata(tournamentIds: string[]): Promise<TournamentMetadata[]> {
    // Project only the few fields needed — Postgres extracts them server-side so
    // the full `data` JSONB blob is never transferred.
    const result = await (commandClient(this.pool) ?? this.pool).query(
      `SELECT tournament_id,
              shell->>'updatedAt' AS updated_at,
              updated_at AS row_updated_at,
              shell->'parentOrganisation'->>'organisationId' AS provider_id,
              shell->'extensions' AS extensions
         FROM tournaments, tournament_shell(tournament_id, data) AS shell
        WHERE tournament_id = ANY($1::text[])`,
      [tournamentIds],
    );

    return result.rows.map((row) => ({
      tournamentId: row.tournament_id,
      updatedAt: row.updated_at,
      serverUpdatedAt: toIso(row.row_updated_at),
      providerId: row.provider_id,
      extensions: row.extensions ?? [],
    }));
  }

  /**
   * Persist one tournament record, guarded by the `owner_epoch` fencing token.
   *
   * The `WHERE tournaments.owner_epoch <= EXCLUDED.owner_epoch` clause on the
   * DO UPDATE branch is the entire safety mechanism: a writer deposed by an
   * ownership handoff carries a lower epoch than the row and affects zero rows,
   * atomically, without needing to know it was deposed. `rowCount === 0` on a
   * conflict therefore means FENCED, not "nothing to do".
   *
   * `ownerEpoch` defaults to 0 rather than being optional-and-bypassed (A3):
   * there is no code path in which a missing epoch permits an unguarded write.
   *
   * CONDITIONAL. With `expectedServerUpdatedAt` (a `serverUpdatedAt` the caller read, or null for "must not exist
   * yet") the write happens only if the row is still exactly that, decided by the same statement that writes, so a
   * write from another process between the caller's check and this write is never overwritten. An expected time is a
   * plain UPDATE (a row deleted since is not recreated); null is an INSERT that does nothing on an existing row. The
   * same statement serves both layouts: on a sharded tournament the shard triggers take `data` into the shards only
   * when the row is actually written. Nothing written: the row is read again to say fenced or changed.
   */
  async saveTournamentRecord({
    tournamentRecord,
    ownerEpoch,
    expectedServerUpdatedAt,
  }: {
    tournamentRecord: any;
    ownerEpoch?: number;
    expectedServerUpdatedAt?: string | null;
  }) {
    const key = tournamentRecord?.tournamentId;
    if (!key) return { error: 'Invalid tournamentRecord' };
    const epoch = await this.epochFor(key, ownerEpoch);

    const providerId = tournamentRecord.parentOrganisation?.organisationId ?? null;
    const tournamentName = tournamentRecord.tournamentName ?? null;
    const startDate = tournamentRecord.startDate ?? null;
    const endDate = tournamentRecord.endDate ?? null;

    // Serialised once here and its length returned to the caller. The byte size
    // of the document is the central measurement for the load profile (Stage 0)
    // — re-stringifying to measure it would double the exact cost being
    // measured, which is self-defeating for a performance instrument.
    const serialized = JSON.stringify(tournamentRecord);

    const values = [key, providerId, tournamentName, startDate, endDate, serialized, epoch];
    const client = commandClient(this.pool) ?? this.pool;
    let result;
    if (expectedServerUpdatedAt === undefined) {
      result = await client.query(`${INSERT_TOURNAMENT} ${UPSERT_TOURNAMENT}`, values);
    } else if (expectedServerUpdatedAt === null) {
      result = await client.query(
        `${INSERT_TOURNAMENT} ON CONFLICT (tournament_id) DO NOTHING RETURNING updated_at`,
        values,
      );
    } else {
      result = await client.query(UPDATE_TOURNAMENT_IF_UNCHANGED, [...values, expectedServerUpdatedAt]);
    }

    if (!result.rowCount) {
      if (expectedServerUpdatedAt === undefined) return this.recordFenceRejection(key, epoch);
      return this.unwrittenConditionalSave(key, epoch, expectedServerUpdatedAt);
    }

    if (footprintLocality) {
      // The existing serialization's UTF-16 length is available without scanning the document again.
      const codeUnits = serialized.length;
      const committed = async () => footprintLocality?.observeCommit(key, 'save', codeUnits);
      if (commandClient(this.pool)) await afterCommandCommit(committed);
      else await committed();
    }
    this.recordFenceRecovery(key);
    const writtenAt = result.rows?.[0]?.updated_at;
    return { ...SUCCESS, bytes: serialized.length, ...(writtenAt && { serverUpdatedAt: toIso(writtenAt) }) };
  }

  /** Why a conditional save wrote nothing: the row's owner moved on (fenced), or the row is not what the caller read. */
  private async unwrittenConditionalSave(tournamentId: string, epoch: number, expected: string | null) {
    const {
      rows: [row],
    } = await (commandClient(this.pool) ?? this.pool).query(
      'SELECT owner_epoch::text AS owner_epoch, updated_at FROM tournaments WHERE tournament_id = $1',
      [tournamentId],
    );
    if (row && Number(row.owner_epoch) > epoch) return this.recordFenceRejection(tournamentId, epoch);
    return {
      error: TOURNAMENT_CHANGED_SINCE_READ,
      conflict: true,
      tournamentId,
      expectedServerUpdatedAt: expected,
      serverUpdatedAt: row ? toIso(row.updated_at) : null,
    };
  }

  /**
   * Save what an authoritative partial read loaded (migration 071): the shell, draws and participants to the rows they
   * came from. The same `owner_epoch` fence as the whole-record save, plus the read's revision as a compare-and-swap.
   * One statement: atomic alone, and part of the command transaction when there is one.
   *
   * `narrowing` decides which rows are sent. `off` (or no scope): everything loaded. `on`: only the rows the notices
   * named (`scope`). `shadow`: everything loaded, and the database's account of what changed is compared with the
   * notices; a row that changed but was not named is a miss, reported in `written.misses` and logged.
   */
  async saveTournamentFootprint({
    tournamentRecord,
    basis,
    ownerEpoch,
    scope,
    narrowing = 'off',
  }: {
    tournamentRecord: any;
    basis: FootprintSaveBasis;
    ownerEpoch?: number;
    scope?: FootprintRowScope;
    narrowing?: FootprintNarrowing;
  }): Promise<FootprintSaveResult> {
    const key = tournamentRecord?.tournamentId;
    const narrowed = narrowing === 'on' && scope && !scope.full;
    const payload = footprintRowsPayload(tournamentRecord, basis, narrowed ? scope : undefined);
    if ('refused' in payload) {
      this.logger.error(`partial save refused for tournament ${key}: ${payload.refused}. Nothing was written.`);
      return { error: `Partial save refused: ${payload.refused}`, refused: payload.refused };
    }

    const shell = payload.shell && JSON.stringify(payload.shell);
    const draws = JSON.stringify(payload.draws);
    const participants = payload.participants && JSON.stringify(payload.participants);
    const epoch = await this.epochFor(key, ownerEpoch);
    const {
      rows: [row],
    } = await (commandClient(this.pool) ?? this.pool).query(
      'SELECT outcome, written_at, changed FROM write_tournament_rows($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)',
      [key, basis.parentRevision, epoch, shell, draws, participants],
    );

    if (row?.outcome === 'fenced') return this.recordFenceRejection(key, epoch);
    if (row?.outcome !== 'written') {
      this.logger.warn(`partial save of tournament ${key} not written (${row?.outcome}): the row moved since the read`);
      return { error: 'Could not persist tournament record', retryable: true };
    }
    this.recordFenceRecovery(key);

    const changed = {
      shell: !!row.changed?.shell,
      draws: row.changed?.draws ?? [],
      participants: !!row.changed?.participants,
    };
    // SHARD CACHE WRITE PATH: the bodies the read transferred, kept once this command commits (immediately when it has
    // no transaction: this statement has committed), except the rows this save changed.
    const retain = basis.retainAfterSave;
    if (retain)
      await afterCommandCommit(async () =>
        retain.retain({ shell: changed.shell, drawIds: changed.draws, participants: changed.participants }),
      );
    const misses = narrowing === 'shadow' && scope ? narrowingMisses(scope, changed) : undefined;
    if (misses?.length)
      this.logger.error(`narrowed-write shadow miss for tournament ${key}: ${misses.join(', ')} changed but not named`);
    return {
      ...SUCCESS,
      bytes: (shell?.length ?? 0) + draws.length + (participants?.length ?? 0),
      serverUpdatedAt: toIso(row.written_at),
      written: {
        mode: narrowed ? 'narrowed' : 'full',
        ...(!narrowed && { fullReason: scope?.full ? scope.fullReason : `narrowing ${narrowing}` }),
        sent: { shell: !!shell, draws: payload.draws.length, participants: !!participants },
        changed: { shell: changed.shell, drawIds: changed.draws, participants: changed.participants },
        ...(misses && { misses }),
      },
    };
  }

  /**
   * A2 — a fence rejection must never be a silent no-op. Counts per tournament,
   * emits ERROR at milestones and DEBUG between them, and returns the distinct
   * FENCED error so callers can tell "you were deposed" (discard and
   * re-resolve) from "the write failed" (retryable).
   */
  private recordFenceRejection(tournamentId: string, ownerEpoch: number) {
    // Deposed: forget the grant. A later write claims again, after re-reading the record it writes; a command that was
    // already queued when this happened is refused instead (claimTournaments).
    this.grantedEpochs.delete(tournamentId);
    this.deposedAt.set(tournamentId, performance.now());
    const count = (this.fenceRejections.get(tournamentId) ?? 0) + 1;
    this.fenceRejections.set(tournamentId, count);

    const isMilestone = count === 1 || count === 10 || count === 100 || count === 1000 || count % 50 === 0;
    const message =
      `FENCED (${count}x): save for tournament ${tournamentId} rejected — this process holds epoch ` +
      `${ownerEpoch} but the row has advanced beyond it. The in-hand record is stale; it must be ` +
      `discarded, not retried.`;
    if (isMilestone) this.logger.error(message);
    else this.logger.debug(message);

    return { error: FENCED_BY_NEWER_OWNER, fenced: true, tournamentId };
  }

  /**
   * Claim ownership of tournaments before they are read for a write. A claim made at save time would leave a window:
   * another process's write committed between this process's read and its claim would be in neither the read nor
   * fenced, and the save would replace it. Claiming first closes it: every write committed after the claim is fenced,
   * and every write committed before it is in the read. A no-op with grants off, or for a tournament already held.
   */
  async claimTournaments(tournamentIds: string[], { receivedAt }: { receivedAt?: number } = {}): Promise<ClaimResult> {
    const ids = [...new Set(tournamentIds)].filter(Boolean);
    // A command that arrived before this process was deposed was routed here under the old placement: claiming for it
    // would fence the new owner, whose next command would claim back, and the two would trade the tournament until
    // this queue drained. Refuse the whole command, claiming nothing; a tie goes to the resend.
    if (receivedAt !== undefined && process.env.CFS_OWNER_EPOCH_GRANTS === 'true') {
      const refused = ids.filter(
        (id) => !this.grantedEpochs.has(id) && receivedAt <= (this.deposedAt.get(id) ?? -Infinity),
      );
      if (refused.length) {
        for (const id of refused) this.recordQueuedRefusal(id);
        return { refused };
      }
    }
    for (const tournamentId of ids) {
      await this.epochFor(tournamentId);
      this.deposedAt.delete(tournamentId);
      this.queuedRefusals.delete(tournamentId);
    }
    return {};
  }

  /** Counts commands refused after a deposition, logged at the same milestones as fence rejections. */
  private recordQueuedRefusal(tournamentId: string) {
    const count = (this.queuedRefusals.get(tournamentId) ?? 0) + 1;
    this.queuedRefusals.set(tournamentId, count);
    const isMilestone = count === 1 || count === 10 || count === 100 || count === 1000 || count % 50 === 0;
    const message =
      `DEPOSED (${count}x): refused a command for tournament ${tournamentId} queued before this process was fenced; ` +
      `it is answered as fenced and resent to the current owner`;
    if (isMilestone) this.logger.warn(message);
    else this.logger.debug(message);
  }

  /**
   * The fencing token a save carries. An explicit `ownerEpoch` wins. Otherwise, with CFS_OWNER_EPOCH_GRANTS off (the
   * default) it is 0, exactly as before grants existed. With grants on, the first write of a tournament by this process
   * CLAIMS it: `owner_epoch + 1` on the tournaments row, so every other process's later save at a lower epoch is fenced
   * (migration 042), and the epoch is kept for this process's later saves. The claim also records this process as the
   * owner (`owner_process`, migration 078), which the router reads to keep the tournament here.
   *
   * The claim runs on its own connection and commits at once, never inside the caller's transaction: a claim rolled
   * back with a failed save would let a second process claim the same epoch, and two owners at one epoch fence
   * nothing. A tournament with no row yet is created at epoch 0 and claimed by its next write. Turn grants on only for a
   * whole deployment, with routing that sends each tournament to one process: the first claim fences every writer still
   * at epoch 0, and two processes that both receive a tournament's writes take it from each other on every write.
   */
  private async epochFor(tournamentId: string, explicit?: number): Promise<number> {
    if (explicit !== undefined) return explicit;
    if (process.env.CFS_OWNER_EPOCH_GRANTS !== 'true') return 0;
    const held = this.grantedEpochs.get(tournamentId);
    if (held !== undefined) return held;
    const {
      rows: [claimed],
    } = await this.pool.query<{ owner_epoch: string }>(
      'UPDATE tournaments SET owner_epoch = owner_epoch + 1, owner_process = $2 WHERE tournament_id = $1 RETURNING owner_epoch::text',
      [tournamentId, CFS_PROCESS_ID],
    );
    if (!claimed) return 0;
    const epoch = Number(claimed.owner_epoch);
    this.grantedEpochs.set(tournamentId, epoch);
    this.logger.log(`claimed tournament ${tournamentId} at owner epoch ${epoch}`);
    return epoch;
  }

  /** A2 — surface the first success after one or more fence rejections. */
  private recordFenceRecovery(tournamentId: string): void {
    const previous = this.fenceRejections.get(tournamentId);
    if (!previous) return;
    this.fenceRejections.delete(tournamentId);
    this.logger.warn(`Fenced writes for tournament ${tournamentId} recovered after ${previous} rejection(s)`);
  }

  async saveTournamentRecords(params: {
    tournamentRecords?: Record<string, any>;
    tournamentRecord?: any;
    ownerEpoch?: number;
    expectedServerUpdatedAt?: Record<string, string | null>;
  }) {
    const tournamentRecords = getTournamentRecords(params);
    const bytes: Record<string, number> = {};
    const serverUpdatedAt: Record<string, string> = {};

    for (const tournamentId of Object.keys(tournamentRecords)) {
      const result: any = await this.saveTournamentRecord({
        tournamentRecord: tournamentRecords[tournamentId],
        ownerEpoch: params?.ownerEpoch,
        expectedServerUpdatedAt: expectedFor(params?.expectedServerUpdatedAt, tournamentId),
      });
      if (result.error) return result;
      bytes[tournamentId] = result.bytes ?? 0;
      if (result.serverUpdatedAt) serverUpdatedAt[tournamentId] = result.serverUpdatedAt;
    }

    return { ...SUCCESS, bytes, serverUpdatedAt };
  }

  async findUnreadableTournamentRow({ tournamentId }: { tournamentId: string }) {
    const { rows } = await (commandClient(this.pool) ?? this.pool).query(
      `SELECT t.provider_id, t.start_date::text AS start_date, t.end_date::text AS end_date
         FROM tournaments t
        WHERE t.tournament_id = $1 AND t.data IS NULL
          AND NOT EXISTS (SELECT 1 FROM tournament_shells s WHERE s.tournament_id = t.tournament_id)`,
      [tournamentId],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      providerId: row.provider_id ?? undefined,
      startDate: row.start_date ?? undefined,
      endDate: row.end_date ?? undefined,
    };
  }

  async removeTournamentRecords(params: { tournamentIds?: string[]; tournamentId?: string }) {
    const tournamentIds = params?.tournamentIds ?? [params?.tournamentId].filter(Boolean);

    const result = await (commandClient(this.pool) ?? this.pool).query(
      `DELETE FROM tournaments WHERE tournament_id = ANY($1)${footprintLocality ? ' RETURNING tournament_id' : ''}`,
      [tournamentIds],
    );
    // Revision validation already keeps a deleted tournament's bodies from being served; this frees their bytes now
    // instead of leaving them to age out of the LRU. A rolled-back delete only costs the next read a cold load.
    for (const tournamentId of tournamentIds) if (tournamentId) this.shardCache?.evictTournament(tournamentId);

    if (footprintLocality && result.rowCount) {
      const committed = async () => {
        for (const row of result.rows) footprintLocality?.observeCommit(row.tournament_id, 'delete');
      };
      if (commandClient(this.pool)) await afterCommandCommit(committed);
      else await committed();
    }
    return { ...SUCCESS, removed: result.rowCount ?? 0 };
  }

  async archiveTournamentRecord({
    tournamentRecord,
    deletedByUserId,
    deletedByEmail,
  }: {
    tournamentRecord: any;
    deletedByUserId?: string;
    deletedByEmail?: string;
  }) {
    const key = tournamentRecord?.tournamentId;
    if (!key) return { error: 'Invalid tournamentRecord' };

    const providerId = tournamentRecord.parentOrganisation?.organisationId ?? null;
    const tournamentName = tournamentRecord.tournamentName ?? null;
    const startDate = tournamentRecord.startDate ?? null;
    const endDate = tournamentRecord.endDate ?? null;

    await (commandClient(this.pool) ?? this.pool).query(
      `INSERT INTO deleted_tournaments
         (tournament_id, provider_id, tournament_name, start_date, end_date, data, deleted_by_user_id, deleted_by_email)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        key,
        providerId,
        tournamentName,
        startDate,
        endDate,
        JSON.stringify(tournamentRecord),
        deletedByUserId && UUID_RE.test(deletedByUserId) ? deletedByUserId : null,
        deletedByEmail ?? null,
      ],
    );

    return { ...SUCCESS };
  }

  async listTournamentIds(): Promise<string[]> {
    const result = await (commandClient(this.pool) ?? this.pool).query(
      'SELECT tournament_id FROM tournaments ORDER BY tournament_id',
    );
    return result.rows.map((row) => row.tournament_id);
  }

  async fetchStorageLayouts({ tournamentIds }: { tournamentIds: string[] }): Promise<Record<string, StorageLayout>> {
    const layouts: Record<string, StorageLayout> = Object.fromEntries(tournamentIds.map((id) => [id, 'document']));
    if (!tournamentIds.length) return layouts;
    const result = await (commandClient(this.pool) ?? this.pool).query(
      'SELECT tournament_id, layout FROM tournament_storage_layout WHERE tournament_id = ANY($1)',
      [tournamentIds],
    );
    for (const row of result.rows) layouts[row.tournament_id] = row.layout;
    return layouts;
  }

  async fetchStoredDrawIds({ tournamentIds }: { tournamentIds: string[] }): Promise<Record<string, string[]>> {
    const drawIds: Record<string, string[]> = {};
    if (!tournamentIds?.length) return drawIds;
    // A document's drawIds from its `data` (`lax`: an `events` or `drawDefinitions` that is not an array yields
    // nothing rather than an error); a tournament whose shards are its record, from its draw rows.
    const result = await (commandClient(this.pool) ?? this.pool).query(
      `SELECT t.tournament_id,
              COALESCE(array_agg(d.draw_id) FILTER (WHERE d.draw_id IS NOT NULL), '{}') AS draw_ids
         FROM tournaments t
         LEFT JOIN LATERAL (
           SELECT jsonb_path_query(t.data, 'lax $.events[*].drawDefinitions[*].drawId') #>> '{}' AS draw_id
            WHERE t.data IS NOT NULL
           UNION ALL
           SELECT r.draw_id FROM draw_definitions r
            WHERE t.data IS NULL AND r.tournament_id = t.tournament_id
         ) d ON TRUE
        WHERE t.tournament_id = ANY($1)
        GROUP BY t.tournament_id`,
      [tournamentIds],
    );
    for (const row of result.rows) drawIds[row.tournament_id] = row.draw_ids;
    return drawIds;
  }

  async fetchMatchUpDraws({
    tournamentId,
    matchUpIds,
  }: {
    tournamentId: string;
    matchUpIds: string[];
  }): Promise<Record<string, { drawId: string; eventId?: string }>> {
    const draws: Record<string, { drawId: string; eventId?: string }> = {};
    if (!tournamentId || !matchUpIds.length) return draws;
    // only while the tournament is sharded: the trigger maintains the index for those alone
    const result = await (commandClient(this.pool) ?? this.pool).query(
      `SELECT m.match_up_id, m.draw_id, m.event_id
         FROM match_up_index m
         JOIN tournament_storage_layout l ON l.tournament_id = m.tournament_id AND l.layout = 'sharded'
        WHERE m.tournament_id = $1 AND m.match_up_id = ANY($2) AND m.draw_id IS NOT NULL`,
      [tournamentId, matchUpIds],
    );
    for (const row of result.rows) {
      draws[row.match_up_id] = { drawId: row.draw_id, ...(row.event_id ? { eventId: row.event_id } : {}) };
    }
    return draws;
  }
}
