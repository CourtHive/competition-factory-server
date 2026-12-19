import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { loadFetchedRecords } from '../factory/helpers/loadFetchedRecords';
import asyncGlobalState from '../factory/engines/asyncGlobalState';
import { queryEngine } from '../factory/engines/queryEngine';

// constants and types
import type { MatchIds } from './matchRequest';

interface PresenceFact {
  participantId: string;
  occurredAt?: string;
  attributedTo?: { attributionType: string; userId?: string };
}
interface Individual {
  participantId: string;
  participantName?: string;
  sideNumber?: number;
  checkedIn: boolean;
}

// Only the guarded detail uses the named history read. Never send raw history, other operators'
// identifiers, contact details or notes to the desk. Factory orders facts oldest first.
export function matchPresence(ids: MatchIds, record: unknown, userId: string) {
  return asyncGlobalState.runWithInstanceState(() => {
    if (loadFetchedRecords({ [ids.tournamentId]: record }).error) throw new ServiceUnavailableException();
    const state = queryEngine.getMatchUpCheckInState({ ...ids });
    if (state.error) throw new NotFoundException();
    if (typeof state.checkOutAllowed !== 'boolean') throw new ServiceUnavailableException();
    const history = queryEngine.getMatchUpCheckInHistory({ ...ids });
    if (!history.success || !history.checkIns) throw new ServiceUnavailableException();
    const latest = new Map<string, PresenceFact>();
    for (const fact of history.checkIns) latest.set(fact.participantId, fact);
    const players: Individual[] = state.participants;
    const participants = players.map(({ participantId, participantName, sideNumber, checkedIn }) => {
      const fact = latest.get(participantId);
      const actor = fact?.attributedTo;
      const operator = actor?.attributionType === 'USER' ? (actor.userId === userId ? 'self' : 'other') : undefined;
      return { participantId, participantName, sideNumber, checkedIn, occurredAt: fact?.occurredAt, operator };
    });
    return {
      participants,
      checkedInCount: state.checkedInCount,
      total: state.total,
      checkOutAllowed: state.checkOutAllowed,
    };
  });
}
