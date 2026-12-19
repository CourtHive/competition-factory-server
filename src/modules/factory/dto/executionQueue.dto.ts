import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ExecutionQueueDto {
  @ApiPropertyOptional()
  tournamentIds?: string[];

  @ApiPropertyOptional()
  tournamentId?: string;

  /** Stable retry key, scoped to the authenticated actor. Reuse only for identical intent. */
  @ApiPropertyOptional()
  commandId?: string;

  /** Must match the authenticated email; prevents a queued command crossing account changes. */
  @ApiPropertyOptional()
  commandUser?: string;

  /**
   * A venue mutation mirror's forwarded command identity (helpers/mirroredCommand.ts). Accepted only from a provider
   * key listed in MUTATION_MIRROR_KEY_IDS; the command is then receipted under the original actor and commandId.
   */
  @ApiPropertyOptional()
  mirroredCommand?: { commandId: string; actor: string; fingerprint: string };

  @ApiProperty()
  methods: any[] = [];

  /**
   * Opt in to re-seeding the per-event payloads this mutation evicts, so the first public reader
   * does not pay a cache miss. Set it when a reader is imminent — releasing a draw — and leave it
   * off for draft, administrative or bulk republish work, where building the payload is pure waste.
   *
   * CFS-only: the factory never sees this field. Default false.
   */
  @ApiPropertyOptional()
  warmCache?: boolean;
}
