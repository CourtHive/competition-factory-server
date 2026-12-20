import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { markRecordRevision } from 'src/storage/postgres/recordRevision';
import { defined, itemStructure } from '../../tests/helpers/defined';
import { checkInMethod, checkInRequest } from './checkInRequest';
import { OperatorMatchService } from './operator-match.service';
import { operatorPrecondition } from './scoreRequest';
import { describe, expect, it, vi } from 'vitest';
import { mocksEngine } from 'competition-factory';

const user = {
  userId: 'desk-a',
  email: 'private@example.test',
  isSuperAdmin: false,
  globalRoles: [],
  providerIds: ['p'],
  providerRoles: { p: 'PROVIDER_ADMIN' },
  actingProviderId: 'p',
};
function fixture() {
  const { tournamentRecord: record } = mocksEngine.generateTournamentRecord({
    nonRandom: 902,
    drawProfiles: [{ drawSize: 4, eventType: 'DOUBLES' }],
  });
  record.parentOrganisation = { organisationId: 'p', organisationName: 'Club', organisationAbbreviation: 'C' };
  const event = defined(record.events?.[0]);
  const draw = defined(event.drawDefinitions?.[0]);
  const match = defined(itemStructure(draw.structures?.[0]).matchUps?.find((row) => row.roundNumber === 1));
  const target = {
    tournamentId: record.tournamentId,
    eventId: event.eventId,
    drawId: draw.drawId,
    matchUpId: match.matchUpId,
  };
  markRecordRevision(record, target.tournamentId, 'one');
  const grants = ['canEnterScores', 'canEditParticipantDetails'].map((capability) => ({
    capability,
    providerId: 'p',
    userId: user.userId,
    tournamentId: target.tournamentId,
    scope: {},
  }));
  const records = { [target.tournamentId]: record };
  const gate = vi.fn().mockResolvedValue(null);
  const findForSubject = vi.fn().mockResolvedValue(grants);
  const commit = vi.fn(async (payload) => {
    await payload[operatorPrecondition](records);
    return { success: true, durableReceipt: true, results: [{ changed: true }] };
  });
  const service = new OperatorMatchService(
    { commit } as never,
    { fetchTournamentRecords: async () => ({ tournamentRecords: records }) } as never,
    { gate } as never,
    { findForSubject } as never,
  );
  const command = (participantId: string, checkedIn = true) =>
    checkInRequest({ target, commandId: 'presence-001', participantId, checkedIn });
  return { service, target, match, gate, commit, grants, findForSubject, command };
}

describe('protected individual match presence', () => {
  it('accepts only explicit state, identity of the target and a command key', () => {
    const { command } = fixture();
    const valid = command('player');
    for (const invalid of [
      { checkedIn: 'true' },
      { participantId: '' },
      { commandId: 'short' },
      { attributedTo: { userId: 'fake' } },
      { occurredAt: '2026-01-01' },
      { method: 'toggleParticipantCheckInState' },
      { target: { ...valid.target, scope: {} } },
    ])
      expect(() => checkInRequest({ ...valid, ...invalid })).toThrow(BadRequestException);
  });
  it('keeps score access while omitting presence on a missing, stale, unrelated or denied grant', async () => {
    const { service, target, grants, gate, commit, findForSubject, command } = fixture();
    for (const grant of [
      { ...grants[1], userId: 'other' },
      { ...grants[1], providerId: 'old' },
      { ...grants[1], notAfter: new Date(0).toISOString() },
      { ...grants[1], scope: { matchUpIds: ['other'] } },
      { ...grants[1], capability: 'canEnterScores' },
    ]) {
      findForSubject.mockResolvedValue([grants[0], grant]);
      expect(await service.read(target, user)).not.toHaveProperty('presence');
      await expect(service.checkIn(command('somebody'), user)).rejects.toThrow(ForbiddenException);
    }
    findForSubject.mockResolvedValue(grants);
    gate.mockImplementation(({ requestedMethods }) => (requestedMethods.includes(checkInMethod) ? 'denied' : null));
    expect(await service.read(target, user)).not.toHaveProperty('presence');
    await expect(service.checkIn(command('somebody'), user)).rejects.toThrow(ForbiddenException);
    expect(commit).not.toHaveBeenCalled();
  });
  it('names each individual and stamps the verified operator, server time and unique attestation under lock', async () => {
    const { service, target, commit, command } = fixture();
    const detail = await service.read(target, user);
    const presence = defined('presence' in detail ? detail.presence : undefined);
    expect(presence).toMatchObject({ total: 4, checkedInCount: 0, checkOutAllowed: true, checkInAllowed: true });
    const participantId = presence.participants[0].participantId;
    await expect(service.checkIn(command(participantId), user)).resolves.toEqual({
      commandId: 'presence-001',
      accepted: true,
      changed: true,
    });
    const payload = commit.mock.calls[0][0];
    expect(payload.methods).toEqual([
      {
        method: checkInMethod,
        params: {
          ...target,
          participantId,
          checkedIn: true,
          attributedTo: { attributionType: 'USER', userId: user.userId },
          attestationId: expect.any(String),
          occurredAt: expect.any(String),
        },
      },
    ]);
    await service.checkIn(command(participantId), user);
    expect(commit.mock.calls[1][0].commandFingerprint).toBe(payload.commandFingerprint);
  });
  it('rechecks current subject, checkout lock and authority after the first admission', async () => {
    const { service, target, match, command, findForSubject, grants } = fixture();
    const detail = await service.read(target, user);
    const presence = defined('presence' in detail ? detail.presence : undefined);
    await expect(service.checkIn(command('not-in-this-match'), user)).rejects.toThrow(ConflictException);
    const request = command(presence.participants[0].participantId, false);
    match.matchUpStatus = 'IN_PROGRESS';
    await expect(service.checkIn(request, user)).rejects.toThrow(ConflictException);
    findForSubject.mockResolvedValueOnce(grants).mockResolvedValueOnce([grants[0]]);
    await expect(service.checkIn(request, user)).rejects.toThrow(ForbiddenException);
  });
});
