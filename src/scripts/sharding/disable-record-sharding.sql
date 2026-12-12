-- disable-record-sharding.sql
--
-- Turns OPTIONAL record sharding off: returns every sharded tournament still in the dual-write state (`data` written)
-- to the `document` layout, drops its shards, and removes the tournaments_shard_sync and tournaments_shard_authority
-- triggers, in one transaction. A tournament whose shards are its record (`data` NULL) must first be returned by the
-- server, which places its rows into one record (return-sharded-tournaments.mjs): Postgres never builds a record, so
-- this refuses, changing nothing, while any such tournament remains. `data` stays nullable: restoring NOT NULL would
-- scan the whole table under an ACCESS EXCLUSIVE lock. Same lock discipline as enable-record-sharding.sql (DROP
-- TRIGGER takes an ACCESS EXCLUSIVE lock).
--
--   node src/scripts/sharding/return-sharded-tournaments.mjs
--   psql -v ON_ERROR_STOP=1 -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DATABASE" -f disable-record-sharding.sql
DO $$
DECLARE
  attempt INT := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      -- First, so no tournament is sharded as it is created while the rest are returned (shard-every-tournament.sql).
      EXECUTE 'DROP TRIGGER IF EXISTS tournaments_shard_by_default ON tournaments';
      IF EXISTS (SELECT 1 FROM tournaments WHERE data IS NULL) THEN
        RAISE EXCEPTION 'tournaments whose shards are their record remain: run return-sharded-tournaments.mjs first';
      END IF;
      PERFORM set_tournament_storage_layout(tournament_id, 'document') FROM tournament_storage_layout;
      EXECUTE 'DROP TRIGGER IF EXISTS tournaments_shard_sync ON tournaments';
      EXECUTE 'DROP TRIGGER IF EXISTS tournaments_shard_authority ON tournaments';
      RAISE NOTICE 'record sharding disabled (attempt %)', attempt;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        IF attempt >= 10 THEN
          RAISE EXCEPTION 'tournaments stayed busy through % attempts; nothing changed, try again later', attempt;
        END IF;
        RAISE NOTICE 'attempt %: tournaments is busy, waited 2 s for the lock; retrying in 3 s', attempt;
        PERFORM pg_sleep(3);
    END;
  END LOOP;
END
$$;

SELECT 'sharded tournaments remaining: ' || count(*) AS result FROM tournament_storage_layout WHERE layout = 'sharded';
