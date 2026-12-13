import { DRAW_TOPICS, newWriteScope, recordWriteNotice } from './writeScope';
import { topicConstants } from 'competition-factory';

describe('writeScope', () => {
  const record = (...notices: [string | undefined, any?][]) => {
    const scope = newWriteScope();
    for (const [topic, payload] of notices) recordWriteNotice(scope, topic, payload);
    return scope;
  };

  it('a draw topic names its draw and leaves the shell and roster alone', () => {
    const scope = record([topicConstants.MODIFY_MATCHUP, { matchUp: { drawId: 'd1' }, tournamentId: 't' }]);
    expect(scope).toMatchObject({ full: false, shell: false, allDraws: false, wholeRoster: false });
    expect([...scope.drawIds]).toEqual(['d1']);
  });

  it('every draw a notice names, from each place the factory puts it', () => {
    const scope = record(
      [topicConstants.MODIFY_POSITION_ASSIGNMENTS, { drawId: 'd1' }],
      [topicConstants.MODIFY_DRAW_DEFINITION, { drawDefinition: { drawId: 'd2' } }],
      [topicConstants.ADD_MATCHUPS, { matchUps: [{ drawId: 'd3' }, { drawId: 'd3' }] }],
    );
    expect([...scope.drawIds].sort()).toEqual(['d1', 'd2', 'd3']);
    expect(scope.allDraws).toBe(false);
  });

  it('a draw topic that names no draw means every loaded draw', () => {
    expect(record([topicConstants.DELETED_MATCHUP_IDS, { matchUpIds: ['m1'] }]).allDraws).toBe(true);
  });

  it('a participant change names its participants and stamps the shell', () => {
    const scope = record([
      topicConstants.MODIFY_PARTICIPANTS,
      { tournamentId: 't', participants: [{ participantId: 'p1' }, { participantId: 'p2' }] },
    ]);
    expect(scope).toMatchObject({ full: false, shell: true, wholeRoster: false });
    expect([...scope.participantIds]).toEqual(['p1', 'p2']);
  });

  it('a participant change that names nobody, or adds or removes participants, means the whole roster', () => {
    expect(record([topicConstants.MODIFY_PARTICIPANTS, { participants: [{}] }]).wholeRoster).toBe(true);
    for (const topic of [
      topicConstants.ADD_PARTICIPANTS,
      topicConstants.DELETE_PARTICIPANTS,
      topicConstants.MERGE_INDIVIDUAL_PARTICIPANTS,
      topicConstants.ADD_SCALE_ITEMS,
    ])
      expect(record([topic, {}])).toMatchObject({ full: false, shell: true, wholeRoster: true });
  });

  it('a shell topic writes the shell only', () => {
    expect(record([topicConstants.MODIFY_VENUE, {}])).toMatchObject({ full: false, shell: true, wholeRoster: false });
  });

  it.each([
    ['a write without a notice', undefined, 'a write without a notice'],
    ['the wildcard', '*', 'a write without a notice'],
    ['an added draw', topicConstants.ADD_DRAW_DEFINITION, `topic ${topicConstants.ADD_DRAW_DEFINITION}`],
    ['a topic it does not know', 'somethingNew', 'topic somethingNew'],
  ])('%s makes the scope full', (_, topic, reason) => {
    const scope = record([topicConstants.MODIFY_MATCHUP, { drawId: 'd1' }], [topic]);
    expect(scope).toMatchObject({ full: true, fullReason: reason });
  });

  it('keeps the first reason it went full', () => {
    expect(record(['a'], ['b']).fullReason).toBe('topic a');
  });

  it('knows every factory topic: each is a draw, roster, shell topic, or deliberately full', () => {
    // A topic the factory adds later lands here unclassified, and fails this test until someone decides its scope.
    const deliberatelyFull = new Set<string>([
      topicConstants.ADD_DRAW_DEFINITION,
      topicConstants.DELETED_DRAW_IDS,
      topicConstants.ADD_EVENT,
      topicConstants.DELETE_EVENT,
      topicConstants.MUTATIONS,
      // reporting topics never mark a write, so never reach the recorder
      topicConstants.AUDIT,
      topicConstants.DATA_ISSUE,
    ]);
    const unclassified = Object.values(topicConstants).filter(
      (topic) => !deliberatelyFull.has(topic) && record([topic, { drawId: 'd1' }]).full,
    );
    expect(unclassified).toEqual([]);
    expect(DRAW_TOPICS.size).toBe(8);
  });
});
