-- AFFECTS: end-users
-- Tell open operator desks when access changes.
--
-- end-users, although it adds no column and rewrites no row: it puts triggers on tables that a tournament's own
-- staff write through the product (a scorer assigned from a desk, access managed in the admin client). A trigger
-- that failed would fail those writes.
--
-- A desk holds an event stream for one tournament and rereads when the stream wakes. Until now only a committed
-- mutation woke it, so a desk whose scoring grant or assignment had been removed kept its screen until its next
-- poll. These triggers send the tournament id on the `operator_access_changed` channel. Every CFS process that
-- serves desks listens for it (src/modules/operator/operatorWake.ts) and wakes that tournament's streams, and each
-- stream rechecks access before it sends anything.
--
-- At the tables, not in the services that write them: grants and assignments are written by several services and by
-- one statement inside a command's transaction, and memberships by another service as well. A trigger sees them all,
-- and a notification reaches every process without one process having to tell the others.
--
-- A notification is delivered when the writing transaction commits, and never if it rolls back. Identical
-- notifications within one transaction are delivered once. An access change is rare, so the cluster-wide lock a
-- notifying transaction holds until its commit is flushed costs nothing here; nothing on the scoring path notifies.
--
-- A membership change names no tournament, so it sends '*': every desk rechecks. A grant whose time window ends
-- raises nothing, since no row is written; the desk's poll covers that.

CREATE OR REPLACE FUNCTION notify_operator_access_tournament() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- pg_notify raises on a payload of 8000 bytes or more, which would fail the write. No desk opens such an id.
  IF TG_OP <> 'INSERT' THEN
    PERFORM pg_notify('operator_access_changed', OLD.tournament_id) WHERE octet_length(OLD.tournament_id) < 8000;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM pg_notify('operator_access_changed', NEW.tournament_id) WHERE octet_length(NEW.tournament_id) < 8000;
  END IF;
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION notify_operator_access_membership() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('operator_access_changed', '*');
  RETURN NULL;
END
$$;

CREATE OR REPLACE TRIGGER tournament_grants_notify_operators
  AFTER INSERT OR UPDATE OR DELETE ON tournament_grants
  FOR EACH ROW EXECUTE FUNCTION notify_operator_access_tournament();

CREATE OR REPLACE TRIGGER tournament_assignments_notify_operators
  AFTER INSERT OR UPDATE OR DELETE ON tournament_assignments
  FOR EACH ROW EXECUTE FUNCTION notify_operator_access_tournament();

-- Joining a provider confers no desk access on its own, so an INSERT sends nothing.
CREATE OR REPLACE TRIGGER user_providers_removed_notify_operators
  AFTER DELETE ON user_providers
  FOR EACH ROW EXECUTE FUNCTION notify_operator_access_membership();

-- Only a role that changed: a membership upsert that writes the same role sends nothing.
CREATE OR REPLACE TRIGGER user_providers_role_notify_operators
  AFTER UPDATE OF provider_role ON user_providers
  FOR EACH ROW WHEN (OLD.provider_role IS DISTINCT FROM NEW.provider_role)
  EXECUTE FUNCTION notify_operator_access_membership();
