-- Backfill historical notes where migration 003 left content as NULL.
-- Preserves any rows where content is already populated.
UPDATE notes
SET content = body
WHERE content IS NULL;
