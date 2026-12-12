-- shard-every-tournament.sql
--
-- TEST ENVIRONMENTS ONLY. Puts every tournament in the `sharded` layout, so its shards are its record, and installs the
-- tournaments_shard_by_default trigger so that every tournament created afterwards is sharded too. It lets an existing
-- test suite, or a whole-stack run, exercise every read and write with the shards as the record. CFS applies it at
-- boot when CFS_TEST_SHARD_EVERY_TOURNAMENT=true (refused when NODE_ENV=production).
--
-- Requires enable-record-sharding.sql. Undo with disable-record-sharding.sql, which removes this trigger too. Same lock
-- discipline as enable-record-sharding.sql (CREATE TRIGGER takes a SHARE ROW EXCLUSIVE lock).
DO $$
DECLARE
  attempt INT := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      EXECUTE 'CREATE OR REPLACE TRIGGER tournaments_shard_by_default
                 AFTER INSERT ON tournaments
                 FOR EACH ROW EXECUTE FUNCTION tournaments_shard_by_default()';
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        IF attempt >= 10 THEN
          RAISE EXCEPTION 'tournaments stayed busy through % attempts; nothing changed, try again later', attempt;
        END IF;
        PERFORM pg_sleep(3);
    END;
  END LOOP;
END
$$;

SELECT count(set_tournament_storage_layout(tournament_id, 'sharded'))::int AS converted
  FROM tournaments
 WHERE data IS NOT NULL;
