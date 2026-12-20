import { commandClient, commandTransaction, runCommittedEffects } from './postgres/commandTransaction';
import { PG_POOL } from './postgres/postgres.config';
import type { Pool } from 'pg';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { PARTICIPATION_STORAGE, type IParticipationStorage } from './interfaces/participation-storage.interface';
import { CREATED_BY_USER_ID, canDeleteTournament } from 'src/modules/factory/helpers/checkTournamentAccess';
import { PROVIDER_STORAGE, type IProviderStorage } from './interfaces/provider-storage.interface';
import { CALENDAR_STORAGE, type ICalendarStorage } from './interfaces/calendar-storage.interface';
import type { UserContext } from 'src/modules/account/auth/decorators/user-context.decorator';
import {
  PROJECTION_OUTBOX_STORAGE,
  type IProjectionOutboxStorage,
} from './interfaces/projection-outbox-storage.interface';
import {
  TOURNAMENT_STORAGE,
  type ClaimResult,
  type FootprintNarrowing,
  type FootprintRowScope,
  type FootprintSaveBasis,
  type FootprintSaveResult,
  type ITournamentStorage,
} from './interfaces/tournament-storage.interface';

import { expectedFor } from './postgres/postgres-tournament.storage';
import { toRow } from 'src/storage/postgres/calendarTournamentRow';
import { withTournamentLock } from 'src/services/tournamentMutex';
import { getCalendarEntry } from 'src/helpers/getCalendarEntry';
import { isCalendarListed } from 'src/helpers/calendarListing';
import { isTestTournamentId } from 'src/common/constants/test';
import { participantGovernor } from 'competition-factory';
import { SUCCESS } from 'src/common/constants/app';

/**
 * Facade over ITournamentStorage that adds domain side-effects:
 * - Calendar updates on save
 * - Calendar cleanup on delete
 * - Permission checks on delete
 *
 * All controllers/services should use this instead of ITournamentStorage directly
 * when writes involve domain logic.
 */
@Injectable()
export class TournamentStorageService {
  private readonly logger = new Logger(TournamentStorageService.name);

  constructor(
    @Inject(TOURNAMENT_STORAGE) private readonly tournamentStorage: ITournamentStorage,
    @Inject(PROVIDER_STORAGE) private readonly providerStorage: IProviderStorage,
    @Inject(CALENDAR_STORAGE) private readonly calendarStorage: ICalendarStorage,
    @Inject(PROJECTION_OUTBOX_STORAGE) private readonly projectionOutbox: IProjectionOutboxStorage,
    @Inject(PARTICIPATION_STORAGE) private readonly participationStorage: IParticipationStorage,
    @Optional() @Inject(PG_POOL) private readonly pool?: Pool,
  ) {}

  // --- Read-through (no side-effects) ---

  /** Take ownership before a read for a write (ITournamentStorage.claimTournaments); a no-op without grants. */
  async claimTournaments(tournamentIds: string[], options?: { receivedAt?: number }): Promise<ClaimResult | void> {
    return this.tournamentStorage.claimTournaments?.(tournamentIds, options);
  }

  readerForTournament(tournamentId: string) {
    return this.tournamentStorage.readerForTournament?.(tournamentId);
  }

  /** ITournamentStorage.shardDriftQuarantined; false where the storage has no quarantine. */
  async shardDriftQuarantined(tournamentId: string): Promise<boolean> {
    return (await this.tournamentStorage.shardDriftQuarantined?.(tournamentId)) ?? false;
  }

  async findTournamentRecord(params: { tournamentId: string }) {
    return this.tournamentStorage.findTournamentRecord(params);
  }

  async fetchTournamentRecords(params: { tournamentIds?: string[]; tournamentId?: string; captureRevision?: boolean }) {
    return this.tournamentStorage.fetchTournamentRecords(params);
  }

  async fetchMatchUpDraws(params: { tournamentId: string; matchUpIds: string[] }) {
    return this.tournamentStorage.fetchMatchUpDraws(params);
  }

  async fetchTournamentMetadata(tournamentIds: string[]) {
    return this.tournamentStorage.fetchTournamentMetadata(tournamentIds);
  }

  async fetchTournamentUpdatedAt(params: { tournamentId?: string }) {
    return this.tournamentStorage.fetchTournamentUpdatedAt(params);
  }

  async fetchStoredDrawIds(params: { tournamentIds: string[] }) {
    return this.tournamentStorage.fetchStoredDrawIds(params);
  }

  async listTournamentIds() {
    return this.tournamentStorage.listTournamentIds();
  }

  // --- Writes with side-effects ---

  /**
   * Save a tournament record with domain side-effects.
   *
   * @param opts.userId - The UUID of the saving user. On first save (no
   *   existing createdByUserId extension), stamps the extension so the
   *   access-control helper can trace tournament ownership.
   */
  async saveTournamentRecord({
    tournamentRecord,
    ownerEpoch,
    userId,
    expectedServerUpdatedAt,
  }: {
    tournamentRecord: any;
    ownerEpoch?: number;
    userId?: string;
    expectedServerUpdatedAt?: string | null;
  }) {
    return this.saveWithIndexes(tournamentRecord, userId, () =>
      this.tournamentStorage.saveTournamentRecord({
        tournamentRecord,
        ownerEpoch,
        ...(expectedServerUpdatedAt !== undefined && { expectedServerUpdatedAt }),
      }),
    );
  }

  /**
   * Save a tournament that a mutation loaded only part of (`readerForTournament` with `authoritative`): its shell, the
   * draws it loaded and its roster, with the same side effects as a whole-record save. Each of them reads only what such
   * a record holds whole — the shell (stamp, calendar row) and the roster (participation index) — never a draw.
   */
  async saveTournamentFootprint({
    tournamentRecord,
    basis,
    ownerEpoch,
    userId,
    scope,
    narrowing,
  }: {
    tournamentRecord: any;
    basis: FootprintSaveBasis;
    ownerEpoch?: number;
    userId?: string;
    scope?: FootprintRowScope;
    narrowing?: FootprintNarrowing;
  }): Promise<FootprintSaveResult> {
    if (!this.tournamentStorage.saveTournamentFootprint) return { error: 'Partial saves are not supported' };
    // The participation index is rebuilt from the roster: a record without its whole roster must never reach it.
    if (!basis.loadedFootprint.shards.includes('participants'))
      return { error: 'Partial save refused: roster not loaded', refused: 'roster not loaded' };
    return this.saveWithIndexes(tournamentRecord, userId, () =>
      this.tournamentStorage.saveTournamentFootprint!({ tournamentRecord, basis, ownerEpoch, scope, narrowing }),
    );
  }

  /** The record's guarded write owns the row lock until its derived rows are written. */
  private async saveWithIndexes<T extends { success?: boolean }>(
    tournamentRecord: any,
    userId: string | undefined,
    write: () => Promise<T>,
  ) {
    const key = tournamentRecord?.tournamentId;
    if (!key) return { error: 'Invalid tournamentRecord' };

    const providerId = tournamentRecord.parentOrganisation?.organisationId;
    if (!providerId && !isTestTournamentId(key)) return { error: 'Missing providerId' };

    // Stamp createdByUserId on first save if a userId is available
    if (userId) {
      this.stampCreatedBy(tournamentRecord, userId);
    }

    const apply = async () => {
      const result = await write();
      if (result.success) {
        if (providerId && isCalendarListed(tournamentRecord)) {
          await this.addToOrUpdateCalendar({ providerId, tournamentRecord });
        }
        await this.updateParticipationIndex(tournamentRecord);
      }
      return result;
    };

    // Durable commands already own this transaction. A standalone save needs the same
    // connection for its guarded write and its indexes so another owner cannot interleave.
    if (!this.pool || commandClient(this.pool)) return apply();
    const client = await this.pool.connect();
    const afterCommit: Array<() => Promise<void>> = [];
    let result: T;
    let discard = false;
    try {
      await client.query('BEGIN');
      result = await commandTransaction.run({ pool: this.pool, client, afterCommit }, apply);
      await client.query(result.success ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = true;
        this.logger.error(`Tournament save rollback failed: ${String(rollbackError)}`);
      }
      throw error;
    } finally {
      client.release(discard);
    }
    if (result.success) await runCommittedEffects(afterCommit);
    return result;
  }

  /**
   * `projectionMode` is REQUIRED, not defaulted, and is the seam between the two
   * ways a tournament reaches storage:
   *
   * - `'deltas'`  — the caller came through `executionQueue`, which raised
   *                 factory notices and already filled a delta buffer it flushes
   *                 post-commit. This facade must not project anything.
   * - `'snapshot'`— the caller replaced the record WHOLESALE (`/factory/save`,
   *                 provider-key save, pipeline load). No notices
   *                 were raised, so the caller owns emitting a snapshot span.
   *
   * Required rather than defaulted because both plausible defaults are wrong:
   * defaulting to `'deltas'` silently loses the projection on every wholesale
   * save (the bug this exists to prevent), and defaulting to `'snapshot'` makes
   * every ordinary mutation re-project the entire tournament. A caller that has
   * not thought about which it is has a bug either way — so make it say.
   * `mutation-services.guard.spec.ts` asserts every call site passes one.
   */
  async saveTournamentRecords(params: {
    tournamentRecords?: Record<string, any>;
    tournamentRecord?: any;
    projectionMode: 'deltas' | 'snapshot';
    ownerEpoch?: number;
    userId?: string;
    /** Per tournament: write only if its row is still at this `serverUpdatedAt` (null: does not exist yet). */
    expectedServerUpdatedAt?: Record<string, string | null>;
  }) {
    const tournamentRecords = this.extractTournamentRecords(params);
    // Per-tournament serialised byte size, surfaced for the load profile
    // (Stage 0). Measured by the storage layer during the write it was already
    // performing — never re-computed here.
    const bytes: Record<string, number> = {};
    // When each row was written — what a client compares to know it is current (P49).
    const serverUpdatedAt: Record<string, string> = {};

    for (const tournamentId of Object.keys(tournamentRecords)) {
      const result: any = await this.saveTournamentRecord({
        tournamentRecord: tournamentRecords[tournamentId],
        ownerEpoch: params.ownerEpoch,
        userId: params.userId,
        expectedServerUpdatedAt: expectedFor(params.expectedServerUpdatedAt, tournamentId),
      });
      if (result.error) return result;
      bytes[tournamentId] = result.bytes ?? 0;
      if (result.serverUpdatedAt) serverUpdatedAt[tournamentId] = result.serverUpdatedAt;
    }

    return { ...SUCCESS, bytes, serverUpdatedAt };
  }

  async removeTournamentRecords(
    params: { tournamentIds?: string[]; tournamentId?: string; providerId?: string },
    user?: any,
    auditService?: any,
    userContext?: UserContext,
  ) {
    const tournamentIds: string[] = params?.tournamentIds ?? ([params?.tournamentId].filter(Boolean) as string[]);
    let removed = 0;

    for (const tournamentId of tournamentIds) {
      const result = await this.deleteSingleTournament({ tournamentId, user, userContext, auditService });
      if (result.error) return { ...result, removed };
      if (result.removed) removed += 1;
    }

    return { ...SUCCESS, removed };
  }

  /**
   * Delete one tournament with all safety gates, in order:
   *   1. Provider-scoped authorization (canDeleteTournament — always enforced).
   *   2. End-date guard: a non-mock tournament may only be deleted once its
   *      endDate is in the past (move the end date back to delete an active one).
   *   3. Archive the full record (HARD prerequisite — abort the delete if it fails).
   *   4. Audit (fail-soft).
   *   5. Remove the row, then detach from its OWN provider's calendar.
   */
  private async deleteSingleTournament({
    tournamentId,
    user,
    userContext,
    auditService,
  }: {
    tournamentId: string;
    user?: any;
    userContext?: UserContext;
    auditService?: any;
  }): Promise<{ removed?: boolean; error?: string; errorCode?: string }> {
    // Under the tournament lock, like every write: a save that lands between the read and the delete would otherwise
    // be missing from the archive. Not re-entrant: no caller of removeTournamentRecords holds the lock.
    return withTournamentLock([tournamentId], () =>
      this.deleteLockedTournament({ tournamentId, user, userContext, auditService }),
    );
  }

  private async deleteLockedTournament({
    tournamentId,
    user,
    userContext,
    auditService,
  }: {
    tournamentId: string;
    user?: any;
    userContext?: UserContext;
    auditService?: any;
  }): Promise<{ removed?: boolean; error?: string; errorCode?: string }> {
    const existing: any = await this.tournamentStorage.findTournamentRecord({ tournamentId });
    let existingRecord = existing?.tournamentRecord;
    if (!existingRecord) {
      // A row whose record cannot be read (data NULL and no shell) holds nothing but its own columns. It is still
      // authorized, date-guarded, archived (as that identity, marked) and deleted, rather than left undeletable.
      const row = await this.tournamentStorage.findUnreadableTournamentRow?.({ tournamentId });
      if (!row) return { removed: false }; // Nothing to delete.
      existingRecord = unreadableRecordStub(tournamentId, row);
    }

    if (!this.isDeleteAuthorized(existingRecord, user, userContext)) {
      return { error: 'Not authorized to delete this tournament', errorCode: 'ERR_DELETE_FORBIDDEN' };
    }

    const guard = this.checkDeletableByEndDate(existingRecord);
    if (guard.error) return guard;

    // Archive BEFORE deleting — a failed archive must abort the delete so the
    // record is always recoverable.
    const archiveResult: any = await this.tournamentStorage.archiveTournamentRecord({
      tournamentRecord: existingRecord,
      deletedByUserId: user?.userId,
      deletedByEmail: user?.email,
    });
    if (archiveResult?.error) {
      return { error: 'Could not archive tournament; deletion aborted', errorCode: 'ERR_ARCHIVE_FAILED' };
    }

    await this.recordDeletionSafely({ auditService, tournamentId, existingRecord, user });

    await this.tournamentStorage.removeTournamentRecords({ tournamentIds: [tournamentId] });

    // Detach from the tournament's OWN provider's calendar (not the actor's).
    const tournamentProviderId = existingRecord?.parentOrganisation?.organisationId;
    if (tournamentProviderId) {
      await this.removeFromCalendar({ providerId: tournamentProviderId, tournamentId });
    }

    // Participation rows are keyed by tournament_id with no FK to cascade from, so they are dropped
    // here alongside the calendar detach. Unconditional: an UNLISTED record was never in a calendar
    // but still asserted participation, so gating this on the provider would strand exactly the
    // fixtures the index exists for.
    try {
      await this.participationStorage.deleteTournamentRows(tournamentId);
    } catch {
      // Fail-soft, as with the calendar and outbox side-effects: a read-model error must not block
      // the delete. The backfill job reconciles orphans.
    }

    // READ-MODEL PROJECTION: tournament deletion bypasses executionQueue (no
    // factory notice), so enqueue the delete-delta explicitly here — next to the
    // calendar detach. All child read tables (match_ups → competitors, entries,
    // tournament_venues) cascade from the tournaments row (FK ON DELETE CASCADE).
    // Flag-gated + fail-soft: an outbox error must never block the delete.
    if (this.projectionOutbox.isEnabled) {
      try {
        await this.projectionOutbox.enqueue([
          {
            tournamentId,
            op: 'delete',
            table: 'tournaments',
            key: { tournament_id: tournamentId },
            topic: 'deleteTournament',
          },
        ]);
      } catch {
        // Reconciliation/rebuild backstops a missed delete-delta.
      }
    }

    return { removed: true };
  }

  /**
   * Provider-scoped delete authorization. A global `deleteTournament` permission
   * is a capability, NOT a cross-tenant scope grant — scope is decided by
   * canDeleteTournament against the tournament's own provider. Legacy SUPER_ADMIN
   * via `user.roles` is honored when no userContext is present (fail closed otherwise).
   */
  private isDeleteAuthorized(tournamentRecord: any, user: any, userContext?: UserContext): boolean {
    if (userContext) return canDeleteTournament(tournamentRecord, userContext);
    return !!user?.roles?.includes('superadmin');
  }

  /**
   * Non-mock tournaments may only be deleted once their endDate is in the past.
   * Mock tournaments (isMock) are exempt. To delete an in-progress tournament,
   * a director first moves its endDate to a past date.
   */
  private checkDeletableByEndDate(tournamentRecord: any): { error?: string; errorCode?: string } {
    if (tournamentRecord?.isMock === true) return {};
    const endDate: string | undefined = tournamentRecord?.endDate;
    const today = new Date().toISOString().slice(0, 10);
    if (endDate && endDate < today) return {};
    return {
      error: 'Cannot delete a tournament before its end date. Set the end date to a past date first, then delete.',
      errorCode: 'ERR_TOURNAMENT_NOT_ENDED',
    };
  }

  private async recordDeletionSafely({
    auditService,
    tournamentId,
    existingRecord,
    user,
  }: {
    auditService?: any;
    tournamentId: string;
    existingRecord: any;
    user?: any;
  }): Promise<void> {
    if (!auditService?.recordDeletion) return;
    try {
      await auditService.recordDeletion({
        tournamentId,
        tournamentName: existingRecord?.tournamentName,
        providerId: existingRecord?.parentOrganisation?.organisationId,
        userId: user?.userId,
        userEmail: user?.email,
      });
    } catch {
      // Audit failure is non-blocking.
    }
  }

  /**
   * Rewrite this tournament's participation rows.
   *
   * Bounded to the one tournament, so it stays O(participants-here) however large the index grows.
   * A record asserting no durable competitor identity produces no rows, and the replace still runs:
   * that is how a tournament whose participants were removed loses its stale rows.
   *
   * Non-blocking. Participation is a derived read model — a tournament must still save when its
   * index update fails, or a read-model outage becomes a write outage.
   *
   * But non-blocking is not the same as silent, and the original comment here claimed a backfill
   * job would repair a missed update. **There is no backfill job.** The index is maintained purely
   * by this call, so a swallowed failure is a row that is missing until the tournament happens to be
   * saved again — invisible, with the read returning a plausible shorter history rather than an
   * error. That is the failure mode this whole workstream exists to stop, reintroduced at the point
   * where the guarantee is given up. So it is logged, loudly, with the id needed to repair it.
   */
  private async updateParticipationIndex(tournamentRecord: any) {
    try {
      // The DERIVATION lives in the factory, alongside `getTournamentCalendarEntry`, so the server
      // and any other consumer read a record the same way. This method keeps only the mapping from
      // that CODES projection to storage's row shape, which is the boundary the calendar deriver
      // draws too: the factory returns what the record says, storage owns its own keys.
      //
      // `organisationId` — which body issued `subjectId` — is carried through, because a subjectId
      // is unique only WITHIN its issuing body. Without it a read for one id returns every body's
      // competitor carrying that id as a single merged history.
      const entries = participantGovernor.getParticipation({ tournamentRecord });
      const rows = entries.map((entry) => ({
        subjectType: entry.subjectType,
        subjectId: entry.subjectId,
        tournamentId: entry.tournamentId,
        participantId: entry.participantId,
        organisationId: entry.organisationId,
        providerId: entry.providerId,
        tournamentName: entry.tournamentName,
        startDate: entry.startDate,
        endDate: entry.endDate,
        eventCount: entry.eventCount,
      }));
      await this.participationStorage.replaceTournamentRows(tournamentRecord.tournamentId, rows);
    } catch (error: any) {
      this.logger.error(
        `participation index not updated for ${tournamentRecord?.tournamentId}: ${error?.message ?? error}. ` +
          `The save succeeded; this tournament's participation rows are STALE until it is saved again.`,
      );
    }
  }

  // --- Calendar side-effect helpers ---

  /**
   * Write one tournament's calendar row (migration 047).
   *
   * Was: read the provider's entire JSONB array, `map` over it, write the whole array back —
   * on every save, inside the per-tournament mutation lock, so the cost of saving ONE
   * tournament grew with the number of tournaments beside it.
   *
   * Now: a single-row upsert keyed on `tournament_id`. A provider MOVE is the same statement
   * with a different `provider_id`, so `detachFromOtherCalendars` — which read EVERY
   * provider's calendar into memory to enforce "a tournament lives in exactly one calendar"
   * (incident 2026-05-23) — is deleted rather than optimised. The primary key is that
   * invariant now.
   */
  async addToOrUpdateCalendar({ providerId, tournamentRecord }: { providerId: string; tournamentRecord: any }) {
    const provider: any = await this.providerStorage.getProvider(providerId);
    if (!provider) return { error: 'Provider not found' };

    const calendarEntry = getCalendarEntry({ tournamentRecord });
    // A record that yields no entry is not listable; nothing to write, and nothing to
    // remove either — `removeFromCalendar` is the explicit path for that.
    if (!calendarEntry?.tournamentId) return { ...SUCCESS };

    await this.calendarStorage.upsertTournament(toRow(calendarEntry, providerId, provider.organisationAbbreviation));
    return { ...SUCCESS };
  }

  async removeFromCalendar({ providerId, tournamentId }: { providerId: string; tournamentId: string }) {
    // `providerId` is no longer needed to locate the row — `tournament_id` is the primary
    // key — but it is still the caller's assertion about which calendar it is acting on, so
    // it is verified rather than ignored. Removing another provider's row on a mistaken
    // providerId would be silent data loss.
    const existing = await this.calendarStorage.getTournament(tournamentId);
    if (!existing) return { ...SUCCESS };
    if (existing.providerId !== providerId) return { error: 'Tournament not in this provider calendar' };

    await this.calendarStorage.removeTournament(tournamentId);
    return { ...SUCCESS };
  }

  /**
   * Partial update of one calendar row, from the MODIFY_TOURNAMENT_DETAIL subscription.
   *
   * The caller hands over whatever the mutation produced, so the merge stays open — the
   * updates are applied to the entry's `tournament` object and the row is re-derived from
   * it. Re-deriving (rather than patching columns) is what keeps a partial update from
   * disagreeing with the projection: exactly one function decides what lands in which
   * column, here and on the full-save path alike.
   */
  async modifyProviderCalendar({
    providerId,
    tournamentId,
    updates,
  }: {
    providerId: string;
    tournamentId: string;
    updates: any;
  }) {
    const existing = await this.calendarStorage.getTournament(tournamentId);
    if (!existing) return { error: 'Tournament not found' };

    const provider: any = await this.providerStorage.getProvider(providerId);
    const tournament = { ...existing.tournament, ...updates };
    const updatedEntry = {
      ...existing,
      searchText: updates.tournamentName?.toLowerCase() || existing.searchText,
      providerId,
      tournament,
    };

    await this.calendarStorage.upsertTournament(toRow(updatedEntry, providerId, provider?.organisationAbbreviation));
    return { ...SUCCESS };
  }

  /**
   * Public: list a provider's calendar tournament entries (each with
   * tournamentId + tournament.startDate/endDate). Used by the "apply
   * participant-privacy policy to existing tournaments" action to enumerate
   * and classify a provider's tournaments without loading full records.
   *
   * Unscoped and unpaged by design — both callers (rankings republish, privacy apply) are
   * admin/batch operations that act on a provider's whole calendar. Not a user-facing list;
   * `ProvidersService.getMyCalendars` is.
   */
  async listProviderTournaments({ providerId }: { providerId: string }): Promise<any[]> {
    return this.calendarStorage.listProviderTournaments(providerId);
  }

  /**
   * Write the createdByUserId extension if not already present.
   * Only stamps on the FIRST save — subsequent saves preserve the original creator.
   */
  private stampCreatedBy(tournamentRecord: any, userId: string): void {
    if (!tournamentRecord || !userId) return;
    tournamentRecord.extensions ??= [];
    const existing = tournamentRecord.extensions.find((ext) => ext?.name === CREATED_BY_USER_ID);
    if (!existing) {
      tournamentRecord.extensions.push({ name: CREATED_BY_USER_ID, value: userId });
    }
  }

  private extractTournamentRecords(params: any) {
    return (
      params?.tournamentRecords ??
      (params?.tournamentRecord ? { [params.tournamentRecord.tournamentId]: params.tournamentRecord } : {})
    );
  }
}

/** What an unreadable tournaments row (data NULL, no shell) is archived and guarded as: its identity, marked. */
export function unreadableRecordStub(
  tournamentId: string,
  row: { providerId?: string; startDate?: string; endDate?: string },
): any {
  return {
    tournamentId,
    ...(row.providerId && { parentOrganisation: { organisationId: row.providerId } }),
    ...(row.startDate && { startDate: row.startDate }),
    ...(row.endDate && { endDate: row.endDate }),
    extensions: [
      { name: 'unreadableRecord', value: { reason: 'tournaments.data NULL and no shell; nothing to archive' } },
    ],
  };
}
