import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ProviderScoringTokenDto {
  @ApiProperty({ description: 'Tournament the minted token will be scoped to.' })
  tournamentId: string = '';

  @ApiPropertyOptional({ description: 'Canonical scorer Person id. Required unless providerFeed is true.' })
  personId?: string;

  @ApiPropertyOptional({ description: 'Authorize an organization feed without a personal identity.' })
  providerFeed?: boolean;

  @ApiPropertyOptional({
    description: 'Existing tournament matchUps for this feed. Request additional batches as needed.',
  })
  matchUpIds?: string[];

  @ApiPropertyOptional({ description: 'Cached display name for the scorer.' })
  displayName?: string;

  @ApiPropertyOptional({
    description: 'Provider attestation that the scorer is verified. Gates TMX scorer-nomination.',
  })
  verified?: boolean;

  @ApiPropertyOptional({
    description: 'Token lifetime in seconds. Clamped to [60, 28800]. Defaults to 3600 (1h).',
  })
  ttlSeconds?: number;
}
