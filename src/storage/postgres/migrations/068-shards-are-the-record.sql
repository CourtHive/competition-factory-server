-- 068-shards-are-the-record.sql
-- AFFECTS: end-users
--
-- For a tournament in the `sharded` layout the shard rows become the record. Its `tournaments.data` is NULL, and that
-- NULL is what marks the shards as authoritative: tournament_document() and tournament_shell() read the shards for such
-- a row and return `data` for any other. A `document` tournament (the default, and every tournament until an
-- operator opts one in) is untouched.
--
-- Functions only: no table is locked and no row is changed here. The two table-level steps this needs (letting
-- `data` be NULL, and the BEFORE trigger that keeps it NULL) take a lock on `tournaments`, so they are operator steps
-- in src/scripts/sharding/enable-record-sharding.sql, never a boot migration (see 059).
--
-- A tournament sharded under 062 (dual-write: `data` written, shards copied from it) stays that way until an operator
-- runs set_tournament_storage_layout('<tournamentId>', 'sharded') again, which now verifies the shards and hands them
-- the record.

-- The record, from the shards when they are the record.
CREATE OR REPLACE FUNCTION tournament_document(p_tournament_id TEXT, p_data JSONB)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_data IS NULL THEN tournament_reassemble(p_tournament_id) ELSE p_data END
$$;

-- Everything but participants and draws. A document row returns its whole record, as before: its callers read only
-- top-level fields.
CREATE OR REPLACE FUNCTION tournament_shell(p_tournament_id TEXT, p_data JSONB)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_data IS NULL
              THEN (SELECT s.shell FROM tournament_shells s WHERE s.tournament_id = p_tournament_id)
              ELSE p_data END
$$;

-- Dual-write (062) for a sharded row whose `data` is still the record. A NULL `data` means the shards are the record
-- and tournaments_shard_authority has already written them.
CREATE OR REPLACE FUNCTION tournaments_shard_sync()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM drop_tournament_shards(OLD.tournament_id);
    DELETE FROM tournament_storage_layout WHERE tournament_id = OLD.tournament_id;
    RETURN NULL;
  END IF;
  IF NEW.data IS NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM tournament_storage_layout
              WHERE tournament_id = NEW.tournament_id AND layout = 'sharded') THEN
    PERFORM shard_tournament(NEW.tournament_id, NEW.data);
  END IF;
  RETURN NULL;
END $$;

-- BEFORE UPDATE OF data, installed by enable-record-sharding.sql. A whole record written to a row whose shards are the
-- record goes into the shards, and `data` stays NULL. Every writer (the save path, a script, psql) is covered, in the
-- writer's own statement. set_tournament_storage_layout(…, 'document') sets courthive.shard_restore to put the
-- reassembled record back into `data` past this trigger.
CREATE OR REPLACE FUNCTION tournaments_shard_authority()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.data IS NOT NULL OR current_setting('courthive.shard_restore', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.data IS NOT NULL THEN
    PERFORM shard_tournament(NEW.tournament_id, NEW.data);
    NEW.data := NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION set_tournament_storage_layout(p_tournament_id TEXT, p_layout TEXT)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_data     JSONB;
  v_restored JSONB;
BEGIN
  IF p_layout = 'document' THEN
    SELECT data INTO v_data FROM tournaments WHERE tournament_id = p_tournament_id FOR UPDATE;
    IF FOUND AND v_data IS NULL THEN
      v_restored := tournament_reassemble(p_tournament_id);
      IF v_restored IS NULL THEN
        RAISE EXCEPTION 'tournament % has no record: its data is NULL and it has no shell', p_tournament_id;
      END IF;
      PERFORM set_config('courthive.shard_restore', 'on', true);
      UPDATE tournaments SET data = v_restored WHERE tournament_id = p_tournament_id;
      PERFORM set_config('courthive.shard_restore', 'off', true);
    END IF;
    DELETE FROM tournament_storage_layout WHERE tournament_id = p_tournament_id;
    PERFORM drop_tournament_shards(p_tournament_id);
    RETURN 'document';
  END IF;
  IF p_layout IS DISTINCT FROM 'sharded' THEN
    RAISE EXCEPTION 'unknown storage layout: %', p_layout;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgname = 'tournaments_shard_sync' AND tgrelid = 'tournaments'::regclass AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger
                     WHERE tgname = 'tournaments_shard_authority' AND tgrelid = 'tournaments'::regclass
                       AND NOT tgisinternal)
     OR EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'tournaments'::regclass AND attname = 'data' AND attnotnull) THEN
    RAISE EXCEPTION 'record sharding is not enabled: run src/scripts/sharding/enable-record-sharding.sql first';
  END IF;
  SELECT data INTO v_data FROM tournaments WHERE tournament_id = p_tournament_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tournament not found: %', p_tournament_id;
  END IF;
  IF v_data IS NULL THEN
    RETURN 'sharded';
  END IF;
  INSERT INTO tournament_storage_layout (tournament_id, layout) VALUES (p_tournament_id, 'sharded')
  ON CONFLICT (tournament_id) DO UPDATE SET layout = 'sharded', updated_at = NOW();
  PERFORM shard_tournament(p_tournament_id, v_data);
  IF tournament_reassemble(p_tournament_id) IS DISTINCT FROM v_data THEN
    RAISE EXCEPTION 'reassembled shards of % do not equal its record', p_tournament_id;
  END IF;
  UPDATE tournaments SET data = NULL WHERE tournament_id = p_tournament_id;
  RETURN 'sharded';
END $$;

-- Sharded tournaments whose record is in doubt. Should always be empty. A dual-write row (`data` still written) is
-- listed when its shards disagree with it; a row whose shards are the record is listed when they cannot be
-- reassembled; a NULL `data` outside the `sharded` layout has no record at all.
CREATE OR REPLACE VIEW tournament_shard_drift AS
  SELECT t.tournament_id
    FROM tournaments t
    LEFT JOIN tournament_storage_layout l USING (tournament_id)
   WHERE (l.layout = 'sharded' AND t.data IS NOT NULL
          AND tournament_reassemble(t.tournament_id) IS DISTINCT FROM t.data)
      OR (t.data IS NULL AND (l.layout IS DISTINCT FROM 'sharded' OR tournament_reassemble(t.tournament_id) IS NULL));

-- AFTER INSERT, installed only by src/scripts/sharding/shard-every-tournament.sql, a TEST ENVIRONMENT setting: every new
-- tournament is sharded as it is created, so an existing suite runs every read and write with the shards as the record.
-- AFTER, not BEFORE: an INSERT … ON CONFLICT DO UPDATE fires BEFORE INSERT triggers for every proposed row, including a
-- save that takes the update path and one the owner_epoch fence then refuses. AFTER INSERT fires only for a row that
-- was inserted.
CREATE OR REPLACE FUNCTION tournaments_shard_by_default()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_tournament_storage_layout(NEW.tournament_id, 'sharded');
  RETURN NULL;
END $$;
