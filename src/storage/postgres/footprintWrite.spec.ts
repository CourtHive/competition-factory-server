import { footprintRowsPayload, footprintWritePayload, narrowingMisses } from './footprintWrite';

const loadedFootprint = { tournament: false, shards: ['shell', 'draw', 'participants'], drawIds: ['d2'], eventIds: [] };

// A partial record as the reader builds it: every event, only the loaded draw, the whole roster.
function partial(): any {
  return {
    tournamentId: 't',
    tournamentName: 'T',
    participants: [{ participantId: 'p1' }],
    events: [
      { eventId: 'e1', drawDefinitions: [] },
      { eventId: 'e2', drawDefinitions: [{ drawId: 'd2', structures: [] }] },
    ],
  };
}
const basis = (): any => ({
  parentRevision: '1/2',
  drawLocations: { d2: { eventId: 'e2', eventOrd: 1, ord: 3 } },
  eventIds: ['e1', 'e2'],
  loadedFootprint: structuredClone(loadedFootprint),
});

describe('footprintWritePayload', () => {
  it('cuts the shell as shard_tournament does, and sends each loaded draw to the row it came from', () => {
    const record = partial();
    const payload: any = footprintWritePayload(record, basis());
    expect(payload.shell).toEqual({
      tournamentId: 't',
      tournamentName: 'T',
      participants: [],
      events: [
        { eventId: 'e1', drawDefinitions: [] },
        { eventId: 'e2', drawDefinitions: [] },
      ],
    });
    expect(payload.draws).toEqual([
      { event_ord: 1, ord: 3, event_id: 'e2', draw_id: 'd2', draw: record.events[1].drawDefinitions[0] },
    ]);
    expect(payload.participants).toBe(record.participants);
    // the live record is not cut: the projection reads it after the save
    expect(record.events[1].drawDefinitions).toHaveLength(1);
    expect(record.participants).toHaveLength(1);
  });

  it('keeps a missing roster missing, and sends no rows for it', () => {
    const record = partial();
    delete record.participants;
    const payload: any = footprintWritePayload(record, basis());
    expect(payload.shell).not.toHaveProperty('participants');
    expect(payload.participants).toBeNull();
  });

  it.each([
    [
      'the roster was not loaded',
      (_: any, b: any) => (b.loadedFootprint.shards = ['shell', 'draw']),
      'roster not loaded',
    ],
    ['an event was added', (r: any) => r.events.push({ eventId: 'e3' }), 'events changed'],
    ['the events were reordered', (r: any) => r.events.reverse(), 'events changed'],
    ['a loaded draw was removed', (r: any) => (r.events[1].drawDefinitions = []), 'draw d2 removed'],
    [
      'a draw that was not loaded appears',
      (r: any) => r.events[1].drawDefinitions.push({ drawId: 'd9' }),
      'draw d9 was not loaded',
    ],
    [
      'a loaded draw moved to another event',
      (r: any) => r.events[0].drawDefinitions.push(r.events[1].drawDefinitions.pop()),
      'draw d2 moved',
    ],
  ])('refuses when %s', (_, change, reason) => {
    const record = partial();
    const b = basis();
    change(record, b);
    expect(footprintWritePayload(record, b)).toEqual({ refused: reason });
  });

  it('refuses loaded draws whose order changed', () => {
    const record = partial();
    record.events[1].drawDefinitions = [{ drawId: 'd3' }, { drawId: 'd2' }];
    const b = basis();
    b.drawLocations['d3'] = { eventId: 'e2', eventOrd: 1, ord: 4 };
    expect(footprintWritePayload(record, b)).toEqual({ refused: 'draw d2 reordered' });
  });
});

const scope = (over: Record<string, any> = {}): any => ({
  full: false,
  shell: false,
  allDraws: false,
  drawIds: new Set<string>(),
  wholeRoster: false,
  participantIds: new Set<string>(),
  ...over,
});
function twoDrawsTwoParticipants(): { record: any; basis: any } {
  const record = partial();
  record.participants = [{ participantId: 'p1' }, { participantId: 'p2' }];
  record.events[1].drawDefinitions.push({ drawId: 'd3', structures: [] });
  const b = basis();
  b.drawLocations.d3 = { eventId: 'e2', eventOrd: 1, ord: 4 };
  b.participantIds = ['p1', 'p2'];
  return { record, basis: b };
}

describe('footprintRowsPayload', () => {
  it('without a scope, or with a full one, sends everything loaded with the roster whole', () => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    for (const s of [undefined, scope({ full: true, fullReason: 'topic x' })]) {
      const payload: any = footprintRowsPayload(record, b, s);
      expect(payload.shell).not.toBeNull();
      expect(payload.draws.map((d) => d.draw_id)).toEqual(['d2', 'd3']);
      expect(payload.participants).toEqual([
        { ord: 0, participant: record.participants[0] },
        { ord: 1, participant: record.participants[1] },
      ]);
      expect(payload.rosterLength).toBe(2);
      expect(payload.fullReason).toBe(s ? 'topic x' : 'not narrowed');
    }
  });

  it('narrowed: no shell, only the named draw, no participants', () => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    const payload: any = footprintRowsPayload(record, b, scope({ drawIds: new Set(['d3']) }));
    expect(payload).toEqual({
      shell: null,
      draws: [expect.objectContaining({ draw_id: 'd3', ord: 4 })],
      participants: [],
      rosterLength: null,
    });
  });

  it('narrowed: every loaded draw when a draw topic named none', () => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    const payload: any = footprintRowsPayload(record, b, scope({ allDraws: true }));
    expect(payload.draws.map((d) => d.draw_id)).toEqual(['d2', 'd3']);
  });

  it('narrowed: a named participant at the position it was read from', () => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    const payload: any = footprintRowsPayload(record, b, scope({ shell: true, participantIds: new Set(['p2']) }));
    expect(payload.shell).not.toBeNull();
    expect(payload.participants).toEqual([{ ord: 1, participant: record.participants[1] }]);
    expect(payload.rosterLength).toBeNull();
  });

  it.each([
    ['the roster grew', (r: any) => r.participants.push({ participantId: 'p3' })],
    ['the roster was reordered', (r: any) => r.participants.reverse()],
    ['the named participant is gone', (r: any) => (r.participants[1] = { participantId: 'p9' })],
  ])('narrowed: the whole roster when %s', (_, change) => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    change(record);
    const payload: any = footprintRowsPayload(record, b, scope({ participantIds: new Set(['p2']) }));
    expect(payload.rosterLength).toBe(record.participants.length);
    expect(payload.participants).toHaveLength(record.participants.length);
  });

  it('the whole roster when the roster as read is not known', () => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    delete b.participantIds;
    const payload: any = footprintRowsPayload(record, b, scope({ participantIds: new Set(['p2']) }));
    expect(payload.rosterLength).toBe(2);
  });

  it('refuses, whatever the scope, a record that no longer fits the rows it was read from', () => {
    const { record, basis: b } = twoDrawsTwoParticipants();
    record.events[1].drawDefinitions.pop();
    expect(footprintRowsPayload(record, b, scope({ drawIds: new Set(['d2']) }))).toEqual({
      refused: 'draw d3 removed',
    });
  });
});

describe('narrowingMisses', () => {
  const changed = { shell: true, draws: ['d2', 'd3'], participants: [1] };
  it('names every changed row the scope did not', () => {
    expect(narrowingMisses(scope({ drawIds: new Set(['d2']) }), changed, ['p1', 'p2'])).toEqual([
      'shell',
      'draw d3',
      'participant p2',
    ]);
  });
  it('is empty when the scope covers what changed, or is full', () => {
    const covering = scope({ shell: true, allDraws: true, participantIds: new Set(['p2']) });
    expect(narrowingMisses(covering, changed, ['p1', 'p2'])).toEqual([]);
    expect(narrowingMisses(scope({ shell: true, allDraws: true, wholeRoster: true }), changed, [])).toEqual([]);
    expect(narrowingMisses(scope({ full: true }), changed, [])).toEqual([]);
  });
  it('names a changed position by its number when the roster as read does not reach it', () => {
    expect(
      narrowingMisses(scope({ shell: true, allDraws: true }), { shell: false, draws: [], participants: [7] }, []),
    ).toEqual(['participant 7']);
  });
});
