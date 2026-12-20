import type { Tournament, tools } from 'competition-factory';

export const TOURNAMENT_STORAGE = Symbol('TOURNAMENT_STORAGE');

/**
 * How a tournament's record is stored. `document` is the one-row-per-tournament `tournaments.data` and is the default
 * and always-supported layout; `sharded` (a shell row, one participants row and one row per draw; migration 071) is optional and
 * per tournament. A tournament with no layout row is in `document`.
 */
export type StorageLayout = 'document' | 'sharded';

export interface TournamentMetadata {
  tournamentId: string;
  providerId?: string;
  extensions: any[];
  updatedAt?: string;
  serverUpdatedAt: string;
}

type Footprint = Parameters<typeof tools.reduceRecordToFootprint>[0]['footprint'];
export interface PhysicalFootprintRequest {
  tournamentId: string;
  footprint: Footprint;
  /** Supply explicit bindings from the directives. Factory aggregate footprints retain ID sets only. */
  drawEventIds?: Readonly<Record<string, string>>;
  /**
   * For a read a mutation will save back (`saveTournamentFootprint`): only a tournament whose shards are its record
   * (068: `data` NULL) is read. Never from the shared body cache, unless CFS_SHARD_CACHE_WRITE_PATH is on, and then
   * only bodies validated in the same statement and never kept until the save commits. Anything else falls back.
   */
  authoritative?: boolean;
}

/** Where a loaded draw's row is: its event's position in the shell, and its own position in that event. */
export interface DrawLocation {
  eventId: string;
  eventOrd: number;
  ord: number;
}

export type PhysicalFootprintRead =
  | {
      kind: 'partial';
      tournamentRecord: Tournament;
      loadedFootprint: Footprint;
      /** Internal CAS operand from the same snapshot as the shards. Never pass a partial record to a whole-record save. */
      parentRevision: string;
      previousServerUpdatedAt: string;
      /** By drawId: the row each loaded draw came from, where a partial save writes it back. */
      drawLocations: Record<string, DrawLocation>;
      /** A write-path read through the shard cache only: what it transferred, kept once its save commits. */
      retainAfterSave?: ShardBodiesAfterSave;
    }
  | { kind: 'fallback'; reason: 'unsupported-footprint' | 'missing-shards-or-layout' | 'invalid-shards' };

/**
 * The bodies a write-path read (CFS_SHARD_CACHE_WRITE_PATH) took from PostgreSQL, each a committed row version. The
 * save that follows hands over what it changed once the command has committed; the rest are kept in the shard cache.
 */
export interface ShardBodiesAfterSave {
  retain(changed: { shell: boolean; drawIds: readonly string[]; participants: boolean }): void;
}

/** What a partial save needs from the read it follows: taken at the read, before the mutation changes the record. */
export interface FootprintSaveBasis {
  parentRevision: string;
  drawLocations: Record<string, DrawLocation>;
  /** The shell's events as read, in order: a draw row is keyed by its event's position. */
  eventIds: string[];
  loadedFootprint: Footprint;
  /** From the read (`retainAfterSave`): kept in the shard cache after a written save commits. */
  retainAfterSave?: ShardBodiesAfterSave;
}

export interface FootprintSaveResult {
  success?: boolean;
  error?: any;
  /** Deposed by a newer owner: discard, do not retry (as for a whole-record save). */
  fenced?: boolean;
  /** Not saved, and safe to send again: the row moved since the read, or is no longer the shards' record. */
  retryable?: boolean;
  /** The mutated record does not fit the rows it was read from. Nothing was written. */
  refused?: string;
  bytes?: number;
  serverUpdatedAt?: string;
  /** What the save wrote, and what the database found had changed (migration 071). */
  written?: FootprintWriteReport;
}

/** The notices' account of what changed (helpers/writeScope.ts), as much of it as the save needs. */
export interface FootprintRowScope {
  full: boolean;
  fullReason?: string;
  shell: boolean;
  allDraws: boolean;
  drawIds: ReadonlySet<string>;
  wholeRoster: boolean;
  participantIds: ReadonlySet<string>;
}

/**
 * Which rows a partial save sends. `off`: everything loaded. `on`: only what the notices named. `shadow`: everything
 * loaded, then the database's account of what changed is checked against the notices.
 */
export type FootprintNarrowing = 'off' | 'shadow' | 'on';

/** The rows a footprint save sent, and the rows among them that differed from what was stored. */
export interface FootprintWriteReport {
  /** `narrowed`: only the rows the notices named; `full`: everything loaded (narrowing off, in shadow, or refused). */
  mode: 'full' | 'narrowed';
  /** Why a save that could have been narrowed was not. */
  fullReason?: string;
  /** `participants`: whether the participants row (one row, whole) was sent, or found changed. */
  sent: { shell: boolean; draws: number; participants: boolean };
  changed: { shell: boolean; drawIds: string[]; participants: boolean };
  /** Shadow only: rows that changed but that the notices did not name. Empty when narrowing would have been right. */
  misses?: string[];
}

export type PhysicalFootprintReader = (
  request: Omit<PhysicalFootprintRequest, 'tournamentId'>,
) => Promise<PhysicalFootprintRead>;

/** claimTournaments' answer: the tournaments refused because this process was deposed after the command arrived. */
export interface ClaimResult {
  refused?: string[];
}

export interface ITournamentStorage {
  /** Present only for an opted-in tournament. A fallback result requires a whole-record read. */
  readerForTournament?(tournamentId: string): PhysicalFootprintReader | undefined;
  /**
   * Whether the drift sentinel has quarantined this tournament (migration 081): an open row in
   * `shard_drift_quarantine`. While it has, a mutation takes the whole-record path instead of a partial save.
   */
  shardDriftQuarantined?(tournamentId: string): Promise<boolean>;
  /**
   * Take ownership of these tournaments BEFORE reading them for a write (CFS_OWNER_EPOCH_GRANTS; a no-op when grants
   * are off). A write committed by another process after the claim is fenced; one committed before it is in the read.
   * Called inside the tournament lock and outside any command transaction.
   *
   * `receivedAt` (performance.now() when the command arrived, before it waited for the lock) lets a deposed process
   * refuse the commands it queued before it was fenced: they were routed to it under the old placement, and claiming
   * for them would take the tournament back from the new owner (the ownership bounce). Nothing is claimed for a refused
   * command; the caller answers it as fenced, and the client's resend goes to the owner placement now names. A command
   * that arrives after the fence claims as usual (placement moved the tournament back). Without `receivedAt` (an admin
   * move) nothing is refused.
   */
  claimTournaments?(tournamentIds: string[], options?: { receivedAt?: number }): Promise<ClaimResult | void>;

  /**
   * Save a tournament read partly by an authoritative `readerForTournament` read: its shell, the draws it loaded and
   * its roster (migration 070), or only the rows its notices named (`narrowing`). Fenced like a whole-record save, and refused unless the row is still at the read's
   * revision. Never pass a partial record to `saveTournamentRecord`.
   */
  saveTournamentFootprint?(params: {
    tournamentRecord: any;
    basis: FootprintSaveBasis;
    ownerEpoch?: number;
    scope?: FootprintRowScope;
    narrowing?: FootprintNarrowing;
  }): Promise<FootprintSaveResult>;

  fetchTournamentMetadata(tournamentIds: string[]): Promise<TournamentMetadata[]>;

  /**
   * A tournaments row whose record cannot be read: `data` NULL and no shell (the drift view reports these). Its own
   * columns, so it can still be authorized, archived and deleted. Undefined when the row is absent or readable.
   */
  findUnreadableTournamentRow?(params: {
    tournamentId: string;
  }): Promise<{ providerId?: string; startDate?: string; endDate?: string } | undefined>;

  findTournamentRecord(params: { tournamentId: string }): Promise<{ tournamentRecord?: any; error?: string }>;

  /**
   * Every call returns objects that no other caller holds: never a cached or shared instance.
   * `executionQueue` mutates them in place, without a copy, on that guarantee.
   */
  fetchTournamentRecords(params: {
    tournamentIds?: string[];
    tournamentId?: string;
    captureRevision?: boolean;
  }): Promise<{
    success?: boolean;
    tournamentRecords?: Record<string, any>;
    /** Per tournament, when its row was last written (`tournaments.updated_at`). See P49. */
    serverUpdatedAt?: Record<string, string>;
    fetched?: number;
    notFound?: number;
    error?: any;
  }>;

  /**
   * Lightweight staleness probe — returns only a tournament's `updatedAt`
   * (plus the minimal fields the access gates need) without loading the full
   * record. `providerId` and `extensions` are projected from the JSONB for
   * authorization and are not surfaced to clients.
   */
  fetchTournamentUpdatedAt(params: { tournamentId?: string }): Promise<{
    success?: boolean;
    tournamentId?: string;
    /** The record's own `data.updatedAt` — almost always absent. Kept for clients that still read it. */
    updatedAt?: string;
    /** When the row was last written (`tournaments.updated_at`): what staleness should compare. */
    serverUpdatedAt?: string;
    providerId?: string;
    extensions?: any[];
    error?: any;
  }>;

  /**
   * `ownerEpoch` is the fencing token this writer was granted for the
   * tournament (migration 042). Defaults to 0 in the implementation — never
   * treated as "unguarded" when absent. A save rejected by the fence resolves
   * with `{ error: FENCED_BY_NEWER_OWNER, fenced: true }`.
   */
  saveTournamentRecord(params: {
    tournamentRecord: any;
    ownerEpoch?: number;
    /**
     * Conditional: write only if the row's `serverUpdatedAt` is still this (null: only if no row exists), decided in
     * the writing statement. A refusal resolves with `{ error, conflict: true, serverUpdatedAt }`.
     */
    expectedServerUpdatedAt?: string | null;
  }): Promise<{
    success?: boolean;
    error?: string;
    fenced?: boolean;
    conflict?: boolean;
    serverUpdatedAt?: string | null;
  }>;

  saveTournamentRecords(params: {
    tournamentRecords?: Record<string, any>;
    tournamentRecord?: any;
    ownerEpoch?: number;
    /** Per tournament, as `saveTournamentRecord`'s; a tournament not named is saved unconditionally. */
    expectedServerUpdatedAt?: Record<string, string | null>;
  }): Promise<{ success?: boolean; error?: string; fenced?: boolean; conflict?: boolean; serverUpdatedAt?: any }>;

  removeTournamentRecords(params: {
    tournamentIds?: string[];
    tournamentId?: string;
  }): Promise<{ success?: boolean; removed?: number; error?: string }>;

  /**
   * Archive a full tournament record before deletion so the delete is
   * recoverable. Must succeed before `removeTournamentRecords` runs — callers
   * treat a failed archive as a hard stop on the delete.
   */
  archiveTournamentRecord(params: {
    tournamentRecord: any;
    deletedByUserId?: string;
    deletedByEmail?: string;
  }): Promise<{ success?: boolean; error?: string }>;

  listTournamentIds(): Promise<string[]>;

  /** The layout of each requested tournament; every id is present in the result, `document` when it has no row. */
  fetchStorageLayouts(params: { tournamentIds: string[] }): Promise<Record<string, StorageLayout>>;

  /**
   * The drawIds each stored tournament holds, projected server-side so no record crosses the wire. A tournament with
   * no row is absent; one with a row and no draws maps to []. Inside a command transaction it reads that transaction.
   */
  fetchStoredDrawIds(params: { tournamentIds: string[] }): Promise<Record<string, string[]>>;

  // The draw (and event) of each named matchUp, from `match_up_index`: kept for SHARDED tournaments only, so a document
  // tournament, or a matchUp the index does not name, is absent and the caller resolves it from the record.
  fetchMatchUpDraws(params: {
    tournamentId: string;
    matchUpIds: string[];
  }): Promise<Record<string, { drawId: string; eventId?: string }>>;
}
