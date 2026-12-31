import { BadRequestException, Controller, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { UserCtx, type UserContext } from '../account/auth/decorators/user-context.decorator';
import { partialShardMutationSnapshot } from '../factory/helpers/executionQueuePartial';
import { shardShadowSnapshot } from '../factory/helpers/executionQueueShadow';
import { Roles } from '../account/auth/decorators/roles.decorator';
import { RolesGuard } from '../account/auth/guards/role.guard';
import { ShardDriftSentinel } from './shard-drift.sentinel';
import { SUPER_ADMIN } from 'src/common/constants/roles';

const TOURNAMENT_ID = /^[\w.:-]{1,128}$/;

/**
 * Super-admin surface for the drift sentinel (shard-drift.sentinel.ts): its counters and the open quarantines, one tick
 * on demand, and the operator's clear. The status also carries this process's partial-save counters
 * (executionQueuePartial.ts), the figures an operator turning CFS_PARTIAL_SHARD_MUTATIONS on watches beside the drift,
 * and the shadow sampler's (executionQueueShadow.ts), whose only other trace is a log line per check.
 */
@Controller('admin/shard-drift')
@UseGuards(RolesGuard)
@Roles([SUPER_ADMIN])
export class AdminShardDriftController {
  constructor(private readonly sentinel: ShardDriftSentinel) {}

  /**
   * The sentinel's counters, the partial-save counters and the shadow sampler's (all this process:
   * `partialSaves.pid`), the fence's count, and the open quarantines (database, every process).
   */
  @Get()
  async status() {
    const partialSaves = partialShardMutationSnapshot();
    return {
      success: true,
      sentinel: this.sentinel.status(),
      fence: { partialSavesDowngraded: partialSaves.counts.quarantined },
      partialSaves,
      shardShadow: shardShadowSnapshot(),
      ...(await this.sentinel.quarantines()),
    };
  }

  /** One tick now, even with the timer off or a tick run moments ago; bounded like any tick. */
  @Post('tick')
  @HttpCode(HttpStatus.OK)
  async tick() {
    const result = await this.sentinel.tick({ force: true });
    return { success: !result.error, ...result };
  }

  /** Clear a tournament's quarantine. Refused (`success: false`, outcome `still-drifting`) while the drift view still finds it. */
  @Post(':tournamentId/clear')
  @HttpCode(HttpStatus.OK)
  async clear(@Param('tournamentId') tournamentId: string, @UserCtx() user?: UserContext) {
    if (!TOURNAMENT_ID.test(tournamentId)) throw new BadRequestException('Invalid tournamentId');
    const clearedBy = user?.email || user?.userId;
    if (!clearedBy) throw new BadRequestException('A clear must name who made it');
    const outcome = await this.sentinel.clear(tournamentId, clearedBy);
    return { success: outcome === 'cleared', tournamentId, outcome };
  }
}
