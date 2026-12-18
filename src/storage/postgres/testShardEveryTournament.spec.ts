import {
  SHARD_EVERY_TOURNAMENT_ENV,
  SHARD_NEW_TOURNAMENTS_ENV,
  shardEveryTournamentRequested,
  shardNewTournamentsRequested,
} from './testShardEveryTournament';

describe('CFS_TEST_SHARD_EVERY_TOURNAMENT', () => {
  it('is off unless set to exactly "true"', () => {
    expect(shardEveryTournamentRequested({})).toBe(false);
    expect(shardEveryTournamentRequested({ [SHARD_EVERY_TOURNAMENT_ENV]: '1' })).toBe(false);
    expect(shardEveryTournamentRequested({ [SHARD_EVERY_TOURNAMENT_ENV]: 'TRUE' })).toBe(false);
  });

  it('is on in a test or development environment', () => {
    expect(shardEveryTournamentRequested({ [SHARD_EVERY_TOURNAMENT_ENV]: 'true', NODE_ENV: 'test' })).toBe(true);
    expect(shardEveryTournamentRequested({ [SHARD_EVERY_TOURNAMENT_ENV]: 'true', NODE_ENV: 'development' })).toBe(true);
  });

  it('refuses NODE_ENV=production, loudly', () => {
    expect(() =>
      shardEveryTournamentRequested({ [SHARD_EVERY_TOURNAMENT_ENV]: 'true', NODE_ENV: 'production' }),
    ).toThrow(/refused when NODE_ENV=production/);
    // Unset is never refused: production without the setting boots as before.
    expect(shardEveryTournamentRequested({ NODE_ENV: 'production' })).toBe(false);
  });
});

describe('CFS_TEST_SHARD_NEW_TOURNAMENTS', () => {
  it('is off unless set to exactly "true", and on in a test environment', () => {
    expect(shardNewTournamentsRequested({})).toBe(false);
    expect(shardNewTournamentsRequested({ [SHARD_NEW_TOURNAMENTS_ENV]: '1' })).toBe(false);
    expect(shardNewTournamentsRequested({ [SHARD_NEW_TOURNAMENTS_ENV]: 'true', NODE_ENV: 'test' })).toBe(true);
  });

  it('refuses NODE_ENV=production, loudly', () => {
    expect(() => shardNewTournamentsRequested({ [SHARD_NEW_TOURNAMENTS_ENV]: 'true', NODE_ENV: 'production' })).toThrow(
      /CFS_TEST_SHARD_NEW_TOURNAMENTS=true is a test environment setting/,
    );
    expect(shardNewTournamentsRequested({ NODE_ENV: 'production' })).toBe(false);
  });
});
