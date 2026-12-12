import { topicConstants } from 'competition-factory';

import { drawIdsFromNotice } from './executionQueueIntegrity';

/**
 * Which rows of a partly loaded sharded tournament a mutation changed, as its modifying notices say.
 *
 * Built from every notice that marks a write (the engine provider's `markModified`), including a write made without
 * a notice, which arrives as the wildcard topic. The partial save then writes only these rows instead of everything
 * it loaded. A topic this map does not know, or the wildcard, makes the scope `full`: nothing says what it changed, so
 * everything loaded is written, exactly as before narrowing existed.
 *
 * The shell rule follows the factory's own stamping rule (`modifiedOutsideDraws`): a call whose topics all live in
 * draws stamps those draws and leaves the tournament alone; any other modifying topic stamps the tournament, so the
 * shell has changed and is written.
 */
export interface WriteScope {
  /** Write everything loaded: a topic said nothing about what it changed. */
  full: boolean;
  /** Why the scope is full; the first reason only. */
  fullReason?: string;
  shell: boolean;
  /** A draw topic that named no draw: every loaded draw is written. */
  allDraws: boolean;
  drawIds: Set<string>;
  /** Participants added, deleted or reordered, or a participant change that named nobody: the whole roster. */
  wholeRoster: boolean;
  participantIds: Set<string>;
  topics: Set<string>;
}

export function newWriteScope(): WriteScope {
  return {
    full: false,
    shell: false,
    allDraws: false,
    drawIds: new Set(),
    wholeRoster: false,
    participantIds: new Set(),
    topics: new Set(),
  };
}

/** The factory's draw-confined topics (`DRAW_TOPICS` in its noticeIdentity): they change one draw and nothing else. */
export const DRAW_TOPICS: ReadonlySet<string> = new Set([
  topicConstants.ADD_MATCHUPS,
  topicConstants.DELETED_MATCHUP_IDS,
  topicConstants.MODIFY_DRAW_DEFINITION,
  topicConstants.MODIFY_DRAW_ENTRIES,
  topicConstants.MODIFY_MATCHUP,
  topicConstants.MODIFY_POSITION_ASSIGNMENTS,
  topicConstants.MODIFY_SEED_ASSIGNMENTS,
  topicConstants.UPDATE_INCONTEXT_MATCHUP,
]);

/** Topics that change participants in place: the participants they name, at the positions they already hold. */
const PARTICIPANT_ROW_TOPICS: ReadonlySet<string> = new Set([topicConstants.MODIFY_PARTICIPANTS]);

/** Topics that add, remove or re-scale participants: positions may move, so the whole roster is written. */
const ROSTER_TOPICS: ReadonlySet<string> = new Set([
  topicConstants.ADD_PARTICIPANTS,
  topicConstants.DELETE_PARTICIPANTS,
  topicConstants.MERGE_INDIVIDUAL_PARTICIPANTS,
  topicConstants.ADD_SCALE_ITEMS,
]);

/** Topics confined to the shell: tournament details, venues, events' own attributes and entries, publishing. */
const SHELL_TOPICS: ReadonlySet<string> = new Set([
  topicConstants.MODIFY_TOURNAMENT_DETAIL,
  topicConstants.ADD_VENUE,
  topicConstants.MODIFY_VENUE,
  topicConstants.DELETE_VENUE,
  topicConstants.MODIFY_SCHEDULING_PROFILE,
  topicConstants.MODIFY_EVENT,
  topicConstants.MODIFY_EVENT_ENTRIES,
  topicConstants.PUBLISH_EVENT,
  topicConstants.PUBLISH_EVENT_SEEDING,
  topicConstants.PUBLISH_ORDER_OF_PLAY,
  topicConstants.PUBLISH_PARTICIPANTS,
  topicConstants.PUBLISH_TOURNAMENT_INFO,
  topicConstants.UNPUBLISH_EVENT,
  topicConstants.UNPUBLISH_EVENT_SEEDING,
  topicConstants.UNPUBLISH_ORDER_OF_PLAY,
  topicConstants.UNPUBLISH_PARTICIPANTS,
  topicConstants.UNPUBLISH_TOURNAMENT_INFO,
  topicConstants.UNPUBLISH_TOURNAMENT,
]);

function makeFull(scope: WriteScope, reason: string) {
  if (!scope.full) scope.fullReason = reason;
  scope.full = true;
}

/** Record one modifying notice (or a write marked without one: `topic` is then the wildcard and `payload` absent). */
export function recordWriteNotice(scope: WriteScope, topic: string | undefined, payload?: any) {
  const name = typeof topic === 'string' && topic ? topic : '*';
  scope.topics.add(name);

  if (DRAW_TOPICS.has(name)) {
    const { touched } = drawIdsFromNotice(name, payload);
    if (!touched.length) scope.allDraws = true;
    for (const drawId of touched) scope.drawIds.add(drawId);
    return;
  }

  // Every other modifying topic stamps the tournament, so the shell changed.
  scope.shell = true;

  if (PARTICIPANT_ROW_TOPICS.has(name)) {
    const participants = Array.isArray(payload?.participants) ? payload.participants : [];
    const ids = participants.map((participant: any) => participant?.participantId);
    if (!ids.length || ids.some((id: unknown) => typeof id !== 'string' || !id)) scope.wholeRoster = true;
    else for (const id of ids) scope.participantIds.add(id);
    return;
  }
  if (ROSTER_TOPICS.has(name)) {
    scope.wholeRoster = true;
    return;
  }
  if (SHELL_TOPICS.has(name)) return;

  makeFull(scope, name === '*' ? 'a write without a notice' : `topic ${name}`);
}
