import { operatorPlacementOptions, governors, type Tournament } from 'competition-factory';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { recordRevision } from 'src/storage/postgres/recordRevision';
import asyncGlobalState from '../factory/engines/asyncGlobalState';
import { checkedObject, matchRequest } from './matchRequest';
import { placementMethod, position } from './placement';
import { callRequest } from './dispatch';

// constants and types
import type { MatchIds } from './matchRequest';

export function queueRequest(body: unknown) {
  const data = checkedObject(body, ['target', 'commandId', 'revision', 'action', 'from', 'to', 'peer']);
  const { target, commandId, revision } = callRequest({
    target: data.target,
    commandId: data.commandId,
    revision: data.revision,
  });
  const { action } = data;
  if (action !== 'move' && action !== 'release' && action !== 'swap') throw new BadRequestException();
  const slot = (value: unknown) =>
    position(checkedObject(value, ['scheduledDate', 'scheduledTime', 'venueId', 'courtId', 'courtOrder']));
  const from = slot(data.from);
  const to = data.to === undefined ? undefined : slot(data.to);
  const peer = data.peer === undefined ? undefined : matchRequest(data.peer);
  if (
    (action === 'release') !== !to ||
    (action === 'swap') !== !!peer ||
    (peer && (peer.tournamentId !== target.tournamentId || peer.matchUpId === target.matchUpId)) ||
    (to && (to.scheduledDate !== from.scheduledDate || to.venueId !== from.venueId)) ||
    (action === 'move' && (!to || to.courtId === from.courtId || to.scheduledTime !== from.scheduledTime)) ||
    (action === 'swap' && (!to || to.courtId !== from.courtId || to.courtOrder === from.courtOrder))
  )
    throw new BadRequestException();
  return { action, target, commandId, revision, from, to, peer };
}
type Review = ReturnType<typeof queueRequest>;
type Position = Review['from'];

export function queueOptions(target: MatchIds, record: Tournament) {
  const revision = recordRevision(record);
  if (!revision) throw new ConflictException('Missing court revision');
  const options = asyncGlobalState.runWithInstanceState(() =>
    operatorPlacementOptions({
      tournamentRecord: record,
      target,
      now: Date.now(),
      reviewAssignment: true,
    }),
  );
  return { ...options, revision };
}

function sameSlot(a: Position, b: Partial<Position>) {
  return (
    a.scheduledDate === b.scheduledDate &&
    a.scheduledTime === b.scheduledTime &&
    a.venueId === b.venueId &&
    a.courtId === b.courtId &&
    a.courtOrder === b.courtOrder
  );
}
export function requireQueueChoice(command: Review, record: Tournament) {
  const { target, from, to, peer, revision } = command;
  if (recordRevision(record) !== revision) throw new ConflictException('Court changed');
  const { current, scheduledDate, choices, exchanges } = queueOptions(target, record);
  if (!current || !sameSlot(from, { scheduledDate, ...current })) throw new ConflictException('Court changed');
  if (!to) return;
  if (peer) {
    if (
      exchanges?.some(
        (x) =>
          x.target.eventId === peer.eventId &&
          x.target.drawId === peer.drawId &&
          x.target.matchUpId === peer.matchUpId &&
          sameSlot(to, { scheduledDate, ...x }),
      )
    )
      return;
  } else if (choices.some((c) => sameSlot(to, { scheduledDate, scheduledTime: from.scheduledTime, ...c }))) return;
  throw new ConflictException('Queue changed');
}

export function queueMethods({ target, from, to, peer }: Review) {
  const assign = (ids: MatchIds, schedule: Partial<Position> | { courtId: string; courtOrder: string }) => ({
    method: placementMethod,
    params: {
      ...ids,
      schedule,
      removePriorValues: true,
      proConflictDetection: true,
      errorOnAnachronism: true,
      errorOnUnknownAttributes: true,
    },
  });
  const release = assign(target, { courtId: '', courtOrder: '' });
  if (!to) return [release];
  // Free the first position, move the neighbour, then fill the second position in the same durable command.
  return peer ? [release, assign(peer, from), assign(target, to)] : [assign(target, to)];
}

export function requireQueueResult({ target, from, to, peer }: Review, tournamentRecord: Tournament) {
  const { scheduleCells } = governors.queryGovernor.getScheduleProjection({ tournamentRecord });
  const check = (ids: MatchIds, expected?: Position) => {
    const matches = scheduleCells?.filter(
      (c) => c.matchUpId === ids.matchUpId && c.drawId === ids.drawId && c.eventId === ids.eventId,
    );
    const cell = matches?.[0];
    if (!cell || matches?.length !== 1) throw new ConflictException('Queue unavailable');
    const valid = expected
      ? sameSlot(expected, cell)
      : !cell.courtId &&
        !cell.courtOrder &&
        cell.scheduledDate === from.scheduledDate &&
        cell.scheduledTime === from.scheduledTime;
    if (!valid) throw new ConflictException('Queue change failed');
  };
  check(target, to);
  if (peer) check(peer, from);
}
