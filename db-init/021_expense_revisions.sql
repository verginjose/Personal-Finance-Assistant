-- Apply explicitly to existing databases before deploying Command (see rollout doc).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE groups.shared_expenses ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 0;
-- Existing unexpired responses retain a useful replay window; expired results
-- stay expired. Never recreate outcomes which have already been pruned.
UPDATE finance.idempotency_records SET expires_at=created_at + interval '30 days'
WHERE (starts_with(COALESCE(operation,''), 'group.expense.') OR starts_with(idempotency_key,'varavu-group:'))
  AND expires_at > now() AND expires_at < created_at + interval '30 days';
COMMIT;
