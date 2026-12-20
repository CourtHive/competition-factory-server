import { operatorPlacementOptions, governors, type Tournament } from 'competition-factory';
import { checkedObject, matchRequest, validOperatorId } from './matchRequest';
import { BadRequestException, ConflictException } from '@nestjs/common';
import asyncGlobalState from '../factory/engines/asyncGlobalState';

// constants and types
import type { MatchIds } from './matchRequest';

export const placementMethod = 'addMatchUpScheduleItems';
const validTime = (time: unknown): time is string => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

export function optionsRequest(body: unknown) {
  const { target, proposedTime } = checkedObject(body, ['target', 'proposedTime']);
  if (proposedTime !== undefined && !validTime(proposedTime)) throw new BadRequestException();
  return { target: matchRequest(target), proposedTime };
}

export function placementRequest(body: unknown) {
  const data = checkedObject(body, [
    'target',
    'commandId',
    'scheduledDate',
    'scheduledTime',
    'venueId',
    'courtId',
    'courtOrder',
    'timeZone',
  ]);
  const { commandId, timeZone } = data;
  if (
    typeof commandId !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(commandId) ||
    typeof timeZone !== 'string' ||
    !timeZone.length ||
    timeZone.length > 100
  )
    throw new BadRequestException('Invalid placement');
  return { target: matchRequest(data.target), commandId, timeZone, schedule: position(data) };
}

export function position({ scheduledDate, scheduledTime, venueId, courtId, courtOrder }: Record<string, unknown>) {
  if (
    !validOperatorId(venueId) ||
    !validOperatorId(courtId) ||
    !validTime(scheduledTime) ||
    typeof scheduledDate !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) ||
    typeof courtOrder !== 'number' ||
    !Number.isSafeInteger(courtOrder) ||
    courtOrder < 1
  )
    throw new BadRequestException('Invalid position');
  return { scheduledDate, scheduledTime, venueId, courtId, courtOrder };
}

export function placementOptions(target: MatchIds, tournamentRecord: Tournament, proposedTime?: string) {
  return asyncGlobalState.runWithInstanceState(() =>
    operatorPlacementOptions({ tournamentRecord, target, proposedTime, now: Date.now() }),
  );
}

type Placement = ReturnType<typeof placementRequest>;

export function requireOpenSlot(command: Placement, record: Tournament) {
  const { target, schedule, timeZone } = command;
  const options = placementOptions(target, record, schedule.scheduledTime);
  if (
    options.timeZone !== timeZone ||
    options.scheduledDate !== schedule.scheduledDate ||
    options.scheduledTime !== schedule.scheduledTime ||
    !options.choices.some(
      (choice) =>
        choice.courtId === schedule.courtId &&
        choice.venueId === schedule.venueId &&
        choice.courtOrder === schedule.courtOrder,
    )
  )
    throw new ConflictException('Court options changed');
}

export function requirePlaced(command: Placement, tournamentRecord: Tournament) {
  const { target, schedule } = command;
  const { scheduleCells } = governors.queryGovernor.getScheduleProjection({ tournamentRecord });
  const actual = scheduleCells?.find(
    (cell) => cell.matchUpId === target.matchUpId && cell.drawId === target.drawId && cell.eventId === target.eventId,
  );
  if (
    !actual ||
    actual.courtId !== schedule.courtId ||
    actual.courtOrder !== schedule.courtOrder ||
    actual.venueId !== schedule.venueId ||
    actual.scheduledDate !== schedule.scheduledDate ||
    actual.scheduledTime !== schedule.scheduledTime
  )
    throw new ConflictException('Placement not applied');
}
