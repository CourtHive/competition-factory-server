import { footprintWritePayload } from './footprintWrite';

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
