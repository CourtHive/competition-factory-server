import { buildProjectionDeltas } from './buildProjectionDeltas';
import { ProjectionIntent } from './projectionTypes';

const RECORD = {
  tournamentId: 't-1',
  tournamentName: 'Spring Open',
  parentOrganisation: { organisationId: 'BOBOCA' },
  startDate: '2026-05-01',
  endDate: '2026-05-03',
  events: [{ eventId: 'e1', drawDefinitions: [{ drawId: 'd1' }, { drawId: 'd2' }] }],
};
const RECORDS = { 't-1': RECORD };

function singlesMatchUp(matchUpId: string, drawId: string) {
  return {
    matchUpId,
    matchUpType: 'SINGLES',
    matchUpStatus: 'COMPLETED',
    winningSide: 1,
    drawId,
    eventId: 'e1',
    score: { scoreStringSide1: '6-1 6-1' },
    sides: [
      {
        sideNumber: 1,
        participant: {
          participantId: 'p1',
          participantType: 'INDIVIDUAL',
          participantName: 'A',
          person: { personId: '1001' },
        },
      },
      { sideNumber: 2, participant: { participantId: 'p2', participantType: 'INDIVIDUAL', participantName: 'B' } },
    ],
  };
}

async function build(intents: ProjectionIntent[], flattenDraw = vi.fn().mockResolvedValue([])) {
  return buildProjectionDeltas({ intents, tournamentRecords: RECORDS, flattenDraw });
}

describe('buildProjectionDeltas', () => {
  it('flattenDraw → tournaments + match_ups + competitor upserts (FK-ordered)', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1')]);
    const deltas = await build([{ kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' }], flattenDraw);

    expect(flattenDraw).toHaveBeenCalledWith('t-1', 'd1');
    const tables = deltas.map((d) => `${d.op}:${d.table}`);
    // tournaments (parent) before match_ups before competitors. tournament_discovery sits
    // immediately after tournaments for the same FK reason — it references
    // query_tournaments(tournament_id), so its parent row has to exist first within the span.
    expect(tables).toEqual([
      'upsert:tournaments',
      'upsert:tournament_discovery',
      'upsert:match_ups',
      // a flatten replaces each matchUp's competitor rows, so a side that emptied leaves none
      'delete:match_up_competitors',
      'upsert:match_up_competitors',
      'upsert:match_up_competitors',
    ]);
    expect(deltas[0].row).toMatchObject({ tournament_id: 't-1', provider_id: 'BOBOCA' });
    expect(deltas[1].table).toBe('tournament_discovery');
    expect(deltas[2].key).toEqual({ match_up_id: 'm1' });
  });

  it('deduplicates the same draw flattened twice', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([]);
    await build(
      [
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' },
      ],
      flattenDraw,
    );
    expect(flattenDraw).toHaveBeenCalledTimes(1);
  });

  it('republishEvent resolves to the event drawIds and flattens each', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([]);
    await build([{ kind: 'republishEvent', tournamentId: 't-1', eventId: 'e1' }], flattenDraw);
    expect(flattenDraw.mock.calls.map((c) => c[1]).sort()).toEqual(['d1', 'd2']);
  });

  it('MODIFY_MATCHUP result → slim match_ups upsert when NOT covered by a flatten', async () => {
    const matchUp = { matchUpId: 'm9', matchUpStatus: 'COMPLETED', winningSide: 1, score: { scoreStringSide1: '7-5' } };
    const deltas = await build([{ kind: 'matchUpResult', tournamentId: 't-1', matchUp }]);
    const resultDelta = deltas.find((d) => d.table === 'match_ups');
    expect(resultDelta).toMatchObject({ op: 'upsert', topic: 'modifyMatchUp', key: { match_up_id: 'm9' } });
    expect(resultDelta?.row).toMatchObject({ match_up_status: 'COMPLETED', score_string: '7-5' });
  });

  it('skips the slim result when the same matchUp was fully built by a flatten', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1')]);
    const deltas = await build(
      [
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'matchUpResult', tournamentId: 't-1', matchUp: { matchUpId: 'm1', matchUpStatus: 'X' } },
      ],
      flattenDraw,
    );
    // only ONE match_ups upsert (from the flatten), no duplicate slim update for m1
    expect(deltas.filter((d) => d.table === 'match_ups')).toHaveLength(1);
    expect(deltas.find((d) => d.table === 'match_ups')?.topic).toBe('flattenDraw');
  });

  it('results that name their draw write full row sets from ONE flatten of it, however many scored', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1'), singlesMatchUp('m2', 'd1')]);
    const deltas = await build(
      [
        { kind: 'matchUpResult', tournamentId: 't-1', matchUp: { matchUpId: 'm1' }, drawId: 'd1' },
        { kind: 'matchUpResult', tournamentId: 't-1', matchUp: { matchUpId: 'm2' }, drawId: 'd1' },
      ],
      flattenDraw,
    );
    expect(flattenDraw.mock.calls).toEqual([['t-1', 'd1']]);

    const rows = deltas.filter((d) => d.table === 'match_ups' || d.table === 'match_up_competitors');
    expect(rows.every((d) => d.topic === 'modifyMatchUp')).toBe(true);
    // per matchUp: its row, then its competitor rows replaced (a side that emptied leaves none) by one row per side
    expect(rows.map((d) => `${d.op}:${d.table}:${d.key.match_up_id}`)).toEqual([
      'upsert:match_ups:m1',
      'delete:match_up_competitors:m1',
      'upsert:match_up_competitors:m1',
      'upsert:match_up_competitors:m1',
      'upsert:match_ups:m2',
      'delete:match_up_competitors:m2',
      'upsert:match_up_competitors:m2',
      'upsert:match_up_competitors:m2',
    ]);
    // the row comes from the hydrated matchUp, not from the notice's result fields
    expect(rows[0].row).toMatchObject({ match_up_status: 'COMPLETED', score_string: '6-1 6-1' });
  });

  it('a result its flattened draw does not hold writes the result row alone', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1')]);
    const matchUp = { matchUpId: 'm7', matchUpStatus: 'COMPLETED', winningSide: 2 };
    const deltas = await build([{ kind: 'matchUpResult', tournamentId: 't-1', matchUp, drawId: 'd1' }], flattenDraw);
    expect(flattenDraw).toHaveBeenCalledTimes(1);
    expect(deltas.filter((d) => d.table === 'match_up_competitors')).toEqual([]);
    const written = deltas.filter((d) => d.table === 'match_ups');
    expect(written.map((d) => d.key)).toEqual([{ match_up_id: 'm7' }]);
    expect(written[0].row).toMatchObject({ match_up_status: 'COMPLETED', winning_side: 2 });
  });

  it('venue → venues + tournament_venues upserts, plus delete-by-venue + re-insert of courts', async () => {
    const deltas = await build([
      {
        kind: 'venue',
        tournamentId: 't-1',
        venue: {
          venueId: 'v1',
          venueName: 'Center',
          courts: [
            { courtId: 'c1', courtName: 'Court 1', indoorOutdoor: 'INDOOR' },
            { courtId: 'c2', courtName: 'Court 2' },
          ],
        },
      },
    ]);
    const tables = deltas.map((d) => `${d.op}:${d.table}`);
    expect(tables).toContain('upsert:venues');
    expect(tables).toContain('upsert:tournament_venues');
    const courtOps = deltas.filter((d) => d.table === 'courts');
    expect(courtOps[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1', venue_id: 'v1' } });
    expect(courtOps.slice(1).map((d) => d.key)).toEqual([{ court_id: 'c1' }, { court_id: 'c2' }]);
    expect(courtOps[1].row).toMatchObject({ venue_id: 'v1', court_name: 'Court 1', indoor_outdoor: 'INDOOR' });
    // venue upserted before courts (FK parent)
    expect(deltas.findIndex((d) => d.table === 'venues')).toBeLessThan(deltas.findIndex((d) => d.table === 'courts'));
  });

  it('delete intents → delete deltas with WHERE-clause keys', async () => {
    const deltas = await build([
      { kind: 'deleteDraw', tournamentId: 't-1', drawId: 'd1' },
      { kind: 'deleteEvent', tournamentId: 't-1', eventId: 'e1' },
      { kind: 'deleteVenue', tournamentId: 't-1', venueId: 'v1' },
      { kind: 'deleteParticipants', tournamentId: 't-1', participantIds: ['p1', 'p2'] },
    ]);
    const deletes = deltas.filter((d) => d.op === 'delete');
    expect(deletes).toEqual(
      expect.arrayContaining([
        {
          tournamentId: 't-1',
          op: 'delete',
          table: 'match_ups',
          key: { tournament_id: 't-1', draw_id: 'd1' },
          topic: 'deleteDraw',
        },
        {
          tournamentId: 't-1',
          op: 'delete',
          table: 'match_ups',
          key: { tournament_id: 't-1', event_id: 'e1' },
          topic: 'deleteEvent',
        },
        {
          tournamentId: 't-1',
          op: 'delete',
          table: 'entries',
          key: { tournament_id: 't-1', event_id: 'e1' },
          topic: 'deleteEvent',
        },
        {
          tournamentId: 't-1',
          op: 'delete',
          table: 'tournament_venues',
          key: { tournament_id: 't-1', venue_id: 'v1' },
          topic: 'deleteVenue',
        },
        {
          tournamentId: 't-1',
          op: 'delete',
          table: 'entries',
          key: { tournament_id: 't-1', participant_id: 'p1' },
          topic: 'deleteParticipants',
        },
        {
          tournamentId: 't-1',
          op: 'delete',
          table: 'entries',
          key: { tournament_id: 't-1', participant_id: 'p2' },
          topic: 'deleteParticipants',
        },
      ]),
    );
  });

  it('participants intent → entries upserts + a tournaments upsert (FK parent)', async () => {
    const records = {
      't-1': {
        ...RECORD,
        participants: [{ participantId: 'p1', person: { personId: '1001' } }],
        events: [{ eventId: 'e1', entries: [{ participantId: 'p1', entryStatus: 'ACCEPTED' }] }],
      },
    };
    const deltas = await buildProjectionDeltas({
      intents: [{ kind: 'participants', tournamentId: 't-1' }],
      tournamentRecords: records,
      flattenDraw: vi.fn(),
    });
    expect(deltas.some((d) => d.table === 'tournaments')).toBe(true);
    // delete-by-tournament THEN re-insert (a removed entry must not leave a stale row)
    const entryOps = deltas.filter((d) => d.table === 'entries');
    expect(entryOps[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1' } });
    expect(entryOps[1]).toMatchObject({ op: 'upsert', row: { participant_id: 'p1', person_id: '1001' } });
  });

  it('events intent → one events upsert per event (after tournaments, its FK parent)', async () => {
    const records = {
      't-1': {
        ...RECORD,
        events: [
          { eventId: 'e1', eventName: 'Singles', eventType: 'SINGLES', gender: 'MALE' },
          { eventId: 'e2', eventName: 'Doubles', eventType: 'DOUBLES' },
        ],
      },
    };
    const deltas = await buildProjectionDeltas({
      intents: [{ kind: 'events', tournamentId: 't-1' }],
      tournamentRecords: records,
      flattenDraw: vi.fn(),
    });
    const eventDeltas = deltas.filter((d) => d.table === 'events');
    expect(eventDeltas.map((d) => d.key)).toEqual([{ event_id: 'e1' }, { event_id: 'e2' }]);
    expect(eventDeltas[0].row).toMatchObject({
      event_id: 'e1',
      tournament_id: 't-1',
      provider_id: 'BOBOCA',
      event_name: 'Singles',
      event_type: 'SINGLES',
      published: false,
    });
    // tournaments (FK parent) must be ordered before events
    expect(deltas.findIndex((d) => d.table === 'tournaments')).toBeLessThan(
      deltas.findIndex((d) => d.table === 'events'),
    );
  });

  it('deleteEvent intent → events + match_ups + entries deletes (deduped by eventId)', async () => {
    const deltas = await build([
      { kind: 'deleteEvent', tournamentId: 't-1', eventId: 'e1' },
      { kind: 'deleteEvent', tournamentId: 't-1', eventId: 'e1' }, // duplicate (AUDIT + DELETE_EVENT)
    ]);
    const deletes = deltas.filter((d) => d.op === 'delete');
    expect(deletes).toEqual([
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'events',
        key: { tournament_id: 't-1', event_id: 'e1' },
        topic: 'deleteEvent',
      },
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'match_ups',
        key: { tournament_id: 't-1', event_id: 'e1' },
        topic: 'deleteEvent',
      },
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'entries',
        key: { tournament_id: 't-1', event_id: 'e1' },
        topic: 'deleteEvent',
      },
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'seeds',
        key: { tournament_id: 't-1', event_id: 'e1' },
        topic: 'deleteEvent',
      },
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'draws',
        key: { tournament_id: 't-1', event_id: 'e1' },
        topic: 'deleteEvent',
      },
    ]);
  });

  it('draw intent → draw upsert THEN delete-by-draw + re-insert of top-level structures', async () => {
    const records = {
      't-1': {
        ...RECORD,
        events: [
          {
            eventId: 'e1',
            drawDefinitions: [
              {
                drawId: 'd1',
                drawName: 'Main',
                drawType: 'SINGLE_ELIMINATION',
                structures: [
                  { structureId: 's1', stage: 'MAIN' },
                  { structureId: 's2', stage: 'CONSOLATION' },
                ],
              },
            ],
          },
        ],
      },
    };
    const deltas = await buildProjectionDeltas({
      intents: [{ kind: 'draw', tournamentId: 't-1', drawId: 'd1' }],
      tournamentRecords: records,
      flattenDraw: vi.fn(),
    });
    const drawOps = deltas.filter((d) => d.table === 'draws');
    const structOps = deltas.filter((d) => d.table === 'structures');
    expect(drawOps).toHaveLength(1);
    expect(drawOps[0]).toMatchObject({
      op: 'upsert',
      key: { draw_id: 'd1' },
      row: { draw_name: 'Main', draw_type: 'SINGLE_ELIMINATION' },
    });
    // delete-by-draw first, then the two structure upserts (order matters)
    expect(structOps[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1', draw_id: 'd1' } });
    expect(structOps.slice(1).map((d) => d.key)).toEqual([{ structure_id: 's1' }, { structure_id: 's2' }]);
    // draw upserted before structures (FK parent)
    expect(deltas.findIndex((d) => d.table === 'draws')).toBeLessThan(
      deltas.findIndex((d) => d.table === 'structures'),
    );
  });

  describe('scoped to the structures a draw notice named', () => {
    const records = {
      't-1': {
        ...RECORD,
        events: [
          {
            eventId: 'e1',
            drawDefinitions: [
              {
                drawId: 'd1',
                drawName: 'Main',
                structures: [
                  { structureId: 's1', stage: 'MAIN', matchUps: [] },
                  {
                    structureId: 'rr',
                    stage: 'CONSOLATION',
                    structures: [
                      { structureId: 'rr-g1', matchUps: [] },
                      { structureId: 'rr-g2', matchUps: [] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const buildScoped = (intents: ProjectionIntent[], flattenDraw: any = vi.fn().mockResolvedValue([])) =>
      buildProjectionDeltas({ intents, tournamentRecords: records, flattenDraw });

    it('upserts only the named structure and its groups, and deletes no structure rows', async () => {
      const deltas = await buildScoped([{ kind: 'draw', tournamentId: 't-1', drawId: 'd1', structureIds: ['rr'] }]);
      const structOps = deltas.filter((d) => d.table === 'structures');
      expect(structOps.map((d) => `${d.op}:${(d.key as any).structure_id}`)).toEqual([
        'upsert:rr',
        'upsert:rr-g1',
        'upsert:rr-g2',
      ]);
      expect(deltas.filter((d) => d.table === 'draws').map((d) => d.op)).toEqual(['upsert']);
    });

    it("naming every structure, or none that exists, replaces the draw's structure rows", async () => {
      for (const structureIds of [['s1', 'rr'], ['gone']]) {
        const deltas = await buildScoped([{ kind: 'draw', tournamentId: 't-1', drawId: 'd1', structureIds }]);
        const structOps = deltas.filter((d) => d.table === 'structures');
        expect(structOps[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1', draw_id: 'd1' } });
        expect(structOps.slice(1).map((d) => (d.key as any).structure_id)).toEqual(['s1', 'rr', 'rr-g1', 'rr-g2']);
      }
    });

    it('an unscoped draw intent for the same draw widens a scoped one to the whole draw', async () => {
      const deltas = await buildScoped([
        { kind: 'draw', tournamentId: 't-1', drawId: 'd1', structureIds: ['rr'] },
        { kind: 'draw', tournamentId: 't-1', drawId: 'd1' },
      ]);
      expect(deltas.filter((d) => d.table === 'structures' && d.op === 'delete')).toHaveLength(1);
    });

    it("a scoped flatten writes only the matchUps of the named structures, a group's through its container", async () => {
      const inGroup = { ...singlesMatchUp('m-rr', 'd1'), structureId: 'rr-g2' };
      const inMain = { ...singlesMatchUp('m-main', 'd1'), structureId: 's1' };
      const flattenDraw = vi.fn().mockResolvedValue([inMain, inGroup]);
      const deltas = await buildScoped(
        [{ kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1', structureIds: ['rr'] }],
        flattenDraw,
      );
      const written = deltas.filter((d) => d.table === 'match_ups').map((d) => (d.key as any).match_up_id);
      expect(written).toEqual(['m-rr']);
      expect(flattenDraw).toHaveBeenCalledTimes(1);
    });

    it('a flatten naming one round robin group writes only that group, not its siblings', async () => {
      const inGroup1 = { ...singlesMatchUp('m-g1', 'd1'), structureId: 'rr-g1' };
      const inGroup2 = { ...singlesMatchUp('m-g2', 'd1'), structureId: 'rr-g2' };
      const inMain = { ...singlesMatchUp('m-main', 'd1'), structureId: 's1' };
      const flattenDraw = vi.fn().mockResolvedValue([inMain, inGroup1, inGroup2]);
      const deltas = await buildScoped(
        [{ kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1', structureIds: ['rr-g2'] }],
        flattenDraw,
      );
      const written = deltas.filter((d) => d.table === 'match_ups').map((d) => (d.key as any).match_up_id);
      expect(written).toEqual(['m-g2']);
    });
  });

  it('deleteDraw also deletes the draw row (structures cascade via the draws FK)', async () => {
    const deltas = await build([{ kind: 'deleteDraw', tournamentId: 't-1', drawId: 'd1' }]);
    expect(deltas).toContainEqual({
      tournamentId: 't-1',
      op: 'delete',
      table: 'draws',
      key: { tournament_id: 't-1', draw_id: 'd1' },
      topic: 'deleteDraw',
    });
  });

  it('seeds intent → delete-by-structure THEN one upsert per participant-holding assignment', async () => {
    const records = {
      't-1': {
        ...RECORD,
        events: [
          {
            eventId: 'e1',
            drawDefinitions: [
              {
                drawId: 'd1',
                structures: [
                  {
                    structureId: 's1',
                    seedAssignments: [
                      { seedNumber: 1, participantId: 'p1', seedValue: 1 },
                      { seedNumber: 2, participantId: 'p2', seedValue: 2 },
                      { seedNumber: 3 }, // no participant → skipped
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const deltas = await buildProjectionDeltas({
      intents: [{ kind: 'seeds', tournamentId: 't-1', structureId: 's1' }],
      tournamentRecords: records,
      flattenDraw: vi.fn(),
    });
    const seedOps = deltas.filter((d) => d.table === 'seeds');
    // delete-by-structure first, then the two participant-holding upserts (order matters)
    expect(seedOps[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1', structure_id: 's1' } });
    expect(seedOps.slice(1).map((d) => d.key)).toEqual([
      { structure_id: 's1', seed_number: 1 },
      { structure_id: 's1', seed_number: 2 },
    ]);
    expect(seedOps[1].row).toMatchObject({ participant_id: 'p1', seed_value: '1', draw_id: 'd1', event_id: 'e1' });
  });

  it('a seeds intent for a structure that no longer exists emits only the delete', async () => {
    const deltas = await build([{ kind: 'seeds', tournamentId: 't-1', structureId: 'gone' }]);
    const seedOps = deltas.filter((d) => d.table === 'seeds');
    expect(seedOps).toEqual([
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'seeds',
        key: { tournament_id: 't-1', structure_id: 'gone' },
        topic: 'seeds',
      },
    ]);
  });

  it('deleteDraw also deletes the draw’s seeds (no structures table to cascade from)', async () => {
    const deltas = await build([{ kind: 'deleteDraw', tournamentId: 't-1', drawId: 'd1' }]);
    expect(deltas).toContainEqual({
      tournamentId: 't-1',
      op: 'delete',
      table: 'seeds',
      key: { tournament_id: 't-1', draw_id: 'd1' },
      topic: 'deleteDraw',
    });
  });

  it('deleteMatchUps intent → a match_ups delete per matchUpId (competitors cascade)', async () => {
    const deltas = await build([{ kind: 'deleteMatchUps', tournamentId: 't-1', matchUpIds: ['m1', 'm2'] }]);
    const deletes = deltas.filter((d) => d.op === 'delete');
    expect(deletes).toEqual([
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'match_ups',
        key: { tournament_id: 't-1', match_up_id: 'm1' },
        topic: 'deletedMatchUpIds',
      },
      {
        tournamentId: 't-1',
        op: 'delete',
        table: 'match_ups',
        key: { tournament_id: 't-1', match_up_id: 'm2' },
        topic: 'deletedMatchUpIds',
      },
    ]);
  });

  it('does NOT delete a matchUp that was also (re)built this cycle — draw-replace hazard guard', async () => {
    // A draw replace fires delete(old ids) + flatten(new ids) for the SAME matchUpId.
    // The flatten upsert must win; the delete (emitted last) must be skipped.
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1')]);
    const deltas = await build(
      [
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'deleteMatchUps', tournamentId: 't-1', matchUpIds: ['m1'] },
      ],
      flattenDraw,
    );
    // the matchUp ROW survives; its competitor rows are replaced (deleted, then written again) by the flatten
    expect(deltas.some((d) => d.op === 'delete' && d.table === 'match_ups' && d.key?.match_up_id === 'm1')).toBe(false);
    expect(deltas.some((d) => d.op === 'upsert' && d.table === 'match_ups' && d.key?.match_up_id === 'm1')).toBe(true);
    const competitorDelete = deltas.findIndex(
      (d) => d.op === 'delete' && d.table === 'match_up_competitors' && d.key?.match_up_id === 'm1',
    );
    const competitorUpsert = deltas.findIndex(
      (d) => d.op === 'upsert' && d.table === 'match_up_competitors' && d.key?.match_up_id === 'm1',
    );
    expect(competitorDelete).toBeGreaterThanOrEqual(0);
    expect(competitorDelete).toBeLessThan(competitorUpsert);
  });

  it('deleteMatchUps still deletes a matchUp that was NOT rebuilt this cycle', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1')]);
    const deltas = await build(
      [
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'deleteMatchUps', tournamentId: 't-1', matchUpIds: ['m9'] }, // m9 not flattened
      ],
      flattenDraw,
    );
    expect(deltas.some((d) => d.op === 'delete' && d.key?.match_up_id === 'm9')).toBe(true);
  });

  it('orderOfPlay intent → upsert when published, delete when not', async () => {
    const published = {
      't-1': {
        ...RECORD,
        timeItems: [
          {
            itemType: 'PUBLISH.STATUS',
            itemValue: { PUBLIC: { orderOfPlay: { published: true, scheduledDates: ['2025-01-05'] } } },
          },
        ],
      },
    };
    const up = await buildProjectionDeltas({
      intents: [{ kind: 'orderOfPlay', tournamentId: 't-1' }],
      tournamentRecords: published,
      flattenDraw: vi.fn(),
    });
    expect(up.find((d) => d.table === 'order_of_play')).toMatchObject({
      op: 'upsert',
      key: { tournament_id: 't-1' },
      row: { published: true, scheduled_dates: ['2025-01-05'] },
    });

    // no publish status → delete the row (an unpublish)
    const down = await build([{ kind: 'orderOfPlay', tournamentId: 't-1' }]);
    expect(down.find((d) => d.table === 'order_of_play')).toMatchObject({
      op: 'delete',
      key: { tournament_id: 't-1' },
    });
  });

  it('participantPublish intent → upsert when published, delete when not', async () => {
    const published = {
      't-1': {
        ...RECORD,
        timeItems: [
          {
            itemType: 'PUBLISH.STATUS',
            itemValue: { PUBLIC: { participants: { published: true, embargo: '2025-01-04' } } },
          },
        ],
      },
    };
    const up = await buildProjectionDeltas({
      intents: [{ kind: 'participantPublish', tournamentId: 't-1' }],
      tournamentRecords: published,
      flattenDraw: vi.fn(),
    });
    expect(up.find((d) => d.table === 'participant_publish')).toMatchObject({
      op: 'upsert',
      key: { tournament_id: 't-1' },
      row: { published: true, embargo: '2025-01-04' },
    });

    const down = await build([{ kind: 'participantPublish', tournamentId: 't-1' }]);
    expect(down.find((d) => d.table === 'participant_publish')).toMatchObject({
      op: 'delete',
      key: { tournament_id: 't-1' },
    });
  });

  it('schedulingProfile intent → delete-by-tournament THEN one upsert per (date, venue, round)', async () => {
    const profile = [
      {
        scheduleDate: '2025-01-05',
        venues: [
          {
            venueId: 'v1',
            rounds: [
              { drawId: 'd1', roundNumber: 1 },
              { drawId: 'd1', roundNumber: 2 },
            ],
          },
        ],
      },
    ];
    const deltas = await build([{ kind: 'schedulingProfile', tournamentId: 't-1', schedulingProfile: profile }]);
    const ops = deltas.filter((d) => d.table === 'scheduling_profile');
    expect(ops[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1' } });
    expect(ops.slice(1).map((d) => d.key)).toEqual([
      { tournament_id: 't-1', schedule_date: '2025-01-05', venue_id: 'v1', round_order: 0 },
      { tournament_id: 't-1', schedule_date: '2025-01-05', venue_id: 'v1', round_order: 1 },
    ]);
    expect(ops[1].row).toMatchObject({ draw_id: 'd1', round_number: 1 });
  });

  it('entries intent → entries upserts WITHOUT forcing a tournaments upsert', async () => {
    const records = {
      't-1': {
        ...RECORD,
        events: [{ eventId: 'e1', entries: [{ participantId: 'p1', entryStatus: 'ALTERNATE' }] }],
      },
    };
    const deltas = await buildProjectionDeltas({
      intents: [{ kind: 'entries', tournamentId: 't-1' }],
      tournamentRecords: records,
      flattenDraw: vi.fn(),
    });
    // delete-by-tournament THEN re-insert (a removed entry must not leave a stale row)
    const entryOps = deltas.filter((d) => d.table === 'entries');
    expect(entryOps[0]).toMatchObject({ op: 'delete', key: { tournament_id: 't-1' } });
    expect(entryOps[1]).toMatchObject({
      op: 'upsert',
      row: { participant_id: 'p1', entry_status: 'ALTERNATE' },
    });
    // a pure entry change must NOT emit a tournaments upsert (unlike `participants`)
    expect(deltas.some((d) => d.table === 'tournaments')).toBe(false);
  });

  it('claimPerson → update deltas stamping person_id on competitors + entries', async () => {
    const deltas = await build([
      { kind: 'claimPerson', tournamentId: 't-1', participantId: 'pa-1', personId: 'canon-9' },
    ]);
    const updates = deltas.filter((d) => d.op === 'update');
    expect(updates).toEqual([
      {
        tournamentId: 't-1',
        op: 'update',
        table: 'match_up_competitors',
        key: { tournament_id: 't-1', individual_participant_id: 'pa-1' },
        row: { person_id: 'canon-9', link_source: 'canonical' },
        topic: 'claimPerson',
      },
      {
        tournamentId: 't-1',
        op: 'update',
        table: 'entries',
        key: { tournament_id: 't-1', participant_id: 'pa-1' },
        row: { person_id: 'canon-9' },
        topic: 'claimPerson',
      },
    ]);
  });

  it('participantName → targeted competitor name updates at BOTH grains', async () => {
    const deltas = await build([
      { kind: 'participantName', tournamentId: 't-1', participantId: 'pa-1', participantName: 'Pete Sampras' },
    ]);
    const updates = deltas.filter((d) => d.op === 'update');
    expect(updates).toEqual([
      {
        tournamentId: 't-1',
        op: 'update',
        table: 'match_up_competitors',
        // INDIVIDUAL + PAIR rows: participant_name is the INDIVIDUAL's name
        key: { tournament_id: 't-1', individual_participant_id: 'pa-1' },
        row: { participant_name: 'Pete Sampras' },
        topic: 'participants',
      },
      {
        tournamentId: 't-1',
        op: 'update',
        table: 'match_up_competitors',
        // TEAM rows: participant_name is the TEAM's name and individual_participant_id
        // is NULL, so the team is identified by side_participant_id + participant_type.
        key: { tournament_id: 't-1', side_participant_id: 'pa-1', participant_type: 'TEAM' },
        row: { participant_name: 'Pete Sampras' },
        topic: 'participants',
      },
    ]);
  });

  it('participantName TEAM key never relies on a null column (consumer emits `col = $n`)', async () => {
    // buildUpdate in courthive-query renders every key column as `col = $n`, so a
    // `null` key would become `WHERE individual_participant_id = NULL` — never true,
    // a silent no-op. Guard the shape rather than trusting the comment.
    const deltas = await build([
      { kind: 'participantName', tournamentId: 't-1', participantId: 'pa-1', participantName: 'X' },
    ]);
    const updates = deltas.filter((d) => d.op === 'update');
    expect(updates.length).toBeGreaterThan(0); // never let this guard pass vacuously
    for (const delta of updates) {
      expect(Object.values(delta.key as Record<string, any>).every((v) => v !== null && v !== undefined)).toBe(true);
    }
  });

  it('participantName de-dupes per participant, last name wins', async () => {
    const deltas = await build([
      { kind: 'participantName', tournamentId: 't-1', participantId: 'pa-1', participantName: 'Old' },
      { kind: 'participantName', tournamentId: 't-1', participantId: 'pa-1', participantName: 'New' },
    ]);
    const updates = deltas.filter((d) => d.op === 'update');
    expect(updates).toHaveLength(2); // two grains for ONE participant, not four
    expect(updates.every((d) => (d.row as any).participant_name === 'New')).toBe(true);
  });

  it('returns nothing for an empty intent buffer', async () => {
    expect(await build([])).toEqual([]);
  });

  // A structural invariant, not a spot check. `buildUpdate`/`buildDelete` emit
  // `WHERE col = $n` for every key column and cannot express a join, so a key without
  // `tournament_id` is a statement that reaches across every tournament in the read
  // model. `pickColumns` SILENTLY DROPS columns missing from the allow-list, so such a
  // key never errors — it just quietly matches too much. Every delete/update must carry
  // it, on every table that has the column.
  //
  // `venues` is the sole exemption and is exempted BY NAME rather than by "no key
  // matched": it is a cross-tournament dimension with no tournament_id column, linked
  // through tournament_venues (which is itself scoped).
  it('every delete and update delta is scoped by tournament_id', async () => {
    const flattenDraw = vi.fn().mockResolvedValue([singlesMatchUp('m1', 'd1')]);
    const deltas = await build(
      [
        { kind: 'flattenDraw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'draw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'seeds', tournamentId: 't-1', structureId: 's1' },
        { kind: 'participants', tournamentId: 't-1' },
        { kind: 'events', tournamentId: 't-1' },
        { kind: 'orderOfPlay', tournamentId: 't-1' },
        { kind: 'participantPublish', tournamentId: 't-1' },
        { kind: 'schedulingProfile', tournamentId: 't-1', schedulingProfile: [] },
        { kind: 'venue', tournamentId: 't-1', venue: { venueId: 'v1', courts: [{ courtId: 'c1' }] } },
        { kind: 'participantName', tournamentId: 't-1', participantId: 'pa-1', participantName: 'New' },
        { kind: 'claimPerson', tournamentId: 't-1', participantId: 'pa-1', personId: 'per-1' },
        { kind: 'deleteDraw', tournamentId: 't-1', drawId: 'd1' },
        { kind: 'deleteEvent', tournamentId: 't-1', eventId: 'e1' },
        { kind: 'deleteVenue', tournamentId: 't-1', venueId: 'v1' },
        { kind: 'deleteMatchUps', tournamentId: 't-1', matchUpIds: ['m1'] },
        { kind: 'deleteParticipants', tournamentId: 't-1', participantIds: ['p1'] },
      ] as any,
      flattenDraw,
    );

    const scopable = deltas.filter((d) => (d.op === 'delete' || d.op === 'update') && d.table !== 'venues');
    // the guard must never pass because nothing reached it
    expect(scopable.length).toBeGreaterThan(10);
    const unscoped = scopable
      .filter((d) => (d.key as any)?.tournament_id !== 't-1')
      .map((d) => `${d.op}:${d.table}:${JSON.stringify(d.key)}`);
    expect(unscoped).toEqual([]);
  });

  it('scopes the competitor rename and person-claim updates, which key on a participantId', async () => {
    const deltas = await build([
      { kind: 'participantName', tournamentId: 't-1', participantId: 'pa-1', participantName: 'New' },
      { kind: 'claimPerson', tournamentId: 't-1', participantId: 'pa-1', personId: 'per-1' },
    ] as any);

    const competitorUpdates = deltas.filter((d) => d.op === 'update' && d.table === 'match_up_competitors');
    expect(competitorUpdates).toHaveLength(3); // rename at both grains + the claim stamp
    for (const delta of competitorUpdates) {
      expect(delta.key).toMatchObject({ tournament_id: 't-1' });
      // still keyed on the participant — scoping ADDS a filter, it does not replace one
      const key = delta.key as any;
      expect(key.individual_participant_id ?? key.side_participant_id).toEqual('pa-1');
    }
  });
});
