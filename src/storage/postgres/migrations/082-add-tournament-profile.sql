-- AFFECTS: admin
-- Per-tournament profiles (CFS hive scale program 3.1, src/modules/telemetry/tournamentProfile.ts). New table only.
--
-- ONE ROW PER TOURNAMENT, replaced on regeneration. Written only by TournamentProfileService, and only when
-- LOAD_PROFILE_BUILDER_ENABLED=true; read by the admin load-profile surface. Nothing routes on it: a recommendation is
-- advice to an administrator, who approves it by writing a placement override row (074). Automatic promotion is off.
--
-- The profile itself is JSONB (its shape is versioned by `profile_version` inside it). The columns beside it are the
-- few the recommendation list filters and orders on, so that list never reads the documents of tournaments that
-- need nothing.

CREATE TABLE IF NOT EXISTS tournament_profile (
  tournament_id       TEXT PRIMARY KEY,
  generated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lifecycle_class     TEXT NOT NULL,
  record_bytes        BIGINT NOT NULL DEFAULT 0,
  recommendation      TEXT NOT NULL CHECK (recommendation IN ('none', 'premium', 'lock-bound')),
  predicted_cpu_share DOUBLE PRECISION NOT NULL DEFAULT 0,
  predicted_ack_ms    DOUBLE PRECISION NOT NULL DEFAULT 0,
  profile             JSONB NOT NULL
);

-- The recommendation list: the few tournaments that need something, heaviest first.
CREATE INDEX IF NOT EXISTS idx_tournament_profile_recommended
  ON tournament_profile (recommendation, predicted_cpu_share DESC)
  WHERE recommendation <> 'none';
