BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE finance.idempotency_records ADD COLUMN IF NOT EXISTS expires_at timestamp;
COMMIT;
