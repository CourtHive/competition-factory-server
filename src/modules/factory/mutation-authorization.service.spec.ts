import { isTournamentAccessScopingEnabled } from 'src/common/constants/feature-flags';
import {
  GRANT_CAPABILITY_ALL,
  MutationAuthorizationService,
  grantCoversMethod,
} from './mutation-authorization.service';
import { CREATED_BY_USER_ID } from './helpers/checkTournamentAccess';
import { ServiceUnavailableException } from '@nestjs/common';

// Scoping must be ON for the per-tournament gate to have anything to say.
vi.mock('src/common/constants/feature-flags', () => ({
  isTournamentAccessScopingEnabled: vi.fn(() => true),
}));

const TID = 't-1';
const PROVIDER = 'prov-1';

function makeTournament(createdByUserId = 'someone-else') {
  return {
    tournamentId: TID,
    parentOrganisation: { organisationId: PROVIDER },
    extensions: [{ name: CREATED_BY_USER_ID, value: createdByUserId }],
    events: [
      {
        eventId: 'e1',
        drawDefinitions: [
          {
            drawId: 'd1',
            structures: [
              {
                structureId: 's1',
                matchUps: [
                  { matchUpId: 'court7-match', schedule: { courtId: 'court-7', scheduledDate: '2026-08-24' } },
                  { matchUpId: 'centre-match', schedule: { courtId: 'centre', scheduledDate: '2026-08-24' } },
                  { matchUpId: 'unscheduled-match' },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function build({
  assignmentRole,
  permissions,
  grants = [],
}: { assignmentRole?: string; permissions?: any; grants?: any[] } = {}) {
  const providerStorage: any = {
    getProvider: vi.fn().mockResolvedValue({
      providerConfigCaps: {},
      providerConfigSettings: permissions ? { permissions } : {},
    }),
  };
  // ONE record, served two ways as Postgres serves it: whole (`fetchTournamentRecords`), and as the server-side
  // projection the gate reads (`fetchTournamentUpdatedAt`: id, provider, extensions — never the record).
  let record: any = makeTournament();
  const tournamentStorageService: any = {
    fetchTournamentMetadata: vi.fn(async (ids: string[]) =>
      record && ids.includes(record.tournamentId)
        ? [
            {
              tournamentId: record.tournamentId,
              providerId: record.parentOrganisation?.organisationId,
              extensions: record.extensions,
            },
          ]
        : [],
    ),
    setRecord: (next: any) => (record = next),
    fetchTournamentRecords: vi.fn(async () => ({ tournamentRecords: { [TID]: record } })),
    fetchTournamentUpdatedAt: vi.fn(async ({ tournamentId }: { tournamentId: string }) =>
      record && tournamentId === record.tournamentId
        ? {
            success: true,
            tournamentId: record.tournamentId,
            providerId: record.parentOrganisation?.organisationId,
            extensions: record.extensions ?? [],
          }
        : { error: 'MISSING_TOURNAMENT_RECORD' },
    ),
  };
  const grantStorage: any = { findForSubject: vi.fn().mockResolvedValue(grants), findForCatalogue: vi.fn() };
  const assignmentsService: any = {
    readAssignedRoles: vi.fn(),
    getAssignedRoles: vi.fn().mockResolvedValue(assignmentRole ? new Map([[TID, assignmentRole]]) : new Map()),
  };
  const service = new MutationAuthorizationService(
    providerStorage,
    grantStorage,
    tournamentStorageService,
    assignmentsService,
  );
  return { service, providerStorage, tournamentStorageService, assignmentsService, grantStorage };
}

const director = {
  userId: 'user-1',
  isSuperAdmin: false,
  providerRoles: { [PROVIDER]: 'DIRECTOR' },
  providerIds: [PROVIDER],
};
const superAdmin = { userId: 'admin-1', isSuperAdmin: true, providerRoles: {}, providerIds: [] };

describe('MutationAuthorizationService.gate', () => {
  it('bounds a 101-candidate catalogue to four reads and sees policy changes on the next request', async () => {
    const { service, grantStorage, assignmentsService, tournamentStorageService, providerStorage } = build();
    const ids = Array.from({ length: 101 }, (_, i) => 't-' + i);
    const user = { ...director, email: 'test@example.test', globalRoles: [] };
    const roles = new Map(ids.map((id) => [id, 'SCORER']));
    roles.set(ids[0], 'OBSERVER');
    roles.delete(ids[1]);
    const grants = ids.slice(0, -1).map((tournamentId) => ({
      userId: user.userId,
      tournamentId,
      providerId: PROVIDER,
      scope: {},
      capability: 'canEnterScores',
    }));
    Object.assign(grants[2], { scope: { courtIds: ['7'] } });
    Object.assign(grants[3], { notAfter: '2000-01-01T00:00:00Z' });
    assignmentsService.readAssignedRoles.mockResolvedValue(roles);
    grantStorage.findForCatalogue.mockResolvedValue(grants);
    tournamentStorageService.fetchTournamentMetadata.mockImplementation(async (requested: string[]) =>
      requested
        .filter((id) => id !== ids[4])
        .reverse()
        .map((tournamentId) => ({
          tournamentId,
          providerId: tournamentId === ids[5] ? 'other' : PROVIDER,
        })),
    );
    expect(await service.scoringCatalogue(PROVIDER, user, ids)).toEqual(ids.slice(6, -1));
    expect(assignmentsService.readAssignedRoles).toHaveBeenCalledExactlyOnceWith(user.userId);
    expect(grantStorage.findForCatalogue).toHaveBeenCalledExactlyOnceWith(user.userId, PROVIDER, ids);
    expect(assignmentsService.getAssignedRoles).not.toHaveBeenCalled();
    expect(grantStorage.findForSubject).not.toHaveBeenCalled();
    expect(tournamentStorageService.fetchTournamentRecords).not.toHaveBeenCalled();

    expect(providerStorage.getProvider).toHaveBeenCalledExactlyOnceWith(PROVIDER);
    expect(tournamentStorageService.fetchTournamentMetadata).toHaveBeenCalledExactlyOnceWith(ids.slice(0, -1));
    expect(tournamentStorageService.fetchTournamentUpdatedAt).not.toHaveBeenCalled();

    providerStorage.getProvider.mockResolvedValueOnce({
      providerConfigSettings: { permissions: { canEnterScores: false } },
    });
    expect(await service.scoringCatalogue(PROVIDER, user, ids)).toEqual([]);
    expect(providerStorage.getProvider).toHaveBeenCalledTimes(2);
    expect(tournamentStorageService.fetchTournamentMetadata).toHaveBeenCalledTimes(2);
    assignmentsService.readAssignedRoles.mockResolvedValue(new Map());
    expect(await service.scoringCatalogue(PROVIDER, user, ids)).toEqual([]);
    expect(assignmentsService.readAssignedRoles).toHaveBeenCalledTimes(3);
    expect(grantStorage.findForCatalogue).toHaveBeenCalledTimes(3);
    assignmentsService.readAssignedRoles.mockRejectedValueOnce(new Error('assignments unavailable'));
    await expect(service.scoringCatalogue(PROVIDER, user, ids)).rejects.toThrow('assignments unavailable');
    grantStorage.findForCatalogue.mockRejectedValue(new Error('unavailable'));
    await expect(service.scoringCatalogue(PROVIDER, user, ids)).rejects.toThrow('unavailable');
  });

  it.each(['SCORER', 'PROVIDER_ADMIN'])(
    'keeps ordinary scoring available to %s when catalogue admission is empty',
    async (role) => {
      const user = {
        ...director,
        email: 'test@example.test',
        globalRoles: [],
        providerRoles: { [PROVIDER]: role === 'SCORER' ? 'DIRECTOR' : role },
      };
      const { service, grantStorage, assignmentsService } = build({
        assignmentRole: role === 'SCORER' ? role : undefined,
      });
      assignmentsService.readAssignedRoles.mockResolvedValue(role === 'SCORER' ? new Map([[TID, role]]) : new Map());
      const score = (matchUpId: string) =>
        service.gate({
          userContext: user,
          tournamentIds: [TID],
          requestedMethods: ['setMatchUpStatus'],
          methods: [{ method: 'setMatchUpStatus', params: { matchUpId } }],
        });
      grantStorage.findForCatalogue.mockResolvedValue([]);
      expect(await service.scoringCatalogue(PROVIDER, user, [TID])).toEqual([]);
      expect(await score('centre-match')).toBeNull();

      const scoped = [
        {
          userId: user.userId,
          providerId: PROVIDER,
          tournamentId: TID,
          capability: 'canEnterScores',
          scope: { courtIds: ['court-7'] },
        },
      ];
      grantStorage.findForCatalogue.mockResolvedValue(scoped);
      grantStorage.findForSubject.mockResolvedValue(scoped);
      expect(await service.scoringCatalogue(PROVIDER, user, [TID])).toEqual([]);
      expect(await score('court7-match')).toBeNull();
      expect(await score('centre-match')).toBe('Not authorized for this court');
    },
  );

  it('official scoring keeps the tournament gate when legacy access scoping is switched off', async () => {
    vi.mocked(isTournamentAccessScopingEnabled).mockReturnValue(false);
    try {
      const request = { userContext: director, tournamentIds: [TID], requestedMethods: ['setMatchUpStatus'] };
      const { service } = build();
      expect(await service.gate(request)).toBeNull();
      expect(await service.gate({ ...request, officialScoringProvider: PROVIDER })).toBeTruthy();
      const scorer = build({ assignmentRole: 'SCORER' }).service;
      expect(await scorer.gate({ ...request, officialScoringProvider: PROVIDER })).toBeNull();
      expect(await scorer.gate({ ...request, officialScoringProvider: 'other' })).toBeTruthy();
    } finally {
      vi.mocked(isTournamentAccessScopingEnabled).mockReturnValue(true);
    }
  });

  it('allows a DIRECTOR-assigned user to run any method', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR' });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
    });
    expect(denial).toBeNull();
  });

  it('denies a SCORER-assigned user a non-scoring method', async () => {
    const { service } = build({ assignmentRole: 'SCORER' });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['addDrawDefinition'],
    });
    expect(denial).toBe('Not authorized to modify this tournament');
  });

  it('allows a SCORER-assigned user to score', async () => {
    const { service } = build({ assignmentRole: 'SCORER' });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
    });
    expect(denial).toBeNull();
  });

  it('enforces the provider permission map', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR', permissions: { canCreateEvents: false } });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
    });
    expect(denial).toBe('Action not permitted: addEvent');
  });

  it('super-admin bypasses the provider permission map', async () => {
    const { service } = build({ permissions: { canCreateEvents: false } });
    const denial = await service.gate({
      userContext: superAdmin,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
    });
    expect(denial).toBeNull();
  });

  it('is a no-op without a userContext or without tournamentIds', async () => {
    const { service, tournamentStorageService } = build();
    expect(
      await service.gate({ userContext: undefined, tournamentIds: [TID], requestedMethods: ['addEvent'] }),
    ).toBeNull();
    expect(await service.gate({ userContext: director, tournamentIds: [], requestedMethods: ['addEvent'] })).toBeNull();
    expect(tournamentStorageService.fetchTournamentRecords).not.toHaveBeenCalled();
    expect(tournamentStorageService.fetchTournamentUpdatedAt).not.toHaveBeenCalled();
  });

  // Every mutation fetched and parsed the WHOLE record here, before the lock, and executionQueue fetched it again
  // inside the lock — half the fetch cost of a score entry (Mentat planning/CFS_RECORD_SHARDING_EXPLORATION.md §3.2).
  it('authorises from the projection, never the whole record, when no grant needs the target located', async () => {
    const { service, tournamentStorageService } = build({ assignmentRole: 'DIRECTOR' });
    expect(
      await service.gate({ userContext: director, tournamentIds: [TID], requestedMethods: ['addEvent'] }),
    ).toBeNull();
    expect(tournamentStorageService.fetchTournamentUpdatedAt).toHaveBeenCalledTimes(1);
    expect(tournamentStorageService.fetchTournamentRecords).not.toHaveBeenCalled();
  });

  it('skips a tournament it cannot read, as before: the mutation fails inside the lock instead', async () => {
    const { service, tournamentStorageService } = build({ assignmentRole: 'DIRECTOR' });
    tournamentStorageService.setRecord(undefined);
    expect(
      await service.gate({ userContext: director, tournamentIds: [TID], requestedMethods: ['addEvent'] }),
    ).toBeNull();
    expect(tournamentStorageService.fetchTournamentRecords).not.toHaveBeenCalled();
  });
});

describe("MutationAuthorizationService.gate — the session's provider (CA, 2026-10-06)", () => {
  it('lets a session write to the provider it acts for', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR' });
    const denial = await service.gate({
      userContext: { ...director, actingProviderId: PROVIDER } as any,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
    });
    expect(denial).toBeNull();
  });

  it("refuses a session acting for another of the user's providers: switch first", async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR' });
    const denial = await service.gate({
      userContext: { ...director, providerIds: [PROVIDER, 'prov-2'], actingProviderId: 'prov-2' } as any,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
    });
    expect(denial).toBe('Not authorized to modify this tournament');
  });

  it('refuses a session that has not chosen its provider', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR' });
    const denial = await service.gate({
      userContext: { ...director, providerSelectionPending: true } as any,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
    });
    expect(denial).toBe('Not authorized to modify this tournament');
  });

  it('refuses to modify a tournament with no provider, except for a super-admin', async () => {
    const { service, tournamentStorageService } = build({ assignmentRole: 'DIRECTOR' });
    const unscoped = { ...makeTournament(), parentOrganisation: undefined };
    tournamentStorageService.setRecord(unscoped);
    expect(await service.gate({ userContext: director, tournamentIds: [TID], requestedMethods: ['addEvent'] })).toBe(
      'Not authorized to modify this tournament',
    );
    expect(
      await service.gate({ userContext: superAdmin, tournamentIds: [TID], requestedMethods: ['addEvent'] }),
    ).toBeNull();
  });
});

describe('MutationAuthorizationService.gate — provider administrators only (CA, 2026-11-13)', () => {
  const MERGE = ['mergeIndividualParticipants'];
  const optedIn = { permissions: { canMergeParticipants: true } };
  const providerAdmin = { ...director, providerRoles: { [PROVIDER]: 'PROVIDER_ADMIN' } };
  function buildOptedIn(args: { assignmentRole?: string } = {}) {
    const built = build(args);
    built.providerStorage.getProvider.mockResolvedValue({
      providerConfigCaps: optedIn,
      providerConfigSettings: optedIn,
    });
    return built;
  }

  it('lets a PROVIDER_ADMIN of the owning provider merge once the provider has opted in', async () => {
    const { service } = buildOptedIn();
    expect(
      await service.gate({ userContext: providerAdmin, tournamentIds: [TID], requestedMethods: MERGE }),
    ).toBeNull();
  });

  it('refuses a DIRECTOR, even an assigned one on an opted-in provider', async () => {
    const { service } = buildOptedIn({ assignmentRole: 'DIRECTOR' });
    expect(await service.gate({ userContext: director, tournamentIds: [TID], requestedMethods: MERGE })).toBe(
      'Action not permitted: mergeIndividualParticipants requires a provider administrator',
    );
  });

  it("refuses the tournament's creator who is not a provider administrator", async () => {
    const { service, tournamentStorageService } = buildOptedIn();
    tournamentStorageService.setRecord(makeTournament(director.userId));
    expect(await service.gate({ userContext: director, tournamentIds: [TID], requestedMethods: MERGE })).toBe(
      'Action not permitted: mergeIndividualParticipants requires a provider administrator',
    );
  });

  it('refuses a PROVIDER_ADMIN of another provider', async () => {
    const { service } = buildOptedIn({ assignmentRole: 'DIRECTOR' });
    const elsewhere = { ...director, providerRoles: { [PROVIDER]: 'DIRECTOR', 'prov-2': 'PROVIDER_ADMIN' } };
    expect(await service.gate({ userContext: elsewhere, tournamentIds: [TID], requestedMethods: MERGE })).toBe(
      'Action not permitted: mergeIndividualParticipants requires a provider administrator',
    );
  });

  it('accepts a provisioner that administers the provider, and a super-admin', async () => {
    const { service } = buildOptedIn();
    const provisioner = { ...director, providerRoles: {}, providerIds: [], provisionerProviderIds: [PROVIDER] };
    expect(
      await service.gate({ userContext: provisioner as any, tournamentIds: [TID], requestedMethods: MERGE }),
    ).toBeNull();
    expect(await service.gate({ userContext: superAdmin, tournamentIds: [TID], requestedMethods: MERGE })).toBeNull();
  });

  it('refuses an API key: the PROVIDER_ADMIN a provisioner or provider key carries is synthetic', async () => {
    const { service } = buildOptedIn();
    for (const apiKey of ['provisioner', 'provider'] as const) {
      const key = { ...providerAdmin, apiKey };
      expect(await service.gate({ userContext: key, tournamentIds: [TID], requestedMethods: MERGE })).toBe(
        'Action not permitted: mergeIndividualParticipants requires a provider administrator',
      );
      expect(await service.gate({ userContext: key, tournamentIds: [TID], requestedMethods: ['addEvent'] })).toBeNull();
    }
  });

  it('still needs the provider to opt in: a PROVIDER_ADMIN of an unconfigured provider is refused', async () => {
    const { service } = build();
    expect(await service.gate({ userContext: providerAdmin, tournamentIds: [TID], requestedMethods: MERGE })).toBe(
      'Action not permitted: mergeIndividualParticipants',
    );
  });

  it('leaves every other method to the existing gates', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR' });
    expect(
      await service.gate({ userContext: director, tournamentIds: [TID], requestedMethods: ['addEvent'] }),
    ).toBeNull();
  });
});

describe('MutationAuthorizationService.gate — scoped grants', () => {
  const score = (matchUpId: string) => [{ method: 'setMatchUpStatus', params: { matchUpId, drawId: 'd1' } }];

  it('is unrestricted when the subject holds no grants — the table is additive', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR' });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('centre-match'),
    });
    expect(denial).toBeNull();
  });

  // The capability a global boolean cannot express: canEnterScores is on for
  // both of these, and only the court tells them apart.
  describe('a Court-7 recorder', () => {
    const courtSeven = [{ grantId: 'g1', scope: { courtIds: ['court-7'] }, capability: 'canEnterScores' }];

    it('may score on Court 7', async () => {
      const { service } = build({ assignmentRole: 'DIRECTOR', grants: courtSeven });
      const denial = await service.gate({
        userContext: director,
        tournamentIds: [TID],
        requestedMethods: ['setMatchUpStatus'],
        methods: score('court7-match'),
      });
      expect(denial).toBeNull();
    });

    it('loads the record, once, only because the grant must locate the matchUp on a court', async () => {
      const { service, tournamentStorageService } = build({ assignmentRole: 'DIRECTOR', grants: courtSeven });
      await service.gate({
        userContext: director,
        tournamentIds: [TID],
        requestedMethods: ['setMatchUpStatus', 'setMatchUpStatus'],
        methods: [...score('court7-match'), ...score('court7-match')],
      });
      expect(tournamentStorageService.fetchTournamentRecords).toHaveBeenCalledTimes(1);
    });

    it('may NOT score the final on Centre', async () => {
      const { service } = build({ assignmentRole: 'DIRECTOR', grants: courtSeven });
      const denial = await service.gate({
        userContext: director,
        tournamentIds: [TID],
        requestedMethods: ['setMatchUpStatus'],
        methods: score('centre-match'),
      });
      expect(denial).toBe('Not authorized for this court');
    });

    it('may NOT score a matchUp with no court — unknown is not permission', async () => {
      const { service } = build({ assignmentRole: 'DIRECTOR', grants: courtSeven });
      const denial = await service.gate({
        userContext: director,
        tournamentIds: [TID],
        requestedMethods: ['setMatchUpStatus'],
        methods: score('unscheduled-match'),
      });
      expect(denial).toBeTruthy();
    });

    it('is refused a batch where any one method escapes the scope', async () => {
      const { service } = build({ assignmentRole: 'DIRECTOR', grants: courtSeven });
      const denial = await service.gate({
        userContext: director,
        tournamentIds: [TID],
        requestedMethods: ['setMatchUpStatus', 'setMatchUpStatus'],
        methods: [...score('court7-match'), ...score('centre-match')],
      });
      expect(denial).toBeTruthy();
    });
  });

  it('refuses an expired grant even on a covered court', async () => {
    const expired = [
      {
        grantId: 'g1',
        scope: { courtIds: ['court-7'] },
        capability: 'canEnterScores',
        notAfter: '2000-01-01T00:00:00Z',
      },
    ];
    const { service } = build({ assignmentRole: 'DIRECTOR', grants: expired });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('court7-match'),
    });
    // The message deliberately CHANGED (2026-08-24): the dimension alone told the
    // subject nothing they could act on, and this branch denies them everything on
    // the tournament rather than merely narrowing them. It now names the instant.
    expect(denial).toContain('ended at 2000-01-01T00:00:00.000Z');
    expect(denial).toContain('extend or remove');
  });

  it('names an upcoming start rather than an expiry when the grant is not yet live', async () => {
    const notYet = [
      {
        grantId: 'g1',
        scope: { courtIds: ['court-7'] },
        capability: 'canEnterScores',
        notBefore: '2999-01-01T00:00:00Z',
      },
    ];
    const { service } = build({ assignmentRole: 'DIRECTOR', grants: notYet });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('court7-match'),
    });
    expect(denial).toContain('starts at 2999-01-01T00:00:00.000Z');
  });

  it('does not constrain a super-admin', async () => {
    const { service } = build({
      grants: [{ grantId: 'g1', scope: { courtIds: ['court-7'] }, capability: 'canEnterScores' }],
    });
    const denial = await service.gate({
      userContext: superAdmin,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('centre-match'),
    });
    expect(denial).toBeNull();
  });

  it('a tournament-wide grant restricts nothing', async () => {
    const { service } = build({
      assignmentRole: 'DIRECTOR',
      grants: [{ grantId: 'g1', scope: {}, capability: 'canEnterScores' }],
    });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('centre-match'),
    });
    expect(denial).toBeNull();
  });

  it('a successful read with no grant rows leaves the ordinary checks to decide', async () => {
    const { service, grantStorage } = build({ assignmentRole: 'DIRECTOR', grants: [] });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('centre-match'),
    });
    expect(grantStorage.findForSubject).toHaveBeenCalledExactlyOnceWith(director.userId, TID);
    expect(denial).toBeNull();
  });

  // P68: the gate used to return null here, which ran a scoped grantee unrestricted while the grant store failed.
  it('refuses with 503 when grant storage cannot be read, rather than running the mutation unscoped', async () => {
    const { service, grantStorage } = build({ assignmentRole: 'DIRECTOR' });
    grantStorage.findForSubject.mockRejectedValueOnce(new Error('connection terminated'));
    const gate = service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: score('centre-match'),
    });
    await expect(gate).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(gate).rejects.toThrow('Grant scope could not be verified; try again');
  });

  it('refuses the official scoring catalogue when the per-tournament grant read fails', async () => {
    const { service, grantStorage, assignmentsService } = build();
    const scorer = { ...director, providerRoles: { [PROVIDER]: 'DIRECTOR' } };
    const wide = [
      {
        grantId: 'g1',
        tournamentId: TID,
        userId: scorer.userId,
        providerId: PROVIDER,
        scope: {},
        capability: 'canEnterScores',
      },
    ];
    assignmentsService.readAssignedRoles.mockResolvedValue(new Map([[TID, 'DIRECTOR']]));
    grantStorage.findForCatalogue.mockResolvedValue(wide);
    grantStorage.findForSubject.mockRejectedValueOnce(new Error('connection terminated'));
    await expect(service.scoringCatalogue(PROVIDER, scorer as any, [TID])).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('grantCoversMethod', () => {
  it('matches a capability against the shared mutation map', () => {
    expect(grantCoversMethod('canEnterScores', 'setMatchUpStatus')).toBe(true);
    expect(grantCoversMethod('canCreateEvents', 'addEvent')).toBe(true);
  });

  it('does not let a scoring grant authorize structural work', () => {
    expect(grantCoversMethod('canEnterScores', 'addEvent')).toBe(false);
    expect(grantCoversMethod('canEnterScores', 'addDrawDefinition')).toBe(false);
  });

  it('honors the wildcard for a full grant narrowed only by scope', () => {
    expect(grantCoversMethod(GRANT_CAPABILITY_ALL, 'addEvent')).toBe(true);
    expect(grantCoversMethod(GRANT_CAPABILITY_ALL, 'setMatchUpStatus')).toBe(true);
  });

  it('refuses an unmapped method and a missing capability', () => {
    expect(grantCoversMethod('canEnterScores', 'someBrandNewMethod')).toBe(false);
    expect(grantCoversMethod(undefined, 'setMatchUpStatus')).toBe(false);
  });
});

describe('MutationAuthorizationService.gate — grant capability', () => {
  const courtSevenScoring = [{ grantId: 'g1', scope: { courtIds: ['court-7'] }, capability: 'canEnterScores' }];

  // The defect this closes: before capability was enforced, a Court-7 scoring
  // grant scoped ANY mutation to Court 7 rather than permitting only scoring.
  it('refuses a structural mutation to a scoring-only grant holder', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR', grants: courtSevenScoring });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['addEvent'],
      methods: [{ method: 'addEvent', params: {} }],
    });
    expect(denial).toBe('Not authorized for this capability');
  });

  it('still permits the scoring it was granted', async () => {
    const { service } = build({ assignmentRole: 'DIRECTOR', grants: courtSevenScoring });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: [{ method: 'setMatchUpStatus', params: { matchUpId: 'court7-match', drawId: 'd1' } }],
    });
    expect(denial).toBeNull();
  });

  it('lets a wildcard grant do structural work, still narrowed by scope', async () => {
    const wildcard = [{ grantId: 'g1', scope: { courtIds: ['court-7'] }, capability: '*' }];
    const { service } = build({ assignmentRole: 'DIRECTOR', grants: wildcard });
    const denial = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: [{ method: 'setMatchUpStatus', params: { matchUpId: 'court7-match', drawId: 'd1' } }],
    });
    expect(denial).toBeNull();
  });

  it('combines two grants — score anywhere, schedule only on Court 7', async () => {
    const combined = [
      { grantId: 'g1', scope: {}, capability: 'canEnterScores' },
      { grantId: 'g2', scope: { courtIds: ['court-7'] }, capability: 'canModifySchedule' },
    ];
    const { service } = build({ assignmentRole: 'DIRECTOR', grants: combined });

    const scoringCentre = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['setMatchUpStatus'],
      methods: [{ method: 'setMatchUpStatus', params: { matchUpId: 'centre-match', drawId: 'd1' } }],
    });
    expect(scoringCentre).toBeNull(); // scoring is unscoped

    const schedulingCentre = await service.gate({
      userContext: director,
      tournamentIds: [TID],
      requestedMethods: ['addMatchUpScheduleItems'],
      methods: [{ method: 'addMatchUpScheduleItems', params: { matchUpId: 'centre-match', drawId: 'd1' } }],
    });
    expect(schedulingCentre).toBeTruthy(); // scheduling is Court-7 only
  });
});
