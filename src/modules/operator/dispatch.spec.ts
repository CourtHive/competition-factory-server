import { BadRequestException, ConflictException } from '@nestjs/common';
import { callRequest, requireReady } from './dispatch';
import { describe, expect, it } from 'vitest';

const target = { tournamentId: 't', eventId: 'e', drawId: 'd', matchUpId: 'm' };
const command = { target, commandId: 'match-call-1', revision: 'a'.repeat(43) };
describe('operator call', () => {
  it('accepts only reviewed identifiers, never a clock, a court or a method', () => {
    expect(callRequest(command)).toEqual(command);
    for (const edit of [
      { revision: '' },
      { calledAt: new Date().toISOString() },
      { courtId: 'c' },
      { method: 'setMatchUpStatus' },
      { target: { ...target, venueId: 'v' } },
    ])
      expect(() => callRequest({ ...command, ...edit })).toThrow(BadRequestException);
  });
  it('requires a revision from the locked record', () => {
    expect(() => requireReady(command, { tournamentId: 't' }, Date.now())).toThrow(ConflictException);
  });
});
