-- Clear duplicate submission_id values on later rows (preserving all lead records)
-- so the earliest record keeps its submission_id before creating the unique index.
UPDATE leads
SET submission_id = NULL
WHERE submission_id IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM leads AS earlier
    WHERE earlier.submission_id = leads.submission_id
      AND (
        earlier.created_at < leads.created_at
        OR (earlier.created_at = leads.created_at AND earlier.id < leads.id)
      )
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;
