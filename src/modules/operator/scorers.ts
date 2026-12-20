import { GRANT_STORAGE, type IGrantStorage, type TournamentGrantRow } from 'src/storage/interfaces';
import { isWithinWindow, isTournamentWide, isEvaluableScope } from '../factory/helpers/grantScope';
import { CommandReceipts, commandFingerprint } from 'src/storage/postgres/commandReceipts';
import { MutationAuthorizationService } from '../factory/mutation-authorization.service';
import { TournamentStorageService } from 'src/storage/tournament-storage.service';
import { getCreatedByUserId } from '../factory/helpers/checkTournamentAccess';
import { sessionProviderId } from '../factory/helpers/actingProviderScope';
import { OperatorScorers } from 'src/storage/postgres/operatorScorers';
import { ASSIGN_SCORERS } from '../factory/helpers/grantValidation';
import { withTournamentLock } from 'src/services/tournamentMutex';
import { checkedObject, validOperatorId } from './matchRequest';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  Inject,
} from '@nestjs/common';

// constants and types
import type { UserContext } from '../account/auth/decorators/user-context.decorator';
import { PROVIDER_ADMIN } from 'src/common/constants/roles';
import type { Tournament } from 'competition-factory';

export function scorerRequest(body: unknown) {
  const { tournamentId, commandId, email } = checkedObject(body, ['tournamentId', 'commandId', 'email']);
  if (
    !validOperatorId(tournamentId) ||
    typeof commandId !== 'string' ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(commandId) ||
    typeof email !== 'string' ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  )
    throw new BadRequestException();
  return { tournamentId, commandId, email: email.toLowerCase() };
}

// Ownership is recorded by CFS as createdByUserId. A DIRECTOR assignment or a wildcard
// scoring grant is never a delegation to appoint other people.
export function canAssignScorers(user: UserContext, record: Tournament, rows: TournamentGrantRow[]) {
  const provider = sessionProviderId(user);
  if (
    !provider ||
    user.apiKey ||
    !user.userId ||
    !user.providerIds.includes(provider) ||
    record?.parentOrganisation?.organisationId !== provider
  )
    return false;
  if (user.providerRoles?.[provider] === PROVIDER_ADMIN) return true;
  return (
    getCreatedByUserId(record) === user.userId &&
    rows.some(
      (row) =>
        row.userId === user.userId &&
        row.tournamentId === record.tournamentId &&
        row.providerId === provider &&
        row.capability === ASSIGN_SCORERS &&
        isWithinWindow(row) &&
        isEvaluableScope(row.scope) &&
        isTournamentWide(row.scope),
    )
  );
}

@Injectable()
export class ScorerProvisioning {
  constructor(
    private readonly receipts: CommandReceipts,
    private readonly storage: TournamentStorageService,
    private readonly scorers: OperatorScorers,
    private readonly authorization: MutationAuthorizationService,
    @Inject(GRANT_STORAGE) private readonly grants: IGrantStorage,
  ) {}

  async assign({ tournamentId, commandId, email }: ReturnType<typeof scorerRequest>, user?: UserContext) {
    const provider = sessionProviderId(user);
    if (!user?.userId || user.apiKey || !provider || !user.providerIds.includes(provider))
      throw new ForbiddenException();
    const authorize = async () => {
      const snapshot = await this.storage.fetchTournamentRecords({ tournamentId });
      const record = snapshot.tournamentRecords?.[tournamentId];
      const rows = await this.grants.findForSubject(user.userId, tournamentId);
      if (
        !canAssignScorers(user, record, rows) ||
        !(await this.authorization.scoringCatalogue(provider, user, [tournamentId])).includes(tournamentId)
      )
        throw new ForbiddenException();
      return getCreatedByUserId(record);
    };
    const payload = {
      commandActor: user.userId,
      commandId,
      commandFingerprint: commandFingerprint({
        tournamentId,
        methods: [{ kind: 'operator-assign-scorer', provider, email }],
      }),
    };
    return withTournamentLock([tournamentId], async () => {
      await authorize();
      const receipt = await this.receipts.execute(payload, async () => {
        const creator = await authorize();
        await this.scorers.assign({
          tournamentId,
          provider,
          actor: user.userId,
          admin: user.providerRoles[provider] === PROVIDER_ADMIN,
          creator,
          email,
          delegation: ASSIGN_SCORERS,
        });
        return { success: true };
      });
      if (!receipt?.success || !receipt.durableReceipt) throw new ServiceUnavailableException();
      return { commandId, accepted: true };
    });
  }
}
