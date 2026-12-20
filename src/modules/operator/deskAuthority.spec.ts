import { validateCapability } from '../factory/helpers/grantValidation';
import { canAssignScorers, scorerRequest } from './scorers';
import { BadRequestException } from '@nestjs/common';
import { arrivalRequest } from './attendance';
import { describe, expect, it } from 'vitest';

// constants and types
import type { Tournament } from 'competition-factory';

describe('official desk delegation', () => {
  const user = {
    userId: 'owner',
    email: 'owner@example.test',
    isSuperAdmin: false,
    globalRoles: [],
    providerIds: ['p'],
    providerRoles: { p: 'DIRECTOR' },
    actingProviderId: 'p',
  };
  const record = {
    tournamentId: 't',
    parentOrganisation: { organisationId: 'p' },
    extensions: [{ name: 'createdByUserId', value: 'owner' }],
  } as Tournament;
  const grant = {
    grantId: 'g',
    userId: 'owner',
    providerId: 'p',
    tournamentId: 't',
    capability: 'canAssignScorers',
    scope: {},
  };
  it('allows a current provider administrator or the recorded creator with explicit wide authority', () => {
    expect(validateCapability(grant.capability)).toBeNull();
    expect(canAssignScorers({ ...user, providerRoles: { p: 'PROVIDER_ADMIN' } }, record, [])).toBe(true);
    expect(canAssignScorers(user, record, [grant])).toBe(true);
    expect(canAssignScorers(user, record, [])).toBe(false);
    expect(canAssignScorers(user, { ...record, extensions: [] }, [grant])).toBe(false);
    expect(canAssignScorers({ ...user, actingProviderId: 'other' }, record, [grant])).toBe(false);
    expect(canAssignScorers({ ...user, providerSelectionPending: true }, record, [grant])).toBe(false);
    for (const changed of [
      { capability: '*' },
      { capability: 'canEnterScores' },
      { userId: 'other' },
      { providerId: 'other' },
      { tournamentId: 'other' },
      { scope: { courtIds: ['x'] } },
      { notAfter: '2020-01-01' },
      { notBefore: '2099-01-01' },
    ])
      expect(canAssignScorers(user, record, [{ ...grant, ...changed }])).toBe(false);
  });
  it('only accepts a fixed assignment and exact attendance intent', () => {
    const scoring = { tournamentId: 't', commandId: 'command-001', email: 'User@example.test' };
    expect(scorerRequest(scoring).email).toBe('user@example.test');
    for (const bad of [
      { role: 'DIRECTOR' },
      { scope: {} },
      { userId: 'u' },
      { providerId: 'p' },
      { email: 'bad' },
      { commandId: 'x' },
    ])
      expect(() => scorerRequest({ ...scoring, ...bad })).toThrow(BadRequestException);
    const arrival = {
      target: { tournamentId: 't', eventId: 'e', drawId: 'd', matchUpId: 'm' },
      commandId: 'arrival-001',
      revision: 'x'.repeat(43),
      participantId: 'player',
      venueId: 'venue',
      date: '2026-12-19',
      present: true,
    };
    expect(arrivalRequest(arrival)).toEqual(arrival);
    for (const bad of [
      { occurredAt: '2026-12-18' },
      { attributedTo: {} },
      { date: 'yesterday' },
      { present: 'true' },
      { participantId: '' },
      { venueId: undefined },
    ])
      expect(() => arrivalRequest({ ...arrival, ...bad })).toThrow(BadRequestException);
  });
});
