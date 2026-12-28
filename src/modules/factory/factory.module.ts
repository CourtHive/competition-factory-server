import { OperatorController, OperatorMatchEnabled } from '../operator/operator.controller';
import { SnapshotProjectionService } from './projection/snapshot-projection.service';
import { ProjectionRebuildService } from './projection/projection-rebuild.service';
import { AdminTournamentMoveController } from './admin-tournament-move.controller';
import { MutationAuthorizationService } from './mutation-authorization.service';
import { AdminTournamentMoveService } from './admin-tournament-move.service';
import { OperatorMatchService } from '../operator/operator-match.service';
import { AdminProjectionController } from './admin-projection.controller';
import { BroadcastModule } from '../messaging/broadcast/broadcast.module';
import { CommandReceipts } from 'src/storage/postgres/commandReceipts';
import { OperatorScorers } from 'src/storage/postgres/operatorScorers';
import { FactoryHttpDelivery } from './factory-http-delivery.service';
import { AssignmentsController } from './assignments.controller';
import { AssignmentsService } from './assignments.service';
import { OperatorWakeRelay } from '../operator/operatorWake';
import { ScorerProvisioning } from '../operator/scorers';
import { FactoryController } from './factory.controller';
import { ConfigsModule } from 'src/config/config.module';
import { GrantsController } from './grants.controller';
import { AuditModule } from '../audit/audit.module';
import { FactoryService } from './factory.service';
import { GrantsService } from './grants.service';
import { ConfigService } from '@nestjs/config';
import { Module } from '@nestjs/common';

@Module({
  providers: [
    OperatorMatchService,
    ScorerProvisioning,
    OperatorScorers,
    CommandReceipts,
    OperatorMatchEnabled,
    OperatorWakeRelay,
    FactoryService,
    FactoryHttpDelivery,
    AssignmentsService,
    MutationAuthorizationService,
    GrantsService,
    ConfigService,
    ProjectionRebuildService,
    SnapshotProjectionService,
    AdminTournamentMoveService,
  ],
  controllers: [
    OperatorController,
    FactoryController,
    AssignmentsController,
    GrantsController,
    AdminProjectionController,
    AdminTournamentMoveController,
  ],
  exports: [
    FactoryService,
    FactoryHttpDelivery,
    AssignmentsService,
    MutationAuthorizationService,
    GrantsService,
    ProjectionRebuildService,
    SnapshotProjectionService,
  ],
  imports: [ConfigsModule, BroadcastModule, AuditModule],
})
export class FactoryModule {}
