-- shard-new-tournaments.sql
--
-- Makes the `sharded` layout the default for NEW tournaments: installs the tournaments_shard_by_default trigger, so every
-- tournament created afterwards has its shards as its record from its first write. Existing tournaments are left as
-- they are; each can still be sharded on its own with set_tournament_storage_layout('<tournamentId>', 'sharded').
--
-- An OPERATOR step, after enable-record-sharding.sql: it refuses, changing nothing, unless record sharding is enabled.
-- Same lock discipline as enable-record-sharding.sql (CREATE TRIGGER takes a SHARE ROW EXCLUSIVE lock on
-- `tournaments`; each attempt waits at most 2 s, up to 10 attempts). Idempotent. disable-record-sharding.sql removes the
-- trigger first; to stop sharding new tournaments but keep the ones already sharded:
--   DROP TRIGGER IF EXISTS tournaments_shard_by_default ON tournaments;
--
--   psql -v ON_ERROR_STOP=1 -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DATABASE" -f shard-new-tournaments.sql
DO $$
DECLARE
  attempt INT := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgname = 'tournaments_shard_sync' AND tgrelid = 'tournaments'::regclass AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'tournaments_shard_authority' AND tgrelid = 'tournaments'::regclass
                       AND NOT tgisinternal)
     OR EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'tournaments'::regclass AND attname = 'data' AND attnotnull) THEN
    RAISE EXCEPTION 'record sharding is not enabled: run enable-record-sharding.sql first; nothing changed';
  END IF;
  LOOP
    attempt := attempt + 1;
    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      EXECUTE 'CREATE OR REPLACE TRIGGER tournaments_shard_by_default
                 AFTER INSERT ON tournaments
                 FOR EACH ROW EXECUTE FUNCTION tournaments_shard_by_default()';
      RAISE NOTICE 'new tournaments are sharded (attempt %)', attempt;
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
