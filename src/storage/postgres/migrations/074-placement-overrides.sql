-- 074-placement-overrides.sql
-- AFFECTS: admin
-- Placement override rows for the routing proxy (Mentat/planning/CFS_HIVE_ROUTING_DESIGN.md §4.1, R4). New tables
-- only; no existing table is touched, and nothing but the router (cfs-router) and the operator script read them.
--
-- SPARSE. A tournament without a row is placed by its activity and its dates, which the router computes; a row exists
-- only where an administrator pinned a placement (a `premium` event, a tournament moved by hand). The router reads
-- both tables whole on every refresh, so they are meant to stay small.
--
-- LINKED TOURNAMENTS SHARE ONE ROW. A linked group is placed as one unit, so one process owns every tournament a
-- linked request carries. The group is not stored here: it is read from the records' `linkedTournamentIds`, which
-- linking and unlinking (ordinary mutations) keep current. A stored copy would go stale on every link change the
-- router never sees. The operator script (src/scripts/routing/placement.mjs) writes a group's row under its group key
-- (the smallest member id) and removes any other member's row; the router applies the newest row of any member, so a
-- row left by a since-changed link set still places the group it now belongs to.
--
-- `pool` is a name, not a foreign key: pools are router configuration (CFS_ROUTER_POOLS). A row naming a pool the
-- router does not have, or one with no live process, routes to `present`.

CREATE TABLE IF NOT EXISTS tournament_placement (
  tournament_id TEXT PRIMARY KEY,
  pool          TEXT NOT NULL CHECK (pool ~ '^[a-z][a-z0-9_-]{0,31}$'),
  reason        TEXT,
  set_by        TEXT NOT NULL,
  set_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provider_placement (
  provider_id TEXT PRIMARY KEY,
  pool        TEXT NOT NULL CHECK (pool ~ '^[a-z][a-z0-9_-]{0,31}$'),
  reason      TEXT,
  set_by      TEXT NOT NULL,
  set_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
