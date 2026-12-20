import { queueMethods, queueOptions, queueRequest, requireQueueChoice, requireQueueResult } from './reviewedQueue';
import { arrivalMethod, arrivalRequest, attendance, requireAttendance } from './attendance';
import { operatorPostcondition, operatorPrecondition, scoreRequest } from './scoreRequest';
import { MutationAuthorizationService } from '../factory/mutation-authorization.service';
import { callMethod, dispatchState, requireReady, type callRequest } from './dispatch';
import { stampPresenceAttestations } from '../messaging/tmx/stampOperatorAttribution';
import type { UserContext } from '../account/auth/decorators/user-context.decorator';
import { enrichTargetFromRecord } from '../factory/helpers/resolveMutationTarget';
import { isProviderAdministrator } from '../factory/helpers/providerAdminMethods';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { FactoryHttpDelivery } from '../factory/factory-http-delivery.service';
import { footprintLocality } from 'src/modules/telemetry/footprintLocality';
import { sessionProviderId } from '../factory/helpers/actingProviderScope';
import { GRANT_STORAGE, type IGrantStorage } from 'src/storage/interfaces';
import { loadFetchedRecords } from '../factory/helpers/loadFetchedRecords';
import { commandFingerprint } from 'src/storage/postgres/commandReceipts';
import { isLiveScoringGrant } from '../factory/helpers/liveScoringGrant';
import { recordRevision } from 'src/storage/postgres/recordRevision';
import asyncGlobalState from '../factory/engines/asyncGlobalState';
import { checkInMethod, checkInRequest } from './checkInRequest';
import { queryEngine } from '../factory/engines/queryEngine';
import { OperatorReadBatch } from './operatorReadBatch';
import { matchPresence } from './matchPresence';
import type { MatchIds } from './matchRequest';
import { canAssignScorers } from './scorers';
import {
  optionsRequest,
  placementMethod,
  placementOptions,
  placementRequest,
  requireOpenSlot,
  requirePlaced,
} from './placement';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  grantCoversMethod,
  isEvaluableScope,
  isTournamentWide,
  isWithinWindow,
  isTargetInScope,
  requiredTargetFields,
} from '../factory/helpers/grantScope';

@Injectable()
export class OperatorMatchService {
  private readonly reads = new OperatorReadBatch();

  constructor(
    private readonly delivery: FactoryHttpDelivery,
    private readonly storage: TournamentStorageService,
    private readonly authorization: MutationAuthorizationService,
    @Inject(GRANT_STORAGE) private readonly grants: IGrantStorage,
  ) {}

  /** Evaluate only supplied IDs. A catalogue offer requires a live tournament-wide grant. */
  async catalogueAccess(tournamentIds: string[], user?: UserContext) {
    const provider = sessionProviderId(user);
    if (!user?.userId || !provider || user.apiKey || !user.providerIds.includes(provider))
      throw new ForbiddenException();
    return { tournamentIds: await this.authorization.scoringCatalogue(provider, user, tournamentIds) };
  }

  async read(ids: MatchIds, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const result = await this.reads.snapshot(this.storage, ids.tournamentId);
    const record = result.tournamentRecords?.[ids.tournamentId];
    const { audience, canCheckIn, canPlace, canCall, canArrive, canAssign } = await this.authorize(
      ids,
      user,
      record,
      true,
    );
    footprintLocality?.observeAccess({
      kind: 'read',
      route: 'operator',
      tournamentId: ids.tournamentId,
      drawIds: [ids.drawId],
      eligible: false, // The operator DTO requires the full record.
      version: recordRevision(record),
    });
    const placement = {
      ...(canAssign && { canAssignScorers: true }),
      ...(canPlace && { canPlace: true }),
      ...(canCall && { dispatch: dispatchState(ids, record) }),
    };
    if (!canCheckIn) return { ...this.matchDto(ids, record, audience), ...placement };
    const detail = this.matchDto(ids, record, audience, true);
    const { checkInAllowed, ...match } = detail.match;
    const presence = { ...matchPresence(ids, record, user.userId), checkInAllowed };
    const day =
      canArrive &&
      attendance(
        ids,
        record,
        presence.participants.map((p) => p.participantId),
      );
    return { ...detail, ...placement, match, presence, ...(day && { attendance: day }) };
  }

  private async evaluate(ids: MatchIds, user: UserContext, record) {
    const { audience } = await this.authorize(ids, user, record);
    return this.matchDto(ids, record, audience);
  }

  private async authorize(ids: MatchIds, user: UserContext, record, includeOptional = false) {
    const provider = sessionProviderId(user);
    if (
      !provider ||
      user.apiKey ||
      !user.providerIds.includes(provider) ||
      !record ||
      record.tournamentId !== ids.tournamentId ||
      record.parentOrganisation?.organisationId !== provider
    )
      throw new ForbiddenException();
    const event = record.events?.find((e) => e.eventId === ids.eventId);
    const draw = event?.drawDefinitions?.find((d) => d.drawId === ids.drawId);
    const targetRecord = { events: [{ eventId: ids.eventId, drawDefinitions: draw ? [draw] : [] }] };
    const rows = await this.grants.findForSubject(user.userId, ids.tournamentId);
    const covered = rows.some(
      (grant) =>
        isLiveScoringGrant(grant, user.userId, provider, ids.tournamentId) &&
        isTargetInScope(grant.scope, enrichTargetFromRecord(ids, targetRecord, requiredTargetFields(grant.scope))),
    );
    if (!covered) throw new ForbiddenException();
    const denial = await this.authorization.gate({
      officialScoringProvider: provider,
      userContext: user,
      tournamentIds: [ids.tournamentId],
      requestedMethods: ['setMatchUpStatus'],
      methods: [{ method: 'setMatchUpStatus', params: ids }],
      actor: user.userId,
    });
    if (denial !== null) throw new ForbiddenException();
    if (!draw) throw new NotFoundException();
    const audience = isProviderAdministrator(user, provider) ? 'director' : 'recorder';
    // A score grant never confers the right to see or change individual presence.
    const checkInCovered =
      includeOptional &&
      rows.some(
        (grant) =>
          grant.userId === user.userId &&
          grant.providerId === provider &&
          grant.tournamentId === ids.tournamentId &&
          isWithinWindow(grant) &&
          grantCoversMethod(grant.capability, checkInMethod) &&
          isEvaluableScope(grant.scope) &&
          isTargetInScope(grant.scope, enrichTargetFromRecord(ids, targetRecord, requiredTargetFields(grant.scope))),
      );
    const canCheckIn =
      checkInCovered &&
      (await this.authorization.gate({
        officialScoringProvider: provider,
        userContext: user,
        tournamentIds: [ids.tournamentId],
        requestedMethods: [checkInMethod],
        methods: [{ method: checkInMethod, params: ids }],
        actor: user.userId,
      })) === null;
    // The list covers all courts. A court-specific grant must never reveal the other options.
    const tournamentAccess = async (method: string) =>
      includeOptional &&
      rows.some(
        (row) =>
          row.userId === user.userId &&
          row.providerId === provider &&
          row.tournamentId === ids.tournamentId &&
          isWithinWindow(row) &&
          isEvaluableScope(row.scope) &&
          isTournamentWide(row.scope) &&
          grantCoversMethod(row.capability, method),
      ) &&
      (await this.authorization.gate({
        officialScoringProvider: provider,
        userContext: user,
        tournamentIds: [ids.tournamentId],
        requestedMethods: [method],
        methods: [{ method: method, params: ids }],
        actor: user.userId,
      })) === null;
    const canPlace = await tournamentAccess(placementMethod);
    const canCall = await tournamentAccess(callMethod);
    const canArrive = canCheckIn && (await tournamentAccess(arrivalMethod));
    const canAssign = includeOptional && canAssignScorers(user, record, rows);
    return { audience, canCheckIn, canPlace, canCall, canArrive, canAssign } as const;
  }

  private async placementAccess(target: MatchIds, user: UserContext, record) {
    const { canPlace } = await this.authorize(target, user, record, true);
    if (!canPlace) throw new ForbiddenException();
  }

  async placementOptions({ target, proposedTime }: ReturnType<typeof optionsRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const result = await this.storage.fetchTournamentRecords({ tournamentId: target.tournamentId });
    const record = result.tournamentRecords?.[target.tournamentId];
    await this.placementAccess(target, user, record);
    return placementOptions(target, record, proposedTime);
  }

  async queueOptions(target: MatchIds, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const result = await this.storage.fetchTournamentRecords({
      tournamentId: target.tournamentId,
      captureRevision: true,
    });
    const record = result.tournamentRecords?.[target.tournamentId];
    await this.placementAccess(target, user, record);
    const options = queueOptions(target, record);
    const exchanges: (NonNullable<typeof options.exchanges>[number] & { names: string[] })[] = [];
    for (const peer of options.exchanges ?? []) {
      try {
        const access = await this.authorize(peer.target, user, record, true);
        if (!access.canPlace) continue;
        const detail = this.matchDto(peer.target, record, access.audience);
        exchanges.push({ ...peer, names: detail.match.sides.flatMap((s) => (s.name ? [s.name] : [])) });
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
      }
    }
    return { ...options, exchanges };
  }

  async changeQueue(command: ReturnType<typeof queueRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const { target, peer, commandId, action, revision, from } = command;
    const { tournamentId } = target;
    const ensure = async (record) => {
      await this.placementAccess(target, user, record);
      if (peer) await this.placementAccess(peer, user, record);
    };
    const snapshot = await this.storage.fetchTournamentRecords({ tournamentId });
    await ensure(snapshot.tournamentRecords?.[tournamentId]);
    const methods = queueMethods(command);
    const receipt = await this.delivery.commit({
      tournamentIds: [tournamentId],
      methods,
      rollbackOnError: true,
      commandId,
      commandActor: user.userId,
      userId: user.userId,
      userEmail: user.email,
      source: 'api',
      serverStamped: true,
      commandFingerprint: commandFingerprint({
        tournamentId,
        methods: [{ kind: 'operator-queue', action, revision, from }, ...methods],
        rollbackOnError: true,
      }),
      [operatorPrecondition]: async (records) => {
        await ensure(records[tournamentId]);
        requireQueueChoice(command, records[tournamentId]);
      },
      [operatorPostcondition]: (records) => requireQueueResult(command, records[tournamentId]),
    });
    if (receipt?.error && !receipt.retryable && !receipt.fenced) throw new ConflictException('Queue change refused');
    if (!receipt?.success || !receipt.durableReceipt) throw new ServiceUnavailableException();
    return { commandId, accepted: true };
  }

  async call(command: ReturnType<typeof callRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const { target, revision, commandId } = command;
    const { tournamentId } = target;
    const ensureAccess = async (record) => {
      if (!(await this.authorize(target, user, record, true)).canCall) throw new ForbiddenException();
    };
    const snapshot = await this.storage.fetchTournamentRecords({ tournamentId });
    await ensureAccess(snapshot.tournamentRecords?.[tournamentId]);
    const params = { ...target, calledAt: new Date().toISOString() };
    const receipt = await this.delivery.commit({
      tournamentIds: [tournamentId],
      methods: [{ method: callMethod, params }],
      rollbackOnError: true,
      commandId,
      commandActor: user.userId,
      userId: user.userId,
      userEmail: user.email,
      source: 'api',
      serverStamped: true,
      // Bind retries to the reviewed action. The server clock changes between requests.
      commandFingerprint: commandFingerprint({
        tournamentId,
        methods: [{ kind: 'operator-call', target, revision }],
        rollbackOnError: true,
      }),
      [operatorPrecondition]: async (records) => {
        const record = records[tournamentId];
        await ensureAccess(record);
        const now = Date.now();
        requireReady(command, record, now);
        params.calledAt = new Date(now).toISOString();
      },
      [operatorPostcondition]: (records) => {
        if (dispatchState(target, records[tournamentId]).calledAt !== params.calledAt)
          throw new ConflictException('Call not recorded');
      },
    });
    if (receipt?.error && !receipt.retryable && !receipt.fenced) throw new ConflictException('Call refused');
    if (!receipt?.success || !receipt.durableReceipt) throw new ServiceUnavailableException();
    return { commandId, accepted: true };
  }

  async place(command: ReturnType<typeof placementRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const { target, schedule, commandId, timeZone } = command;
    const { tournamentId } = target;
    const snapshot = await this.storage.fetchTournamentRecords({ tournamentId });
    await this.placementAccess(target, user, snapshot.tournamentRecords?.[tournamentId]);
    const methods = [
      {
        method: placementMethod,
        params: {
          ...target,
          schedule,
          proConflictDetection: true,
          errorOnAnachronism: true,
          errorOnUnknownAttributes: true,
        },
      },
    ];
    const receipt = await this.delivery.commit({
      tournamentIds: [tournamentId],
      methods,
      rollbackOnError: true,
      commandId,
      commandActor: user.userId,
      userId: user.userId,
      userEmail: user.email,
      source: 'api',
      serverStamped: true,
      commandFingerprint: commandFingerprint({
        tournamentId,
        methods: [{ kind: 'operator-first-placement', timeZone }, ...methods],
        rollbackOnError: true,
      }),
      [operatorPrecondition]: async (records) => {
        await this.placementAccess(target, user, records[tournamentId]);
        requireOpenSlot(command, records[tournamentId]);
      },
      [operatorPostcondition]: (records) => requirePlaced(command, records[tournamentId]),
    });
    if (receipt?.error && !receipt.retryable && !receipt.fenced) throw new ConflictException('Placement refused');
    if (!receipt?.success || !receipt.durableReceipt) throw new ServiceUnavailableException();
    return { commandId, accepted: true };
  }

  async arrival(command: ReturnType<typeof arrivalRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const { target, participantId, present, commandId, venueId, date } = command;
    const { tournamentId } = target;
    const ensureAccess = async (record) => {
      const { canArrive } = await this.authorize(target, user, record, true);
      if (!canArrive) throw new ForbiddenException();
    };
    const snapshot = await this.storage.fetchTournamentRecords({ tournamentId });
    await ensureAccess(snapshot.tournamentRecords?.[tournamentId]);
    const params = {
      tournamentId,
      participantIds: [participantId],
      signInState: present ? 'SIGNED_IN' : 'SIGNED_OUT',
      arrivalDay: { venueId, date },
      attributedTo: { attributionType: 'USER', userId: user.userId },
      occurredAt: '',
    };
    const methods = [{ method: arrivalMethod, params }];
    const receipt = await this.delivery.commit({
      tournamentIds: [tournamentId],
      methods,
      rollbackOnError: true,
      commandId,
      commandActor: user.userId,
      userId: user.userId,
      userEmail: user.email,
      source: 'api',
      serverStamped: true,
      commandFingerprint: commandFingerprint({
        tournamentId,
        methods: [{ kind: 'operator-attendance', ...command }],
        rollbackOnError: true,
      }),
      [operatorPrecondition]: async (records) => {
        await ensureAccess(records[tournamentId]);
        stampPresenceAttestations({ methods });
        requireAttendance(command, records[tournamentId], user.userId, params.occurredAt);
      },
      [operatorPostcondition]: (records) =>
        requireAttendance(command, records[tournamentId], user.userId, params.occurredAt, true),
    });
    if (receipt?.error && !receipt.retryable && !receipt.fenced) throw new ConflictException('Attendance refused');
    if (!receipt?.success || !receipt.durableReceipt) throw new ServiceUnavailableException();
    return { commandId, accepted: true };
  }

  async checkIn(command: ReturnType<typeof checkInRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const { target, participantId, checkedIn, commandId } = command;
    const ensureAccess = async (record) => {
      const { audience, canCheckIn } = await this.authorize(target, user, record, true);
      if (!canCheckIn) throw new ForbiddenException();
      return audience;
    };
    // Check before receipt lookup as well as on a fresh execution inside the tournament lock.
    const snapshot = await this.storage.fetchTournamentRecords({ tournamentId: target.tournamentId });
    await ensureAccess(snapshot.tournamentRecords?.[target.tournamentId]);
    const methods = [
      {
        method: checkInMethod,
        params: {
          ...target,
          participantId,
          checkedIn,
          attributedTo: { attributionType: 'USER', userId: user.userId },
        },
      },
    ];
    const assertion = async (records) => {
      const record = records[target.tournamentId];
      const audience = await ensureAccess(record);
      if (!this.matchDto(target, record, audience, true).match.checkInAllowed)
        throw new ConflictException('Check-in closed');
      const current = matchPresence(target, record, user.userId);
      if (
        !current.participants.some((p) => p.participantId === participantId) ||
        (!checkedIn && !current.checkOutAllowed)
      )
        throw new ConflictException('Check-in changed');
      // Timestamp at execution, never at the client or while waiting for the lock.
      stampPresenceAttestations({ methods });
    };
    const receipt = await this.delivery.commit({
      tournamentIds: [target.tournamentId],
      methods,
      rollbackOnError: true,
      commandId,
      commandActor: user.userId,
      userId: user.userId,
      userEmail: user.email,
      source: 'api',
      serverStamped: true,
      commandFingerprint: commandFingerprint({
        tournamentId: target.tournamentId,
        methods: [{ kind: 'operator-check-in' }, ...methods],
        rollbackOnError: true,
      }),
      [operatorPrecondition]: assertion,
    });
    if (receipt?.error && !receipt.retryable && !receipt.fenced) throw new ConflictException('Check-in refused');
    if (!receipt?.success || !receipt.durableReceipt || typeof receipt.results?.[0]?.changed !== 'boolean')
      throw new ServiceUnavailableException();
    return { commandId, accepted: true, changed: receipt.results[0].changed };
  }

  async score(command: ReturnType<typeof scoreRequest>, user?: UserContext) {
    if (!user?.userId || user.apiKey || !sessionProviderId(user)) throw new ForbiddenException();
    const { target, commandId, intent, revision, outcome, emptyScore } = command;
    const snapshot = await this.storage.fetchTournamentRecords({ tournamentId: target.tournamentId });
    await this.authorize(target, user, snapshot.tournamentRecords?.[target.tournamentId]);
    const methods = [{ method: 'setMatchUpStatus', params: { ...target, outcome } }];
    const assertion = async (records) => {
      const current = await this.evaluate(target, user, records[target.tournamentId]);
      if (
        current.match.resultIntent !== intent ||
        (emptyScore && !current.match.clearable) ||
        current.match.disabledMatchUpStatuses.includes(outcome.matchUpStatus) ||
        (intent === 'correct-result' && current.revision !== revision)
      )
        throw new ConflictException('Score changed');
    };
    const receipt = await this.delivery.commit({
      tournamentIds: [target.tournamentId],
      methods,
      rollbackOnError: true,
      commandId,
      commandActor: user.userId,
      userId: user.userId,
      userEmail: user.email,
      source: 'api',
      commandFingerprint: commandFingerprint({
        tournamentId: target.tournamentId,
        methods: [{ kind: 'operator-score', intent, revision }, ...methods],
        rollbackOnError: true,
      }),
      [operatorPrecondition]: assertion,
    });
    if (!receipt?.success || !receipt.durableReceipt) throw new ServiceUnavailableException();
    return { commandId, accepted: true };
  }

  private matchDto(ids: MatchIds, record, audience: 'recorder' | 'director', includeCheckIn = false) {
    const revision = recordRevision(record);
    if (!revision) throw new ServiceUnavailableException('Revision unavailable');
    return asyncGlobalState.runWithInstanceState(() => {
      // Read-only query. Desks can share the input snapshot, never the engine state or the operator response.
      if (loadFetchedRecords({ [ids.tournamentId]: record }).error) throw new ServiceUnavailableException();
      const reply = queryEngine.matchUpActions({
        ...ids,
        operatorAudience: audience,
        ...(includeCheckIn ? { includeCheckIn } : {}),
      });
      if (reply.error) throw new NotFoundException();
      if (!reply.operatorMatch || (includeCheckIn && typeof reply.operatorMatch.checkInAllowed !== 'boolean'))
        throw new ServiceUnavailableException('Operator query unavailable');
      return { ...ids, revision, match: reply.operatorMatch };
    });
  }
}
