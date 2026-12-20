import { Global, Module } from '@nestjs/common';

import { AdminLoadProfileController } from './admin-load-profile.controller';
import { TournamentProfileService } from './tournament-profile.service';
import { CspReportController } from './csp-report.controller';
import { LoadWindowService } from './load-window.service';
import { LoadProfileService } from './load-profile.service';

/**
 * Stage 0 of tournament-affinity sharding: per-tournament mutation load
 * telemetry (planning/CFS_TOURNAMENT_AFFINITY_SHARDING.md).
 *
 * Global so `executionQueue` — which is a plain function reached through the
 * FactoryModule services bag rather than through DI — can be handed the
 * recorder without threading a provider import through every caller.
 *
 * Inert unless `LOAD_PROFILE_ENABLED=true`: `record()` returns immediately, no
 * timer is started, and nothing is written. The controller still serves, so an
 * operator can confirm the disabled state rather than having to infer it from
 * an empty table.
 *
 * The tournament profile builder (program item 3.1, tournament-profile.service.ts) is inert the same way unless
 * `LOAD_PROFILE_BUILDER_ENABLED=true`.
 *
 * Also home to the TMX web CSP report endpoint (`/csp-report`), the other client-measurement ingress.
 */
@Global()
@Module({
  controllers: [AdminLoadProfileController, CspReportController],
  providers: [LoadProfileService, LoadWindowService, TournamentProfileService],
  exports: [LoadProfileService, TournamentProfileService],
})
export class TelemetryModule {}
