import { documentRequests } from './participantDocumentRequests';

describe('documentRequests', () => {
  const tournamentIds = ['t-1', 't-2'];

  it('requests nothing for scoring, draws or schedules', () => {
    const intents: any[] = [
      { kind: 'matchUpResult', tournamentId: 't-1', matchUp: {} },
      { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd' },
      { kind: 'orderOfPlay', tournamentId: 't-1' },
      { kind: 'touchTournament', tournamentId: 't-1' },
    ];
    expect(documentRequests({ intents, methods: [{ method: 'setMatchUpStatus' }], tournamentIds })).toEqual({
      tournamentIds: [],
      participantIds: {},
    });
  });

  it('names the participants each change named, joined per tournament', () => {
    const intents: any[] = [
      { kind: 'participants', tournamentId: 't-2', participantIds: ['p-3', 'p-1'] },
      { kind: 'deleteParticipants', tournamentId: 't-2', participantIds: ['p-2', 'p-1'] },
      { kind: 'claimPerson', tournamentId: 't-1', participantId: 'p-9', personId: 'x' },
    ];
    const requests = documentRequests({ intents, tournamentIds });
    expect(requests.tournamentIds.sort()).toEqual(['t-1', 't-2']);
    expect(requests.participantIds).toEqual({ 't-1': ['p-9'], 't-2': ['p-1', 'p-2', 'p-3'] });
  });

  it('a participant change that names nobody makes the tournament whole, whatever else named', () => {
    for (const intents of [
      [
        { kind: 'participants', tournamentId: 't-1', participantIds: ['p-1'] },
        { kind: 'participants', tournamentId: 't-1' },
      ],
      [
        { kind: 'participants', tournamentId: 't-1' },
        { kind: 'participants', tournamentId: 't-1', participantIds: ['p-1'] },
      ],
    ] as any[]) {
      const requests = documentRequests({ intents, tournamentIds });
      expect(requests).toEqual({ tournamentIds: ['t-1'], participantIds: {} });
    }
  });

  it('requests every tournament of a call that attaches or removes a policy, each as a whole', () => {
    const intents: any[] = [{ kind: 'participants', tournamentId: 't-1', participantIds: ['p-1'] }];
    for (const method of ['attachPolicies', 'removePolicy']) {
      const requests = documentRequests({ intents, methods: [{ method }], tournamentIds });
      expect(requests.tournamentIds.sort()).toEqual(tournamentIds);
      expect(requests.participantIds).toEqual({});
    }
  });
});
