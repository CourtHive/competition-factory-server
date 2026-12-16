-- shard-every-tournament.sql
--
-- TEST ENVIRONMENTS ONLY. Puts every existing tournament in the `sharded` layout, so its shards are its record. With
-- shard-new-tournaments.sql (the production step that shards every tournament created afterwards) it lets an existing
-- test suite, or a whole-stack run, exercise every read and write with the shards as the record. CFS applies the three
-- scripts at boot when CFS_TEST_SHARD_EVERY_TOURNAMENT=true (refused when NODE_ENV=production).
--
-- Requires enable-record-sharding.sql. A production database is never converted wholesale: an operator shards an
-- existing tournament with set_tournament_storage_layout('<tournamentId>', 'sharded').
SELECT count(set_tournament_storage_layout(tournament_id, 'sharded'))::int AS converted
  FROM tournaments
 WHERE data IS NOT NULL;
