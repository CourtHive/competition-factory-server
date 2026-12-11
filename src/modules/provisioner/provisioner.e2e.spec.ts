import { AppModule } from 'src/modules/app/app.module';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';

import { superAdminToken } from 'src/tests/helpers/sessionToken';

/**
 * End-to-end integration test for the full provisioner lifecycle.
 * Simulates an external provisioner (like IONSport) from onboarding
 * through SSO login. Requires STORAGE_PROVIDER=postgres and Redis.
 */
const e2eEnabled = process.env.STORAGE_PROVIDER === 'postgres';
const d = e2eEnabled ? describe : describe.skip;

d('Provisioner E2E', () => {
  let app: INestApplication;
  let adminToken: string;
  let provisionerId: string;
  let apiKey: string;
  let providerId: string;
  let providerAbbr: string;
  let ssoUserId: string;
  let ssoUserEmail: string;
  const createdTournamentIds: string[] = [];

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    // Disable HTTP keep-alive on the test server. supertest's underlying
    // agent pools sockets, and under Jest's parallel-worker model a reused
    // socket has been observed to surface a Node `HPE_INVALID_METHOD`
    // ("Expected HTTP/, RTSP/ or ICE/") parse error on a later request —
    // garbage from a prior response leaking into the next read. Forcing
    // close-after-response avoids any reuse for these tests; setup-only
    // change, no test assertions touched.
    const httpServer = app.getHttpServer();
    httpServer.keepAliveTimeout = 0;
    httpServer.headersTimeout = 0;

    // Get SUPER_ADMIN JWT
    adminToken = await superAdminToken(app);
  });

  afterAll(async () => {
    // Each cleanup step is wrapped so a single failure can't prevent the
    // others (or `app.close()`) from running. Without this, every spec run
    // leaves an `E2E-Provisioner-*` row + `E2E*` provider + `e2e-sso-*` user
    // + 2 impersonated tournaments behind in the dev DB.
    try {
      // Provisioner: deactivate + hard-delete cascades API keys, provider
      // associations, and tournament ownership stamps in one transaction.
      if (provisionerId && adminToken) {
        try {
          await request(app.getHttpServer())
            .put(`/admin/provisioners/${provisionerId}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ isActive: false });

          await request(app.getHttpServer())
            .delete(`/admin/provisioners/${provisionerId}`)
            .set('Authorization', `Bearer ${adminToken}`);
        } catch (err) {
          console.warn('[provisioner.e2e] provisioner cleanup failed:', (err as Error).message);
        }
      }

      // Tournaments generated via impersonation survive the provisioner
      // cascade — remove them explicitly via the super-admin REST endpoint.
      if (adminToken && createdTournamentIds.length > 0) {
        for (const tournamentId of createdTournamentIds) {
          try {
            await request(app.getHttpServer())
              .post('/factory/remove')
              .set('Authorization', `Bearer ${adminToken}`)
              .send({ tournamentId, providerId });
          } catch (err) {
            console.warn(`[provisioner.e2e] tournament ${tournamentId} cleanup failed:`, (err as Error).message);
          }
        }
      }

      // Provider rows survive provisioner cascade by design — clean directly.
      if (providerId) {
        try {
          const { PROVIDER_STORAGE } = await import('src/storage/interfaces/index.js');
          const providerStorage = app.get(PROVIDER_STORAGE);
          await providerStorage.removeProvider(providerId);
        } catch (err) {
          console.warn('[provisioner.e2e] provider cleanup failed:', (err as Error).message);
        }
      }

      // SSO user — created via /provisioner/users, never cascade-removed.
      if (ssoUserEmail) {
        try {
          const { USER_STORAGE } = await import('src/storage/interfaces/index.js');
          const userStorage = app.get(USER_STORAGE);
          await userStorage.remove(ssoUserEmail);
        } catch (err) {
          console.warn('[provisioner.e2e] sso user cleanup failed:', (err as Error).message);
        }
      }
    } finally {
      await app.close();
    }
  });

  // ── Phase 0: Provisioner onboarding (SUPER_ADMIN) ──

  it('creates a provisioner', async () => {
    const res = await request(app.getHttpServer())
      .post('/admin/provisioners')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: `E2E-Provisioner-${Date.now()}`, config: { test: true } })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.provisioner.provisionerId).toBeDefined();
    provisionerId = res.body.provisioner.provisionerId;
  });

  it('generates an API key', async () => {
    const res = await request(app.getHttpServer())
      .post(`/admin/provisioners/${provisionerId}/keys`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ label: 'e2e-test' })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.apiKey).toMatch(/^prov_sk_live_/);
    apiKey = res.body.apiKey;
  });

  it('lists provisioners', async () => {
    const res = await request(app.getHttpServer())
      .get('/admin/provisioners')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(res.body.provisioners.length).toBeGreaterThanOrEqual(1);
    expect(res.body.provisioners.some((p) => p.provisionerId === provisionerId)).toBe(true);
  });

  // ── Phase 0: Provider management (Provisioner API key) ──

  it('rejects invalid API key', async () => {
    await request(app.getHttpServer())
      .get('/provisioner/providers')
      .set('Authorization', 'Bearer prov_sk_live_bogus')
      .expect(401);
  });

  it('lists provider directory', async () => {
    const res = await request(app.getHttpServer())
      .get('/provisioner/providers')
      .set('Authorization', `Bearer ${apiKey}`)
      .expect(200);

    expect(Array.isArray(res.body.providers)).toBe(true);
    // None managed yet
    expect(res.body.providers.every((p) => !p.managed)).toBe(true);
  });

  it('creates a provider', async () => {
    const abbr = `E2E${Date.now()}`;
    providerAbbr = abbr;
    const res = await request(app.getHttpServer())
      .post('/provisioner/providers')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({
        organisationAbbreviation: abbr,
        organisationName: 'E2E Test Provider',
        providerConfigCaps: {
          permissions: { canCreateOfficials: true, allowedDrawTypes: ['SE', 'RR'] },
          integrations: { ssoProvider: 'ioncourt' },
        },
      })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.providerId).toBeDefined();
    providerId = res.body.providerId;
  });

  it('shows provider as managed with caps + settings', async () => {
    const res = await request(app.getHttpServer())
      .get(`/provisioner/providers/${providerId}`)
      .set('Authorization', `Bearer ${apiKey}`)
      .expect(200);

    expect(res.body.managed).toBe(true);
    expect(res.body.relationship).toBe('owner');
    expect(res.body.providerConfigCaps?.integrations?.ssoProvider).toBe('ioncourt');
    expect(res.body.providerConfigCaps?.permissions?.allowedDrawTypes).toEqual(['SE', 'RR']);
    // Settings starts empty for a freshly created provider
    expect(res.body.providerConfigSettings).toEqual({});
  });

  it('rejects duplicate abbreviation', async () => {
    // Duplicate the abbreviation THIS spec created, not a hardcoded 'TMX'. The old form
    // depended on a TMX provider already existing in whatever database the suite happened to
    // meet — true on a developer machine holding 1,070 accumulated providers, false on a fresh
    // one, so the rejection path went untested exactly where it was cheapest to test.
    const res = await request(app.getHttpServer())
      .post('/provisioner/providers')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({ organisationAbbreviation: providerAbbr, organisationName: 'Dup' });

    expect(res.body.error).toBeDefined();
  });

  // ── Phase 0: SSO user creation ──

  it('creates an SSO user', async () => {
    const email = `e2e-sso-${Date.now()}@test.com`;
    const res = await request(app.getHttpServer())
      .post('/provisioner/users')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({
        providerId,
        externalId: `ext-e2e-${Date.now()}`,
        email,
        phone: '+1-555-0000',
        providerRole: 'DIRECTOR',
        ssoProvider: 'ioncourt',
      })
      .expect(201);

    expect(res.body.success).toBe(true);
    expect(res.body.userId).toBeDefined();
    expect(res.body.providerRole).toBe('DIRECTOR');
    ssoUserId = res.body.userId;
    ssoUserEmail = email;
  });

  it('lists users for the provider', async () => {
    const res = await request(app.getHttpServer())
      .get(`/provisioner/users?providerId=${providerId}`)
      .set('Authorization', `Bearer ${apiKey}`)
      .expect(200);

    expect(res.body.users.length).toBeGreaterThanOrEqual(1);
    expect(res.body.users.some((u) => u.userId === ssoUserId)).toBe(true);
  });

  // ── Phase 0: Impersonated tournament operations ──

  it('generates a tournament via impersonation', async () => {
    const res = await request(app.getHttpServer())
      .post('/factory/generate')
      .set('Authorization', `Bearer ${apiKey}`)
      .set('X-Provider-Id', providerId)
      .send({ tournamentName: 'E2E Provisioner Tournament', startDate: '2026-07-01', endDate: '2026-07-07' })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.tournamentRecord.tournamentName).toBe('E2E Provisioner Tournament');
    createdTournamentIds.push(res.body.tournamentRecord.tournamentId);
  });

  // ── Phase 0: Assignment management ──

  it('grants and revokes tournament assignment', async () => {
    // Generate a tournament first
    const genRes = await request(app.getHttpServer())
      .post('/factory/generate')
      .set('Authorization', `Bearer ${apiKey}`)
      .set('X-Provider-Id', providerId)
      .send({ tournamentName: 'Assignment Test', startDate: '2026-08-01', endDate: '2026-08-07' })
      .expect(200);

    const tournamentId = genRes.body.tournamentRecord.tournamentId;
    createdTournamentIds.push(tournamentId);
    const userEmail = (
      await request(app.getHttpServer())
        .get(`/provisioner/users?providerId=${providerId}`)
        .set('Authorization', `Bearer ${apiKey}`)
        .expect(200)
    ).body.users[0].email;

    // Grant
    const grantRes = await request(app.getHttpServer())
      .post('/provisioner/assignments/grant')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({ tournamentId, userEmail, providerId, role: 'DIRECTOR' })
      .expect(200);

    expect(grantRes.body.success).toBe(true);

    // List
    const listRes = await request(app.getHttpServer())
      .post('/provisioner/assignments/list')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({ tournamentId, providerId })
      .expect(200);

    expect(listRes.body.assignments.length).toBe(1);

    // Revoke
    const revokeRes = await request(app.getHttpServer())
      .post('/provisioner/assignments/revoke')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({ tournamentId, userEmail, providerId })
      .expect(200);

    expect(revokeRes.body.success).toBe(true);
  });

  // ── Phase 1: SSO token flow ──

  it('generates SSO token and exchanges for JWT', async () => {
    // Get the SSO user's external ID
    const usersRes = await request(app.getHttpServer())
      .get(`/provisioner/users?providerId=${providerId}`)
      .set('Authorization', `Bearer ${apiKey}`)
      .expect(200);

    const ssoUser = usersRes.body.users.find((u) => u.userId === ssoUserId);

    // Generate token
    const genRes = await request(app.getHttpServer())
      .post('/auth/sso/generate')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({ externalId: ssoUser.externalId, ssoProvider: 'ioncourt', providerId })
      .expect(200);

    expect(genRes.body.token).toBeDefined();
    expect(genRes.body.expiresIn).toBe(60);

    // Exchange token for JWT (public endpoint — no auth header)
    const loginRes = await request(app.getHttpServer())
      .post('/auth/sso/login-with-token')
      .send({ token: genRes.body.token })
      .expect(200);

    expect(loginRes.body.accessToken).toBeDefined();
    expect(loginRes.body.user.userId).toBe(ssoUserId);
    expect(loginRes.body.user.providerIds).toContain(providerId);

    // Verify the JWT works on a protected endpoint
    const protectedRes = await request(app.getHttpServer())
      .get('/factory/version')
      .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
      .expect(200);

    expect(protectedRes.body.version).toBeDefined();

    // Verify replay protection — same token should fail
    const replayRes = await request(app.getHttpServer())
      .post('/auth/sso/login-with-token')
      .send({ token: genRes.body.token })
      .expect(200);

    expect(replayRes.body.error).toContain('expired or not found');
  });

  // PROVISIONER-SSO-101: a valid provisioner credential is not authority over another provisioner's users.
  it('refuses an unrelated provisioner a handoff for a known foreign identity', async () => {
    const usersRes = await request(app.getHttpServer())
      .get(`/provisioner/users?providerId=${providerId}`)
      .set('Authorization', `Bearer ${apiKey}`)
      .expect(200);
    const ssoUser = usersRes.body.users.find((u) => u.userId === ssoUserId);

    const otherRes = await request(app.getHttpServer())
      .post('/admin/provisioners')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: `E2E-Provisioner-Unrelated-${Date.now()}`, config: { test: true } })
      .expect(201);
    const otherProvisionerId = otherRes.body.provisioner.provisionerId;
    let otherProviderId: string | undefined;

    try {
      const keyRes = await request(app.getHttpServer())
        .post(`/admin/provisioners/${otherProvisionerId}/keys`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ label: 'e2e-unrelated' })
        .expect(201);
      const otherKey = keyRes.body.apiKey;

      const provRes = await request(app.getHttpServer())
        .post('/provisioner/providers')
        .set('Authorization', `Bearer ${otherKey}`)
        .send({ organisationAbbreviation: `E2EX${Date.now()}`, organisationName: 'E2E Unrelated Provider' })
        .expect(201);
      otherProviderId = provRes.body.providerId;

      // the unrelated provisioner names its own provider, and then the victim's provider
      for (const namedProviderId of [otherProviderId, providerId]) {
        const genRes = await request(app.getHttpServer())
          .post('/auth/sso/generate')
          .set('Authorization', `Bearer ${otherKey}`)
          .send({ externalId: ssoUser.externalId, ssoProvider: 'ioncourt', providerId: namedProviderId })
          .expect(200);
        expect(genRes.body.token).toBeUndefined();
        expect(genRes.body.code).toBe('SSO_IDENTITY_NOT_FOUND');
      }

      // the owning provisioner's own handoff still succeeds
      const ownRes = await request(app.getHttpServer())
        .post('/auth/sso/generate')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({ externalId: ssoUser.externalId, ssoProvider: 'ioncourt', providerId })
        .expect(200);
      expect(ownRes.body.token).toBeDefined();
    } finally {
      await request(app.getHttpServer())
        .put(`/admin/provisioners/${otherProvisionerId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isActive: false });
      await request(app.getHttpServer())
        .delete(`/admin/provisioners/${otherProvisionerId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      if (otherProviderId) {
        const { PROVIDER_STORAGE } = await import('src/storage/interfaces/index.js');
        await app.get(PROVIDER_STORAGE).removeProvider(otherProviderId);
      }
    }
  });
});
