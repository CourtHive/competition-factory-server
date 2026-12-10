/**
 * The single mutation-authorization gate, shared by every transport.
 *
 * Both the Socket.IO `executionQueue` handler and the REST `POST /factory`
 * route must apply the same two gates before a mutation reaches the engine:
 *
 *   1. `canMutateTournament` — per-tournament access, including the
 *      assignment_role classification (OBSERVER cannot mutate, SCORER is
 *      limited to scoring methods).
 *   2. the owning provider's `MUTATION_PERMISSIONS` map.
 *
 * This lives in one function that every transport calls, per architectural
 * standard A10 ("keep the merge in one function that every implementation of
 * the transport calls"). It exists because the REST path previously applied
 * NEITHER gate: any authenticated CLIENT could post the same `methods` array
 * over HTTP and bypass both per-tournament access and every provider
 * permission the socket path enforces.
 *
 * Provided directly by both FactoryModule and TmxModule rather than exported
 * from one and imported by the other — the same pattern (and for the same
 * reason) as AssignmentsService: importing FactoryModule into MessagingModule
 * would create a circular module dependency. Its own DI deps come from the
 * @Global StorageModule.
 */
import { isProviderAdministrator, providerAdminMethod } from './helpers/providerAdminMethods';
import { computeEffectiveConfig, isMutationAllowed } from '@courthive/provider-config';
import { enrichTargetFromRecord, targetFromParams } from './helpers/resolveMutationTarget';
import {
  GRANT_CAPABILITY_ALL,
  grantCoversMethod,
  isTargetInScope,
  isWithinWindow,
  isTournamentWide,
  requiredTargetFields,
} from './helpers/grantScope';
import { isLiveScoringGrant } from './helpers/liveScoringGrant';
import type { UserContext } from '../account/auth/decorators/user-context.decorator';
import type { TournamentGrantRow } from 'src/storage/interfaces';
import { windowDenialReason } from './helpers/grantWindowDenial';
import { canMutateTournament } from './helpers/checkTournamentAccess';
import { actingProviderAllows } from './helpers/actingProviderScope';
import type { TournamentMetadata } from 'src/storage/interfaces/tournament-storage.interface';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { GRANT_STORAGE, type IGrantStorage } from 'src/storage/interfaces';
import { PROVIDER_STORAGE, type IProviderStorage } from 'src/storage/interfaces';
import { AssignmentsService } from './assignments.service';
import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export type MutationGateParams = {
  /** Named official scoring always requires scoped access at this verified provider. */
  officialScoringProvider?: string;
  userContext: any;
  tournamentIds: string[];
  /** Factory mutation method names, in payload order. */
  requestedMethods: string[];
  /**
   * The full method objects, params included. Required for scope evaluation —
   * the method NAME alone cannot say which matchUp is being scored, which is
   * exactly why a name-only gate could never express "may score on Court 7".
   * Optional so callers that only need the coarse gates need not supply it.
   */
  methods?: { method?: string; params?: any }[];
  /** Identity used for the denial log line only. */
  actor?: string;
};

/**
 * Human-readable name for a scope dimension. The denial reaches an operator, so
 * "Not authorized for this court" beats leaking the field identifier.
 */
const DIMENSION_LABEL: Readonly<Record<string, string>> = {
  matchUpId: 'matchUp',
  eventId: 'event',
  drawId: 'draw',
  structureId: 'structure',
  venueId: 'venue',
  courtId: 'court',
  scheduledDate: 'date',
};

// Re-exported so existing importers keep working now that the predicate is
// owned by @courthive/provider-config.
export { GRANT_CAPABILITY_ALL, grantCoversMethod };

function authorizationView(view: { tournamentId?: string; providerId?: string; extensions?: any[] }) {
  return {
    tournamentId: view.tournamentId,
    ...(view.providerId ? { parentOrganisation: { organisationId: view.providerId } } : {}),
    extensions: view.extensions ?? [],
  };
}

type ProviderDenial = { method: string; providerId: string } | null;

@Injectable()
export class MutationAuthorizationService {
  private readonly logger = new Logger(MutationAuthorizationService.name);

  constructor(
    @Inject(PROVIDER_STORAGE) private readonly providerStorage: IProviderStorage,
    @Inject(GRANT_STORAGE) private readonly grantStorage: IGrantStorage,
    private readonly tournamentStorageService: TournamentStorageService,
    private readonly assignmentsService: AssignmentsService,
  ) {}

  /**
   * Returns the denial reason when any tournament rejects, or `null` when all
   * clear. Super-admins bypass the provider-permission gate (but not the
   * per-tournament gate, which returns early for them anyway).
   */
  async gate(params: MutationGateParams): Promise<string | null> {
    if (!params.userContext || !params.tournamentIds.length) return null;
    const assignedRoles = await this.assignmentsService.getAssignedRoles(params.userContext.userId);
    return this.evaluate(params, assignedRoles);
  }

  /** All prefetched state lives only for this catalogue request. A match read or write always checks again. */
  async scoringCatalogue(provider: string, user: UserContext, tournamentIds: string[]): Promise<string[]> {
    if (!tournamentIds.length) return [];
    const [assignedRoles, grants] = await Promise.all([
      this.assignmentsService.readAssignedRoles(user.userId),
      this.grantStorage.findForCatalogue(user.userId, provider, tournamentIds),
    ]);
    const byTournament = new Map<string, TournamentGrantRow[]>();
    for (const grant of grants) {
      const rows = byTournament.get(grant.tournamentId);
      if (rows) rows.push(grant);
      else byTournament.set(grant.tournamentId, [grant]);
    }
    if (!byTournament.size) return [];
    const requestedMethods = ['setMatchUpStatus'];
    const [metadata, providerDenial] = await Promise.all([
      this.tournamentStorageService.fetchTournamentMetadata([...byTournament.keys()]),
      user.isSuperAdmin ? null : this.checkProviderPermissionGate(provider, requestedMethods),
    ]);
    const views = new Map(metadata.map((row) => [row.tournamentId, row]));
    const allowed: string[] = [];
    for (const tournamentId of tournamentIds) {
      const hasWideGrant = byTournament
        .get(tournamentId)
        ?.some(
          (grant) => isLiveScoringGrant(grant, user.userId, provider, tournamentId) && isTournamentWide(grant.scope),
        );
      if (!hasWideGrant) continue;
      const denial = await this.evaluate(
        {
          officialScoringProvider: provider,
          userContext: user,
          tournamentIds: [tournamentId],
          requestedMethods,
          actor: user.userId,
        },
        assignedRoles,
        { metadata: views.get(tournamentId), providerDenial },
      );
      if (denial === null) allowed.push(tournamentId);
    }
    return allowed;
  }

  private async evaluate(
    { userContext, tournamentIds, requestedMethods, methods, actor, officialScoringProvider }: MutationGateParams,
    assignedRoles: Map<string, string>,
    catalogue?: { metadata?: TournamentMetadata; providerDenial: ProviderDenial },
  ): Promise<string | null> {
    const methodSummary = requestedMethods.join('|');

    for (const tid of tournamentIds) {
      const metadata = catalogue ? catalogue.metadata : await this.singleTournamentMetadata(tid);
      const tournament = metadata && authorizationView(metadata);
      if (officialScoringProvider && tournament?.parentOrganisation?.organisationId !== officialScoringProvider)
        return 'Not authorized to modify this tournament';
      if (!tournament) continue;
      let fullRecord: any;
      const loadRecord = async () => {
        if (fullRecord === undefined) {
          const result: any = await this.tournamentStorageService.fetchTournamentRecords({ tournamentId: tid });
          fullRecord = result?.tournamentRecords?.[tid] ?? null;
        }
        return fullRecord;
      };

      // Not behind ENABLE_TOURNAMENT_ACCESS_SCOPING: a provider-less tournament is not written by anyone but a
      // super-admin, and a session writes only to the provider it acts for (CA, 2026-10-06).
      if (!userContext.isSuperAdmin) {
        const providerId = tournament?.parentOrganisation?.organisationId;
        if (!providerId || !actingProviderAllows(userContext, providerId)) {
          this.logger.warn(`[executionQueue] outside the session's provider for ${actor}: ${methodSummary} on ${tid}`);
          return 'Not authorized to modify this tournament';
        }
      }

      if (
        !canMutateTournament(
          tournament,
          userContext,
          assignedRoles,
          requestedMethods,
          officialScoringProvider ? true : undefined,
        )
      ) {
        this.logger.warn(`[executionQueue] mutation denied for ${actor}: ${methodSummary} on ${tid}`);
        return 'Not authorized to modify this tournament';
      }

      const adminOnly = providerAdminMethod(requestedMethods);
      if (adminOnly && !isProviderAdministrator(userContext, tournament?.parentOrganisation?.organisationId)) {
        this.logger.warn(`[executionQueue] provider administrators only for ${actor}: ${adminOnly} on ${tid}`);
        return `Action not permitted: ${adminOnly} requires a provider administrator`;
      }

      const outOfScope = await this.checkGrantScope(tournament, userContext, methods ?? [], loadRecord);
      if (outOfScope) {
        this.logger.warn(`[executionQueue] out of granted scope for ${actor}: ${outOfScope.method} on ${tid}`);
        return outOfScope.reason ?? `Not authorized for this ${outOfScope.dimension}`;
      }

      if (userContext.isSuperAdmin || !requestedMethods.length) continue;
      const blocked = catalogue
        ? catalogue.providerDenial
        : await this.checkProviderPermissionGate(tournament.parentOrganisation?.organisationId, requestedMethods);
      if (blocked) {
        this.logger.warn(
          `[executionQueue] provider permission denied for ${actor}: ${blocked.method} on ${tid} (provider ${blocked.providerId})`,
        );
        return `Action not permitted: ${blocked.method}`;
      }
    }
    return null;
  }

  /**
   * What the gates read of a tournament, and nothing more: its id, its owning provider and its extensions (for
   * `createdByUserId`), projected by Postgres so the record itself is never transferred or parsed.
   *
   * The gate used to fetch and parse the WHOLE record here, before the tournament lock, and executionQueue then
   * fetched it again inside the lock: every mutation read the record twice. Measured through Postgres on a 400 KiB
   * record, the first read was half the fetch cost of a score entry (Mentat
   * planning/CFS_RECORD_SHARDING_EXPLORATION.md §3.2). The same projection already authorises wholesale saves
   * (`gateWholesaleSave`). Only a grant that needs the target enriched from the record loads it (`loadRecord`).
   *
   * A tournament that cannot be read is skipped, as before: the mutation then fails inside the lock, where the record
   * is fetched for real.
   */
  private async singleTournamentMetadata(tournamentId: string) {
    const view = await this.tournamentStorageService.fetchTournamentUpdatedAt({ tournamentId });
    return view?.success ? view : undefined;
  }

  /**
   * Scoped grants narrow what an already-authorized user may touch.
   *
   * Returns the first method that falls outside every grant, or null.
   *
   * A subject with NO grant rows is unrestricted here — this table is additive,
   * so nothing changes until someone writes a scoped row. A subject WITH grants
   * must have at least one that is live and covers the target: holding a
   * Court-7 grant is a statement about where you may work, so a mutation
   * elsewhere is refused even though the coarse gates passed.
   */
  private async checkGrantScope(
    tournament: any,
    userContext: any,
    methods: { method?: string; params?: any }[],
    loadRecord: () => Promise<any>,
  ): Promise<{ method: string; dimension: string; reason?: string } | null> {
    if (userContext.isSuperAdmin || !methods.length) return null;
    const tournamentId = tournament?.tournamentId;
    if (!tournamentId || !userContext.userId) return null;

    let grants;
    try {
      grants = await this.grantStorage.findForSubject(userContext.userId, tournamentId);
    } catch (error) {
      // Fail closed (P68). An unread grant store cannot say whether a narrower court, event or time window applies,
      // so the request is refused, not run unscoped. Thrown rather than returned as a denial: the score route only
      // logs a denial while ENFORCE_SCORE_ROUTE_AUTHORIZATION is off, and this must stop the mutation on every path.
      // 503, not 403: the user may well be authorized; the server could not check, and a retry can succeed.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`[grant scope] unverifiable for ${userContext.userId} on ${tournamentId}: ${message}`);
      throw new ServiceUnavailableException('Grant scope could not be verified; try again');
    }
    if (!grants.length) return null; // no scoped grants → unrestricted here

    const live = grants.filter((grant) => isWithinWindow(grant));
    if (!live.length) {
      // Every grant is outside its window, so the subject can do NOTHING here —
      // see grantWindowDenial.ts for why that stays and why the sentence has to
      // name the instant rather than the dimension.
      return {
        method: methods[0]?.method ?? 'unknown',
        dimension: 'time window',
        reason: windowDenialReason(grants),
      };
    }

    for (const method of methods) {
      const methodName = method?.method ?? 'unknown';

      // A grant names a capability, not just a place. Holding a Court-7
      // `canEnterScores` grant is permission to SCORE on Court 7 — it is not
      // permission to do anything else there. Narrow to the grants that cover
      // this method before asking about scope.
      const applicable = live.filter((grant) => grantCoversMethod(grant.capability, methodName));
      if (!applicable.length) return { method: methodName, dimension: 'capability' };

      let target = targetFromParams(method);
      const needed = applicable.flatMap((grant) => requiredTargetFields(grant.scope));
      // Locating a matchUp's court, date or structure needs the record itself — loaded once, only here.
      if (needed.length) target = enrichTargetFromRecord(target, await loadRecord(), needed);

      const covered = applicable.some((grant) => isTargetInScope(grant.scope, target));
      if (!covered) {
        const field = requiredTargetFields(applicable[0].scope)[0];
        const dimension = (field && DIMENSION_LABEL[field]) ?? 'scope';
        return { method: methodName, dimension };
      }
    }
    return null;
  }

  /** Returns the first method blocked by the owning provider's permissions, or null. */
  private async checkProviderPermissionGate(
    providerId: string | undefined,
    requestedMethods: string[],
  ): Promise<ProviderDenial> {
    if (!providerId) return null;
    const provider: any = await this.providerStorage.getProvider(providerId);
    const effective = computeEffectiveConfig(
      provider?.providerConfigCaps ?? {},
      provider?.providerConfigSettings ?? {},
    );
    const permissions = effective.permissions ?? {};
    const method = requestedMethods.find((m) => !isMutationAllowed(m, permissions));
    return method ? { method, providerId } : null;
  }
}
