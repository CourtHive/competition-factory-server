import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { UserContext } from 'src/modules/account/auth/decorators/user-context.decorator';
import { actingProviderAllows } from 'src/modules/factory/helpers/actingProviderScope';
import { PROVIDER_ADMIN } from 'src/common/constants/roles';
import type { MintProviderScoringTokenParams } from './tracker-token.service';

// A short, signed roster bounds both the publisher's authority and the bearer header.
// Providers can partition tournaments across tokens without splitting scorer identities.
const MAX_BATCH = 96;
const MAX_ROSTER_BYTES = 4096;
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;

export function providerFeedClaims(params: MintProviderScoringTokenParams, tournament: any, ctx?: UserContext) {
  const owner = tournament?.parentOrganisation?.organisationId;
  // Always require actual provider authority, even when legacy tournament scoping is disabled.
  if (
    typeof owner !== 'string' ||
    !owner.trim() ||
    !ctx ||
    !actingProviderAllows(ctx, owner) ||
    !(ctx.isSuperAdmin || ctx.providerRoles?.[owner] === PROVIDER_ADMIN)
  ) {
    throw new ForbiddenException('Provider feed requires the owning provider or a superadmin');
  }
  if (params.personId !== undefined || params.verified !== undefined || params.displayName !== undefined) {
    throw new BadRequestException('A provider feed cannot assert a personal identity');
  }
  const ids = params.matchUpIds;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > MAX_BATCH ||
    ids.some((id) => typeof id !== 'string' || !identifier.test(id)) ||
    new Set(ids).size !== ids.length ||
    JSON.stringify(ids).length > MAX_ROSTER_BYTES
  ) {
    throw new BadRequestException('Supply a unique batch of up to 96 matchUpIds within 4096 bytes');
  }

  const missing = new Set(ids);
  // Only actual draw matchUps count, including nested structures and team tie rubbers.
  function visit(nodes: any[], match = false) {
    for (const node of nodes ?? []) {
      if (match && node?.matchUpId) missing.delete(node.matchUpId);
      if (node?.structures) visit(node.structures);
      if (node?.matchUps) visit(node.matchUps, true);
      if (node?.tieMatchUps) visit(node.tieMatchUps, true);
    }
  }
  for (const event of tournament.events ?? []) visit(event.drawDefinitions);
  if (missing.size) throw new BadRequestException('Unknown tournament matchUp');
  const name = tournament.parentOrganisation.organisationName;
  const displayName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : owner;
  return { providerFeed: true, matchUpIds: ids, displayName };
}
