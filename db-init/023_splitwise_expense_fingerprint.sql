-- Older imports have no reliable association between expenses and CSV rows.
-- Preserve their existing duplicate protection.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE groups.shared_expenses
    ADD COLUMN IF NOT EXISTS splitwise_fingerprint text;
ALTER TABLE groups.splitwise_imports
    ADD COLUMN IF NOT EXISTS uses_row_dedupe boolean NOT NULL DEFAULT false;
COMMIT;
