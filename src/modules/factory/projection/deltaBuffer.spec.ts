import {
  createDeltaBuffer,
  recordAddDraw,
  recordAddMatchUps,
  recordDeleteDraw,
  recordDeleteEvent,
  recordDraw,
  recordDeleteMatchUps,
  recordEntries,
  recordEvents,
  recordOrderOfPlay,
  recordParticipantPublish,
  recordSchedulingProfile,
  recordSeeds,
  recordMatchUpResult,
  recordParticipants,
  recordPersonClaims,
  recordPositionAssignments,
  withDrawChangeFlattens,
} from './deltaBuffer';

describe('deltaBuffer recorders', () => {
  it('all recorders are no-ops when the buffer is undefined (feature off)', () => {
    // Must not throw and there is nothing to assert beyond "did not crash".
    expect(() => {
      recordAddMatchUps(undefined, [{ tournamentId: 't', matchUps: [{ drawId: 'd' }] }]);
      recordAddDraw(undefined, [{ tournamentId: 't', drawDefinition: { drawId: 'd' } }]);
      recordMatchUpResult(undefined, { tournamentId: 't', matchUp: { matchUpId: 'm' } });
      recordParticipants(undefined, [{ tournamentId: 't' }]);
      recordDeleteDraw(undefined, [{ tournamentId: 't', drawId: 'd' }]);
    }).not.toThrow();
  });

  it('recordAddMatchUps records one flattenDraw per distinct drawId + a touch', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordAddMatchUps(buffer, [
      { tournamentId: 't-1', matchUps: [{ drawId: 'd1' }, { drawId: 'd1' }, { drawId: 'd2' }] },
    ]);
    const draws = buffer.intents.filter((i) => i.kind === 'flattenDraw').map((i: any) => i.drawId);
    expect(new Set(draws)).toEqual(new Set(['d1', 'd2']));
    expect(buffer.intents.some((i) => i.kind === 'touchTournament')).toBe(true);
  });

  it('falls back to the sole mutation tournamentId when the notice omits it', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordAddDraw(buffer, [{ drawDefinition: { drawId: 'd9' } }]); // no tournamentId in payload
    expect(buffer.intents).toContainEqual({ kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd9' });
  });

  it('skips when tournamentId is ambiguous (multi-tournament mutation, payload omits it)', () => {
    const buffer = createDeltaBuffer(['t-1', 't-2']);
    recordAddDraw(buffer, [{ drawDefinition: { drawId: 'd9' } }]);
    expect(buffer.intents).toHaveLength(0);
  });

  it('recordPositionAssignments scopes the flatten to the structure that owns the assignments', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordPositionAssignments(buffer, [{ tournamentId: 't-1', drawId: 'd1', structureId: 's1' }]);
    expect(buffer.intents).toContainEqual({
      kind: 'flattenDraw',
      tournamentId: 't-1',
      drawId: 'd1',
      structureIds: ['s1'],
    });
  });

  it('recordPositionAssignments flattens the whole draw when the notice names no structure', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordPositionAssignments(buffer, [{ tournamentId: 't-1', drawId: 'd1' }]);
    expect(buffer.intents).toContainEqual({ kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' });
  });

  it('recordParticipants de-dupes per tournament', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordParticipants(buffer, [{ tournamentId: 't-1' }, { tournamentId: 't-1' }]);
    expect(buffer.intents.filter((i) => i.kind === 'participants')).toHaveLength(1);
  });

  it('recordParticipants fans out a participantName intent per changed participant', () => {
    // Regression: participant_name is denormalized onto match_up_competitors and was
    // written ONLY by the draw-scoped flatten, so a rename left those rows stale.
    const buffer = createDeltaBuffer(['t-1']);
    recordParticipants(buffer, [
      {
        tournamentId: 't-1',
        participants: [
          { participantId: 'p-1', participantName: 'Pete Sampras' },
          { participantId: 'p-2', participantName: 'Andre Agassi' },
        ],
      },
    ]);
    expect(buffer.intents.filter((i) => i.kind === 'participantName')).toEqual([
      { kind: 'participantName', tournamentId: 't-1', participantId: 'p-1', participantName: 'Pete Sampras' },
      { kind: 'participantName', tournamentId: 't-1', participantId: 'p-2', participantName: 'Andre Agassi' },
    ]);
    // the entries-fact refresh is unchanged
    expect(buffer.intents.filter((i) => i.kind === 'participants')).toHaveLength(1);
  });

  it('recordParticipants tolerates a payload with no participants array', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordParticipants(buffer, [{ tournamentId: 't-1' }]);
    expect(buffer.intents.filter((i) => i.kind === 'participantName')).toHaveLength(0);
    expect(buffer.intents.filter((i) => i.kind === 'participants')).toHaveLength(1);
  });

  it('recordEntries records one entries intent per event, de-duped, and an unscoped one for a notice with no event', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordEntries(buffer, [
      { tournamentId: 't-1', eventId: 'e1' },
      { tournamentId: 't-1', eventId: 'e1', drawId: 'd1' },
      { tournamentId: 't-1', eventId: 'e2' },
      { tournamentId: 't-1', drawId: 'd1' },
    ]);
    expect(buffer.intents.filter((i) => i.kind === 'entries')).toEqual([
      { kind: 'entries', tournamentId: 't-1', eventId: 'e1' },
      { kind: 'entries', tournamentId: 't-1', eventId: 'e2' },
      { kind: 'entries', tournamentId: 't-1' },
    ]);
  });

  it('recordEntries falls back to the sole mutation tournamentId when the notice omits it', () => {
    const buffer = createDeltaBuffer(['t-9']);
    recordEntries(buffer, [{ eventId: 'e1' }]); // no tournamentId in payload
    expect(buffer.intents).toContainEqual({ kind: 'entries', tournamentId: 't-9', eventId: 'e1' });
  });

  it('recordParticipants scopes the entries refresh to the participants the notices name', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordParticipants(buffer, [
      { tournamentId: 't-1', participants: [{ participantId: 'p2' }, { participantId: 'p1' }] },
      { tournamentId: 't-1', participants: [{ participantId: 'p3' }] },
    ]);
    expect(buffer.intents.filter((i) => i.kind === 'participants')).toEqual([
      { kind: 'participants', tournamentId: 't-1', participantIds: ['p1', 'p2', 'p3'] },
    ]);
  });

  it('recordParticipants falls back to the whole-tournament refresh when any notice cannot be scoped', () => {
    const buffer = createDeltaBuffer(['t-1', 't-2']);
    recordParticipants(buffer, [
      { tournamentId: 't-1', participants: [{ participantId: 'p1' }] },
      { tournamentId: 't-1' }, // names no participants
      { tournamentId: 't-2', participants: [{ participantId: 'p9' }, { participantName: 'no id' }] },
    ]);
    expect(buffer.intents.filter((i) => i.kind === 'participants')).toEqual([
      { kind: 'participants', tournamentId: 't-1' },
      { kind: 'participants', tournamentId: 't-2' },
    ]);
  });

  it('recordEntries is a no-op when the buffer is undefined (feature off)', () => {
    expect(() => recordEntries(undefined, [{ tournamentId: 't-1', eventId: 'e1' }])).not.toThrow();
  });

  it('recordEvents records one events intent per tournament and de-dupes', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordEvents(buffer, [{ tournamentId: 't-1', event: { eventId: 'e1' } }, { tournamentId: 't-1' }]);
    expect(buffer.intents.filter((i) => i.kind === 'events')).toEqual([{ kind: 'events', tournamentId: 't-1' }]);
  });

  it('recordDeleteEvent records a deleteEvent intent per eventId', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordDeleteEvent(buffer, [{ tournamentId: 't-1', eventIds: ['e1', 'e2'] }]);
    expect(buffer.intents.filter((i) => i.kind === 'deleteEvent')).toEqual([
      { kind: 'deleteEvent', tournamentId: 't-1', eventId: 'e1' },
      { kind: 'deleteEvent', tournamentId: 't-1', eventId: 'e2' },
    ]);
  });

  it('recordEvents / recordDeleteEvent are no-ops when the buffer is undefined (feature off)', () => {
    expect(() => {
      recordEvents(undefined, [{ tournamentId: 't-1' }]);
      recordDeleteEvent(undefined, [{ tournamentId: 't-1', eventIds: ['e1'] }]);
    }).not.toThrow();
  });

  it('recordDraw records a draw intent from drawDefinition.drawId (falls back to sole tournamentId)', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordDraw(buffer, [{ drawDefinition: { drawId: 'd1' } }]); // payload omits tournamentId
    expect(buffer.intents).toContainEqual({ kind: 'draw', tournamentId: 't-1', drawId: 'd1' });
    expect(() => recordDraw(undefined, [{ drawDefinition: { drawId: 'd1' } }])).not.toThrow();
  });

  it('recordDraw scoped carries the structures a draw notice lists; a notice listing none stays unscoped', () => {
    const buffer = createDeltaBuffer(['t-1']);
    const scoped = { scoped: true };
    recordDraw(buffer, [{ drawDefinition: { drawId: 'd1' }, structureIds: ['s2', 's1', 's2'] }], scoped);
    recordDraw(buffer, [{ drawDefinition: { drawId: 'd2' }, structureIds: [] }], scoped);
    recordDraw(buffer, [{ drawDefinition: { drawId: 'd3' }, structureIds: ['s1', null] }], scoped);
    // a new draw (ADD_DRAW_DEFINITION) is never scoped, whatever its payload lists
    recordDraw(buffer, [{ drawDefinition: { drawId: 'd4' }, structureIds: ['s1'] }]);
    expect(buffer.intents).toEqual([
      { kind: 'draw', tournamentId: 't-1', drawId: 'd1', structureIds: ['s1', 's2'] },
      { kind: 'draw', tournamentId: 't-1', drawId: 'd2' },
      { kind: 'draw', tournamentId: 't-1', drawId: 'd3' },
      { kind: 'draw', tournamentId: 't-1', drawId: 'd4' },
    ]);
  });

  describe('withDrawChangeFlattens: the per-request decision', () => {
    const drawIntent = (drawId: string, structureIds?: string[]): any =>
      structureIds
        ? { kind: 'draw', tournamentId: 't-1', drawId, structureIds }
        : { kind: 'draw', tournamentId: 't-1', drawId };

    it('flattens a draw changed with no matchUp notice, limited to the structures its notices named', () => {
      const intents = [drawIntent('d1', ['s2']), drawIntent('d1', ['s1'])];
      expect(withDrawChangeFlattens(intents)).toEqual([
        ...intents,
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1', structureIds: ['s1', 's2'] },
      ]);
    });

    it('flattens the whole draw once any of its notices named no structure', () => {
      const flattens = withDrawChangeFlattens([drawIntent('d1', ['s1']), drawIntent('d1')]).filter(
        (intent) => intent.kind === 'flattenDraw',
      );
      expect(flattens).toEqual([{ kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' }]);
    });

    it('adds nothing for a draw whose matchUps the request already writes', () => {
      const scored: any[] = [
        drawIntent('d1', ['s1']),
        { kind: 'matchUpResult', tournamentId: 't-1', matchUp: { matchUpId: 'm1' }, drawId: 'd1' },
      ];
      expect(withDrawChangeFlattens(scored)).toBe(scored);
      const positioned: any[] = [drawIntent('d1'), { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' }];
      expect(withDrawChangeFlattens(positioned)).toBe(positioned);
      const policies: any[] = [drawIntent('d1'), { kind: 'flattenTournamentDraws', tournamentId: 't-1' }];
      expect(withDrawChangeFlattens(policies)).toBe(policies);
    });

    it('a result in another draw, or one that names no draw, does not cover the changed draw', () => {
      const intents: any[] = [
        drawIntent('d1', ['s1']),
        { kind: 'matchUpResult', tournamentId: 't-1', matchUp: { matchUpId: 'm9' }, drawId: 'd2' },
        { kind: 'matchUpResult', tournamentId: 't-1', matchUp: { matchUpId: 'm8' } },
      ];
      const flattened = withDrawChangeFlattens(intents);
      expect(flattened[flattened.length - 1]).toEqual({
        kind: 'flattenDraw',
        tournamentId: 't-1',
        drawId: 'd1',
        structureIds: ['s1'],
      });
    });
  });

  it('recordOrderOfPlay records one orderOfPlay intent per tournament (deduped)', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordOrderOfPlay(buffer, [{ tournamentId: 't-1', scheduledDates: ['2025-01-05'] }, { tournamentId: 't-1' }]);
    expect(buffer.intents.filter((i) => i.kind === 'orderOfPlay')).toEqual([
      { kind: 'orderOfPlay', tournamentId: 't-1' },
    ]);
    expect(() => recordOrderOfPlay(undefined, [{ tournamentId: 't-1' }])).not.toThrow();
  });

  it('recordParticipantPublish records one participantPublish intent per tournament (deduped)', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordParticipantPublish(buffer, [{ tournamentId: 't-1' }, { tournamentId: 't-1' }]);
    expect(buffer.intents.filter((i) => i.kind === 'participantPublish')).toEqual([
      { kind: 'participantPublish', tournamentId: 't-1' },
    ]);
    expect(() => recordParticipantPublish(undefined, [{ tournamentId: 't-1' }])).not.toThrow();
  });

  it('recordSchedulingProfile carries the profile in the intent', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordSchedulingProfile(buffer, [{ tournamentId: 't-1', schedulingProfile: [{ scheduleDate: '2025-01-05' }] }]);
    expect(buffer.intents).toContainEqual({
      kind: 'schedulingProfile',
      tournamentId: 't-1',
      schedulingProfile: [{ scheduleDate: '2025-01-05' }],
    });
  });

  it('recordSeeds records a seeds intent per structure (falls back to sole tournamentId)', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordSeeds(buffer, [{ drawId: 'd1', structureId: 's1' }]); // payload omits tournamentId
    expect(buffer.intents).toContainEqual({ kind: 'seeds', tournamentId: 't-1', structureId: 's1' });
  });

  it('recordSeeds skips a notice with no structureId and is a no-op when the buffer is off', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordSeeds(buffer, [{ tournamentId: 't-1' }]);
    expect(buffer.intents).toHaveLength(0);
    expect(() => recordSeeds(undefined, [{ tournamentId: 't-1', structureId: 's1' }])).not.toThrow();
  });

  it('recordDeleteMatchUps records a deleteMatchUps intent carrying the matchUpIds', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordDeleteMatchUps(buffer, [{ tournamentId: 't-1', matchUpIds: ['m1', 'm2'] }]);
    expect(buffer.intents).toContainEqual({ kind: 'deleteMatchUps', tournamentId: 't-1', matchUpIds: ['m1', 'm2'] });
  });

  it('recordDeleteMatchUps skips a notice with no matchUpIds and is a no-op when the buffer is off', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordDeleteMatchUps(buffer, [{ tournamentId: 't-1', matchUpIds: [] }]);
    expect(buffer.intents).toHaveLength(0);
    expect(() => recordDeleteMatchUps(undefined, [{ tournamentId: 't-1', matchUpIds: ['m1'] }])).not.toThrow();
  });

  it('recordPersonClaims records a claim only for a participant carrying the CANONICAL_PERSON stamp', () => {
    const buffer = createDeltaBuffer(['t-1']);
    recordPersonClaims(
      buffer,
      [
        {
          tournamentId: 't-1',
          participants: [
            {
              participantId: 'pa-1',
              person: {
                personOtherIds: [
                  { organisationId: 'USTA', personId: '5' },
                  { organisationId: 'CANONICAL_PERSON', personId: 'canon-9' },
                ],
              },
            },
            { participantId: 'pa-2', person: { personOtherIds: [{ organisationId: 'USTA', personId: '6' }] } },
          ],
        },
      ],
      'CANONICAL_PERSON',
    );
    const claims = buffer.intents.filter((i) => i.kind === 'claimPerson');
    expect(claims).toEqual([{ kind: 'claimPerson', tournamentId: 't-1', participantId: 'pa-1', personId: 'canon-9' }]);
  });
});
