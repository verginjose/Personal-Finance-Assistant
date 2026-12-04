-- Run on a restored application schema after reviewing the split anomaly query.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'groups.expense_splits'::regclass
          AND conname = 'expense_splits_amount_supported_check'
    ) THEN
        ALTER TABLE groups.expense_splits
            ADD CONSTRAINT expense_splits_amount_supported_check
            CHECK (amount IS NOT NULL AND amount BETWEEN 0 AND 9999999999.99 AND scale(amount) <= 2)
            NOT VALID;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_expense_splits_expense_user
    ON groups.expense_splits (shared_expense_id, user_id);

COMMIT;
