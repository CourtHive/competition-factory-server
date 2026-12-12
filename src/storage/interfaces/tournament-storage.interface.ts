import type { Tournament, tools } from 'competition-factory';

export const TOURNAMENT_STORAGE = Symbol('TOURNAMENT_STORAGE');

/**
 * How a tournament's record is stored. `document` is the one-row-per-tournament `tournaments.data` and is the default
 * and always-supported layout; `sharded` (shell, draws and participants in rows of their own) is optional and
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
   * (068: `data` NULL) is read, and never from the shared body cache. Anything else falls back.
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
    }
  | { kind: 'fallback'; reason: 'unsupported-footprint' | 'missing-shards-or-layout' | 'invalid-shards' };

/** What a partial save needs from the read it follows: taken at the read, before the mutation changes the record. */
export interface FootprintSaveBasis {
  parentRevision: string;
  drawLocations: Record<string, DrawLocation>;
  /** The shell's events as read, in order: a draw row is keyed by its event's position. */
  eventIds: string[];
  loadedFootprint: Footprint;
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
}

export type PhysicalFootprintReader = (
  request: Omit<PhysicalFootprintRequest, 'tournamentId'>,
) => Promise<PhysicalFootprintRead>;

export interface ITournamentStorage {
  /** Present only for an opted-in tournament. A fallback result requires a whole-record read. */
  readerForTournament?(tournamentId: string): PhysicalFootprintReader | undefined;

  /**
   * Save a tournament read partly by an authoritative `readerForTournament` read: its shell, the draws it loaded and
   * its roster (migration 069). Fenced like a whole-record save, and refused unless the row is still at the read's
   * revision. Never pass a partial record to `saveTournamentRecord`.
   */
  saveTournamentFootprint?(params: {
    tournamentRecord: any;
    basis: FootprintSaveBasis;
    ownerEpoch?: number;
  }): Promise<FootprintSaveResult>;

  fetchTournamentMetadata(tournamentIds: string[]): Promise<TournamentMetadata[]>;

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
  }): Promise<{ success?: boolean; error?: string; fenced?: boolean; serverUpdatedAt?: string }>;

  saveTournamentRecords(params: {
    tournamentRecords?: Record<string, any>;
    tournamentRecord?: any;
    ownerEpoch?: number;
  }): Promise<{ success?: boolean; error?: string; fenced?: boolean; serverUpdatedAt?: Record<string, string> }>;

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
