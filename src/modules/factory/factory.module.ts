import { OperatorMatchService } from '../operator/operator-match.service';
import { OperatorController, OperatorMatchEnabled } from '../operator/operator.controller';
import { SnapshotProjectionService } from './projection/snapshot-projection.service';
import { ProjectionRebuildService } from './projection/projection-rebuild.service';
import { AdminTournamentMoveController } from './admin-tournament-move.controller';
import { AdminTournamentMoveService } from './admin-tournament-move.service';
import { AdminProjectionController } from './admin-projection.controller';
import { BroadcastModule } from '../messaging/broadcast/broadcast.module';
import { AssignmentsController } from './assignments.controller';
import { GrantsController } from './grants.controller';
import { MutationAuthorizationService } from './mutation-authorization.service';
import { AssignmentsService } from './assignments.service';
import { GrantsService } from './grants.service';
import { FactoryHttpDelivery } from './factory-http-delivery.service';
import { FactoryController } from './factory.controller';
import { AuditModule } from '../audit/audit.module';
import { ConfigsModule } from 'src/config/config.module';
import { FactoryService } from './factory.service';
import { ConfigService } from '@nestjs/config';
import { Module } from '@nestjs/common';

@Module({
  providers: [
    OperatorMatchService,
    OperatorMatchEnabled,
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
