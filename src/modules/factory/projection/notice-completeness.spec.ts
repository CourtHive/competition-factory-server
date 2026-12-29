import {
  mocksEngine,
  tournamentEngineAsync,
  topicConstants,
  factoryConstants,
  fixtures,
  globalState,
} from 'competition-factory';
import { resolveTieFormat } from '@courthive/competition-catalogue';
import { describe, expect, it } from 'vitest';

import type { ProjectionDelta } from 'src/storage/interfaces/projection-outbox-storage.interface';
import { getMutationEngine, subscriptionHandlers } from '../engines/getMutationEngine';
import { applyDeltas, keyString, snapshot } from '../../../tests/helpers/readModelReducer';
import { jsonbRoundTrip } from '../../../tests/helpers/jsonbRoundTrip';
import { runWithRequestContext } from '../engines/requestContext';
import { buildSnapshotDeltas } from './buildSnapshotDeltas';
import asyncGlobalState from '../engines/asyncGlobalState';
import { defined } from '../../../tests/helpers/defined';
import { ProjectionIntent } from './projectionTypes';
import { createDeltaBuffer, withDrawChangeFlattens } from './deltaBuffer';
import { projectionDrawFootprint, withinDraws } from './projectionFootprint';
import { deltasFor } from './deltaProducer';

/**
 * NOTICE COMPLETENESS for the read-model projection.
 *
 * projection-conformance.spec.ts proves that a HAND-WRITTEN intent list converges to the rebuild. This spec asks the
 * question that one cannot: do the notices factory actually dispatches for a mutation, mapped to intents by CFS's real
 * subscription handlers, carry enough for the incremental path to reach the rows a full rebuild of the same record
 * produces?
 *
 * Per case: the record BEFORE the measured mutation is projected as the baseline (the read model as it stood); the
 * mutation runs through the real mutation engine (`executionQueue`, as CFS runs it) with CFS's subscription handlers
 * recording intents into a delta buffer; the intents are built into deltas from the mutated record (`deltasFor`, the
 * path the deferred producer uses and the inline path is equivalent to — deferredDeltas.equivalence.spec.ts); and
 * baseline + incremental is compared, table by table and column by column, with a rebuild of the mutated record.
 *
 * Every topic factory dispatches is counted (a counting subscription on every topic constant). Topics CFS subscribes
 * to are forwarded to its own handler; the rest are only counted. Subscribing a topic changes only whether factory
 * RETAINS that notice, not what the mutation writes.
 *
 * Divergences are PINNED below (`EXPECTED_DIVERGENCE`): a case that starts converging, or diverges differently, fails,
 * so the pin cannot silently go stale in either direction.
 */

const { eventConstants } = factoryConstants as any;

type Divergence = {
  table: string;
  key: string;
  kind: 'missing' | 'extra' | 'columns';
  columns?: Record<string, { incremental: any; rebuild: any }>;
};

type CaseResult = {
  name: string;
  topics: Record<string, number>;
  unsubscribedTopics: string[];
  intents: Record<string, number>;
  deltas: number; // outbox rows the incremental path wrote
  // the draws a draw-scoped producer read would load, and whether the deltas built from that reduced record equal the
  // deltas built from the whole one (undefined when the batch needs the whole record)
  footprint?: string[];
  footprintDeltasMatch?: boolean;
  rebuildChanged: string[]; // tables whose rows the mutation changed (rebuild vs baseline): non-vacuity
  divergences: Divergence[];
};

const ALL_TOPICS = [...new Set(Object.values(topicConstants as Record<string, string>))];

async function generate(options: any): Promise<any> {
  return asyncGlobalState.runWithInstanceState(async () => {
    const { tournamentRecord } = mocksEngine.generateTournamentRecord({ nonRandom: 1, ...options });
    return tournamentRecord;
  });
}

async function matchUpsOf(record: any): Promise<any[]> {
  return asyncGlobalState.runWithInstanceState(async () => {
    await tournamentEngineAsync.setState(structuredClone(record));
    return ((await tournamentEngineAsync.allTournamentMatchUps({ inContext: true })) as any).matchUps ?? [];
  });
}

/** One executionQueue through the real mutation engine with CFS's handlers, every topic counted. */
async function mutate(record: any, methods: any[]) {
  const tournamentId = record.tournamentId;
  const deltaBuffer = createDeltaBuffer([tournamentId]);
  const topics: Record<string, number> = {};
  let after: any;
  let queued: any;
  await runWithRequestContext({ deltaBuffer, publicNotices: [] }, () =>
    asyncGlobalState.runWithInstanceState(async () => {
      const engine: any = getMutationEngine();
      const handlers: Record<string, any> = subscriptionHandlers;
      const counting: Record<string, any> = {};
      for (const topic of ALL_TOPICS) {
        counting[topic] = (params: any) => {
          topics[topic] = (topics[topic] ?? 0) + (Array.isArray(params) ? params.length : 1);
          return handlers[topic]?.(params);
        };
      }
      globalState.setSubscriptions({ subscriptions: counting });
      await engine.setState(structuredClone(record));
      queued = await engine.executionQueue(methods);
      after = (await engine.getTournament()).tournamentRecord;
    }),
  );
  const error = queued?.error ?? (queued?.results ?? []).find((r: any) => r?.error)?.error;
  return {
    error,
    topics,
    // as executionQueue hands them to the flush: with the per-request draw-change flattens
    intents: jsonbRoundTrip(withDrawChangeFlattens(deltaBuffer.intents)) as ProjectionIntent[],
    after: structuredClone(after),
  };
}

const body = (deltas: ProjectionDelta[]) => deltas.filter((d) => ['upsert', 'update', 'delete'].includes(d.op));

async function rebuildOf(record: any): Promise<ProjectionDelta[]> {
  return asyncGlobalState.runWithInstanceState(async () =>
    body(await buildSnapshotDeltas({ tournamentRecord: record, snapshotId: 'rebuild', source: 'test' })),
  );
}

function diffTables(incremental: Record<string, Map<string, any>>, rebuilt: Record<string, Map<string, any>>) {
  const divergences: Divergence[] = [];
  const tables = [...new Set([...Object.keys(incremental), ...Object.keys(rebuilt)])].sort();
  for (const table of tables) {
    const inc = new Map(snapshot(incremental, table).map((r) => [keyString(table, r), r]));
    const reb = new Map(snapshot(rebuilt, table).map((r) => [keyString(table, r), r]));
    for (const [key, row] of reb) {
      const other = inc.get(key);
      if (!other) {
        divergences.push({ table, key, kind: 'missing' });
        continue;
      }
      const columns: Divergence['columns'] = {};
      for (const col of new Set([...Object.keys(row), ...Object.keys(other)])) {
        if (JSON.stringify(row[col] ?? null) !== JSON.stringify(other[col] ?? null))
          columns[col] = { incremental: other[col], rebuild: row[col] };
      }
      if (Object.keys(columns).length) divergences.push({ table, key, kind: 'columns', columns });
    }
    for (const key of inc.keys()) if (!reb.has(key)) divergences.push({ table, key, kind: 'extra' });
  }
  return divergences;
}

function changedTables(before: Record<string, Map<string, any>>, after: Record<string, Map<string, any>>) {
  return [...new Set(diffTables(before, after).map((d) => d.table))].sort();
}

type Ctx = { record: any; matchUps: any[]; tournamentId: string };
type Step = (ctx: Ctx) => any[] | Promise<any[]>;

const results: CaseResult[] = [];

/** setup steps run first (their notices are not measured); the measured step is the last. */
async function measure(name: string, generateOptions: any, setup: Step[], measured: Step): Promise<CaseResult> {
  let record = await generate(generateOptions);
  const ctxOf = async (r: any): Promise<Ctx> => ({
    record: r,
    matchUps: await matchUpsOf(r),
    tournamentId: r.tournamentId,
  });
  for (const step of setup) {
    const res = await mutate(record, await step(await ctxOf(record)));
    if (res.error) throw new Error(`${name}: setup refused: ${JSON.stringify(res.error)}`);
    record = res.after;
  }
  const before = record;
  const res = await mutate(before, await measured(await ctxOf(before)));
  if (res.error) throw new Error(`${name}: measured mutation refused: ${JSON.stringify(res.error)}`);

  const baseline = await rebuildOf(before);
  const incrementalDeltas = await deltasFor(res.intents, { tournamentRecord: res.after, updatedAt: '' } as any);
  const rebuilt = applyDeltas(await rebuildOf(res.after));
  const incremental = applyDeltas([...baseline, ...incrementalDeltas]);
  const footprint = projectionDrawFootprint(res.intents);
  const footprintDeltas = footprint
    ? await deltasFor(res.intents, { tournamentRecord: withinDraws(structuredClone(res.after), footprint) } as any)
    : undefined;

  const intents: Record<string, number> = {};
  for (const intent of res.intents) intents[intent.kind] = (intents[intent.kind] ?? 0) + 1;
  const subscribed = new Set(Object.keys(subscriptionHandlers));
  const result: CaseResult = {
    name,
    topics: res.topics,
    unsubscribedTopics: Object.keys(res.topics).filter((t) => !subscribed.has(t)),
    intents,
    deltas: incrementalDeltas.length,
    footprint,
    footprintDeltasMatch: footprintDeltas
      ? JSON.stringify(jsonbRoundTrip(footprintDeltas)) === JSON.stringify(jsonbRoundTrip(incrementalDeltas))
      : undefined,
    rebuildChanged: changedTables(applyDeltas(baseline), rebuilt),
    divergences: diffTables(incremental, rebuilt),
  };
  results.push(result);
  if (process.env.NOTICE_COMPLETENESS_REPORT) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.NOTICE_COMPLETENESS_REPORT, JSON.stringify(results, null, 2));
  }
  return result;
}

// ── outcomes ────────────────────────────────────────────────────────────────

const scoreOutcome = (scoreString: string, winningSide?: number, matchUpStatus?: string) =>
  mocksEngine.generateOutcomeFromScoreString({ scoreString, winningSide, matchUpStatus } as any).outcome;

const OUTCOMES: Record<string, () => any> = {
  result: () => scoreOutcome('6-1 6-1', 1),
  RETIRED: () => scoreOutcome('6-3 2-1', 1, 'RETIRED'),
  WALKOVER: () => ({ matchUpStatus: 'WALKOVER', winningSide: 1 }),
  DOUBLE_WALKOVER: () => ({ matchUpStatus: 'DOUBLE_WALKOVER' }),
  'in-progress': () => scoreOutcome('6-3', undefined, 'IN_PROGRESS'),
};
const toBePlayed = (fixtures as any)?.outcomes?.toBePlayed ?? {
  matchUpStatus: 'TO_BE_PLAYED',
  score: { scoreStringSide1: '', scoreStringSide2: '', sets: undefined },
  winningSide: undefined,
};

// ── draws ───────────────────────────────────────────────────────────────────

const venueProfiles = [{ venueId: 'v1', venueName: 'Club', courtsCount: 4, idPrefix: 'v1c' }];

/** A TEAM draw's lines have no players until line-ups exist: generate them and store them as the draw's defaults. */
async function generatedLineUps(ctx: Ctx) {
  const event = defined(ctx.record.events)[0];
  const drawId = defined(event.drawDefinitions)[0].drawId;
  const generated: any = await asyncGlobalState.runWithInstanceState(async () => {
    await tournamentEngineAsync.setState(structuredClone(ctx.record));
    return tournamentEngineAsync.generateLineUps({
      drawId,
      eventId: event.eventId,
      exclusiveSingles: true,
      useDefaultEventRanking: true,
    } as any);
  });
  if (generated?.error) throw new Error(`generateLineUps: ${JSON.stringify(generated.error)}`);
  return { drawId, eventId: event.eventId, generated };
}

const lineUpsStep: Step = async (ctx) => {
  const { drawId, eventId, generated } = await generatedLineUps(ctx);
  return [
    {
      method: 'attachGeneratedLineUps',
      params: {
        tournamentId: ctx.tournamentId,
        drawId,
        eventId,
        lineUps: generated.lineUps,
        participantsToAdd: generated.participantsToAdd,
      },
    },
  ];
};

const DRAWS: Record<string, { profile: any; target: (m: any) => boolean; prep?: Step[] }> = {
  SINGLE_ELIMINATION: {
    profile: { drawSize: 16 },
    target: (m) => m.roundNumber === 1 && m.stage === 'MAIN' && bothSides(m),
  },
  FEED_IN_CHAMPIONSHIP: {
    profile: { drawSize: 16, drawType: 'FEED_IN_CHAMPIONSHIP' },
    target: (m) => m.roundNumber === 1 && m.stage === 'MAIN' && bothSides(m),
  },
  ROUND_ROBIN: {
    profile: { drawSize: 8, drawType: 'ROUND_ROBIN' },
    target: (m) => m.roundNumber === 1 && bothSides(m),
  },
  CURTIS_CONSOLATION: {
    profile: { drawSize: 32, drawType: 'CURTIS_CONSOLATION' },
    target: (m) => m.roundNumber === 1 && m.stage === 'MAIN' && bothSides(m),
  },
  BYES: {
    profile: { drawSize: 16, participantsCount: 13 },
    target: (m) => m.roundNumber === 1 && bothSides(m),
  },
  TEAM_LINE: {
    profile: { drawSize: 4, eventType: eventConstants.TEAM, tieFormat: resolveTieFormat('COLLEGE_DEFAULT') },
    // a line (rubber): a SINGLES tieMatchUp whose both sides are lined up
    target: (m) => !!m.collectionId && m.matchUpType === 'SINGLES' && bothSides(m),
    prep: [lineUpsStep],
  },
};

function bothSides(m: any) {
  return (m.sides ?? []).filter((s: any) => s?.participantId).length === 2 && m.matchUpStatus !== 'BYE';
}

function first(matchUps: any[], predicate: (m: any) => boolean) {
  const sorted = matchUps
    .filter(predicate)
    .sort(
      (a, b) =>
        (a.structureName ?? '').localeCompare(b.structureName ?? '') ||
        (a.roundPosition ?? 0) - (b.roundPosition ?? 0) ||
        a.matchUpId.localeCompare(b.matchUpId),
    );
  return defined(sorted[0], 'a target matchUp');
}

const setStatus = (ctx: Ctx, m: any, outcome: any) => [
  {
    method: 'setMatchUpStatus',
    params: { tournamentId: ctx.tournamentId, drawId: m.drawId, matchUpId: m.matchUpId, outcome },
  },
];

// ── the corpus ──────────────────────────────────────────────────────────────

type CaseDef = { name: string; generate: any; setup: Step[]; measured: Step };
const CASES: CaseDef[] = [];

for (const [drawName, { profile, target, prep = [] }] of Object.entries(DRAWS)) {
  const generateOptions = { drawProfiles: [profile], venueProfiles };
  for (const [outcomeName, outcome] of Object.entries(OUTCOMES)) {
    CASES.push({
      name: `${drawName} · ${outcomeName}`,
      generate: generateOptions,
      setup: [...prep],
      measured: (ctx) => setStatus(ctx, first(ctx.matchUps, target), outcome()),
    });
  }
  let removed: any;
  CASES.push({
    name: `${drawName} · result removal`,
    generate: generateOptions,
    setup: [
      ...prep,
      (ctx) => {
        removed = first(ctx.matchUps, target);
        return setStatus(ctx, removed, OUTCOMES.result());
      },
    ],
    measured: (ctx) => setStatus(ctx, removed, toBePlayed),
  });
  CASES.push({
    name: `${drawName} · schedule change`,
    generate: generateOptions,
    setup: [...prep],
    measured: (ctx) => {
      const m = first(ctx.matchUps, target);
      const courtId = defined(defined(ctx.record.venues)[0].courts)[0].courtId;
      return [
        {
          method: 'addMatchUpScheduleItems',
          params: {
            tournamentId: ctx.tournamentId,
            drawId: m.drawId,
            matchUpId: m.matchUpId,
            schedule: { courtId, scheduledDate: ctx.record.startDate, scheduledTime: '10:00' },
          },
        },
      ];
    },
  });
}

const SE = { drawProfiles: [{ drawSize: 16 }], venueProfiles };
const BYE_DRAW = { drawProfiles: [{ drawSize: 16, participantsCount: 13 }], venueProfiles };
const mainStructureOf = (record: any) => defined(defined(defined(record.events)[0].drawDefinitions)[0].structures)[0];
const drawIdOf = (record: any) => defined(defined(record.events)[0].drawDefinitions)[0].drawId;
const byePosition = (record: any) =>
  defined(
    (mainStructureOf(record).positionAssignments ?? []).find((a: any) => a.bye),
    'a BYE position',
  ).drawPosition;

CASES.push({
  name: 'swapDrawPositionAssignments',
  generate: SE,
  setup: [],
  measured: (ctx) => [
    {
      method: 'swapDrawPositionAssignments',
      params: {
        tournamentId: ctx.tournamentId,
        drawId: drawIdOf(ctx.record),
        structureId: mainStructureOf(ctx.record).structureId,
        drawPositions: [1, 3],
      },
    },
  ],
});

CASES.push({
  name: 'removeDrawPositionAssignment (a BYE)',
  generate: BYE_DRAW,
  setup: [],
  measured: (ctx) => [
    {
      method: 'removeDrawPositionAssignment',
      params: {
        tournamentId: ctx.tournamentId,
        drawId: drawIdOf(ctx.record),
        structureId: mainStructureOf(ctx.record).structureId,
        drawPosition: byePosition(ctx.record),
      },
    },
  ],
});

let vacated: number | undefined;
CASES.push({
  name: 'assignDrawPositionBye',
  generate: BYE_DRAW,
  setup: [
    (ctx) => {
      vacated = byePosition(ctx.record);
      return [
        {
          method: 'removeDrawPositionAssignment',
          params: {
            tournamentId: ctx.tournamentId,
            drawId: drawIdOf(ctx.record),
            structureId: mainStructureOf(ctx.record).structureId,
            drawPosition: vacated,
          },
        },
      ];
    },
  ],
  measured: (ctx) => [
    {
      method: 'assignDrawPositionBye',
      params: {
        tournamentId: ctx.tournamentId,
        drawId: drawIdOf(ctx.record),
        structureId: mainStructureOf(ctx.record).structureId,
        drawPosition: vacated,
      },
    },
  ],
});

CASES.push({
  name: 'modifyParticipant (rename, in a draw)',
  generate: SE,
  setup: [],
  measured: (ctx) => {
    const m = first(ctx.matchUps, DRAWS.SINGLE_ELIMINATION.target);
    const participantId = m.sides[0].participantId;
    return [
      {
        method: 'modifyParticipant',
        params: {
          tournamentId: ctx.tournamentId,
          participant: { participantId, participantName: 'Renamed Competitor' },
        },
      },
    ];
  },
});

CASES.push({
  name: 'renameStructures',
  generate: SE,
  setup: [],
  measured: (ctx) => [
    {
      method: 'renameStructures',
      params: {
        tournamentId: ctx.tournamentId,
        drawId: drawIdOf(ctx.record),
        structureDetails: [{ structureId: mainStructureOf(ctx.record).structureId, structureName: 'Renamed Main' }],
      },
    },
  ],
});

const ROUND_NAMING = {
  roundNaming: {
    policyName: 'Spike Round Naming',
    roundNamingMap: { 1: 'Championship', 2: 'Semis', 4: 'Quarters', 8: 'Opening' },
    abbreviatedRoundNamingMap: { 1: 'CH', 2: 'S', 4: 'Q', 8: 'O' },
  },
};

CASES.push({
  name: 'attachPolicies (round naming, draw)',
  generate: SE,
  setup: [],
  measured: (ctx) => [
    {
      method: 'attachPolicies',
      params: {
        tournamentId: ctx.tournamentId,
        drawId: drawIdOf(ctx.record),
        policyDefinitions: ROUND_NAMING,
        allowReplacement: true,
      },
    },
  ],
});

CASES.push({
  name: 'attachPolicies (round naming, event)',
  generate: SE,
  setup: [],
  measured: (ctx) => [
    {
      method: 'attachPolicies',
      params: {
        tournamentId: ctx.tournamentId,
        eventId: defined(ctx.record.events)[0].eventId,
        policyDefinitions: ROUND_NAMING,
        allowReplacement: true,
      },
    },
  ],
});

CASES.push({
  name: 'attachPolicies (round naming, tournament)',
  generate: SE,
  setup: [],
  measured: (ctx) => [
    {
      method: 'attachPolicies',
      params: { tournamentId: ctx.tournamentId, policyDefinitions: ROUND_NAMING, allowReplacement: true },
    },
  ],
});

const QUALIFYING = {
  drawProfiles: [
    { drawSize: 16, qualifyingProfiles: [{ structureProfiles: [{ drawSize: 8, qualifyingPositions: 4 }] }] },
  ],
  venueProfiles,
};
const qualifyingTarget = (m: any) => m.stage === 'QUALIFYING' && bothSides(m);

CASES.push({
  name: 'qualifying result (qualifier into main)',
  generate: QUALIFYING,
  setup: [],
  measured: (ctx) => setStatus(ctx, first(ctx.matchUps, qualifyingTarget), OUTCOMES.result()),
});

CASES.push({
  name: 'qualifierProgression (after a qualifying result)',
  generate: QUALIFYING,
  setup: [(ctx) => setStatus(ctx, first(ctx.matchUps, qualifyingTarget), OUTCOMES.result())],
  measured: (ctx) => {
    const draw = defined(defined(ctx.record.events)[0].drawDefinitions)[0];
    const main = defined(draw.structures.find((s: any) => s.stage === 'MAIN'));
    return [
      {
        method: 'qualifierProgression',
        params: {
          tournamentId: ctx.tournamentId,
          drawId: draw.drawId,
          eventId: ctx.record.events[0].eventId,
          structureId: main.structureId,
        },
      },
    ];
  },
});

CASES.push({
  name: 'TEAM line-up change (applyLineUps)',
  generate: { drawProfiles: [DRAWS.TEAM_LINE.profile], venueProfiles },
  setup: [lineUpsStep],
  measured: async (ctx) => {
    const dual = first(ctx.matchUps, (m) => m.matchUpType === 'TEAM' && bothSides(m));
    const { generated } = await generatedLineUps(ctx);
    const lineUpOf = (sideNumber: number) =>
      structuredClone(
        defined(generated.lineUps[dual.sides.find((s: any) => s.sideNumber === sideNumber).participantId]),
      );
    const lineUp = lineUpOf(1);
    // swap the collection assignments of two players of side 1
    const assigned = lineUp.filter((p: any) => (p.collectionAssignments ?? []).length);
    const [a, b] = assigned;
    [a.collectionAssignments, b.collectionAssignments] = [b.collectionAssignments, a.collectionAssignments];
    return [
      {
        method: 'applyLineUps',
        params: {
          tournamentId: ctx.tournamentId,
          drawId: dual.drawId,
          matchUpId: dual.matchUpId,
          lineUps: [lineUp, lineUpOf(2)],
        },
      },
    ];
  },
});

CASES.push({
  name: 'modifyEvent (rename)',
  generate: SE,
  setup: [],
  measured: (ctx) => [
    {
      method: 'modifyEvent',
      params: {
        tournamentId: ctx.tournamentId,
        eventId: defined(ctx.record.events)[0].eventId,
        eventUpdates: { eventName: 'Renamed Event' },
      },
    },
  ],
});

CASES.push({
  name: 'modifyVenue (court rename)',
  generate: SE,
  setup: [],
  measured: (ctx) => {
    const venue = defined(ctx.record.venues)[0];
    return [
      {
        method: 'modifyVenue',
        params: {
          tournamentId: ctx.tournamentId,
          venueId: venue.venueId,
          modifications: { courts: [{ courtId: venue.courts[0].courtId, courtName: 'Renamed Court' }] },
        },
      },
    ];
  },
});

// Divergences MEASURED against the linked factory build. Each entry is `table:kind` (`missing` = a rebuild row the
// incremental path never wrote, `extra` = an incremental row the rebuild does not have) or `table:columns:<column>`.
// None is expected now. What the entries this list once held were caused by, all on the CFS side of the boundary
// (factory dispatched a notice in every case), each since fixed:
//   - match_up_competitors missing/extra on an elimination result or its removal: MODIFY_MATCHUP names the advanced-into
//     matchUp, but it mapped to the `matchUpResult` result row alone, which writes no competitor rows. Where a flatten
//     did run (MODIFY_POSITION_ASSIGNMENTS), it upserted only, so a side that EMPTIED kept its stale competitor row.
//   - match_ups.score_string '' vs null: the result row read the notice's raw score (empty strings after a WALKOVER or
//     a removal); the flatten projects null.
//   - match_ups.venue_id on a schedule change: the result row (readModel.matchUpResultRow) carried no venue_id.
//   - match_ups.round_name on a round-naming policy: MODIFY_DRAW_DEFINITION mapped to the `draw` intent (draws +
//     structures only); MODIFY_TOURNAMENT_DETAIL mapped to `touchTournament` only. Neither re-flattened match_ups.
//   - a TEAM line-up change: MODIFY_MATCHUP for the dual wrote the result row alone; the rubbers' competitor rows were
//     never rebuilt.
const EXPECTED_DIVERGENCE: Record<string, string[]> = {};

// Mutations whose rebuild changes no read-model row on this factory build, so conformance is vacuous: measured, not
// assumed. An event-scoped round-naming policy does not change any hydrated roundName.
const NO_ROW_CHANGE = new Set(['attachPolicies (round naming, event)']);

const signatureOf = (result: CaseResult) =>
  [
    ...new Set(
      result.divergences.flatMap((d) =>
        d.kind === 'columns'
          ? Object.keys(d.columns ?? {}).map((c) => `${d.table}:columns:${c}`)
          : [`${d.table}:${d.kind}`],
      ),
    ),
  ].sort();

describe('notice completeness: factory notices → CFS intents → incremental rows ≡ rebuild rows', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const result = await measure(c.name, c.generate, c.setup, c.measured);
      if (process.env.NOTICE_COMPLETENESS_REPORT) return; // report mode: record, do not judge
      // non-vacuity: the mutation must have changed at least one read-model row, or "conformant" proves nothing
      expect(result.rebuildChanged.length > 0).toBe(!NO_ROW_CHANGE.has(c.name));
      expect(signatureOf(result)).toEqual(EXPECTED_DIVERGENCE[c.name] ?? []);
      // a batch the producer would read draw-scoped must build the same deltas from the reduced record
      if (result.footprint) expect(result.footprintDeltasMatch).toBe(true);
    });
  }
});
