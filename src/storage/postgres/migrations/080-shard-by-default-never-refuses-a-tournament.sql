-- 080-shard-by-default-never-refuses-a-tournament.sql
-- AFFECTS: end-users
-- tournaments_shard_by_default (068) no longer fails the INSERT that creates a tournament when record sharding is not
-- enabled: the tournament is created in the `document` layout, with a warning, instead.
--
-- The trigger is installed by src/scripts/sharding/shard-new-tournaments.sql, which refuses unless
-- enable-record-sharding.sql has run, and disable-record-sharding.sql removes it first. A database can still reach the
-- state by hand (the sharding triggers dropped with the default trigger left behind), and there set_tournament_storage_layout
-- raised, so every new tournament was refused. Which layout a new tournament takes is a preference; creating it is not.
--
-- end-users: replaces one trigger function; the trigger itself is installed only by the operator script.
CREATE OR REPLACE FUNCTION tournaments_shard_by_default()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgname = 'tournaments_shard_sync' AND tgrelid = 'tournaments'::regclass AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'tournaments_shard_authority' AND tgrelid = 'tournaments'::regclass
                       AND NOT tgisinternal)
     OR EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'tournaments'::regclass AND attname = 'data' AND attnotnull) THEN
    RAISE WARNING 'tournament % created in the document layout: record sharding is not enabled (enable-record-sharding.sql)',
      NEW.tournament_id;
    RETURN NULL;
  END IF;
  PERFORM set_tournament_storage_layout(NEW.tournament_id, 'sharded');
  RETURN NULL;
END $$;
