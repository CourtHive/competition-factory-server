import { checkedObject, matchRequest, type MatchIds } from './matchRequest';
import { operatorDispatch, type Tournament } from 'competition-factory';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { recordRevision } from 'src/storage/postgres/recordRevision';
import asyncGlobalState from '../factory/engines/asyncGlobalState';

export const callMethod = 'setMatchUpCalledAt';

export function callRequest(body: unknown) {
  const { target, commandId, revision } = checkedObject(body, ['target', 'commandId', 'revision']);
  if (
    typeof commandId !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(commandId) ||
    typeof revision !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(revision)
  )
    throw new BadRequestException('Invalid call');
  return { target: matchRequest(target), commandId, revision };
}

export function dispatchState(target: MatchIds, tournamentRecord: Tournament, now = Date.now()) {
  return asyncGlobalState.runWithInstanceState(() => operatorDispatch({ tournamentRecord, target, now }));
}

export function requireReady(command: ReturnType<typeof callRequest>, record: Tournament, now: number) {
  if (recordRevision(record) !== command.revision || !dispatchState(command.target, record, now).ready)
    throw new ConflictException('Match or court changed');
}
