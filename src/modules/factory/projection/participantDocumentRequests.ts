import type { ProjectionIntent } from './projectionTypes';

/** Methods that change the privacy policy attached to a record, which every document of that record is built under. */
const POLICY_METHODS = new Set(['attachPolicies', 'removePolicy']);

export interface DocumentRequests {
  /** The tournaments whose public participant documents a mutation made stale. */
  tournamentIds: string[];
  /** Per tournament, the participants whose documents changed. A stale tournament absent here is stale as a whole. */
  participantIds: Record<string, string[]>;
}

/** The participants an intent names, or undefined when it changes documents it does not name. */
function namedBy(intent: ProjectionIntent): string[] | undefined {
  if (intent.kind === 'deleteParticipants') return intent.participantIds;
  if (intent.kind === 'claimPerson') return [intent.participantId];
  if (intent.kind === 'participants') return intent.participantIds;
  return undefined;
}

/**
 * The public participant documents a mutation made stale (W3). Only participant changes and policy changes count, so a
 * live-scoring stream requests nothing. A participant change names its participants, so a sign-in asks for one
 * document rather than the tournament's every one (076); a change that names none, and a policy method (whose
 * documents are all built under the policy), asks for the whole tournament.
 */
export function documentRequests({
  intents,
  methods,
  tournamentIds,
}: {
  intents: ProjectionIntent[];
  methods?: { method?: string }[];
  tournamentIds: string[];
}): DocumentRequests {
  // per tournament: the named participants, or null once anything asks for the whole tournament
  const scopes = new Map<string, Set<string> | null>();
  const whole = (tournamentId: string) => scopes.set(tournamentId, null);

  for (const intent of intents) {
    if (!['participants', 'deleteParticipants', 'claimPerson'].includes(intent.kind) || !intent.tournamentId) continue;
    const named = namedBy(intent)?.filter((id) => typeof id === 'string' && id);
    if (!named?.length) {
      whole(intent.tournamentId);
      continue;
    }
    const scope = scopes.has(intent.tournamentId) ? scopes.get(intent.tournamentId) : new Set<string>();
    if (scope === null) continue;
    for (const id of named) scope!.add(id);
    scopes.set(intent.tournamentId, scope!);
  }
  if (methods?.some((method) => POLICY_METHODS.has(method?.method ?? ''))) {
    for (const tournamentId of tournamentIds) whole(tournamentId);
  }

  const participantIds: Record<string, string[]> = {};
  for (const [tournamentId, scope] of scopes) if (scope) participantIds[tournamentId] = [...scope].sort();
  return { tournamentIds: [...scopes.keys()], participantIds };
}
