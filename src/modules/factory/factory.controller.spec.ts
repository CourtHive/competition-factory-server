import { TournamentBroadcastService } from '../messaging/broadcast/tournament-broadcast.service';
import { MutationServicesModule } from '../mutation-services/mutation-services.module';
import { SnapshotProjectionService } from './projection/snapshot-projection.service';
import { MutationAuthorizationService } from './mutation-authorization.service';
import { BroadcastModule } from '../messaging/broadcast/broadcast.module';
import { TelemetryModule } from '../telemetry/telemetry.module';
import { testTournamentId } from 'src/common/constants/test';
import { AssignmentsService } from './assignments.service';
import { StorageModule } from 'src/storage/storage.module';
import { FactoryController } from './factory.controller';
import { ConfigsModule } from 'src/config/config.module';
import { TournamentAuthModule } from '../tournament-auth/tournament-auth.module';
import { Test, TestingModule } from '@nestjs/testing';
import { AuditModule } from '../audit/audit.module';
import { CacheModule } from '../cache/cache.module';
import { UsersModule } from '../users/users.module';
import { FactoryService } from './factory.service';
import { GrantsService } from './grants.service';
import type { Mock } from 'vitest';

const tournamentId = testTournamentId(__filename);
import { ConfigService } from '@nestjs/config';

import { seededRng } from 'src/tests/helpers/seededRng';

// These specs cover caching and service binding, not authorization. A gate that
// always allows keeps them testing what they are about; the gate itself is
// covered by mutation-authorization.service.spec.ts.
const permissiveMutationAuth = () => ({ gate: vi.fn().mockResolvedValue(null) }) as any;
// No scoped grants — the unrestricted case these specs are written against.
const stubGrants = () => ({ forCaller: vi.fn().mockResolvedValue([]) }) as any;

const testUser = { providerId: 'test-provider', roles: ['superadmin'] };

function logicalKey([address]: string[]): string {
  return address.split('|@|')[0];
}

describe('FactoryController', () => {
  let app: TestingModule;
  let factoryController: FactoryController;

  beforeEach(async () => {
    app = await Test.createTestingModule({
      // TelemetryModule + MutationServicesModule imported (not stubbed) so the
      // test module mirrors the real provider graph — A1. Telemetry is inert
      // without LOAD_PROFILE_ENABLED.
      imports: [
        TournamentAuthModule,
        UsersModule,
        ConfigsModule,
        CacheModule,
        StorageModule,
        BroadcastModule,
        AuditModule,
        TelemetryModule,
        MutationServicesModule,
      ],
      providers: [
        FactoryService,
        AssignmentsService,
        MutationAuthorizationService,
        GrantsService,
        ConfigService,
        SnapshotProjectionService,
      ],
      controllers: [FactoryController],
    }).compile();

    factoryController = app.get<FactoryController>(FactoryController);
  });

  afterEach(async () => {
    await app?.close();
  });

  it('should be defined', () => {
    expect(factoryController).toBeDefined();
  });

  it('can get version', () => {
    expect(factoryController.getVersion()).toBeDefined();
  });

  it('can generate a tournament record', async () => {
    // Seed RNG and pin tournamentId via tournamentAttributes so this spec
    // always UPSERTs the same Postgres row instead of inserting a new UUID.
    const result = await factoryController.generateTournamentRecord(
      { tournamentAttributes: { tournamentId }, random: seededRng(1) },
      testUser,
    );
    expect(result.success).toEqual(true);
  });

  it('cannot fetch tournamentRecords without login', async () => {
    const result: any = await factoryController.fetchTournamentRecords({ tournamentId });
    expect(result.error).toBeDefined();
  });

  it('can generate a tournamentRecord and query for it', async () => {
    const result = await factoryController.generateTournamentRecord(
      { tournamentAttributes: { tournamentId }, random: seededRng(2) },
      testUser,
    );
    expect(result.tournamentRecord.tournamentId).toBe(tournamentId);
  });

  describe('cacheFx preserves service context', () => {
    let mockController: FactoryController;
    const mockResult = { success: true };

    const mockService = {
      getTournamentInfo: vi.fn().mockResolvedValue(mockResult),
      canReadUnpublishedTournament: vi.fn().mockResolvedValue(true),
      getEventData: vi.fn().mockResolvedValue(mockResult),
      getScheduleMatchUps: vi.fn().mockResolvedValue(mockResult),
      getParticipants: vi.fn().mockResolvedValue(mockResult),
      getMatchUps: vi.fn().mockResolvedValue(mockResult),
    } as unknown as FactoryService;

    const mockBroadcast = {
      broadcastMutation: vi.fn(),
      broadcastPublicNotices: vi.fn(),
    } as unknown as TournamentBroadcastService;

    const mockCache = {
      get: vi.fn().mockResolvedValue(undefined),
      mget: vi.fn(async (keys: string[]) => keys.map(() => undefined)),
      set: vi.fn(),
      del: vi.fn().mockResolvedValue(undefined),
    } as unknown as any;

    beforeEach(() => {
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );
      vi.clearAllMocks();
    });

    it('getTournamentInfo preserves service binding', async () => {
      const result = await mockController.getTournamentInfo('tid');
      expect(mockService.getTournamentInfo).toHaveBeenCalledWith({ tournamentId: 'tid', usePublishState: true });
      expect(result).toEqual(mockResult);
    });

    it('tournamentInfo (POST) preserves service binding', async () => {
      const params = { tournamentId: 'tid' };
      const result = await mockController.tournamentInfo(params);
      // an anonymous caller always reads the published view
      expect(mockService.getTournamentInfo).toHaveBeenCalledWith({ ...params, usePublishState: true });
      expect(result).toEqual(mockResult);
    });

    it('eventData preserves service binding', async () => {
      const params = { tournamentId: 'tid', eventId: 'eid', hydrateParticipants: true };
      const result = await mockController.eventData(params);
      expect(mockService.getEventData).toHaveBeenCalledWith(params);
      expect(result).toEqual(mockResult);
    });

    it('tournamentMatchUps preserves service binding', async () => {
      const params = { params: { tournamentId: 'tid' } };
      const result = await mockController.tournamentMatchUps(params);
      expect(mockService.getScheduleMatchUps).toHaveBeenCalledWith(params);
      expect(result).toEqual(mockResult);
    });

    it('tournamentParticipants preserves service binding', async () => {
      const params = { params: { tournamentId: 'tid' } };
      const result = await mockController.tournamentParticipants(params);
      expect(mockService.getParticipants).toHaveBeenCalledWith(params);
      expect(result).toEqual(mockResult);
    });

    it('getMatchUps preserves service binding', async () => {
      const params = { tournamentId: 'tid' } as any;
      const result = await mockController.getMatchUps(params);
      expect(mockService.getMatchUps).toHaveBeenCalledWith(params);
      expect(result).toEqual(mockResult);
    });
  });

  describe('REST mutation broadcasting', () => {
    let mockController: FactoryController;

    const mockBroadcast = {
      broadcastMutation: vi.fn(),
      broadcastPublicNotices: vi.fn(),
    } as unknown as TournamentBroadcastService;

    const mockCache = {
      get: vi.fn().mockResolvedValue(undefined),
      mget: vi.fn(async (keys: string[]) => keys.map(() => undefined)),
      set: vi.fn(),
      del: vi.fn().mockResolvedValue(undefined),
    } as unknown as any;

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('broadcasts after successful executionQueue', async () => {
      const publicNotices = [{ topic: 'MODIFY_MATCHUP', matchUp: { matchUpId: 'm1' } }];
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = {
        tournamentIds: ['t1'],
        methods: [{ method: 'setMatchUpStatus', params: {} }],
      };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      // The stamped payload, not the raw body: the same object the socket path broadcasts.
      const broadcast = expect.objectContaining({ ...eqd, userId: null });
      expect(mockBroadcast.broadcastMutation).toHaveBeenCalledWith(broadcast, {
        serverUpdatedAt: undefined,
        previousServerUpdatedAt: undefined,
      });
      expect(mockBroadcast.broadcastPublicNotices).toHaveBeenCalledWith(broadcast, publicNotices);
    });

    it('stamps the JWT-verified identity (userEmail/userId) onto the payload', async () => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = { tournamentIds: ['t1'], methods: [{ method: 'setMatchUpStatus', params: {} }] };
      const mockReq = {
        provisioner: undefined,
        headers: {},
        auditSource: undefined,
        user: { email: 'director@example.com', sub: '11111111-2222-3333-4444-555555555555' },
      };
      await mockController.executionQueue(eqd as any, mockReq);

      expect(mockService.executionQueue).toHaveBeenCalledWith(
        expect.objectContaining({
          userEmail: 'director@example.com',
          userId: '11111111-2222-3333-4444-555555555555',
        }),
        expect.anything(),
      );
    });

    it('records userEmail but no userId when the JWT carries no id-shaped identifier', async () => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = { tournamentIds: ['t1'], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined, user: { email: 'd@e.com' } };
      await mockController.executionQueue(eqd as any, mockReq);

      const passed = (mockService.executionQueue as Mock).mock.calls[0][0];
      expect(passed.userEmail).toBe('d@e.com');
      expect(passed.userId).toBeNull();
    });

    // Parity with the socket path (stampVerifiedIdentity). This route set only the fields the token
    // carried, so whatever `userId` the client posted reached the audit row.
    it('never lets a client-supplied userId through', async () => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = { tournamentIds: ['t1'], methods: [], userId: '99999999-0000-0000-0000-000000000000' };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined, user: { email: 'd@e.com' } };
      await mockController.executionQueue(eqd as any, mockReq);

      expect((mockService.executionQueue as Mock).mock.calls[0][0].userId).toBeNull();
    });

    // Parity with the socket path: the REST route never re-stamped attestations, so an operator
    // identity that was not the caller's own was saved as posted.
    it("replaces an operator attestation naming somebody else with the caller's own", async () => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const callerId = '11111111-2222-3333-4444-555555555555';
      const eqd = {
        tournamentIds: ['t1'],
        methods: [
          {
            method: 'addParticipantTimeItem',
            params: { attributedTo: { attributionType: 'USER', userId: 'someone-else', email: 'x@y.com' } },
          },
        ],
      };
      const mockReq = { headers: {}, auditSource: undefined, user: { email: 'director@example.com', sub: callerId } };
      await mockController.executionQueue(eqd as any, mockReq);

      const passed = (mockService.executionQueue as Mock).mock.calls[0][0];
      expect(passed.methods[0].params.attributedTo).toMatchObject({ attributionType: 'USER', userId: callerId });
    });

    // Moved from the socket handler's spec when that path was retired (2026-10-09): the helper being
    // correct proves nothing unless the route that executes commands invokes it.
    const attesterPassed = async (user: any, attributedTo: any) => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );
      const eqd = {
        tournamentIds: ['t1'],
        methods: [{ method: 'toggleParticipantCheckInState', params: { matchUpId: 'm1', attributedTo } }],
      };
      await mockController.executionQueue(eqd as any, { headers: {}, auditSource: undefined, user });
      return (mockService.executionQueue as Mock).mock.calls[0][0].methods[0].params.attributedTo;
    };

    it('drops a USER attester the token cannot substantiate', async () => {
      // an email-only token has no id to name an operator with
      const attester = await attesterPassed(
        { email: 'a@x.com' },
        { attributionType: 'USER', userId: 'client-claimed' },
      );
      expect(attester).toBeUndefined();
    });

    it('leaves a DECLARED attester intact — a parent vouching for a junior is testimony', async () => {
      const parent = { attributionType: 'DECLARED', relationship: 'PARENT', name: 'A. Guardian' };
      const attester = await attesterPassed(
        { email: 'desk@x.com', sub: '11111111-2222-3333-4444-555555555555' },
        {
          ...parent,
        },
      );
      expect(attester).toEqual(parent);
    });

    it('invents no attester where the client sent none', async () => {
      const attester = await attesterPassed(
        { email: 'desk@x.com', sub: '11111111-2222-3333-4444-555555555555' },
        undefined,
      );
      expect(attester).toBeUndefined();
    });

    it("broadcasts the sender's originClientId, so the sender recognises its own mutation", async () => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = { tournamentIds: ['t1'], methods: [{ method: 'm', params: {} }], originClientId: 'tab-1' };
      await mockController.executionQueue(eqd as any, { headers: {}, auditSource: undefined });

      expect(mockBroadcast.broadcastMutation).toHaveBeenCalledWith(
        expect.objectContaining({ originClientId: 'tab-1' }),
        expect.anything(),
      );
    });

    // P49: a client that applies the broadcast is current up to the write; one that misses it learns so
    // from the staleness probe, which reports the same value.
    it('broadcasts when the rows were written', async () => {
      const serverUpdatedAt = { t1: '2026-10-08T19:30:00.123Z' };
      const previousServerUpdatedAt = { t1: '2026-10-08T19:29:00.000Z' };
      const mockService = {
        executionQueue: vi
          .fn()
          .mockResolvedValue({ success: true, publicNotices: [], serverUpdatedAt, previousServerUpdatedAt }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = { tournamentIds: ['t1'], methods: [{ method: 'm', params: {} }] };
      const result: any = await mockController.executionQueue(eqd as any, { headers: {}, auditSource: undefined });

      expect(mockBroadcast.broadcastMutation).toHaveBeenCalledWith(expect.anything(), {
        serverUpdatedAt,
        previousServerUpdatedAt,
      });
      expect(result.serverUpdatedAt).toEqual(serverUpdatedAt); // the sender's own sync point
    });

    // An intention that wrote nothing on the server must not be replayed by another desk (check-in slice 2).
    it('broadcasts the canonical appliedMethods rather than the methods the sender sent', async () => {
      const sent = { method: 'setParticipantCheckInState', params: { checkedIn: true } };
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [], appliedMethods: [] }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = { tournamentIds: ['t1'], methods: [sent] };
      await mockController.executionQueue(eqd as any, { headers: {}, auditSource: undefined });

      expect(mockBroadcast.broadcastMutation).toHaveBeenCalledWith(
        expect.objectContaining({ methods: [] }),
        expect.anything(),
      );
    });

    it('does not broadcast after failed executionQueue', async () => {
      const mockService = {
        executionQueue: vi.fn().mockResolvedValue({ error: 'something failed' }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const eqd = {
        tournamentIds: ['t1'],
        methods: [{ method: 'setMatchUpStatus', params: {} }],
      };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      expect(mockBroadcast.broadcastMutation).not.toHaveBeenCalled();
      expect(mockBroadcast.broadcastPublicNotices).not.toHaveBeenCalled();
    });

    it('broadcasts after successful score', async () => {
      const publicNotices = [{ topic: 'MODIFY_MATCHUP', matchUp: { matchUpId: 'm1' } }];
      const mockService = {
        score: vi.fn().mockResolvedValue({ success: true, publicNotices }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const sms = { tournamentId: 't1', matchUpId: 'm1', drawId: 'd1' };
      await mockController.scoreMatchUp(sms as any, {} as any);

      expect(mockBroadcast.broadcastMutation).toHaveBeenCalledWith(
        expect.objectContaining({ tournamentIds: ['t1'] }),
        expect.anything(),
      );
      expect(mockBroadcast.broadcastPublicNotices).toHaveBeenCalled();
    });

    it('broadcasts the score methods AS EXECUTED, so a matchUpId-only score reaches TMX with its drawId', async () => {
      // The request carries no drawId (an integrator may not know it); CFS resolved it. Broadcasting the request
      // body left every connected TMX failing ERR_MISSING_DRAWDEF when it applied the mutation.
      const executed = [{ method: 'setMatchUpStatus', params: { matchUpId: 'm1', drawId: 'resolved-draw' } }];
      const mockService = {
        score: vi.fn().mockResolvedValue({ success: true, publicNotices: [], methods: executed }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      await mockController.scoreMatchUp({ tournamentId: 't1', matchUpId: 'm1' } as any, {} as any);

      expect(mockBroadcast.broadcastMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          tournamentIds: ['t1'],
          methods: [
            { method: 'setMatchUpStatus', params: { matchUpId: 'm1', drawId: 'resolved-draw', tournamentId: 't1' } },
          ],
        }),
        expect.anything(),
      );
    });

    it('does not broadcast after failed score', async () => {
      const mockService = {
        score: vi.fn().mockResolvedValue({ error: 'invalid score' }),
      } as unknown as FactoryService;
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );

      const sms = { tournamentId: 't1', matchUpId: 'm1', drawId: 'd1' };
      await mockController.scoreMatchUp(sms as any, {} as any);

      expect(mockBroadcast.broadcastMutation).not.toHaveBeenCalled();
    });
  });

  // H6: invalidateTournamentCache must evict every issued cache key for
  // the tournament — including flag-variant (gti|<tid>|<flags>) and
  // per-event (ged|<tid>|<eid>) keys that the old fixed-prefix list
  // silently skipped. T4: assert on mockCache.del.mock.calls rather than
  // a permissive "any key" del so wrong-key invalidation fails the test.
  describe('per-tournament cache invalidation', () => {
    let mockController: FactoryController;

    const mockResult = { success: true };
    const mockService = {
      getTournamentInfo: vi.fn().mockResolvedValue(mockResult),
      canReadUnpublishedTournament: vi.fn().mockResolvedValue(true),
      getEventData: vi.fn().mockResolvedValue(mockResult),
      getScheduleMatchUps: vi.fn().mockResolvedValue(mockResult),
      getParticipants: vi.fn().mockResolvedValue(mockResult),
      getMatchUps: vi.fn().mockResolvedValue(mockResult),
      getAssistantContext: vi.fn().mockResolvedValue(mockResult),
      getDrawData: vi.fn().mockResolvedValue(mockResult),
      getStructureData: vi.fn().mockResolvedValue(mockResult),
      executionQueue: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
      warmEventResponses: vi.fn().mockResolvedValue(['ged|t1|e1']),
      score: vi.fn().mockResolvedValue({ success: true, publicNotices: [] }),
    } as unknown as FactoryService;

    const mockBroadcast = {
      broadcastMutation: vi.fn(),
      broadcastPublicNotices: vi.fn(),
    } as unknown as TournamentBroadcastService;

    const mockCache = {
      get: vi.fn((key: string) => Promise.resolve(key.startsWith('http-') ? 'fixture-revision' : undefined)),
      mget: vi.fn(async (keys: string[]) =>
        keys.map((key) => (key.startsWith('http-') ? 'fixture-revision' : undefined)),
      ),
      set: vi.fn(),
      del: vi.fn().mockResolvedValue(undefined),
    } as unknown as any;

    async function populateCacheForTid(controller: FactoryController, tid: string): Promise<void> {
      // Issue every cache-fx route once so the controller's side-table
      // records every key variant for this tournament.
      await controller.getTournamentInfo(tid);
      await controller.tournamentInfo({ tournamentId: tid, withMatchUpStats: true } as any);
      await controller.eventData({ tournamentId: tid, eventId: 'e1' } as any);
      await controller.tournamentMatchUps({ params: { tournamentId: tid } } as any);
      await controller.tournamentParticipants({ params: { tournamentId: tid } } as any);
      await controller.getMatchUps({ tournamentId: tid } as any);
      await controller.getAssistantContext(tid);
    }

    beforeEach(() => {
      vi.clearAllMocks();
      mockController = new FactoryController(
        mockService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );
    });

    it('tracks every cache key issued for a tournament and deletes them all on executionQueue', async () => {
      await populateCacheForTid(mockController, 't1');

      const eqd = {
        tournamentIds: ['t1'],
        methods: [{ method: 'setMatchUpStatus', params: {} }],
      };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      const deletedKeys = mockCache.del.mock.calls.map(logicalKey).sort();
      expect(deletedKeys).toEqual(
        ['gac|t1', 'ged|t1|e1', 'gmr|t1', 'gti|t1', 'gti|t1|msps', 'gtm|t1', 'gtp|t1'].sort(),
      );
    });

    it('deletes flag-variant keys (gti|<tid>|<flags>) on invalidation', async () => {
      // Issue several flag-variant tournamentInfo reads, each producing
      // a distinct cache key.
      await mockController.tournamentInfo({ tournamentId: 't1', withMatchUpStats: true } as any);
      await mockController.tournamentInfo({ tournamentId: 't1', withVenueData: true } as any);
      await mockController.tournamentInfo({
        tournamentId: 't1',
        withMatchUpStats: true,
        withStructureDetails: true,
      } as any);

      const eqd = { tournamentIds: ['t1'], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      const deletedKeys = mockCache.del.mock.calls.map(logicalKey).sort();
      expect(deletedKeys).toEqual(['gti|t1|msps', 'gti|t1|mssdps', 'gti|t1|psvd']);
    });

    it('does not delete cache keys for a different tournament on a t1 write', async () => {
      await populateCacheForTid(mockController, 't1');
      await populateCacheForTid(mockController, 't2');
      // Sanity: side-table should hold entries for both tournaments
      // before the mutation.

      const eqd = { tournamentIds: ['t1'], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      const deletedKeys = mockCache.del.mock.calls.map(logicalKey);
      // Every deleted key must be scoped to t1, not t2. This is the
      // wrong-key property test from the punch list — mutating t1 must
      // not bleed into t2's cache.
      for (const key of deletedKeys) {
        expect(key.split('|')[1]).toBe('t1');
      }
      // And every t1-keyed entry we populated must have been deleted.
      const expectedT1 = ['gac|t1', 'ged|t1|e1', 'gmr|t1', 'gti|t1', 'gti|t1|msps', 'gtm|t1', 'gtp|t1'];
      for (const key of expectedT1) {
        expect(deletedKeys).toContain(key);
      }
    });

    it("narrows to the evicted event key, sparing OTHER events' cached payloads", async () => {
      await populateCacheForTid(mockController, 't1');
      await mockController.eventData({ tournamentId: 't1', eventId: 'e2' } as any);
      vi.clearAllMocks();

      // The mutation reported a targeted eviction for e1 only.
      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: ['ged|t1|e1'],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      const deletedKeys = mockCache.del.mock.calls.map(logicalKey);
      // e2's payload is untouched — this is the whole point of the change.
      expect(deletedKeys).not.toContain('ged|t1|e2');
      // e1 was reported evicted, so the controller may still delete it (idempotent).
      // Tournament-scoped keys aggregate across events and must ALL still go.
      for (const key of ['gac|t1', 'gmr|t1', 'gti|t1', 'gti|t1|msps', 'gtm|t1', 'gtp|t1']) {
        expect(deletedKeys).toContain(key);
      }
    });

    it('FAIL-SAFE: sweeps every event key when no targeted eviction was reported', async () => {
      await populateCacheForTid(mockController, 't1');
      await mockController.eventData({ tournamentId: 't1', eventId: 'e2' } as any);
      vi.clearAllMocks();

      // No evictedEventKeys — the mutation's notices never carried an eventId, so the controller
      // cannot know which events changed and must fall back to the tournament-wide sweep.
      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: [],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      const deletedKeys = mockCache.del.mock.calls.map(logicalKey);
      expect(deletedKeys).toContain('ged|t1|e1');
      expect(deletedKeys).toContain('ged|t1|e2');
    });

    it('keeps tracking a spared event key so a later write can still evict it', async () => {
      await populateCacheForTid(mockController, 't1');
      await mockController.eventData({ tournamentId: 't1', eventId: 'e2' } as any);

      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: ['ged|t1|e1'],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      // Second write, this time with no targeted eviction: the spared e2 key must still be known
      // to the side-table, or it would leak and never be invalidated again.
      vi.clearAllMocks();
      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: [],
      });
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      expect(mockCache.del.mock.calls.map(logicalKey)).toContain('ged|t1|e2');
    });

    it('spares a WARMED key from the sweep, so the rebuilt payload survives', async () => {
      await populateCacheForTid(mockController, 't1');
      vi.clearAllMocks();

      // executionQueue did the warming (both transports share it); it reports what it re-seeded.
      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: ['ged|t1|e1'],
        warmedEventKeys: ['ged|t1|e1'],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [], warmCache: true } as any, mockReq);

      // Without this the sweep would delete exactly the payload the caller paid to rebuild.
      expect(mockCache.del.mock.calls.map(logicalKey)).not.toContain('ged|t1|e1');
    });

    it('still evicts the event key when nothing was warmed', async () => {
      await populateCacheForTid(mockController, 't1');
      vi.clearAllMocks();

      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: ['ged|t1|e1'],
        warmedEventKeys: [],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      expect(mockCache.del.mock.calls.map(logicalKey)).toContain('ged|t1|e1');
    });

    it('passes a trackCacheKey callback so warmed keys enter the side-table', async () => {
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      const services = (mockService.executionQueue as Mock).mock.calls[0][1];
      expect(typeof services.trackCacheKey).toBe('function');
    });

    it('gives each tier its own cache key', async () => {
      await mockController.drawData({ tournamentId: 't1', drawId: 'd1' } as any);
      await mockController.drawData({ tournamentId: 't1', drawId: 'd1', structuresProfile: 'STUBS' } as any);
      await mockController.structureData({ tournamentId: 't1', drawId: 'd1', structureId: 's1' } as any);

      const setKeys = mockCache.set.mock.calls.map(logicalKey);
      expect(setKeys).toContain('gdd|t1|d1');
      // The thin and full draw responses are DIFFERENT documents — sharing a key would serve one
      // client the other's payload.
      expect(setKeys).toContain('gdd|t1|d1|s');
      expect(setKeys).toContain('gsd|t1|s1');
    });

    it('GRANULARITY: a change in one structure spares the other tiers that did not change', async () => {
      // The whole justification for the structure tier — it saves no compute, only invalidation blast
      // radius. If this does not hold, the tier is not worth having.
      await mockController.drawData({ tournamentId: 't1', drawId: 'd1' } as any);
      await mockController.drawData({ tournamentId: 't1', drawId: 'd2' } as any);
      await mockController.structureData({ tournamentId: 't1', drawId: 'd1', structureId: 's1' } as any);
      await mockController.structureData({ tournamentId: 't1', drawId: 'd1', structureId: 's2' } as any);
      // Tournament-scoped keys must be in the side-table too, or "they still go" proves nothing.
      await mockController.tournamentMatchUps({ params: { tournamentId: 't1' } } as any);
      await mockController.tournamentParticipants({ params: { tournamentId: 't1' } } as any);
      await mockController.getMatchUps({ tournamentId: 't1' } as any);
      vi.clearAllMocks();

      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: ['gsd|t1|s1', 'gdd|t1|d1', 'gdd|t1|d1|s'],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      const deleted = mockCache.del.mock.calls.map(logicalKey);
      // untouched siblings survive
      expect(deleted).not.toContain('gsd|t1|s2');
      expect(deleted).not.toContain('gdd|t1|d2');
      // tournament-scoped keys still go — they aggregate across entities
      for (const k of ['gtm|t1', 'gmr|t1', 'gtp|t1']) expect(deleted).toContain(k);
    });

    it('FAIL-SAFE: an UNATTRIBUTABLE change sweeps that tier even though other tiers narrowed', async () => {
      // The bug this guards. `MODIFY_MATCHUP` declares a `structureId` but 57 of factory's 61
      // modifyMatchUpNotice call sites never pass one — every score path included. The handler
      // evicted nothing for the structure tier and said nothing about it, so the controller could
      // not distinguish "no structure changed" from "a structure changed and we could not name it",
      // and SPARED the key. A score served a stale structure payload for the full TTL.
      await mockController.drawData({ tournamentId: 't1', drawId: 'd1' } as any);
      await mockController.structureData({ tournamentId: 't1', drawId: 'd1', structureId: 's1' } as any);
      await mockController.structureData({ tournamentId: 't1', drawId: 'd1', structureId: 's2' } as any);
      vi.clearAllMocks();

      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        // draw tier attributed; structure tier could not be
        evictedEventKeys: ['gdd|t1|d1', 'gdd|t1|d1|s'],
        unnarrowablePrefixes: ['gsd|'],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      const deleted = mockCache.del.mock.calls.map(logicalKey);
      // the unattributable tier goes wholesale — coarse, but never stale
      expect(deleted).toContain('gsd|t1|s1');
      expect(deleted).toContain('gsd|t1|s2');
      // ...while the tier that DID attribute keeps its granularity
      expect(deleted).toContain('gdd|t1|d1');
    });

    it('FAIL-SAFE: sweeps every tier when no targeted eviction was reported', async () => {
      await mockController.drawData({ tournamentId: 't1', drawId: 'd1' } as any);
      await mockController.structureData({ tournamentId: 't1', drawId: 'd1', structureId: 's1' } as any);
      vi.clearAllMocks();

      (mockService.executionQueue as Mock).mockResolvedValueOnce({
        success: true,
        publicNotices: [],
        evictedEventKeys: [],
      });
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue({ tournamentIds: ['t1'], methods: [] } as any, mockReq);

      const deleted = mockCache.del.mock.calls.map(logicalKey);
      expect(deleted).toContain('gdd|t1|d1');
      expect(deleted).toContain('gsd|t1|s1');
    });

    it('deletes tracked keys on scoreMatchUp success', async () => {
      await populateCacheForTid(mockController, 't1');

      const sms = { tournamentId: 't1', matchUpId: 'm1', drawId: 'd1' };
      await mockController.scoreMatchUp(sms as any, {} as any);

      const deletedKeys = mockCache.del.mock.calls.map(logicalKey).sort();
      expect(deletedKeys).toEqual(
        ['gac|t1', 'ged|t1|e1', 'gmr|t1', 'gti|t1', 'gti|t1|msps', 'gtm|t1', 'gtp|t1'].sort(),
      );
    });

    it('does not delete cache keys when the mutation fails', async () => {
      const failingService = {
        ...mockService,
        executionQueue: vi.fn().mockResolvedValue({ error: 'fail' }),
      } as unknown as FactoryService;
      const failingController = new FactoryController(
        failingService,
        mockBroadcast,
        permissiveMutationAuth(),
        stubGrants(),
        mockCache,
      );
      await populateCacheForTid(failingController, 't1');

      const eqd = { tournamentIds: ['t1'], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await failingController.executionQueue(eqd as any, mockReq);

      expect(mockCache.del).not.toHaveBeenCalled();
    });

    it('caps the per-tournament Set size and FIFO-evicts the oldest entry', async () => {
      // Bypass the controller's public cacheFx and hammer the private
      // trackTournamentKey via repeated tournamentInfo POSTs with many
      // distinct flag-variant keys. The cap is 200; we issue 205 unique
      // keys for the same tid and expect the side-table to hold no more
      // than 200.
      for (let i = 0; i < 205; i++) {
        await mockController.tournamentInfo({
          tournamentId: 't1',
          // Bit-pack i into the four flag booleans to generate distinct keys.
          withMatchUpStats: (i & 1) === 1,
          withStructureDetails: (i & 2) === 2,
          usePublishState: (i & 4) === 4,
          withVenueData: (i & 8) === 8,
          // Extra discriminator that lives outside the flag bits to push
          // past 16 combinations — uses eventData instead.
        } as any);
        // Also issue eventData with a unique eventId so we cross 16 keys.
        await mockController.eventData({ tournamentId: 't1', eventId: `e-${i}` } as any);
      }
      // Force invalidation; count what landed in the side-table.
      const eqd = { tournamentIds: ['t1'], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);
      const deletedKeys = mockCache.del.mock.calls.map(logicalKey);
      expect(deletedKeys.length).toBeLessThanOrEqual(200);
    });

    it('rejects stringified-falsy tournamentIds from the side-table', async () => {
      // Caller sends a malformed tournamentId that template-stringifies
      // to 'null' / 'NaN' / 'false' / 'undefined' / empty string. The
      // key is still cached (the underlying read returns a result), but
      // trackTournamentKey must refuse to bucket it — otherwise a real
      // tournament with id 'null' would share a bucket with malformed
      // callers, and invalidating one would mass-evict the other.
      await mockController.tournamentInfo({ tournamentId: null as any } as any);
      await mockController.tournamentInfo({ tournamentId: NaN as any } as any);
      await mockController.tournamentInfo({ tournamentId: false as any } as any);
      await mockController.tournamentInfo({ tournamentId: '' } as any);

      const eqd = { tournamentIds: ['null', 'NaN', 'false', ''], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      // None of the malformed-buckets should produce any del calls.
      expect(mockCache.del).not.toHaveBeenCalled();
    });

    it('clears the side-table entry after invalidation so a stale key is not re-deleted', async () => {
      await populateCacheForTid(mockController, 't1');

      const eqd = { tournamentIds: ['t1'], methods: [] };
      const mockReq = { provisioner: undefined, headers: {}, auditSource: undefined };
      await mockController.executionQueue(eqd as any, mockReq);

      const firstDeleteCount = mockCache.del.mock.calls.length;
      expect(firstDeleteCount).toBeGreaterThan(0);

      // A second invalidation immediately after should find no tracked
      // keys for t1 (they were cleared on the first pass).
      await mockController.executionQueue(eqd as any, mockReq);
      expect(mockCache.del.mock.calls.length).toBe(firstDeleteCount);
    });
  });
});

/**
 * participantsVersion handshake at the CFS boundary.
 *
 * Participants are 52%-78.6% of an event payload and the same 412 KB block is byte-identical across
 * every event of a tournament (measured: 3,342 KB -> 1,281 KB, 61.7%). The handshake lets a caller
 * prove it already holds them.
 *
 * The load-bearing decision is WHERE the omission happens. Splitting the cache key by version would
 * multiply entries and, worse, store the participants-less variant — which served to a caller holding
 * no version renders every bracket side TBD. So the cache holds ONE full payload per event and the
 * controller strips participants on the way out.
 */
describe('FactoryController eventdata — participantsVersion', () => {
  let mockController: FactoryController;

  const cachedPayload: any = {
    success: true,
    eventData: { eventInfo: { eventId: 'e1' } },
    participants: [{ participantId: 'p1' }, { participantId: 'p2' }],
    participantsVersion: 'p1-2-abc123',
  };

  const mockService = {
    getEventData: vi.fn().mockResolvedValue(cachedPayload),
  } as unknown as FactoryService;

  const mockBroadcast = {
    broadcastMutation: vi.fn(),
    broadcastPublicNotices: vi.fn(),
  } as unknown as TournamentBroadcastService;

  const mockCache = {
    get: vi.fn((key: string) => Promise.resolve(key.startsWith('http-') ? 'fixture-revision' : undefined)),
    mget: vi.fn(async (keys: string[]) =>
      keys.map((key) => (key.startsWith('http-') ? 'fixture-revision' : undefined)),
    ),
    set: vi.fn(),
    del: vi.fn().mockResolvedValue(undefined),
  } as unknown as any;

  beforeEach(() => {
    vi.clearAllMocks();
    (mockService.getEventData as Mock).mockResolvedValue(cachedPayload);
    mockCache.get.mockImplementation(async (key: string) => (key.startsWith('http-') ? 'fixture-revision' : undefined));
    mockController = new FactoryController(
      mockService,
      mockBroadcast,
      permissiveMutationAuth(),
      stubGrants(),
      mockCache,
    );
  });

  it('includes participants when the caller supplies no version', async () => {
    const result: any = await mockController.eventData({ tournamentId: 't1', eventId: 'e1' } as any);
    expect(result.participants).toHaveLength(2);
    expect(result.participantsVersion).toEqual('p1-2-abc123');
  });

  it('omits participants on an EXACT version match, keeping the rest intact', async () => {
    const result: any = await mockController.eventData({
      tournamentId: 't1',
      eventId: 'e1',
      participantsVersion: 'p1-2-abc123',
    } as any);

    expect(result.participants).toBeUndefined();
    // the stamp still rides, so the caller can detect a later change
    expect(result.participantsVersion).toEqual('p1-2-abc123');
    expect(result.eventData).toBeDefined();
    expect(result.success).toEqual(true);
  });

  it.each([
    ['a stale version', 'p1-2-STALE'],
    ['a malformed version', 'nonsense'],
    ['an empty string', ''],
  ])('INCLUDES participants on %s — the safe direction', async (_label, supplied) => {
    const result: any = await mockController.eventData({
      tournamentId: 't1',
      eventId: 'e1',
      participantsVersion: supplied,
    } as any);
    expect(result.participants).toHaveLength(2);
  });

  it('NEVER caches the participants-less variant', async () => {
    // The trap this design exists to avoid: an omitted payload in the cache would be served to the
    // next caller, who holds no version, and blank every bracket side.
    await mockController.eventData({
      tournamentId: 't1',
      eventId: 'e1',
      participantsVersion: 'p1-2-abc123',
    } as any);

    const stored = mockCache.set.mock.calls.map((call: any[]) => call[1]);
    expect(stored.length).toBeGreaterThan(0);
    for (const value of stored) expect(value.participants).toHaveLength(2);
  });

  it('does not mutate the cached object — a second caller still gets participants', async () => {
    // The cached value is shared. Deleting the key in place would poison it for everyone.
    await mockController.eventData({
      tournamentId: 't1',
      eventId: 'e1',
      participantsVersion: 'p1-2-abc123',
    } as any);
    expect(cachedPayload.participants).toHaveLength(2);

    const second: any = await mockController.eventData({ tournamentId: 't1', eventId: 'e1' } as any);
    expect(second.participants).toHaveLength(2);
  });

  it('uses ONE cache key regardless of the version supplied', async () => {
    await mockController.eventData({ tournamentId: 't1', eventId: 'e1' } as any);
    await mockController.eventData({ tournamentId: 't1', eventId: 'e1', participantsVersion: 'p1-2-abc123' } as any);
    await mockController.eventData({ tournamentId: 't1', eventId: 'e1', participantsVersion: 'other' } as any);

    const keys = new Set(mockCache.set.mock.calls.map(logicalKey));
    expect([...keys]).toEqual(['ged|t1|e1']);
  });
});

// D-1: the REST executionQueue route previously applied NO authorization beyond
// @Roles([CLIENT, SUPER_ADMIN]) — no per-tournament access check and no provider
// permission gate — while the socket transport applied both. Any authenticated
// CLIENT could post the same `methods` array over HTTP and bypass every
// provider restriction. These tests fail against that pre-fix controller.
describe('FactoryController.executionQueue — authorization gate', () => {
  const mockBroadcast: any = { broadcastMutation: vi.fn(), broadcastPublicNotices: vi.fn() };
  const mockCache: any = { get: vi.fn(), set: vi.fn(), del: vi.fn().mockResolvedValue(undefined) };
  const eqd: any = { tournamentIds: ['t1'], methods: [{ method: 'addEvent', params: {} }] };
  const req: any = { user: { email: 'u@example.com' }, headers: {}, provisioner: undefined, auditSource: undefined };

  function controllerWithGate(denial: string | null) {
    const service: any = { executionQueue: vi.fn().mockResolvedValue({ success: true }) };
    const gate = { gate: vi.fn().mockResolvedValue(denial) } as any;
    return { controller: new FactoryController(service, mockBroadcast, gate, stubGrants(), mockCache), service, gate };
  }

  beforeEach(() => vi.clearAllMocks());

  it('rejects with 403 and never reaches the engine when the gate denies', async () => {
    const { controller, service } = controllerWithGate('Action not permitted: addEvent');
    await expect(controller.executionQueue(eqd, req, undefined)).rejects.toThrow('Action not permitted: addEvent');
    expect(service.executionQueue).not.toHaveBeenCalled();
  });

  it('proceeds to the engine when the gate allows', async () => {
    const { controller, service } = controllerWithGate(null);
    await controller.executionQueue(eqd, req, undefined);
    expect(service.executionQueue).toHaveBeenCalled();
  });

  it('passes the payload method names and tournament ids to the gate', async () => {
    const { controller, gate } = controllerWithGate(null);
    await controller.executionQueue(eqd, req, undefined);
    expect(gate.gate).toHaveBeenCalledWith(
      expect.objectContaining({ tournamentIds: ['t1'], requestedMethods: ['addEvent'] }),
    );
  });

  it('falls back to the singular tournamentId when tournamentIds is absent', async () => {
    const { controller, gate } = controllerWithGate(null);
    await controller.executionQueue({ tournamentId: 't9', methods: [] } as any, req, undefined);
    expect(gate.gate).toHaveBeenCalledWith(expect.objectContaining({ tournamentIds: ['t9'] }));
  });
});
