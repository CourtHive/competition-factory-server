import { mocksEngine, globalState, topicConstants } from 'competition-factory';
import { describe, expect, it } from 'vitest';

import { buildNamedParticipantDocumentDeltas, buildParticipantDocumentDeltas } from './participantDocumentProducer';
import { getMutationEngine, subscriptionHandlers } from '../engines/getMutationEngine';
import { jsonbRoundTrip } from '../../../tests/helpers/jsonbRoundTrip';
import { documentRequests } from './participantDocumentRequests';
import { runWithRequestContext } from '../engines/requestContext';
import asyncGlobalState from '../engines/asyncGlobalState';
import { defined } from '../../../tests/helpers/defined';
import { createDeltaBuffer } from './deltaBuffer';

/**
 * DOCUMENT COMPLETENESS for the public participant documents (076).
 *
 * A participant change asks for the documents of the participants its notices named. Per case: the documents of the
 * record BEFORE the mutation stand as the read model; the mutation runs through the real mutation engine with CFS's
 * subscription handlers; the request is derived from the intents exactly as executionQueue derives it; the named build
 * is applied to the standing documents; and the result must equal a whole rebuild of the mutated record. Each case
 * must also be scoped (a request that fell back to the whole tournament would pass vacuously) and change something.
 */

const ALL_TOPICS = [...new Set(Object.values(topicConstants as Record<string, string>))];

async function generate(): Promise<any> {
  return asyncGlobalState.runWithInstanceState(async () => {
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      nonRandom: 1,
      participantsProfile: { participantsCount: 12 },
      drawProfiles: [
        { drawSize: 4, eventType: 'DOUBLES' },
        { drawSize: 4, eventType: 'TEAM' },
      ],
    });
    // one individual in no entry and no group, for the cases that delete one or add one to a team
    defined(tournamentRecord.participants).push({
      participantId: 'docs-spare',
      participantType: 'INDIVIDUAL',
      participantRole: 'COMPETITOR',
      person: { personId: 'docs-spare-person', standardFamilyName: 'Spare', standardGivenName: 'Player' },
    });
    return tournamentRecord;
  });
}

async function mutate(record: any, methods: any[]) {
  const tournamentId = record.tournamentId;
  const deltaBuffer = createDeltaBuffer([tournamentId]);
  let after: any;
  let queued: any;
  await runWithRequestContext({ deltaBuffer, publicNotices: [] }, () =>
    asyncGlobalState.runWithInstanceState(async () => {
      const engine: any = getMutationEngine();
      const handlers: Record<string, any> = subscriptionHandlers;
      const forwarding: Record<string, any> = {};
      for (const topic of ALL_TOPICS) forwarding[topic] = (params: any) => handlers[topic]?.(params);
      globalState.setSubscriptions({ subscriptions: forwarding });
      await engine.setState(structuredClone(record));
      queued = await engine.executionQueue(methods);
      after = (await engine.getTournament()).tournamentRecord;
    }),
  );
  const error = queued?.error ?? (queued?.results ?? []).find((r: any) => r?.error)?.error;
  const intents = jsonbRoundTrip(deltaBuffer.intents);
  return {
    error,
    after: structuredClone(after),
    requests: documentRequests({ intents, tournamentIds: [tournamentId] }),
  };
}

/** The read model's `public_participants` rows, keyed by participant, as the consumer would hold them. */
async function wholeDocuments(record: any): Promise<Map<string, any>> {
  const deltas = await asyncGlobalState.runWithInstanceState(async () =>
    buildParticipantDocumentDeltas({ tournamentRecord: record, snapshotId: 'whole', source: 'test' }),
  );
  return new Map(
    jsonbRoundTrip(deltas.filter((d) => d.op === 'upsert')).map((d: any) => [d.key.participant_id, d.row]),
  );
}

// `unchanged`: the mutation changes no public document (sign-in status is not public), so the named rebuild must leave
// the documents as they stood
type Case = { name: string; methods: (record: any) => any[]; unchanged?: boolean };

const individuals = (record: any) => record.participants.filter((p: any) => p.participantType === 'INDIVIDUAL');
const grouped = (record: any, participantType: string) =>
  defined(record.participants.find((p: any) => p.participantType === participantType));
const inPair = (record: any) => grouped(record, 'PAIR').individualParticipantIds[0];
const spare = (record: any) =>
  defined(individuals(record).find((p: any) => p.participantId === 'docs-spare')).participantId;

const CASES: Case[] = [
  {
    name: 'sign-in',
    unchanged: true,
    methods: (record) => [
      {
        method: 'modifyParticipantsSignInStatus',
        params: { participantIds: [inPair(record)], signInState: 'SIGNED_IN' },
      },
    ],
  },
  {
    name: 'rename an individual who is in a pair',
    methods: (record) => [
      {
        method: 'modifyParticipant',
        params: { participant: { participantId: inPair(record), participantName: 'Renamed Pair Member' } },
      },
    ],
  },
  {
    name: 'rename a team',
    methods: (record) => [
      {
        method: 'modifyParticipant',
        params: {
          participant: { participantId: grouped(record, 'TEAM').participantId, participantName: 'Renamed Team' },
        },
      },
    ],
  },
  {
    name: 'a rating on an individual',
    methods: (record) => [
      {
        method: 'setParticipantScaleItem',
        params: {
          participantId: inPair(record),
          scaleItem: { scaleType: 'RATING', eventType: 'SINGLES', scaleName: 'WTN', scaleValue: { wtnRating: 12.3 } },
        },
      },
    ],
  },
  {
    name: 'add a participant',
    methods: () => [
      {
        method: 'addParticipants',
        params: {
          participants: [
            {
              participantId: 'docs-new-participant',
              participantType: 'INDIVIDUAL',
              participantRole: 'COMPETITOR',
              person: { standardFamilyName: 'New', standardGivenName: 'Player' },
            },
          ],
        },
      },
    ],
  },
  {
    name: 'delete a participant',
    methods: (record) => [{ method: 'deleteParticipants', params: { participantIds: [spare(record)] } }],
  },
  {
    name: 'add a member to a team',
    methods: (record) => [
      {
        method: 'addIndividualParticipantIds',
        params: {
          groupingParticipantId: grouped(record, 'TEAM').participantId,
          individualParticipantIds: [spare(record)],
        },
      },
    ],
  },
];

describe('public participant documents: named rebuild ≡ whole rebuild', () => {
  for (const testCase of CASES) {
    it(testCase.name, async () => {
      const record = await generate();
      const tournamentId = record.tournamentId;
      const standing = await wholeDocuments(record);

      const { error, after, requests } = await mutate(record, testCase.methods(record));
      expect(error).toBeUndefined();
      const named = requests.participantIds[tournamentId];
      expect(named?.length).toBeGreaterThan(0); // scoped, not the whole tournament

      const deltas = jsonbRoundTrip(
        await asyncGlobalState.runWithInstanceState(async () =>
          buildNamedParticipantDocumentDeltas({ tournamentRecord: after, participantIds: named }),
        ),
      );
      const incremental = new Map(standing);
      for (const delta of deltas as any[]) {
        if (delta.op === 'delete') incremental.delete(delta.key.participant_id);
        else incremental.set(delta.key.participant_id, delta.row);
      }

      const rebuilt = await wholeDocuments(after);
      // non-vacuity: the case changed a document, or is declared not to
      if (testCase.unchanged) expect(Object.fromEntries(rebuilt)).toEqual(Object.fromEntries(standing));
      else expect(Object.fromEntries(rebuilt)).not.toEqual(Object.fromEntries(standing));
      expect(Object.fromEntries(incremental)).toEqual(Object.fromEntries(rebuilt));
      expect(deltas.length).toBeLessThan(rebuilt.size);
    });
  }
});
