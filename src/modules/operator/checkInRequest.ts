import { checkedObject, matchRequest, validOperatorId } from './matchRequest';
import { BadRequestException } from '@nestjs/common';

export const checkInMethod = 'setParticipantCheckInState';

export function checkInRequest(body: unknown) {
  const data = checkedObject(body, ['target', 'participantId', 'checkedIn', 'commandId']);
  const target = matchRequest(data.target);
  const { participantId, checkedIn, commandId } = data;
  if (
    !validOperatorId(participantId) ||
    typeof checkedIn !== 'boolean' ||
    typeof commandId !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(commandId)
  )
    throw new BadRequestException('Invalid check-in request');
  return { target, participantId, checkedIn, commandId };
}
