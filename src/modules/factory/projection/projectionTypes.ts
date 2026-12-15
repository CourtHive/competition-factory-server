/**
 * Lightweight "dirty intents" recorded by the getMutationEngine subscription
 * handlers during a mutation. Handlers have NO engine/record reference, so they
 * only note WHAT changed; the post-commit flush in executionQueue.ts turns
 * these into concrete row deltas against the mutation's final state.
 */
export type ProjectionIntent =
  // With `structureIds`, only the matchUps of those structures (and the round robin groups inside them) are written.
  | { kind: 'flattenDraw'; tournamentId: string; drawId: string; structureIds?: string[] }
  // drawId (from the notice) lets the producer write the matchUp's full row set from the hydrated draw
  | { kind: 'matchUpResult'; tournamentId: string; matchUp: any; drawId?: string }
  | { kind: 'republishEvent'; tournamentId: string; eventId: string }
  // Tournament-level policies changed (a round-naming policy renames rounds in every draw): re-flatten every draw.
  | { kind: 'flattenTournamentDraws'; tournamentId: string }
  | { kind: 'claimPerson'; tournamentId: string; participantId: string; personId: string }
  // A rename fans out to every competitor row carrying that participant's name.
  // `match_up_competitors.participant_name` is otherwise written ONLY by the
  // draw-scoped flatten, so without this a renamed person stays stale in the read
  // model until something unrelated re-flattens their draw.
  | { kind: 'participantName'; tournamentId: string; participantId: string; participantName: string | null }
  | { kind: 'touchTournament'; tournamentId: string }
  // Entries refresh scope. With `participantIds`, only those participants' entry rows are re-projected (a participant
  // change moves only their person/team columns); with `eventId`, only that event's entry set is replaced. Without
  // either (a notice that did not name them, a rebuild, an intent recorded before the scope existed) the whole
  // tournament's entries are replaced, as before.
  | { kind: 'participants'; tournamentId: string; participantIds?: string[] }
  | { kind: 'entries'; tournamentId: string; eventId?: string }
  | { kind: 'events'; tournamentId: string }
  // With `structureIds` (the structures a MODIFY_DRAW_DEFINITION notice lists as changed), only those structures' rows
  // are written; without it, or when it lists every structure of the draw, the draw's structure rows are replaced.
  | { kind: 'draw'; tournamentId: string; drawId: string; structureIds?: string[] }
  | { kind: 'seeds'; tournamentId: string; structureId: string }
  | { kind: 'orderOfPlay'; tournamentId: string }
  | { kind: 'schedulingProfile'; tournamentId: string; schedulingProfile: any[] }
  | { kind: 'participantPublish'; tournamentId: string }
  | { kind: 'venue'; tournamentId: string; venue: any }
  | { kind: 'deleteVenue'; tournamentId: string; venueId: string }
  | { kind: 'deleteDraw'; tournamentId: string; drawId: string }
  | { kind: 'deleteMatchUps'; tournamentId: string; matchUpIds: string[] }
  | { kind: 'deleteEvent'; tournamentId: string; eventId: string }
  | { kind: 'deleteParticipants'; tournamentId: string; participantIds: string[] };

/**
 * Request-scoped buffer threaded into getMutationEngine (like `publicNotices`).
 * Its mere presence enables the producer path; when the feature flag is off no
 * buffer is created and every recorder is a no-op.
 */
export interface DeltaBuffer {
  intents: ProjectionIntent[];
  /** Tournament scope of the owning mutation — used to attribute notices whose
   *  payload omits `tournamentId` (some draw/participant notices do). */
  tournamentIds: string[];
}
