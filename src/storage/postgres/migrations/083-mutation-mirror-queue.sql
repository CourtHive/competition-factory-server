-- AFFECTS: admin
-- The mutation mirror's queue (011; written only by an INSTANCE_ROLE=local server) gains the original command's
-- identity on every row: command_id / command_actor / command_fingerprint, which upstream receipts key on
-- (054: actor + command_id), so a resend after a lost answer, or the same command also sent upstream directly,
-- applies once. Nullable only for rows queued before this migration; the drain mints and stores an identity for
-- such a row before its first post.
--
-- MutationMirrorService also ran its own CREATE TABLE IF NOT EXISTS at boot, the same statement as 011, outside
-- the migration runner (SITE_SERVER_LAN_RESILIENCE D4). That is removed with this migration: the schema is here.
ALTER TABLE mutation_mirror_queue
  ADD COLUMN IF NOT EXISTS command_id TEXT,
  ADD COLUMN IF NOT EXISTS command_actor TEXT,
  ADD COLUMN IF NOT EXISTS command_fingerprint TEXT;
