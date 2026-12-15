import { mocksEngine, tournamentEngineAsync } from 'competition-factory';
import { describe, expect, it } from 'vitest';

import type { ProjectionDelta } from 'src/storage/interfaces/projection-outbox-storage.interface';
import { applyDeltas, snapshot } from '../../../tests/helpers/readModelReducer';
import { jsonbRoundTrip } from '../../../tests/helpers/jsonbRoundTrip';
import { runWithRequestContext } from '../engines/requestContext';
import { getMutationEngine } from '../engines/getMutationEngine';
import { buildSnapshotDeltas } from './buildSnapshotDeltas';
import asyncGlobalState from '../engines/asyncGlobalState';
import { createDeltaBuffer } from './deltaBuffer';
import { deltasFor } from './deltaProducer';

/**
 * The read model a tournament reaches through its mutations' incremental deltas must equal the snapshot of its final
 * record. Each mutation runs through the real mutation engine and its notice subscriptions (as executionQueue runs
 * it), its intents are built into deltas against its own final state, and the result is applied on top of a snapshot
 * of the initial record. A table that differs from the final snapshot is a change the incremental path does not carry.
 */

const body = (deltas: ProjectionDelta[]) => deltas.filter((d) => ['upsert', 'update', 'delete'].includes(d.op));

async function snapshotOf(record: any): Promise<ProjectionDelta[]> {
  return asyncGlobalState.runWithInstanceState(async () =>
    body(await buildSnapshotDeltas({ tournamentRecord: record, snapshotId: 'snapshot', source: 'test' })),
  );
}

async function matchUpsOf(record: any): Promise<any[]> {
  return asyncGlobalState.runWithInstanceState(async () => {
    await tournamentEngineAsync.setState(record);
    return ((await tournamentEngineAsync.allTournamentMatchUps({ inContext: true })) as any).matchUps ?? [];
  });
}

/** One mutation through the real engine and subscriptions; returns its deltas and the record after it. */
async function mutate(record: any, methods: any[]): Promise<{ deltas: ProjectionDelta[]; after: any }> {
  const deltaBuffer = createDeltaBuffer([record.tournamentId]);
  let after: any;
  await runWithRequestContext({ deltaBuffer, publicNotices: [] }, () =>
    asyncGlobalState.runWithInstanceState(async () => {
      const engine: any = getMutationEngine();
      await engine.setState(structuredClone(record));
      const queued: any = await engine.executionQueue(methods);
      expect(queued.error).toBeUndefined();
      for (const result of queued.results ?? []) expect(result.error).toBeUndefined();
      after = structuredClone((await engine.getTournament()).tournamentRecord);
    }),
  );
  const deltas = await deltasFor(jsonbRoundTrip(deltaBuffer.intents), { tournamentRecord: after, updatedAt: '' });
  return { deltas, after };
}

const outcome = (scoreString: string, winningSide: number) =>
  mocksEngine.generateOutcomeFromScoreString({ scoreString, winningSide }).outcome;

function expectTablesEqual(incremental: ProjectionDelta[], final: ProjectionDelta[], tables: string[]) {
  const a = applyDeltas(incremental);
  const b = applyDeltas(final);
  for (const table of tables) expect({ table, rows: snapshot(a, table) }).toEqual({ table, rows: snapshot(b, table) });
}

describe('incremental projection converges to the snapshot of the final record', () => {
  it("a winner advancing into the next round appears in that matchUp's competitor rows", async () => {
    const initial = await asyncGlobalState.runWithInstanceState(async () => {
      const { tournamentRecord } = mocksEngine.generateTournamentRecord({
        drawProfiles: [{ drawSize: 8 }],
        nonRandom: 1,
      });
      return tournamentRecord;
    });
    const tournamentId = initial.tournamentId;
    const [m1, m2] = (await matchUpsOf(initial))
      .filter((m) => m.roundNumber === 1 && m.drawPositions?.length === 2)
      .sort((a, b) => a.roundPosition - b.roundPosition);
    const score = (m: any, s: string, side: number) => ({
      method: 'setMatchUpStatus',
      params: { tournamentId, drawId: m.drawId, matchUpId: m.matchUpId, outcome: outcome(s, side) },
    });

    const incremental = await snapshotOf(initial);
    let record = initial;
    for (const methods of [[score(m1, '6-1 6-1', 1)], [score(m2, '6-3 6-4', 2)]]) {
      const step = await mutate(record, methods);
      incremental.push(...step.deltas);
      record = step.after;
    }

    // the round-two matchUp now holds both winners in the record itself
    const roundTwo = (await matchUpsOf(record)).find((m) => m.roundNumber === 2 && m.roundPosition === 1);
    expect(roundTwo.sides.filter((s: any) => s.participantId)).toHaveLength(2);

    expectTablesEqual(incremental, await snapshotOf(record), ['match_ups', 'match_up_competitors']);
  });

  it('a removed result takes the winner back out of the next round, leaving no competitor row behind', async () => {
    const initial = await asyncGlobalState.runWithInstanceState(async () => {
      const { tournamentRecord } = mocksEngine.generateTournamentRecord({
        drawProfiles: [{ drawSize: 8 }],
        nonRandom: 1,
      });
      return tournamentRecord;
    });
    const tournamentId = initial.tournamentId;
    const [m1] = (await matchUpsOf(initial))
      .filter((m) => m.roundNumber === 1 && m.drawPositions?.length === 2)
      .sort((a, b) => a.roundPosition - b.roundPosition);
    const set = (o: any) => ({
      method: 'setMatchUpStatus',
      params: { tournamentId, drawId: m1.drawId, matchUpId: m1.matchUpId, outcome: o },
    });

    const incremental = await snapshotOf(initial);
    let record = initial;
    const toBePlayed = { matchUpStatus: 'TO_BE_PLAYED', winningSide: undefined, score: { sets: [] } };
    for (const methods of [[set(outcome('6-1 6-1', 1))], [set(toBePlayed)]]) {
      const step = await mutate(record, methods);
      incremental.push(...step.deltas);
      record = step.after;
    }
    const roundTwo = (await matchUpsOf(record)).find((m) => m.roundNumber === 2 && m.roundPosition === 1);
    expect((roundTwo.sides ?? []).filter((s: any) => s.participantId)).toHaveLength(0);

    expectTablesEqual(incremental, await snapshotOf(record), ['match_ups', 'match_up_competitors']);
  });

  it("a first-match loser fed into the consolation structure appears in that matchUp's competitor rows", async () => {
    const initial = await asyncGlobalState.runWithInstanceState(async () => {
      const { tournamentRecord } = mocksEngine.generateTournamentRecord({
        drawProfiles: [{ drawSize: 8, drawType: 'FIRST_MATCH_LOSER_CONSOLATION' }],
        nonRandom: 1,
      });
      return tournamentRecord;
    });
    const tournamentId = initial.tournamentId;
    const firstRound = (await matchUpsOf(initial))
      .filter((m) => m.stage === 'MAIN' && m.roundNumber === 1 && m.drawPositions?.length === 2)
      .sort((a, b) => a.roundPosition - b.roundPosition);
    const score = (m: any, s: string, side: number) => ({
      method: 'setMatchUpStatus',
      params: { tournamentId, drawId: m.drawId, matchUpId: m.matchUpId, outcome: outcome(s, side) },
    });

    const incremental = await snapshotOf(initial);
    let record = initial;
    for (const methods of [[score(firstRound[0], '6-2 6-2', 1)], [score(firstRound[1], '6-4 6-4', 2)]]) {
      const step = await mutate(record, methods);
      incremental.push(...step.deltas);
      record = step.after;
    }
    const consolation = (await matchUpsOf(record)).filter((m) => m.stage === 'CONSOLATION');
    expect(consolation.some((m) => (m.sides ?? []).some((s: any) => s.participantId))).toBe(true);

    expectTablesEqual(incremental, await snapshotOf(record), ['match_ups', 'match_up_competitors']);
  });
});
