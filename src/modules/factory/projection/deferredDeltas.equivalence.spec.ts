import { mocksEngine, tournamentEngineAsync } from 'competition-factory';
import { describe, expect, it } from 'vitest';

import type { ProjectionDelta } from 'src/storage/interfaces/projection-outbox-storage.interface';
import { applyDeltas, snapshot } from '../../../tests/helpers/readModelReducer';
import { jsonbRoundTrip } from '../../../tests/helpers/jsonbRoundTrip';
import { runWithRequestContext } from '../engines/requestContext';
import { getMutationEngine } from '../engines/getMutationEngine';
import { buildSnapshotDeltas } from './buildSnapshotDeltas';
import asyncGlobalState from '../engines/asyncGlobalState';
import { defined } from '../../../tests/helpers/defined';
import { ProjectionIntent } from './projectionTypes';
import { createDeltaBuffer } from './deltaBuffer';
import { deltasFor } from './deltaProducer';

/**
 * Deferred deltas (PROJECTION_DELTA_MODE=deferred, Mentat/planning/CFS_HIVE_SCALE_PROGRAM.md 2.7) must leave the read
 * model exactly where inline deltas leave it.
 *
 * Inline, each mutation's intents are built from that mutation's own final state. Deferred, Projection-Producer builds a
 * tournament's pending intents together, from the stored record, which may already include later mutations (a mutation
 * that commits between the producer's read of the intents and its read of the record). Every case below applies the
 * resulting deltas to the same baseline with the consumer-equivalent reducer and compares every read-model table.
 */

type Step = { intents: ProjectionIntent[]; after: any };

async function generate() {
  return asyncGlobalState.runWithInstanceState(async () => {
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({
      drawProfiles: [{ drawSize: 16 }],
      venueProfiles: [{ courtsCount: 4 }],
      nonRandom: 1,
    });
    return tournamentRecord;
  });
}

async function matchUpsOf(record: any): Promise<any[]> {
  return asyncGlobalState.runWithInstanceState(async () => {
    await tournamentEngineAsync.setState(record);
    return ((await tournamentEngineAsync.allTournamentMatchUps({ inContext: true })) as any).matchUps ?? [];
  });
}

/** One mutation through the real mutation engine and its notice subscriptions, as executionQueue runs it. */
async function mutate(record: any, methods: any[]): Promise<Step> {
  const tournamentId = record.tournamentId;
  const deltaBuffer = createDeltaBuffer([tournamentId]);
  let after: any;
  await runWithRequestContext({ deltaBuffer, publicNotices: [] }, () =>
    asyncGlobalState.runWithInstanceState(async () => {
      const engine: any = getMutationEngine();
      await engine.setState(structuredClone(record));
      const queued: any = await engine.executionQueue(methods);
      expect(queued.error).toBeUndefined();
      for (const result of queued.results ?? []) expect(result.error).toBeUndefined();
      after = (await engine.getTournament()).tournamentRecord;
    }),
  );
  return { intents: jsonbRoundTrip(deltaBuffer.intents), after: structuredClone(after) };
}

const outcome = (scoreString: string, winningSide: number) =>
  mocksEngine.generateOutcomeFromScoreString({ scoreString, winningSide }).outcome;

async function scenario() {
  const initial = await generate();
  const tournamentId = initial.tournamentId;
  const firstRound = (await matchUpsOf(initial))
    .filter((m) => m.roundNumber === 1 && m.drawPositions?.length === 2)
    .sort((a, b) => a.roundPosition - b.roundPosition);
  const [m1, m2, m3] = firstRound;
  const drawId = m1.drawId;
  const courtId = defined(defined(initial.venues)[0].courts)[0].courtId;
  const score = (m: any, s: string, side: number) => ({
    method: 'setMatchUpStatus',
    params: { tournamentId, drawId, matchUpId: m.matchUpId, outcome: outcome(s, side) },
  });

  const steps: Step[] = [];
  let record = initial;
  const run = async (methods: any[]) => {
    const step = await mutate(record, methods);
    steps.push(step);
    record = step.after;
  };
  await run([score(m1, '6-1 6-1', 1)]);
  await run([score(m2, '6-3 6-4', 2)]);
  await run([
    {
      method: 'addMatchUpScheduleItems',
      params: { tournamentId, drawId, matchUpId: m3.matchUpId, schedule: { courtId, scheduledTime: '10:00' } },
    },
  ]);
  await run([score(m1, '7-5 6-4', 1)]); // re-scored: the read model keeps only the latest
  await run([{ method: 'setTournamentName', params: { tournamentId, tournamentName: 'Renamed' } }]);
  await run([score(m3, '6-4 6-4', 1)]); // advances into a round-two matchUp beside m1's winner
  return { initial, steps };
}

const body = (deltas: ProjectionDelta[]) => deltas.filter((d) => ['upsert', 'update', 'delete'].includes(d.op));

async function baselineOf(record: any): Promise<ProjectionDelta[]> {
  return asyncGlobalState.runWithInstanceState(async () =>
    body(await buildSnapshotDeltas({ tournamentRecord: record, snapshotId: 'baseline', source: 'test' })),
  );
}

const build = (intents: ProjectionIntent[], record: any) =>
  deltasFor(intents, { tournamentRecord: record, updatedAt: '' });

function expectSameReadModel(left: ProjectionDelta[], right: ProjectionDelta[]) {
  const a = applyDeltas(left);
  const b = applyDeltas(right);
  const tables = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  expect(tables.length).toBeGreaterThan(3);
  for (const table of tables) expect({ table, rows: snapshot(b, table) }).toEqual({ table, rows: snapshot(a, table) });
}

describe('deferred projection deltas leave the read model where inline deltas leave it', () => {
  it('one batch of every intent, built from the final stored record', async () => {
    const { initial, steps } = await scenario();
    const baseline = await baselineOf(initial);
    const inline: ProjectionDelta[] = [];
    for (const step of steps) inline.push(...(await build(step.intents, step.after)));
    const final = steps[steps.length - 1].after;
    const deferred = await build(
      steps.flatMap((step) => step.intents),
      final,
    );
    expect(deferred.length).toBeGreaterThan(0);
    expectSameReadModel([...baseline, ...inline], [...baseline, ...deferred]);
    // One build of the batch writes fewer rows than six builds: the coalescing deferral buys.
    expect(deferred.length).toBeLessThan(inline.length);
  });

  it('batches split across mutations, the first built from a record that already holds later mutations', async () => {
    const { initial, steps } = await scenario();
    const baseline = await baselineOf(initial);
    const inline: ProjectionDelta[] = [];
    for (const step of steps) inline.push(...(await build(step.intents, step.after)));
    const final = steps[steps.length - 1].after;
    // Intents 1-3 were read, then mutations 4-6 committed before the record was read: batch one is built from the
    // final record. Batch two (intents 4-6) is built from it too.
    const first = await build(
      steps.slice(0, 3).flatMap((step) => step.intents),
      final,
    );
    const second = await build(
      steps.slice(3).flatMap((step) => step.intents),
      final,
    );
    expectSameReadModel([...baseline, ...inline], [...baseline, ...first, ...second]);
  });

  it('a batch built from a record OLDER than its intents does not match (the fence exists for this)', async () => {
    const { initial, steps } = await scenario();
    const baseline = await baselineOf(initial);
    const inline: ProjectionDelta[] = [];
    for (const step of steps) inline.push(...(await build(step.intents, step.after)));
    const stale = await build(
      steps.flatMap((step) => step.intents),
      steps[1].after,
    );
    expect(() => expectSameReadModel([...baseline, ...inline], [...baseline, ...stale])).toThrow();
  });
});
