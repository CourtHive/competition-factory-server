import { governors, operatorArrival, type Tournament } from 'competition-factory';
import { checkedObject, validOperatorId, type MatchIds } from './matchRequest';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { recordRevision } from 'src/storage/postgres/recordRevision';
import asyncGlobalState from '../factory/engines/asyncGlobalState';
import { matchPresence } from './matchPresence';
import { callRequest } from './dispatch';

export const arrivalMethod = 'modifyParticipantsSignInStatus';

export function arrivalRequest(body: unknown) {
  const fields = checkedObject(body, [
    'target',
    'commandId',
    'revision',
    'date',
    'participantId',
    'venueId',
    'present',
  ]);
  const { target, commandId, revision, date, participantId, venueId, present } = fields;
  const reviewed = callRequest({ target, commandId, revision });
  if (
    !validOperatorId(participantId) ||
    !validOperatorId(venueId) ||
    typeof present !== 'boolean' ||
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date)
  )
    throw new BadRequestException('Invalid attendance request');
  return { ...reviewed, date, participantId, venueId, present };
}

// Daily tournament attendance is independent of match check-in. Use only the individuals
// in the authorized lineup and the venue on this match's unambiguous schedule cell.
export function attendance(
  target: MatchIds,
  tournamentRecord: Tournament,
  participantIds: string[],
  occurredAt = new Date().toISOString(),
) {
  if (!participantIds.length) return;
  return asyncGlobalState.runWithInstanceState(() => {
    const { scheduleCells } = governors.queryGovernor.getScheduleProjection({ tournamentRecord });
    const cells = scheduleCells?.filter(
      (c) => c.matchUpId === target.matchUpId && c.drawId === target.drawId && c.eventId === target.eventId,
    );
    const cell = cells?.[0];
    if (!cell?.venueId || cells?.length !== 1) return;
    const day = operatorArrival({ tournamentRecord, venueId: cell.venueId, occurredAt, participantIds });
    if (!day || day.date !== cell.scheduledDate) return;
    const { participants, ...venue } = day;
    return { ...venue, presentIds: participants.filter((p) => p.present).map((p) => p.participantId) };
  });
}

export function requireAttendance(
  command: ReturnType<typeof arrivalRequest>,
  record: Tournament,
  userId: string,
  occurredAt: string,
  applied = false,
) {
  const { target, date, venueId, participantId, present, revision } = command;
  const players = matchPresence(target, record, userId).participants.map((p) => p.participantId);
  const day = attendance(target, record, players, occurredAt);
  if (
    !day ||
    day.date !== date ||
    day.venueId !== venueId ||
    !players.includes(participantId) ||
    (applied ? day.presentIds.includes(participantId) !== present : recordRevision(record) !== revision)
  )
    throw new ConflictException('Review the current venue day and lineup');
}
