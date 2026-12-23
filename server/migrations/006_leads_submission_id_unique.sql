-- Enforce idempotency for enquiries that supply a submission_id.
-- NULL submission_ids remain allowed for legacy rows and clients without idempotency keys.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads(submission_id)
WHERE submission_id IS NOT NULL;
