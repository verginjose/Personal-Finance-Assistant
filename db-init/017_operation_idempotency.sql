-- Expand only. Historical keys keep NULL fingerprints and cannot replay a new operation.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE finance.idempotency_records
    ADD COLUMN IF NOT EXISTS operation text,
    ADD COLUMN IF NOT EXISTS request_hash bytea,
    ADD COLUMN IF NOT EXISTS response jsonb;
COMMIT;
