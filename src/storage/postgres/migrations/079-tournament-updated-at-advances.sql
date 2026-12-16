-- 079-tournament-updated-at-advances.sql
-- AFFECTS: end-users
-- Every write that stamps a tournament row with NOW() moves its visible time on by at least one millisecond.
--
-- A client knows it is current by `serverUpdatedAt`, the row's `updated_at` to the millisecond (the driver drops the
-- microseconds), and a conditional save is refused when the row's time is not the one it read. Two writes in the same
-- millisecond would show the same time, so a save based on the first would overwrite the second. One trigger covers
-- every writer: the whole-record save, the partial save (write_tournament_rows) and any later one.
--
-- Only a write that stamps NOW() (the transaction's time) is moved on. A row given an explicit time, as a restore or a
-- test may do, keeps it.
--
-- end-users: tournaments is the live table. A BEFORE UPDATE row trigger; it changes no existing row.
CREATE OR REPLACE FUNCTION tournaments_updated_at_advances()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.updated_at = now()
     AND NEW.updated_at < date_trunc('milliseconds', OLD.updated_at) + interval '1 millisecond' THEN
    NEW.updated_at := date_trunc('milliseconds', OLD.updated_at) + interval '1 millisecond';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER tournaments_updated_at_advances
  BEFORE UPDATE ON tournaments
  FOR EACH ROW EXECUTE FUNCTION tournaments_updated_at_advances();
