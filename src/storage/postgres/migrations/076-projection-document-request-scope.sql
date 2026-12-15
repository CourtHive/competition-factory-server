-- 076-projection-document-request-scope.sql
-- AFFECTS: admin
-- A document request (057) names the participants it is for. A sign-in, a rating or a rename changes the documents of
-- the participants the notice named, so Projection-Producer rebuilds those (with the pairs and teams that hold them)
-- instead of the tournament's every document. NULL is the whole tournament: a policy change, a wholesale save, a
-- crash recovery, or any request recorded before this column existed. A burst coalesces into the union of the names,
-- and a whole-tournament request absorbs any named one.
--
-- Additive and nullable: a request written without the column is a whole-tournament request, as it was.
ALTER TABLE projection_document_requests ADD COLUMN IF NOT EXISTS participant_ids TEXT[];
