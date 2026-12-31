import { defined } from '../../../tests/helpers/defined';
import { loadFetchedRecords } from './loadFetchedRecords';
import { Logger } from '@nestjs/common';
import asyncGlobalState from '../engines/asyncGlobalState';
import { asyncEngine, mocksEngine, tournamentEngine, type Tournament } from 'competition-factory';

import {
  captureShardShadow,
  planShardShadow,
  resetShardShadowStats,
  runShardShadow,
  sampleShardShadow,
  scheduleShardShadow,
  shardShadowStats,
} from './executionQueueShadow';

/**
 * The shard shadow check, against the real engine and the factory's own footprint tools.
 */
const scoreFirstMatchUp = () => {
  const {
    tournamentRecord,
    drawIds: [drawId],
  } = mocksEngine.generateTournamentRecord({
    // more participants than the scored draw holds, so "the draw's participants" and "every participant" differ
    participantsProfile: { participantsCount: 16 },
    drawProfiles: [{ drawSize: 8 }, { drawSize: 4 }],
  });
  tournamentEngine.setState(tournamentRecord);
  const matchUp: any = tournamentEngine
    .allTournamentMatchUps({ inContext: true })
    .matchUps?.find((m: any) => m.drawId === drawId && m.roundNumber === 1);
  const methods = [
    {
      method: 'setMatchUpStatus',
      params: {
        drawId,
        matchUpId: matchUp.matchUpId,
        outcome: {
          winningSide: 1,
          matchUpStatus: 'COMPLETED',
          sets: [{ setNumber: 1, side1Score: 6, side2Score: 0, winningSide: 1 }],
        },
      },
    },
  ];
  return { tournamentRecord, tournamentId: tournamentRecord.tournamentId, drawId, methods };
};

describe('shard shadow', () => {
  const ORIGINAL = { ...process.env };

  beforeEach(() => {
    resetShardShadowStats();
    process.env.SHARD_SHADOW_SAMPLE_RATE = '1';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL };
  });

  it('is off unless sampled', () => {
    const { tournamentId, methods } = scoreFirstMatchUp();
    delete process.env.SHARD_SHADOW_SAMPLE_RATE;
    expect(sampleShardShadow([tournamentId], methods)).toBe(false);
    process.env.SHARD_SHADOW_SAMPLE_RATE = '0.5';
    expect(sampleShardShadow([tournamentId], methods, () => 0.7)).toBe(false);
    expect(sampleShardShadow([tournamentId], methods, () => 0.2)).toBe(true);
  });

  it('counts and does not check a mutation that was read partly', async () => {
    const { tournamentRecord, tournamentId, methods } = scoreFirstMatchUp();
    const tournamentRecords = { [tournamentId]: tournamentRecord };
    const plan = await planShardShadow({ methods, tournamentIds: [tournamentId], tournamentRecords, readPartly: true });
    expect(plan).toBeUndefined();
    expect(shardShadowStats()).toMatchObject({ partial: 1, sampled: 0, wholeRecord: 0, pending: 0 });
    // the same mutation read whole is planned
    expect(await planShardShadow({ methods, tournamentIds: [tournamentId], tournamentRecords })).toBeDefined();
    expect(shardShadowStats()).toMatchObject({ partial: 1, sampled: 1 });
  });

  it('skips a queue whose footprint needs the whole record, and multi-tournament queues', async () => {
    const { tournamentRecord, tournamentId } = scoreFirstMatchUp();
    const tournamentRecords = { [tournamentId]: tournamentRecord };
    const wide = [{ method: 'addEvent', params: { event: { eventName: 'x' } } }];
    expect(await planShardShadow({ methods: wide, tournamentIds: [tournamentId], tournamentRecords })).toBeUndefined();
    expect(shardShadowStats().wholeRecord).toBe(1);
    const { methods } = scoreFirstMatchUp();
    expect(sampleShardShadow([tournamentId, 'other'], methods)).toBe(false);
  });

  it('a draw-bounded score entry reads the draw participants and matches the complete record', async () => {
    const { tournamentRecord, tournamentId, drawId, methods } = scoreFirstMatchUp();
    const plan = await planShardShadow({
      methods,
      tournamentIds: [tournamentId],
      tournamentRecords: { [tournamentId]: tournamentRecord },
    });
    expect(plan?.footprint.shards).toContain('drawParticipants');
    expect(plan?.footprint.shards).not.toContain('participants');
    const draw = defined(
      tournamentRecord.events
        ?.flatMap((event) => event.drawDefinitions ?? [])
        .find((definition) => definition.drawId === drawId),
      'scored draw',
    );
    const drawParticipantIds = defined(draw.entries, 'draw entries').map((entry) => entry.participantId);
    const partial: Tournament = defined(plan, 'shadow plan').partialRecord;
    const loaded = defined(partial.participants, 'loaded participants').map((p) => p.participantId);
    expect([...loaded].sort()).toEqual([...drawParticipantIds].sort());
    expect(loaded.length).toBeLessThan(defined(tournamentRecord.participants).length);
    expect(
      partial.events?.flatMap((event) => event.drawDefinitions ?? []).map((definition) => definition.drawId),
    ).toEqual([drawId]);

    tournamentEngine.setState(tournamentRecord);
    expect(tournamentEngine.executionQueue(methods)).toMatchObject({ success: true });
    const batch = captureShardShadow(plan, { [tournamentId]: tournamentEngine.getTournament().tournamentRecord });
    expect(Object.keys(batch?.savedDraws ?? {})).toEqual([drawId]);

    expect(await runShardShadow(defined(batch))).toBe('match');
  });

  it.each([false, true])(
    'matches the JSONB score shape held by the mutation engine (stored null: %s)',
    async (withNull) => {
      const { tournamentRecord, tournamentId, drawId, methods } = scoreFirstMatchUp();
      const stored: any = structuredClone(tournamentRecord);
      const draw = stored.events.flatMap((event: any) => event.drawDefinitions).find((d: any) => d.drawId === drawId);
      const other = draw.structures[0].matchUps.find((m: any) => m.matchUpId !== methods[0].params.matchUpId);
      other.score = { server: withNull ? { player: null } : {} };
      // Reproduce the JSON wire/storage boundary, including a literal null on a different match.
      const serialized = JSON.stringify({ [tournamentId]: stored });
      const records = JSON.parse(serialized);
      const plan = await planShardShadow({ tournamentIds: [tournamentId], methods, tournamentRecords: records });
      const batch = await asyncGlobalState.runWithInstanceState(async () => {
        const engine = asyncEngine();
        if (!('executionQueue' in engine)) throw Error('ENGINE_INITIALIZATION_FAILED');
        expect(loadFetchedRecords(records)).toEqual({ success: true });
        const result: any = await engine.executionQueue(methods);
        expect(result.success).toBe(true);
        return captureShardShadow(plan, asyncGlobalState.getTournamentRecords());
      });
      const saved = batch!.savedDraws[drawId].structures[0].matchUps.find((m: any) => m.matchUpId === other.matchUpId);
      expect(Object.prototype.hasOwnProperty.call(saved.score.server, 'player')).toBe(withNull);
      if (withNull) expect(saved.score.server.player).toBeNull();
      expect(await runShardShadow(structuredClone(batch!))).toBe('match');
      if (withNull) {
        // Falsify the detector: only the private partial record loses this one stored key.
        const partial = batch!.partialRecord.events
          .flatMap((e: any) => e.drawDefinitions)
          .find((d: any) => d.drawId === drawId);
        delete partial.structures[0].matchUps.find((m: any) => m.matchUpId === other.matchUpId).score.server.player;
        const logged = vi.spyOn(Logger, 'error');
        try {
          expect(await runShardShadow(batch!)).toBe('mismatch');
          expect(logged).toHaveBeenCalledWith(
            expect.stringMatching(/score\.server\.player saved=null shadow=missing/),
            'ShardShadow',
          );
        } finally {
          logged.mockRestore();
        }
      }
    },
  );

  it('reports a mismatch when the partial run does not reproduce the saved draw', async () => {
    const { tournamentRecord, tournamentId, drawId, methods } = scoreFirstMatchUp();
    const plan = await planShardShadow({
      methods,
      tournamentIds: [tournamentId],
      tournamentRecords: { [tournamentId]: tournamentRecord },
    });
    // the "saved" draw is the draw as it was BEFORE the score: the partial run's draw cannot equal it
    const unscored = structuredClone(tournamentRecord);
    const batch = captureShardShadow(plan, { [tournamentId]: unscored });
    expect(batch?.savedDraws[drawId]).toBeDefined();
    expect(await runShardShadow(batch!)).toBe('mismatch');
  });

  it('reports a refusal when the partial run fails', async () => {
    const { tournamentRecord, tournamentId, methods } = scoreFirstMatchUp();
    const broken = [{ ...methods[0], params: { ...methods[0].params, matchUpId: 'no-such-matchUp' } }];
    const plan = await planShardShadow({
      methods: broken,
      tournamentIds: [tournamentId],
      tournamentRecords: { [tournamentId]: tournamentRecord },
    });
    const batch = captureShardShadow(plan, { [tournamentId]: tournamentRecord });
    expect(await runShardShadow(batch!)).toBe('refused');
  });

  it('schedules off the caller, counts the outcome, and never throws', async () => {
    const { tournamentRecord, tournamentId, methods } = scoreFirstMatchUp();
    const plan = await planShardShadow({
      methods,
      tournamentIds: [tournamentId],
      tournamentRecords: { [tournamentId]: tournamentRecord },
    });
    tournamentEngine.setState(tournamentRecord);
    tournamentEngine.executionQueue(methods);
    const batch = captureShardShadow(plan, { [tournamentId]: tournamentEngine.getTournament().tournamentRecord });

    scheduleShardShadow(batch);
    expect(shardShadowStats().pending).toBe(1);
    await vi.waitFor(() => expect(shardShadowStats().pending).toBe(0));
    expect(shardShadowStats()).toMatchObject({ sampled: 1, match: 1, mismatch: 0 });
    scheduleShardShadow(undefined);
    expect(shardShadowStats().pending).toBe(0);
  });
});
